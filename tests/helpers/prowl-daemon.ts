import { Buffer } from 'node:buffer'
import { Duplex } from 'node:stream'

import { ProwlError } from '../../src/shared/prowl'
import { encodeFrame, FrameDecoder } from '../../src/main/network/engine/rpc'

/**
 * A stand-in for the prowl daemon's control plane, speaking the same wire
 * protocol over in-memory duplex pairs: the test hands `daemon.dial` to a
 * `ProwlClient` and drives the daemon side. State — engine state, the event
 * buffer, sequence numbers — survives a `crash()`, so a reconnecting client
 * meets the same daemon a service definition would restart, idle at first.
 *
 * It implements the Phase 1 method table — hello, status, start, stop, doctor,
 * heartbeat, events.since — with the daemon's real refusal codes, and can
 * emit events, drop the connection, or override any handler for a scenario.
 */

export interface FakeDaemonOptions {
  token?: string
  protocol?: number
  version?: string
  platform?: 'windows' | 'macos' | 'linux'
  startedAt?: number
}

export type FakeHandler = (params: any) => unknown | Promise<unknown>

/** Creates a connected duplex pair; destroying one end closes the other. */
export function createDuplexPair(): [Duplex, Duplex] {
  let first: Duplex
  let second: Duplex
  first = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      if (second.destroyed) {
        callback(new Error('The peer connection is closed.'))
        return
      }
      second.push(chunk)
      callback()
    }
  })
  second = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      if (first.destroyed) {
        callback(new Error('The peer connection is closed.'))
        return
      }
      first.push(chunk)
      callback()
    }
  })
  first.on('close', () => second.destroy())
  second.on('close', () => first.destroy())
  return [first, second]
}

interface FakeConnection {
  /** The end the daemon writes to; its writes arrive on the client's readable side. */
  daemonEnd: Duplex
  decoder: FrameDecoder
  closed: boolean
}

export class FakeProwlDaemon {
  /** Dials the daemon: one connected pair per call, shared daemon state. */
  readonly dial: (endpoint: string) => Promise<Duplex>
  /** Every request the daemon side has received, across connections, in order. */
  readonly requests: Array<{ method: string; params: any }> = []

  private readonly options: FakeDaemonOptions
  private readonly handlers = new Map<string, FakeHandler>()
  private readonly events: Array<{ seq: number; payload: any }> = []
  private readonly connections: FakeConnection[] = []
  private nextSeq = 0
  private state = 'idle'
  private startedFlows = 0
  /** When set, dials fail the way an absent daemon's endpoint does. */
  offline = false

  constructor(options: FakeDaemonOptions = {}) {
    this.options = options
    this.dial = async () => {
      if (this.offline) throw new Error('the daemon endpoint did not accept a connection')
      return this.open()
    }
    this.handlers.set('system.hello', (params) => this.hello(params))
    this.handlers.set('system.status', () => this.status())
    this.handlers.set('system.start', () => this.start())
    this.handlers.set('system.stop', () => this.stop())
    this.handlers.set('system.doctor', () => this.doctor())
    this.handlers.set('system.heartbeat', () => null)
    this.handlers.set('events.since', (params) => this.since(params))
  }

  private open(): Duplex {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const connection: FakeConnection = { daemonEnd, decoder: new FrameDecoder(), closed: false }
    this.connections.push(connection)
    daemonEnd.on('data', (chunk: Buffer) => {
      let frames: Buffer[]
      try {
        frames = connection.decoder.push(chunk)
      } catch {
        daemonEnd.destroy()
        return
      }
      for (const frame of frames) this.dispatch(connection, frame)
    })
    daemonEnd.on('close', () => {
      connection.closed = true
    })
    return clientEnd
  }

  /** Replaces one method's answer for a test's scenario. */
  handle(method: string, handler: FakeHandler): void {
    this.handlers.set(method, handler)
  }

  get engineState(): string {
    return this.state
  }

  /** Pushes one event to every connected client, buffered for replay. */
  emitEvent(event: Record<string, unknown>): number {
    this.nextSeq += 1
    const payload = { ...event, seq: this.nextSeq }
    this.events.push({ seq: this.nextSeq, payload })
    const frame = encodeFrame(JSON.stringify({ jsonrpc: '2.0', method: 'events.push', params: payload }))
    for (const connection of this.connections) {
      if (!connection.closed) connection.daemonEnd.write(frame)
    }
    return this.nextSeq
  }

  /** Drops every connection the way a daemon crash would. */
  crash(): void {
    for (const connection of this.connections) connection.daemonEnd.destroy()
  }

