import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'

import { z, type ZodType } from 'zod'

import {
  PROWL_PROTOCOL_VERSION,
  ProwlError,
  prowlHelloResultSchema,
  type ProwlEvent,
  type ProwlHelloResult
} from '../../../shared/prowl'
import type { Logger } from '../../logger'
import { ProwlEventStream } from './events'
import { ProwlRpc, type ProwlRequestHandler } from './rpc'

/**
 * The control plane's connection to the prowl daemon: dial the platform
 * endpoint, exchange `system.hello` with the install token, keep the channel
 * alive with the two-second heartbeat the daemon's watchdog expects, and
 * reconnect with a backoff when the channel drops. Events flow through
 * `ProwlEventStream`; requests are one `ProwlRpc` per connection.
 *
 * The daemon owns its endpoint: callers pass the path they resolved for this
 * platform (or a test seam), never a path invented here.
 */

/** How long a dial waits before it is a failed attempt. */
const DIAL_TIMEOUT_MS = 5_000
/** How long the handshake waits; the daemon answers it in constant time. */
const HANDSHAKE_TIMEOUT_MS = 10_000
/** The keepalive cadence the daemon's liveness monitor is tuned for. */
export const DEFAULT_HEARTBEAT_MS = 2_000
/** The heartbeat's own deadline, short enough to notice a dead pipe promptly. */
const HEARTBEAT_TIMEOUT_MS = 5_000
/** Reconnect backoff: starts here, doubles, and never exceeds the cap. */
export const DEFAULT_RECONNECT_DELAY_MS = 1_000
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 15_000

/** The daemon answers a heartbeat with a bare null. */
const heartbeatSchema = z.null()

/** How the client dials. Overridable so tests can hand over a connected pair. */
export type ProwlDial = (endpoint: string) => Promise<Duplex>

export interface ProwlClientOptions {
  /** The per-install token the installer wrote; the daemon verifies it in constant time. */
  token: string
  /** The app's version, reported to the daemon for diagnostics. */
  clientVersion: string
  /** The endpoint to dial; defaults to this platform's install path. */
  endpoint?: string
  dial?: ProwlDial
  /** The keepalive cadence; the daemon declares the channel lost at 10 s. */
  heartbeatMs?: number
  reconnectDelayMs?: number
  maxReconnectDelayMs?: number
  /** Retries the connection until closed when true (the default). */
  reconnect?: boolean
  /** Answers the requests the daemon sends, such as `ca.leaf`. */
  onRequest?: ProwlRequestHandler
  log: Logger
}

export interface ProwlClientHooks {
  onEvent?(event: ProwlEvent): void
  /** Events between the two sequence numbers (exclusive) were lost. */
  onEventGap?(from: number, to: number): void
  onInvalidEvent?(message: string): void
  /** A handshake completed. `reconnected` distinguishes the first from a later one. */
  onConnect?(hello: ProwlHelloResult, reconnected: boolean): void
  /** The connection dropped; a reconnect attempt follows unless closed. */
  onDisconnect?(error: Error | null): void
}

