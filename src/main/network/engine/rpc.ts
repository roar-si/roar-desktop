import { Buffer } from 'node:buffer'
import type { Duplex } from 'node:stream'

import { type ZodType } from 'zod'

import { PROWL_MAX_FRAME, ProwlError, prowlErrorSchema, PROWL_CLIENT_METHODS, type ProwlClientMethod } from '../../../shared/prowl'

/**
 * The client half of the daemon's wire protocol: length-prefixed JSON-RPC 2.0
 * frames over one local connection. Framing matches `internal/wire` byte for
 * byte — a 4-byte big-endian length, at most `PROWL_MAX_FRAME` bytes per
 * frame, no empty frames — because the daemon refuses anything else and the
 * two sides must fail the same way on a malformed peer.
 *
 * Every result is validated against the schema the caller supplies, so a field
 * the daemon added without a protocol bump is a refused call rather than a
 * silent shape change. A request is cancelled when its connection closes or
 * its timeout fires; the daemon is local, so neither is a reason to retry
 * here — the client's reconnect decides that.
 */

/** How long a call waits for the daemon by default, matching the daemon's own handler timeout. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** Why a call failed without the daemon answering it. */
export type ProwlTransportReason = 'closed' | 'timeout' | 'frame' | 'protocol'

/** A failure of the connection or the protocol itself, not a daemon refusal. */
export class ProwlTransportError extends Error {
  constructor(
    readonly reason: ProwlTransportReason,
    message: string
  ) {
    super(message)
    this.name = 'ProwlTransportError'
  }
}

/** Reads length-prefixed frames out of a byte stream that may split them anywhere. */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)

  /** Feeds one chunk and returns every complete frame it completed. Throws on a frame above the limit. */
  push(chunk: Buffer): Buffer[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const frames: Buffer[] = []
    for (;;) {
      if (this.buffer.length < 4) return frames
      const size = this.buffer.readUInt32BE(0)
      if (size === 0) throw new ProwlTransportError('frame', 'The daemon sent an empty frame.')
      if (size > PROWL_MAX_FRAME) throw new ProwlTransportError('frame', 'The daemon sent a frame above the 8 MiB limit.')
      if (this.buffer.length < 4 + size) return frames
      frames.push(Buffer.from(this.buffer.subarray(4, 4 + size)))
      this.buffer = this.buffer.subarray(4 + size)
    }
  }
}

/** Wraps one payload in the length prefix the daemon reads. */
export function encodeFrame(payload: Buffer | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
  if (body.length === 0 || body.length > PROWL_MAX_FRAME) throw new ProwlTransportError('frame', 'A message cannot be empty or above the 8 MiB limit.')
  const frame = Buffer.alloc(4 + body.length)
  frame.writeUInt32BE(body.length, 0)
  body.copy(frame, 4)
  return frame
}

interface PendingCall {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | null
}

/** What a JSON-RPC message on this connection can be. */
interface RpcMessage {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
  result?: unknown
  error?: unknown
}

/** The hooks a connection's owner needs to hear about. */
/**
 * A refusal the control plane sends back for one of the daemon's requests,
 * with the contract's typed code so the daemon reports it as it reports its
 * own refusals.
 */
export class ProwlRequestRefusal extends Error {
  constructor(
    readonly prowlCode: string,
    message: string,
    readonly code = -32000
  ) {
    super(message)
    this.name = 'ProwlRequestRefusal'
  }
}

/** Answers one request the daemon sent. The method is already known to be on PROWL_CLIENT_METHODS. */
export type ProwlRequestHandler = (method: ProwlClientMethod, params: unknown) => Promise<unknown>

export interface ProwlRpcHooks {
  /**
   * Answers the daemon's requests (JSON-RPC is symmetric). Absent, every
   * request is refused as an unknown method.
   */
  onRequest?: ProwlRequestHandler
  /** A notification the daemon pushed. Params is the raw JSON value. */
  onNotification(method: string, params: unknown): void
  /** The connection ended. Calls are cancelled before this runs. */
  onClose(error: Error | null): void
}

export interface ProwlRpcOptions {
  /** The default per-call timeout; zero or negative means no timeout. */
  timeoutMs?: number
}

/**
 * One authenticated connection's request/response channel. The daemon answers
 * each request on its own goroutine, so responses may interleave freely; ids
 * put them back in order. Notifications carry no id and are handed to the
 * owner as they arrive.
 */
export class ProwlRpc {
  private nextId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly defaultTimeoutMs: number
  private closed = false

  constructor(
    private readonly socket: Duplex,
    private readonly hooks: ProwlRpcHooks,
    options: ProwlRpcOptions = {}
  ) {
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    const decoder = new FrameDecoder()
    let closeError: Error | null = null
    let ended = false

    const finish = (error: Error | null): void => {
      if (ended) return
      ended = true
      this.closed = true
      const failure = error ?? closeError ?? new ProwlTransportError('closed', 'The connection to the daemon closed.')
      for (const call of this.pending.values()) {
        if (call.timer) clearTimeout(call.timer)
        call.reject(failure)
      }
      this.pending.clear()
      this.hooks.onClose(error ?? closeError)
    }

    socket.on('data', (chunk: Buffer) => {
      let frames: Buffer[]
      try {
        frames = decoder.push(chunk)
      } catch (error) {
        closeError = error instanceof Error ? error : new Error(String(error))
        socket.destroy()
        return
      }
      for (const frame of frames) this.handleFrame(frame)
    })
    socket.on('error', (error: Error) => {
      closeError = error
      socket.destroy()
    })
    socket.on('close', () => finish(closeError))
  }