  /** Crashes and comes back the way a restarting service would: idle, events intact. */
  restart(): void {
    this.crash()
    this.state = 'idle'
  }

  /** Turns interception on without a client asking, as a previous app session would have. */
  becomeRunning(): void {
    this.transition('starting')
    this.transition('running')
  }

  /** Fails open the way the engine's watchdog does, pushing the idle state event. */
  failOpen(): void {
    this.transition('idle')
  }

  get connectionCount(): number {
    return this.connections.length
  }

  get flowCount(): number {
    return this.startedFlows
  }

  private dispatch(connection: FakeConnection, frame: Buffer): void {
    let message: { jsonrpc?: string; id?: number; method?: string; params?: unknown }
    try {
      message = JSON.parse(frame.toString('utf8'))
    } catch {
      return
    }
    if (message.method === undefined) return
    const id = message.id
    this.requests.push({ method: message.method, params: message.params })
    if (id === undefined) return
    Promise.resolve()
      .then(() => {
        const handler = this.handlers.get(message.method!)
        if (!handler) throw new ProwlError(-32601, 'The daemon does not offer that method.', 'E_INVALID_ARGUMENT', {})
        return handler(message.params ?? {})
      })
      .then(
        (result) => {
          this.reply(connection, id, { jsonrpc: '2.0', id, result: result === undefined ? null : result })
        },
        (error: unknown) => {
          this.reply(connection, id, { jsonrpc: '2.0', id, error: errorPayload(error) })
        }
      )
  }

  private reply(connection: FakeConnection, id: number, payload: Record<string, unknown>): void {
    if (connection.closed) return
    connection.daemonEnd.write(encodeFrame(JSON.stringify(payload)))
  }

  private hello(params: any): unknown {
    const token = this.options.token ?? 'test-token'
    const protocol = this.options.protocol ?? 1
    if (params?.['token'] !== token) {
      throw new ProwlError(-32000, 'The install token does not match.', 'E_PIPE_AUTH', {})
    }
    if (params?.['protocol'] !== protocol) {
      throw new ProwlError(-32000, 'Protocol mismatch.', 'E_PROTOCOL', { client: params?.['protocol'] ?? 0, daemon: protocol })
    }
    return {
      protocol,
      version: this.options.version ?? '0.1.0-test',
      platform: this.options.platform ?? 'linux',
      arch: 'amd64',
      host: 'test-host',
      capabilities: ['tun', 'routes', 'netstack', 'udp', 'processes', 'netmon'],
      privilege: { elevated: true, user: 'SYSTEM' },
      executable: '/usr/lib/roar/roar-prowl',
      startedAt: this.options.startedAt ?? 1_700_000_000_000
    }
  }

  private status(): unknown {
    return {
      state: this.state,
      addresses: this.state === 'running' ? ['198.18.0.1'] : [],
      routes: [],
      resolvers: [],
      flows: this.startedFlows,
      bytes: { in: 0, out: 0 },
      drops: { tun: 0, queue: 0 },
      diagnostics: [],
      heartbeat: { lastAt: 1_700_000_000_000, lost: false }
    }
  }

  private start(): unknown {
    if (this.state === 'running') throw new ProwlError(-32000, 'Interception is already on.', 'E_ALREADY_RUNNING', {})
    this.transition('starting')
    this.transition('running')
    return this.status()
  }

  private stop(): unknown {
    this.transition('stopping')
    this.transition('idle')
    return this.status()
  }

  private transition(state: string): void {
    this.state = state
    this.emitEvent({ type: 'state', status: this.status() })
  }

  private doctor(): unknown {
    return {
      ok: true,
      checks: [{ id: 'backend', status: 'ok', message: 'The interception backend is present.' }]
    }
  }

  private since(params: any): unknown {
    const requested = typeof params?.['seq'] === 'number' ? params['seq'] : 0
    const oldest = this.events.length > 0 ? this.events[0]!.seq : 0
    const latest = this.nextSeq
    return {
      events: this.events.filter((event) => event.seq > requested).map((event) => event.payload),
      oldest,
      latest,
      truncated: this.events.length === 0 ? requested < latest : requested + 1 < oldest
    }
  }

  /** Counts a flow the way the backend would, for status-driven tests. */
  countFlow(): void {
    this.startedFlows += 1
  }
}

/** Serializes a handler's throw the way the daemon's wire layer does. */
function errorPayload(error: unknown): unknown {
  if (error instanceof ProwlError) {
    return { code: error.code, message: error.message, data: { code: error.prowlCode, detail: error.detail } }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { code: -32000, message, data: { code: 'E_UNAVAILABLE' } }
}