/** The client's default dial: one local IPC connection, named pipe or socket. */
export function dialEndpoint(endpoint: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ path: endpoint })
    // Reffed: a dial is in-flight work, and its deadline must fire even when
    // nothing else keeps the loop alive.
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`The daemon endpoint ${endpoint} did not accept a connection.`))
    }, DIAL_TIMEOUT_MS)
    socket.once('connect', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', (error: Error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/** Thrown by `request` when no connection is up. */
export class ProwlTransportClosed extends Error {
  constructor() {
    super('The daemon is not connected.')
    this.name = 'ProwlTransportClosed'
  }
}

export class ProwlClient {
  private readonly options: ProwlClientOptions
  private readonly hooks: ProwlClientHooks
  private readonly events: ProwlEventStream
  private rpc: ProwlRpc | null = null
  private hello: ProwlHelloResult | null = null
  private daemonRun = 0
  private reconnects = 0
  private connecting: Promise<ProwlHelloResult> | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(options: ProwlClientOptions, hooks: ProwlClientHooks = {}) {
    this.options = options
    this.hooks = hooks
    this.events = new ProwlEventStream({
      onInvalidEvent: (message) => this.hooks.onInvalidEvent?.(message),
      onEventGap: (from, to) => this.hooks.onEventGap?.(from, to)
    })
    this.events.subscribe((event) => this.hooks.onEvent?.(event))
  }

  /** Whether a connection is up and handshaken. */
  get connected(): boolean {
    return this.rpc !== null && this.hello !== null
  }

  /** The last handshake's answer, or null before the first one. */
  get handshake(): ProwlHelloResult | null {
    return this.hello
  }

  /** The last event sequence this side saw, across connections. */
  get lastEventSeq(): number {
    return this.events.lastSeen
  }

  /**
   * Dials and handshakes once. Resolves with the handshake when the channel is
   * already up. Failures reject; when the option is on, a connection that
   * later drops is re-established in the background without a caller asking.
   */
  connect(): Promise<ProwlHelloResult> {
    if (this.closed) return Promise.reject(new Error('The engine client is closed.'))
    const established = this.hello
    if (this.connected && established) return Promise.resolve(established)
    if (this.connecting) return this.connecting
    this.connecting = this.establish()
      .then((result) => {
        this.connecting = null
        return result
      })
      .catch((error) => {
        this.connecting = null
        throw error
      })
    return this.connecting
  }

  /** Sends one request over the current connection. */
  request<T>(method: string, params: unknown, schema: ZodType<T>, timeoutMs?: number): Promise<T> {
    const rpc = this.rpc
    if (!rpc || !this.connected) return Promise.reject(new ProwlTransportClosed())
    return rpc.call(method, params, schema, timeoutMs)
  }

  /** Ends the connection and stops reconnecting. Safe to call more than once. */
  close(): void {
    this.closed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.stopHeartbeat()
    this.rpc?.close()
    this.rpc = null
    this.hello = null
  }

  private async establish(): Promise<ProwlHelloResult> {
    const endpoint = this.options.endpoint ?? ''
    let socket: Duplex
    try {
      socket = await (this.options.dial ?? dialEndpoint)(endpoint)
    } catch (error) {
      this.scheduleReconnect()
      throw error
    }
    const rpc = new ProwlRpc(
      socket,
      {
        onNotification: (method, params) => {
          this.events.acceptNotification(method, params)
        },
        onRequest: this.options.onRequest,
        onClose: (error) => this.connectionClosed(error)
      },
      { timeoutMs: HANDSHAKE_TIMEOUT_MS }
    )
    let result: ProwlHelloResult
    try {
      result = await rpc.call(
        'system.hello',
        { protocol: PROWL_PROTOCOL_VERSION, clientVersion: this.options.clientVersion, token: this.options.token },
        prowlHelloResultSchema
      )
    } catch (error) {
      rpc.close()
      this.scheduleReconnect()
      throw error
    }
    if (result.protocol !== PROWL_PROTOCOL_VERSION) {
      rpc.close()
      this.scheduleReconnect()
      throw new ProwlError(result.protocol, `The daemon speaks control protocol ${result.protocol} and Roar speaks ${PROWL_PROTOCOL_VERSION}.`, 'E_PROTOCOL', {
        client: PROWL_PROTOCOL_VERSION,
        daemon: result.protocol
      })
    }

    // Sequence numbers count per daemon run. A handshake with a different run
    // restarts the count, so the stream must forget the run it knew.
    // `daemonRun` survives the drop, which is what makes this a reconnect.
    const reconnected = this.daemonRun !== 0
    if (reconnected && result.startedAt !== this.daemonRun) this.events.reset()
    this.daemonRun = result.startedAt

    this.rpc = rpc
    this.hello = result
    this.reconnects = 0
    this.startHeartbeat()
    // Catch up on what the daemon still holds before the owner reacts to the
    // handshake, so its first view is current rather than a moment stale.
    await this.events.replay((method, params, schema, timeout) => rpc.call(method, params, schema, timeout))
    this.hooks.onConnect?.(result, reconnected)
    return result
  }

  private connectionClosed(error: Error | null): void {
    const wasConnected = this.connected
    this.rpc = null
    this.hello = null
    this.stopHeartbeat()
    if (this.closed) return
    if (wasConnected) this.hooks.onDisconnect?.(error)
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.closed || this.options.reconnect === false) return
    if (this.reconnectTimer) return
    const base = this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS
    const max = this.options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS
    const delay = Math.min(base * 2 ** this.reconnects, max)
    this.reconnects += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect().catch(() => {
        // The next attempt is already scheduled; the failure is not actionable here.
      })
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    const interval = this.options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
    if (interval <= 0) return
    this.heartbeatTimer = setInterval(() => {
      if (!this.rpc) return
      // A heartbeat the daemon does not answer means the pipe is half-dead;
      // dropping it starts a clean reconnect instead of a silent stall.
      this.rpc.call('system.heartbeat', undefined, heartbeatSchema, HEARTBEAT_TIMEOUT_MS).catch(() => this.rpc?.close())
    }, interval)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }
}
