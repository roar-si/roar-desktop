import {
  PROWL_EVENT_METHOD,
  prowlEventSchema,
  prowlEventsSinceResultSchema,
  type ProwlEvent,
  type ProwlEventsSinceResult
} from '../../../shared/prowl'
import { ProwlTransportError } from './rpc'

/**
 * The daemon's event stream: every notification arrives on `events.push`
 * carrying one event of the wire contract, stamped with a sequence number that
 * counts per daemon run. This side tracks the last sequence it saw, so a
 * reconnect can ask `events.since` for what it missed, and fans validated
 * events out to every subscriber.
 *
 * A gap is reported, never papered over: a replay the daemon's buffer could
 * not serve in full means flows were seen and lost, and the owner turns that
 * into a visible diagnostic. Duplicates — the same event arriving live while
 * its replay is still in flight — are dropped on the sequence number.
 *
 * Live events that arrive while a replay is in flight are held until the
 * replay has been delivered. Delivering them at once would move the last seen
 * sequence past the older events the replay is about to bring, and those would
 * then be dropped as duplicates although nothing had delivered them.
 */

/** The call shape `replay` needs, so the stream does not own the connection. */
export type ProwlEventCall = (
  method: 'events.since',
  params: { seq: number },
  schema: typeof prowlEventsSinceResultSchema,
  timeoutMs?: number
) => Promise<ProwlEventsSinceResult>

export interface ProwlEventStreamHooks {
  /** The daemon sent an event the contract does not describe. */
  onInvalidEvent(message: string): void
  /** Events between the two sequence numbers (exclusive) were lost. */
  onEventGap(from: number, to: number): void
}

export interface ProwlReplayResult {
  delivered: number
  truncated: boolean
  oldest: number
  latest: number
}

export class ProwlEventStream {
  private lastSeq = 0
  private readonly listeners = new Set<(event: ProwlEvent) => void>()
  /** Live events held while a replay is in flight; null when none is. */
  private held: ProwlEvent[] | null = null

  constructor(private readonly hooks: ProwlEventStreamHooks) {}

  /** The last sequence number this side saw; 0 before the first event. */
  get lastSeen(): number {
    return this.lastSeq
  }

  /** Forgets everything seen, for a handshake with a different daemon run. */
  reset(): void {
    this.lastSeq = 0
  }

  subscribe(listener: (event: ProwlEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Consumes one notification. Returns false when it is not an event, so the
   * owner can decide what an unexpected method means.
   */
  acceptNotification(method: string, params: unknown): boolean {
    if (method !== PROWL_EVENT_METHOD) return false
    const parsed = prowlEventSchema.safeParse(params)
    if (!parsed.success) {
      this.hooks.onInvalidEvent(`The daemon pushed an event that does not match the contract: ${parsed.error.message}`)
      return true
    }
    if (this.held) this.held.push(parsed.data)
    else this.deliver(parsed.data)
    return true
  }

  /**
   * Asks the daemon for everything after the last sequence this side saw and
   * delivers it. Called once per connection, after the handshake, so a
   * reconnect resumes where it left off and a first connection catches up on
   * what the daemon still holds.
   */
  async replay(call: ProwlEventCall, timeoutMs?: number): Promise<ProwlReplayResult> {
    const since = this.lastSeq
    const held: ProwlEvent[] = []
    this.held = held
    let result: ProwlEventsSinceResult
    try {
      result = await call('events.since', { seq: since }, prowlEventsSinceResultSchema, timeoutMs)
    } catch (error) {
      // What arrived live meanwhile is real; it is delivered either way.
      this.releaseHeld(held)
      // A replay that cannot be served is a gap, not a reason to drop the
      // connection: live events keep flowing and the owner says what is lost.
      if (error instanceof ProwlTransportError && error.reason === 'closed') throw error
      this.hooks.onEventGap(since, since)
      return { delivered: 0, truncated: true, oldest: since, latest: since }
    }
    try {
      return this.deliverReplay(result, since)
    } finally {
      // The replay overlaps the held events; the duplicates drop on sequence.
      this.releaseHeld(held)
    }
  }

  private releaseHeld(held: ProwlEvent[]): void {
    if (this.held === held) this.held = null
    for (const event of held) this.deliver(event)
  }

  private deliverReplay(result: ProwlEventsSinceResult, since: number): ProwlReplayResult {
    let delivered = 0
    for (const raw of result.events) {
      const parsed = prowlEventSchema.safeParse(raw)
      if (!parsed.success) {
        this.hooks.onInvalidEvent(`The daemon replayed an event that does not match the contract: ${parsed.error.message}`)
        continue
      }
      if (this.deliver(parsed.data)) delivered += 1
    }
    if (result.truncated) {
      // Events before `oldest` existed and are gone. From 0 names the start of
      // the run, which is what a first connection has missed.
      this.hooks.onEventGap(since === 0 ? 0 : since, result.oldest - 1)
    }
    return { delivered, truncated: result.truncated, oldest: result.oldest, latest: result.latest }
  }

  /** Delivers one event, dropping duplicates and reporting a hole. Returns false for a duplicate. */
  private deliver(event: ProwlEvent): boolean {
    if (event.seq <= this.lastSeq) return false
    if (event.seq > this.lastSeq + 1 && this.lastSeq !== 0) {
      this.hooks.onEventGap(this.lastSeq, event.seq - 1)
    }
    this.lastSeq = event.seq
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // A listener's failure must not stop the stream or its other listeners.
      }
    }
    return true
  }
}