  /** Sends one request and resolves with the schema-validated result. */
  async call<T>(method: string, params: unknown, schema: ZodType<T>, timeoutMs?: number): Promise<T> {
    if (this.closed) throw new ProwlTransportError('closed', 'The connection to the daemon is closed.')
    const id = this.nextId
    this.nextId += 1
    const request: Record<string, unknown> = { jsonrpc: '2.0', id, method }
    if (params !== undefined) request['params'] = params

    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null
      if (effectiveTimeout > 0) {
        // Reffed on purpose: a deadline for in-flight work is the one thing
        // that must fire when nothing else is happening, or a half-dead pipe
        // stalls its caller forever.
        timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new ProwlTransportError('timeout', `The daemon did not answer ${method} within ${Math.round(effectiveTimeout / 1000)} seconds.`))
        }, effectiveTimeout)
      }
      this.pending.set(id, {
        resolve: (result) => {
          const parsed = schema.safeParse(result)
          if (parsed.success) resolve(parsed.data)
          else reject(new ProwlTransportError('protocol', `The daemon's answer to ${method} does not match the contract: ${parsed.error.message}`))
        },
        reject,
        timer
      })
      try {
        this.socket.write(encodeFrame(JSON.stringify(request)))
      } catch (error) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** Sends a notification, which the daemon never answers. */
  notify(method: string, params?: unknown): void {
    const message: Record<string, unknown> = { jsonrpc: '2.0', method }
    if (params !== undefined) message['params'] = params
    this.socket.write(encodeFrame(JSON.stringify(message)))
  }

  /** Ends the connection and cancels every pending call. */
  close(): void {
    this.socket.destroy()
  }

  private handleFrame(frame: Buffer): void {
    let message: RpcMessage
    try {
      message = JSON.parse(frame.toString('utf8')) as RpcMessage
    } catch {
      this.socket.destroy()
      return
    }
    if (message.jsonrpc !== '2.0') {
      this.socket.destroy()
      return
    }
    // A notification has no id; a request from the daemon has a method and an
    // id. Everything else must match a pending call; an answer to an id this
    // side never sent is a protocol breach, and so is an id of the wrong shape.
    if (message.method !== undefined) {
      if (typeof message.method !== 'string') {
        this.socket.destroy()
        return
      }
      if (message.id !== undefined && message.id !== null) {
        if (typeof message.id !== 'string' && typeof message.id !== 'number') {
          this.socket.destroy()
          return
        }
        void this.answer(message.id, message.method, message.params)
        return
      }
      this.hooks.onNotification(message.method, message.params)
      return
    }
    if (typeof message.id !== 'number' || !Number.isInteger(message.id)) {
      this.socket.destroy()
      return
    }
    const call = this.pending.get(message.id)
    if (!call) {
      this.socket.destroy()
      return
    }
    this.pending.delete(message.id)
    if (call.timer) clearTimeout(call.timer)
    if (message.error !== undefined && message.error !== null) {
      call.reject(this.errorOf(message.error))
      return
    }
    call.resolve(message.result)
  }

  /**
   * Answers one of the daemon's requests. Only the methods the contract lists
   * for the control plane are served; anything else is refused the way the
   * daemon refuses a method outside its own table.
   */
  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    let reply: Record<string, unknown>
    const handler = this.hooks.onRequest
    if (!handler || !(PROWL_CLIENT_METHODS as readonly string[]).includes(method)) {
      reply = { jsonrpc: '2.0', id, error: { code: -32601, message: 'The control plane does not offer that method.', data: { code: 'E_INVALID_ARGUMENT', detail: { method } } } }
    } else {
      try {
        const result = await handler(method as ProwlClientMethod, params)
        reply = { jsonrpc: '2.0', id, result: result ?? null }
      } catch (error) {
        const refusal =
          error instanceof ProwlRequestRefusal
            ? error
            : new ProwlRequestRefusal('E_UNAVAILABLE', error instanceof Error ? error.message : String(error))
        reply = { jsonrpc: '2.0', id, error: { code: refusal.code, message: refusal.message, data: { code: refusal.prowlCode } } }
      }
    }
    if (this.closed) return
    try {
      this.socket.write(encodeFrame(JSON.stringify(reply)))
    } catch {
      // The connection closed while the answer was being prepared.
    }
  }

  /** Turns a JSON-RPC error object into the typed error the contract defines. */
  private errorOf(error: unknown): Error {
    const parsed = prowlErrorSchema.safeParse(error)
    if (!parsed.success) return new ProwlTransportError('protocol', 'The daemon answered with a malformed error.')
    return new ProwlError(parsed.data.code, parsed.data.message, parsed.data.data?.code ?? null, parsed.data.data?.detail ?? {})
  }
}
