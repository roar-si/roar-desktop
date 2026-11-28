import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'
import { createSecureContext, createServer as createTlsServer, type TLSSocket } from 'node:tls'
import {
  performServerHandshake,
  type Http2Session,
  type ServerHttp2Stream
} from 'node:http2'
import type { Duplex, Readable } from 'node:stream'
import {
  FLOW_HEADER,
  type BreakpointResume,
  type NetworkDiagnostic,
  type NetworkEvent,
  type NetworkFlowSummary,
  type NetworkHeader,
  type NetworkProcessInfo,
  type NetworkRuleTrace,
  type NetworkSendSecurity,
  type NetworkServerInfo,
  type NetworkTlsInfo
} from '@shared/network'
import type { NetworkSettings } from '@shared/schemas'
import type { Logger } from '../logger'
import type { BreakpointController } from './breakpoints'
import { bodyFromText, emptyBody, prepareBody, textOf, type CapturedBody } from './body'
import type { CertificateAuthority } from './certificates'
import { type FlowFinish, type FlowStore } from './flowStore'
import {
  contentTypeOf,
  fromH2Headers,
  fromNodeHeaders,
  headerValue,
  isEventStream,
  removeHeader,
  replaceHostHeader,
  setHeader,
  stripHopByHop,
  stripRoarHeaders,
  toH2Headers,
  toNodeHeaders,
  statusHasBody
} from './headers'
import { BreakpointError } from './breakpoints'
import { MessageCollector } from './messages'
import { SseTap } from './sse'
import { executeUpgrade, executeUpstream, type UpstreamResponse, type UpstreamTls, type UpstreamUpgrade } from './upstream'
import { credentialHeaderNames, credentialSourceOf, resolveDestination, worstDestinationClass } from './sendPolicy'
import { FrameTap, type TappedMessage } from './websocket'
import type { MutableRequest, MutableResponse, RuleContext, RuleEngine, RuleResult } from './ruleEngine'

/**
 * Roar's local HTTP proxy. It listens on loopback, terminates TLS for CONNECT
 * tunnels with a certificate it issues, forwards over HTTP/1.1, and records
 * each exchange. Rules and breakpoints run at the request and response
 * boundaries; a flow is written before the server is contacted so a pause,
 * a mock or a failure is still visible.
 *
 * What is deliberately not here: HTTP/3 (QUIC does not travel through a TCP
 * proxy), kernel-level transparent interception (platform-specific, needs
 * elevation and is easy to get wrong), and certificate pinning bypass. A
 * client that rejects Roar's certificate is diagnosed and left alone.
 */

const REQUEST_BODY_TIMEOUT_MS = 120_000
const RESPONSE_BODY_TIMEOUT_MS = 60_000
const UPSTREAM_TIMEOUT_MS = 60_000
const MAX_MESSAGES = 5000
const MAX_HEADER_SIZE = 64 * 1024
const CONNECT_PEEK_TIMEOUT_MS = 10_000

export interface ProxyTarget {
  host: string
  port: number
  tls: boolean
}

export interface DownstreamTls {
  version: string | null
  cipher: string | null
  alpn: string | null
}

export interface ProxyOptions {
  host: string
  port: number
  store: FlowStore
  certificates: CertificateAuthority
  engine: () => RuleEngine
  sessionId: () => string | null
  settings: () => NetworkSettings
  log: Logger
  emit: (event: NetworkEvent) => void
  breakpoints: BreakpointController
  diagnostic: (diagnostic: Omit<NetworkDiagnostic, 'id' | 'at'>) => void
  maskUrl: (url: string) => string
  maskHeaders: (headers: NetworkHeader[]) => NetworkHeader[]
  redactText: (text: string) => string
  processFor?: (address: string, port: number) => Promise<NetworkProcessInfo | null>
  now?: () => number
}

interface Responder {
  readonly protocol: 'http/1.1' | 'http/2'
  readonly closed: boolean
  /** The proxy ended the response itself; a later close is not a client hang-up. */
  readonly ended: boolean
  writeHead(status: number, statusText: string, headers: NetworkHeader[]): void
  write(chunk: Buffer): boolean
  end(): void
  destroy(error?: Error): void
  onceDrain(callback: () => void): void
  onClose(callback: () => void): void
}

interface ExchangeInput {
  protocol: 'http/1.1' | 'http/2'
  method: string
  url: URL
  headers: NetworkHeader[]
  target: ProxyTarget
  clientAddress: string
  clientPort: number
  downstreamTls: DownstreamTls | null
  body: Readable
  responder: Responder
}

interface ReadBodyResult {
  prefix: Buffer
  /** Everything already read, including bytes beyond the capture limit. */
  consumed: Buffer
  complete: boolean
  totalSeen: number
}

class BodyReadError extends Error {
  constructor(
    message: string,
    readonly kind: 'timeout' | 'closed' | 'error'
  ) {
    super(message)
  }
}

class BreakpointStop extends Error {}

class StreamCapture {
  private readonly chunks: Buffer[] = []
  private kept = 0
  total = 0
  truncated = false

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length
    if (this.kept >= this.limit) {
      this.truncated = true
      return
    }
    const room = this.limit - this.kept
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk
    this.chunks.push(kept)
    this.kept += kept.length
    if (kept.length < chunk.length) this.truncated = true
  }

  prefix(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

function h1Responder(res: ServerResponse): Responder {
  return {
    protocol: 'http/1.1',
    get closed() {
      return res.writableEnded || res.destroyed
    },
    get ended() {
      return res.writableEnded
    },
    writeHead(status, statusText, headers) {
      if (statusText) res.writeHead(status, statusText, toNodeHeaders(headers))
      else res.writeHead(status, toNodeHeaders(headers))
    },
    write(chunk) {
      return res.write(chunk)
    },
    end() {
      res.end()
    },
    destroy(error) {
      res.destroy(error)
    },
    onceDrain(callback) {
      res.once('drain', callback)
    },
    onClose(callback) {
      res.once('close', callback)
    }
  }
}

function h2Responder(stream: ServerHttp2Stream): Responder {
  return {
    protocol: 'http/2',
    get closed() {
      return stream.destroyed || stream.closed
    },
    get ended() {
      return stream.writableEnded
    },
    writeHead(status, _statusText, headers) {
      stream.respond({ ':status': status, ...toH2Headers(headers) })
    },
    write(chunk) {
      return stream.write(chunk)
    },
    end() {
      stream.end()
    },
    destroy(error) {
      stream.destroy(error)
    },
    onceDrain(callback) {
      stream.once('drain', callback)
    },
    onClose(callback) {
      stream.once('close', callback)
    }
  }
}

function stripBrackets(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1')
}

function portOf(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

function authorityOf(host: string, port: number): string {
  const value = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${value}:${port}`
}

function baseFor(target: ProxyTarget): string {
  return `${target.tls ? 'https' : 'http'}://${authorityOf(target.host, target.port)}`
}

/** A request inside a CONNECT tunnel may only address the tunnel's host. */
function urlForTunnel(target: ProxyTarget, raw: string): URL {
  const base = baseFor(target)
  try {
    const parsed = new URL(raw, base)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return new URL(`${parsed.pathname || '/'}${parsed.search}`, base)
    }
  } catch {
    // Fall through to the path form.
  }
  return new URL(raw.startsWith('/') ? raw : `/${raw}`, base)
}

function absoluteRequest(raw: string): { url: URL; target: ProxyTarget } | null {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return {
      url,
      target: {
        host: stripBrackets(url.hostname),
        port: portOf(url),
        tls: url.protocol === 'https:'
      }
    }
  } catch {
    return null
  }
}

function downstreamTlsOf(socket: Socket): DownstreamTls | null {
  const tls = socket as TLSSocket
  if (typeof tls.getProtocol !== 'function') return null
  let version: string | null = null
  let cipher: string | null = null
  try {
    version = tls.getProtocol()
    cipher = tls.getCipher()?.name ?? null
  } catch {
    version = null
    cipher = null
  }
  return { version, cipher, alpn: tls.alpnProtocol || null }
}

function mergeTls(downstream: DownstreamTls | null, upstream: UpstreamTls | null): NetworkTlsInfo | null {
  if (!downstream && !upstream) return null
  return {
    version: downstream?.version ?? upstream?.version ?? null,
    cipher: downstream?.cipher ?? upstream?.cipher ?? null,
    alpn: downstream?.alpn ?? null,
    upstreamProtocol: upstream?.upstreamProtocol ?? null,
    upstreamReused: upstream?.upstreamReused ?? false,
    upstreamSubject: upstream?.upstreamSubject ?? null,
    verificationError: upstream?.verificationError ?? null
  }
}

function contentLengthOf(headers: NetworkHeader[]): number | null {
  const raw = headerValue(headers, 'content-length')
  if (!raw) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function responseHeadersForDownstream(headers: NetworkHeader[], flowId: string, bodyLength: number | null): NetworkHeader[] {
  const clean = stripHopByHop(headers)
  setHeader(clean, FLOW_HEADER, flowId)
  if (bodyLength !== null) {
    removeHeader(clean, 'transfer-encoding')
    setHeader(clean, 'content-length', String(bodyLength))
  }
  return clean
}

/**
 * Headers for a response that carries no body. A HEAD response may state the
 * length its GET counterpart would have; a 304 may keep the length it already
 * has; a 204 or an interim response may not state one.
 */
function headersWithoutBody(
  headers: NetworkHeader[],
  flowId: string,
  status: number,
  method: string,
  representationLength: number | null
): NetworkHeader[] {
  const clean = stripHopByHop(headers)
  setHeader(clean, FLOW_HEADER, flowId)
  removeHeader(clean, 'transfer-encoding')
  if (method === 'HEAD') {
    if (representationLength !== null) setHeader(clean, 'content-length', String(representationLength))
  } else if (status === 204 || status === 205 || (status >= 100 && status < 200)) {
    removeHeader(clean, 'content-length')
  }
  return clean
}

function sendPlain(responder: Responder, status: number, message: string, flowId?: string): void {
  if (responder.closed) return
  const body = Buffer.from(message, 'utf8')
  const headers: NetworkHeader[] = [
    { name: 'content-type', value: 'text/plain; charset=utf-8' },
    { name: 'content-length', value: String(body.length) }
  ]
  if (flowId) headers.push({ name: FLOW_HEADER, value: flowId })
  try {
    responder.writeHead(status, STATUS_CODES[status] ?? '', headers)
    responder.write(body)
    responder.end()
  } catch {
    responder.destroy()
  }
}

function readIncoming(stream: Readable, limit: number, timeoutMs: number): Promise<ReadBodyResult> {
  return new Promise((resolve, reject) => {
    if (stream.readableEnded) {
      resolve({ prefix: Buffer.alloc(0), consumed: Buffer.alloc(0), complete: true, totalSeen: 0 })
      return
    }
    const chunks: Buffer[] = []
    let kept = 0
    let overflow: Buffer | null = null
    let total = 0
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const cleanup = (): void => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.off('close', onClose)
      if (timer) clearTimeout(timer)
      timer = null
    }
    const finish = (complete: boolean): void => {
      if (settled) return
      settled = true
      cleanup()
      if (!complete) stream.pause()
      resolve({
        prefix: Buffer.concat(chunks),
        consumed: Buffer.concat(overflow ? [...chunks, overflow] : chunks),
        complete,
        totalSeen: total
      })
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      stream.pause()
      reject(error)
    }
    const onData = (chunk: Buffer): void => {
      total += chunk.length
      if (kept < limit) {
        const room = limit - kept
        if (chunk.length <= room) {
          chunks.push(chunk)
          kept += chunk.length
        } else {
          chunks.push(chunk.subarray(0, room))
          kept += room
          overflow = chunk.subarray(room)
          finish(false)
        }
      } else {
        overflow = overflow ? Buffer.concat([overflow, chunk]) : chunk
        finish(false)
      }
    }
    const onEnd = (): void => finish(true)
    const onError = (error: Error): void => fail(error)
    const onClose = (): void => {
      if (!stream.readableEnded) fail(new BodyReadError('The body stream closed before it ended.', 'closed'))
    }
    timer = setTimeout(() => fail(new BodyReadError('The body did not arrive within the allowed time.', 'timeout')), timeoutMs)
    timer.unref?.()
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
    stream.once('close', onClose)
  })
}

function pipeStream(
  stream: Readable,
  responder: Responder,
  onChunk: (chunk: Buffer) => void,
  onEnd: () => void,
  onError: (error: Error) => void
): void {
  let settled = false
  const cleanup = (): void => {
    stream.off('data', onData)
    stream.off('end', onEndStream)
    stream.off('error', onErrorStream)
    stream.off('close', onCloseStream)
  }
  const fail = (error: Error): void => {
    if (settled) return
    settled = true
    cleanup()
    try {
      responder.destroy()
    } catch {
      // The client side is already gone.
    }
    onError(error)
  }
  const finish = (): void => {
    if (settled) return
    settled = true
    cleanup()
    try {
      responder.end()
      onEnd()
    } catch (error) {
      try {
        responder.destroy()
      } catch {
        // The client side is already gone.
      }
      onError(error instanceof Error ? error : new Error(String(error)))
    }
  }
  const onData = (chunk: Buffer): void => {
    try {
      onChunk(chunk)
      if (!responder.write(chunk)) {
        stream.pause()
        responder.onceDrain(() => {
          if (!settled) stream.resume()
        })
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }
  const onEndStream = (): void => finish()
  const onErrorStream = (error: Error): void => fail(error)
  const onCloseStream = (): void => {
    if (!stream.readableEnded) fail(new Error('The upstream response ended before its body was complete.'))
  }
  stream.on('data', onData)
  stream.once('end', onEndStream)
  stream.once('error', onErrorStream)
  stream.once('close', onCloseStream)
}

function statusTextOf(status: number): string {
  return STATUS_CODES[status] ?? ''
}

function rawHead(status: number, statusText: string, headers: NetworkHeader[]): string {
  const reason = (statusText || statusTextOf(status)).replace(/[\r\n]+/g, ' ').trim()
  const lines = [`HTTP/1.1 ${status} ${reason}`]
  for (const header of headers) {
    lines.push(`${header.name.replace(/[\r\n]/g, '')}: ${header.value.replace(/[\r\n]/g, ' ')}`)
  }
  lines.push('', '')
  return lines.join('\r\n')
}

function rawHttpResponse(socket: Duplex, status: number, statusText: string, headers: NetworkHeader[], body: Buffer, flowId: string): void {
  const clean = stripHopByHop(headers)
  setHeader(clean, FLOW_HEADER, flowId)
  if (statusHasBody(status)) {
    removeHeader(clean, 'transfer-encoding')
    setHeader(clean, 'content-length', String(body.length))
  } else {
    removeHeader(clean, 'content-length')
    removeHeader(clean, 'transfer-encoding')
  }
  try {
    socket.write(rawHead(status, statusText, clean))
    if (statusHasBody(status) && body.length > 0) socket.write(body)
    socket.end()
  } catch {
    socket.destroy()
  }
}

function writeUpgradeResponse(socket: Duplex, headers: NetworkHeader[], flowId: string): void {
  const clean = stripHopByHop(headers, true)
  removeHeader(clean, 'content-length')
  removeHeader(clean, 'transfer-encoding')
  removeHeader(clean, 'sec-websocket-extensions')
  setHeader(clean, FLOW_HEADER, flowId)
  if (!headerValue(clean, 'connection')) setHeader(clean, 'connection', 'Upgrade')
  if (!headerValue(clean, 'upgrade')) setHeader(clean, 'upgrade', 'websocket')
  socket.write(rawHead(101, 'Switching Protocols', clean))
}

/** Forwards a response body to a raw socket when the length is not yet known. */
function pipeRaw(stream: Readable, socket: Duplex, onEnd: () => void, onError: (error: Error) => void): void {
  let settled = false
  const cleanup = (): void => {
    stream.off('data', onData)
    stream.off('end', onEndStream)
    stream.off('error', onErrorStream)
    stream.off('close', onCloseStream)
  }
  const fail = (error: Error): void => {
    if (settled) return
    settled = true
    cleanup()
    try {
      socket.destroy()
    } catch {
      // The client side is already gone.
    }
    onError(error)
  }
  const finish = (): void => {
    if (settled) return
    settled = true
    cleanup()
    try {
      socket.end()
      onEnd()
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }
  const onData = (chunk: Buffer): void => {
    try {
      if (!socket.write(chunk)) {
        stream.pause()
        socket.once('drain', () => {
          if (!settled) stream.resume()
        })
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  }
  const onEndStream = (): void => finish()
  const onErrorStream = (error: Error): void => fail(error)
  const onCloseStream = (): void => {
    if (!stream.readableEnded) fail(new Error('The upstream response ended before its body was complete.'))
  }
  stream.on('data', onData)
  stream.once('end', onEndStream)
  stream.once('error', onErrorStream)
  stream.once('close', onCloseStream)
}

export function isTlsFailure(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (!code) return false
  return /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO|DEPTH_ZERO|ALTNAME|HOSTNAME/.test(code)
}

export function tlsFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `Roar could not verify the server's certificate: ${message}`
}


/**
 * A user-authored rule that moves a captured request to another origin is the
 * person's own decision, so the proxy does not hold it for approval. The flow
 * still records the move — where it went, how sensitive that destination is,
 * and which credentials travelled with it — so the UI can warn about it. Null
 * when the request kept its origin.
 */
export async function ruleOriginSecurity(
  original: URL,
  moved: URL,
  originalHeaders: NetworkHeader[],
  headers: NetworkHeader[],
  server: NetworkServerInfo | null
): Promise<NetworkSendSecurity | null> {
  const baselineOrigin = original.origin
  const finalOrigin = moved.origin
  if (baselineOrigin === finalOrigin) return null
  const credentialHeaders = credentialHeaderNames(headers)
  if (moved.username !== '' || moved.password !== '') credentialHeaders.push('url-userinfo')
  let addresses: string[] = []
  if (server?.address) addresses = [server.address]
  else {
    // Nothing connected; classify what the name resolves to now.
    try {
      addresses = (await resolveDestination(moved.hostname)).map((entry) => entry.address)
    } catch {
      addresses = []
    }
  }
  return {
    originChanged: true,
    baselineOrigin,
    finalOrigin,
    // An address that could not be determined is not known to be public.
    destinationClass: addresses.length > 0 ? worstDestinationClass(addresses) : 'reserved',
    credentialPolicy: credentialHeaders.length > 0 ? 'preserve' : null,
    credentialHeaders,
    credentialSource: credentialSourceOf({ original: originalHeaders, final: headers, explicitNames: new Set(), originalUrl: original, finalUrl: moved }),
    approval: 'not-required',
    redirectChain: [finalOrigin],
    pinnedAddress: server?.address ?? null
  }
}

export class NetworkProxy {
  private readonly server: Server
  private readonly targets = new WeakMap<Socket, ProxyTarget>()
  private readonly sockets = new Set<Socket>()
  private readonly h2Sessions = new Set<Http2Session>()
  private readonly now: () => number
  private listening = false

  constructor(private readonly options: ProxyOptions) {
    this.now = options.now ?? Date.now
    this.server = createServer({ maxHeaderSize: MAX_HEADER_SIZE }, (req, res) => this.handleRequest(req, res))
    // Node types the CONNECT and upgrade sockets as Duplex; at runtime they are
    // the client Socket, which carries the address and port the flow records.
    this.server.on('connect', (req, socket, head) => {
      void this.handleConnect(req, socket as Socket, head)
    })
    this.server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket as Socket, head)
    })
    this.server.on('connection', (socket) => this.track(socket))
    this.server.on('clientError', (error, socket) => {
      this.options.log.debug('A proxy client sent an invalid HTTP message', error)
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      else socket.destroy()
    })
    this.server.on('error', (error) => {
      this.options.log.error('The network proxy reported an error', error)
      if (this.listening) {
        this.options.diagnostic({ kind: 'proxy', severity: 'error', message: 'The proxy listener failed.', detail: error.message })
      }
    })
  }

  async start(): Promise<void> {
    if (this.listening) return
    if (this.options.host !== '127.0.0.1' && this.options.host !== '::1' && this.options.host !== 'localhost') {
      throw new Error('The network proxy may only listen on loopback.')
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.server.off('listening', onListening)
        reject(new Error(`The proxy could not listen on ${this.options.host}:${this.options.port}: ${error.message}`))
      }
      const onListening = (): void => {
        this.server.off('error', onError)
        this.listening = true
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.options.port, this.options.host)
    })
    this.options.log.info(`Network proxy listening on ${this.options.host}:${this.port()}`)
  }

  async stop(): Promise<void> {
    for (const session of this.h2Sessions) {
      try {
        session.destroy()
      } catch {
        // A session already closed is fine.
      }
    }
    this.h2Sessions.clear()
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    await new Promise<void>((resolve) => {
      if (!this.listening) {
        resolve()
        return
      }
      this.server.close(() => resolve())
      this.server.closeAllConnections?.()
    })
    this.listening = false
    this.options.log.info('Network proxy stopped')
  }

  port(): number {
    const address = this.server.address()
    return typeof address === 'object' && address ? address.port : this.options.port
  }

  private track(socket: Socket): void {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
    socket.on('error', (error) => this.options.log.debug('A proxy socket failed', error))
  }

  /** A request to the proxy's own loopback port would forward to itself forever. */
  private isSelf(target: ProxyTarget): boolean {
    if (target.port !== this.port()) return false
    const host = stripBrackets(target.host).toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === stripBrackets(this.options.host).toLowerCase()
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const tunnel = this.targets.get(req.socket as Socket)
    let url: URL
    let target: ProxyTarget
    if (tunnel) {
      url = urlForTunnel(tunnel, req.url ?? '/')
      target = tunnel
    } else {
      const parsed = absoluteRequest(req.url ?? '')
      if (!parsed) {
        req.resume()
        sendPlain(h1Responder(res), 400, "Roar's proxy expects an absolute http or https address, or a CONNECT tunnel.")
        return
      }
      url = parsed.url
      target = parsed.target
    }
    if (this.isSelf(target)) {
      req.resume()
      sendPlain(h1Responder(res), 508, "Roar's proxy received a request addressed to its own listening port, which would forward to itself. The request was not sent.")
      return
    }
    const headers = fromNodeHeaders(req.headers)
    if (tunnel) {
      if (!headerValue(headers, 'host')) headers.unshift({ name: 'host', value: url.host })
    } else {
      // An absolute-form request carries its destination in the request line;
      // the Host header must agree with it before the request is forwarded.
      setHeader(headers, 'host', url.host)
    }
    void this.handleExchange({
      protocol: 'http/1.1',
      method: (req.method ?? 'GET').toUpperCase(),
      url,
      headers,
      target,
      clientAddress: req.socket.remoteAddress ?? '',
      clientPort: req.socket.remotePort ?? 0,
      downstreamTls: downstreamTlsOf(req.socket as Socket),
      body: req,
      responder: h1Responder(res)
    })
  }

  private handleH2Stream(stream: ServerHttp2Stream, raw: Record<string, string | string[] | undefined>, target: ProxyTarget, socket: TLSSocket): void {
    const method = String(raw[':method'] ?? 'GET').toUpperCase()
    if (method === 'CONNECT') {
      this.rejectH2(stream, 501, 'Roar does not support a nested CONNECT or WebSocket over HTTP/2. Use HTTP/1.1 for that tunnel.')
      return
    }
    if (this.isSelf(target)) {
      this.rejectH2(stream, 508, "Roar's proxy received a request addressed to its own listening port, which would forward to itself. The request was not sent.")
      return
    }
    const path = String(raw[':path'] ?? '/')
    const authority = typeof raw[':authority'] === 'string' ? raw[':authority'] : authorityOf(target.host, target.port)
    const url = urlForTunnel(target, path)
    const headers = fromH2Headers(raw)
    if (!headerValue(headers, 'host')) headers.unshift({ name: 'host', value: authority })
    stream.on('error', (error) => this.options.log.debug('An HTTP/2 stream failed', error))
    void this.handleExchange({
      protocol: 'http/2',
      method,
      url,
      headers,
      target,
      clientAddress: socket.remoteAddress ?? '',
      clientPort: socket.remotePort ?? 0,
      downstreamTls: downstreamTlsOf(socket),
      body: stream,
      responder: h2Responder(stream)
    })
  }

  private rejectH2(stream: ServerHttp2Stream, status: number, message: string): void {
    try {
      stream.respond({ ':status': status, 'content-type': 'text/plain; charset=utf-8' })
      stream.end(message)
    } catch {
      stream.destroy()
    }
  }

  private async handleConnect(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    this.track(socket)
    const raw = req.url ?? ''
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(raw) ?? /^([^:]+):(\d+)$/.exec(raw)
    const hostOnly = match ? null : /^\[([^\]]+)\]$/.exec(raw) ?? /^([^:]+)$/.exec(raw)
    const host = match?.[1] ?? hostOnly?.[1]
    const port = match ? Number(match[2]) : hostOnly ? 443 : NaN
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const target: ProxyTarget = { host: stripBrackets(host), port, tls: true }
    if (this.isSelf(target)) {
      socket.end('HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\n')
      return
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (!this.options.settings().captureHttps) {
      this.tunnel(socket, head, target)
      return
    }
    const first = head.length > 0 ? head : await this.peek(socket)
    if (!first) {
      socket.destroy()
      return
    }
    if (first[0] !== 0x16) {
      this.options.diagnostic({
        kind: 'capture',
        severity: 'info',
        host: target.host,
        message: `The CONNECT tunnel to ${target.host}:${target.port} did not begin with TLS, so it was passed through without inspection.`
      })
      this.tunnel(socket, head, target)
      return
    }
    if (head.length > 0) socket.unshift(head)
    let leaf
    try {
      leaf = await this.options.certificates.leafFor(target.host)
    } catch (error) {
      this.options.log.error('A certificate could not be issued for a CONNECT tunnel', error)
      socket.destroy()
      return
    }
    const tlsServer = createTlsServer(
      {
        cert: leaf.certPem,
        key: leaf.keyPem,
        ALPNProtocols: ['h2', 'http/1.1'],
        minVersion: 'TLSv1.2',
        SNICallback: (servername, callback) => {
          void this.options.certificates
            .leafFor(servername)
            .then((sniLeaf) => callback(null, createSecureContext({ cert: sniLeaf.certPem, key: sniLeaf.keyPem })))
            .catch((error: unknown) => callback(error instanceof Error ? error : new Error(String(error))))
        }
      },
      (tlsSocket) => this.onSecure(tlsSocket, target)
    )
    tlsServer.on('tlsClientError', (error) => {
      this.options.diagnostic({
        kind: 'pinning',
        severity: 'warning',
        host: target.host,
        message: `The client did not accept Roar's certificate for ${target.host}. The application may pin certificates; Roar diagnoses that and does not bypass the pin.`,
        detail: error.message
      })
      socket.destroy()
    })
    tlsServer.on('error', (error) => {
      this.options.log.debug('A TLS interception server failed', error)
      socket.destroy()
    })
    tlsServer.emit('connection', socket)
  }

  private peek(socket: Socket): Promise<Buffer | null> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (chunk: Buffer | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.off('data', onData)
        socket.off('error', onError)
        socket.off('close', onClose)
        if (chunk) {
          socket.pause()
          socket.unshift(chunk)
        }
        resolve(chunk)
      }
      const onData = (chunk: Buffer): void => finish(chunk)
      const onError = (): void => finish(null)
      const onClose = (): void => finish(null)
      const timer = setTimeout(() => finish(null), CONNECT_PEEK_TIMEOUT_MS)
      timer.unref?.()
      socket.once('data', onData)
      socket.once('error', onError)
      socket.once('close', onClose)
    })
  }

  private tunnel(socket: Socket, head: Buffer, target: ProxyTarget): void {
    const upstream = netConnect({ host: target.host, port: target.port })
    this.track(upstream)
    const cleanup = (): void => {
      socket.destroy()
      upstream.destroy()
    }
    socket.on('error', cleanup)
    upstream.on('error', cleanup)
    socket.on('close', () => upstream.destroy())
    upstream.on('close', () => socket.destroy())
    upstream.on('connect', () => {
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
  }

  private onSecure(tlsSocket: TLSSocket, target: ProxyTarget): void {
    this.track(tlsSocket)
    this.targets.set(tlsSocket, target)
    tlsSocket.setNoDelay(true)
    if (tlsSocket.alpnProtocol === 'h2') {
      let session: Http2Session
      try {
        session = performServerHandshake(tlsSocket, { settings: { enablePush: false, maxConcurrentStreams: 100 } })
      } catch (error) {
        this.options.log.debug('An HTTP/2 handshake failed', error)
        tlsSocket.destroy()
        return
      }
      this.h2Sessions.add(session)
      session.on('stream', (stream, headers) => this.handleH2Stream(stream, headers, target, tlsSocket))
      session.on('error', (error) => this.options.log.debug('An HTTP/2 session failed', error))
      session.on('close', () => this.h2Sessions.delete(session))
      return
    }
    this.server.emit('connection', tlsSocket)
  }

  private emitFlow(flow: NetworkFlowSummary): void {
    this.options.emit({ type: 'flow', flow: { ...flow, url: this.options.maskUrl(flow.url) } })
  }

  private emitRemoved(ids: string[]): void {
    if (ids.length > 0) this.options.emit({ type: 'flows-removed', ids })
  }

  /**
   * Warns that a rule sent a captured request to another origin. The rule is the
   * person's decision and is applied; the warning names the credentials that
   * went with it so the move is never silent.
   */
  private warnRuleMovedOrigin(original: URL, moved: URL, headers: NetworkHeader[], rules: string[]): void {
    const credentials = credentialHeaderNames(headers)
    if (moved.username !== '' || moved.password !== '') credentials.push('url-userinfo')
    this.options.diagnostic({
      kind: 'security',
      severity: 'warning',
      host: moved.hostname,
      message: `A rule sent a request for ${original.origin} to ${moved.origin}${credentials.length > 0 ? `, carrying ${credentials.join(', ')}` : ''}.`,
      detail: `${rules.length > 0 ? `Rules: ${rules.join(', ')}. ` : ''}The flow's Security section records the change. Edit or disable the rule if this is not what you meant.`
    })
  }

  private async handleExchange(input: ExchangeInput): Promise<void> {
    const settings = this.options.settings()
    const sessionId = this.options.sessionId()
    if (!sessionId) {
      input.body.resume()
      sendPlain(input.responder, 503, 'Network capture is not running. Start it before sending traffic through the proxy.')
      return
    }
    const { headers: initialHeaders, tabId } = stripRoarHeaders(input.headers)
    let inserted
    try {
      inserted = this.options.store.insert({
        sessionId,
        protocol: input.protocol,
        scheme: input.url.protocol === 'https:' ? 'https' : 'http',
        method: input.method,
        url: input.url.toString(),
        host: input.url.hostname,
        port: portOf(input.url),
        requestHeaders: initialHeaders,
        clientAddress: input.clientAddress,
        clientPort: input.clientPort,
        serverAddress: input.target.host,
        serverPort: input.target.port,
        tabId,
        startedAt: this.now()
      })
    } catch (error) {
      this.options.log.error('A network flow could not be recorded', error)
      input.body.resume()
      sendPlain(input.responder, 500, 'Roar could not record this exchange. The history database may be unavailable.')
      return
    }
    this.emitFlow(inserted.flow)
    this.emitRemoved(inserted.removed)
    const flowId = inserted.flow.id
    let finished = false
    let clientClosed = false
    let upstream: UpstreamResponse | null = null
    let requestCaptured: CapturedBody | null = null
    let requestHeaders: NetworkHeader[] = initialHeaders
    let responseHeaders: NetworkHeader[] = []
    let responseBody: CapturedBody | null = null
    let trace: NetworkRuleTrace[] = []
    let matched: string[] = []
    let status: number | undefined
    let statusText: string | undefined
    let mocked = false
    let rewritten = false
    let sse = false
    const messages = new MessageCollector(() => this.now(), { maxMessages: MAX_MESSAGES })
    let upstreamTls: UpstreamTls | null = null
    let upstreamServer: NetworkServerInfo | null = null
    let upstreamLocalPort: number | null = null
    let pausedAt: 'request' | 'response' | null = null
    let responseBodyTruncated = false
    let processInfo: NetworkProcessInfo | null = null
    let sseTap: SseTap | null = null
    let security: NetworkSendSecurity | null = null

    const responseAllowsBody = (): boolean => status !== undefined && statusHasBody(status) && input.method !== 'HEAD'

    const finish = async (patch: Partial<FlowFinish>): Promise<void> => {
      if (finished) return
      finished = true
      const body: FlowFinish = {
        status,
        statusText,
        requestHeaders,
        responseHeaders,
        requestBody: requestCaptured,
        responseBody,
        tls: mergeTls(input.downstreamTls, upstreamTls),
        messages: messages.finish(),
        ruleTrace: trace,
        rules: matched,
        error: null,
        mocked,
        websocket: false,
        sse,
        rewritten,
        pausedAt,
        upstreamLocalPort,
        server: upstreamServer,
        process: processInfo,
        security,
        ...patch
      }
      try {
        const result = await this.options.store.finish(flowId, body)
        if (result.flow) this.emitFlow(result.flow)
        this.emitRemoved(result.removed)
      } catch (error) {
        this.options.log.error(`The network flow ${flowId} could not be finished`, error)
      }
    }

    const fail = async (statusCode: number, message: string, error: string): Promise<void> => {
      status = statusCode
      statusText = STATUS_CODES[statusCode] ?? ''
      responseHeaders = [
        { name: 'content-type', value: 'text/plain; charset=utf-8' },
        { name: 'content-length', value: String(Buffer.byteLength(message, 'utf8')) }
      ]
      responseBody = bodyFromText(message, 'text/plain; charset=utf-8', settings.bodyLimit)
      if (!input.body.destroyed && !input.body.readableEnded) input.body.resume()
      if (!input.responder.closed) {
        sendPlain(input.responder, statusCode, message, flowId)
      }
      await finish({ error })
    }

    input.responder.onClose(() => {
      if (finished || input.responder.ended) return
      clientClosed = true
      upstream?.cancel()
      input.body.destroy()
      sseTap?.end()
      void finish({ error: 'The client closed the connection before the exchange completed.' })
    })

    if (this.options.processFor) {
      void this.options.processFor(input.clientAddress, input.clientPort).then((process) => {
        if (!process) return
        const summary = this.options.store.updateLive(flowId, { process })
        if (summary) this.emitFlow(summary)
      }).catch((error: unknown) => this.options.log.debug('A process could not be attributed to a flow', error))
    }

    let read: ReadBodyResult
    try {
      read = await readIncoming(input.body, settings.bodyLimit, REQUEST_BODY_TIMEOUT_MS)
    } catch (error) {
      const kind = error instanceof BodyReadError ? error.kind : 'error'
      if (kind === 'timeout') {
        await fail(408, 'The request body did not arrive in time.', 'The request body timed out.')
      } else if (kind === 'closed' || clientClosed) {
        input.body.destroy()
        await finish({ error: 'The client closed the connection while sending the request body.' })
      } else {
        await fail(400, 'The request body could not be read.', error instanceof Error ? error.message : String(error))
      }
      return
    }
    const requestContentType = contentTypeOf(initialHeaders)
    const requestEncoding = headerValue(initialHeaders, 'content-encoding')
    const requestCapturedSize = contentLengthOf(initialHeaders) ?? read.totalSeen
    requestCaptured = await prepareBody(read.prefix, {
      contentType: requestContentType,
      contentEncoding: requestEncoding,
      receivedBytes: requestCapturedSize,
      truncated: !read.complete,
      limit: settings.bodyLimit
    })
    const originalRequestText = requestCaptured.binary ? null : textOf(requestCaptured.data, requestCaptured.charset)
    const request: MutableRequest = {
      method: input.method,
      url: new URL(input.url),
      headers: initialHeaders.map((header) => ({ ...header })),
      bodyText: originalRequestText
    }
    requestHeaders = request.headers
    const engine = this.options.engine()
    let requestResult: RuleResult | null = null
    let breakpointMocked = false

    const runBreakpoint = async (rule: { name: string }, context: RuleContext): Promise<void> => {
      const stage = context.stage
      const response = context.response
      pausedAt = stage
      this.options.store.updateLive(flowId, { pausedAt: stage })
      let decision: BreakpointResume | null
      try {
        decision = await this.options.breakpoints.hold({
          flowId,
          stage,
          method: context.request.method,
          url: context.request.url.toString(),
          status: response?.status,
          headers: stage === 'request' ? context.request.headers : response?.headers ?? [],
          body: stage === 'request' ? context.request.bodyText : response?.bodyText ?? null,
          bodyTruncated: stage === 'request' ? !read.complete : responseBodyTruncated,
          reason: `Rule "${rule.name}" paused this ${stage}.`
        })
      } finally {
        pausedAt = null
        this.options.store.updateLive(flowId, { pausedAt: null })
      }
      if (!decision) throw new BreakpointStop('The breakpoint expired or was released before it was resumed.')
      if (decision.drop) {
        context.terminal = 'abort'
        return
      }
      if (decision.mock) {
        const headers: NetworkHeader[] = Object.entries(decision.mock.headers ?? {}).map(([name, value]) => ({ name, value }))
        if (decision.mock.mimeType && !headers.some((header) => header.name.toLowerCase() === 'content-type')) {
          headers.push({ name: 'content-type', value: decision.mock.mimeType })
        }
        const mock = {
          status: decision.mock.status,
          statusText: 'Answered by a breakpoint',
          headers,
          bodyText: decision.mock.body ?? ''
        }
        // Mutate an existing response rather than replacing it: the engine and
        // the proxy hold references to the same object, and a replacement would
        // leave the proxy reading the response the server sent.
        if (context.response) {
          context.response.status = mock.status
          context.response.statusText = mock.statusText
          context.response.headers = mock.headers
          context.response.bodyText = mock.bodyText
        } else {
          context.response = mock
        }
        breakpointMocked = true
        if (stage === 'request') context.terminal = 'mock'
        return
      }
      if (decision.url !== undefined) {
        context.request.url = new URL(decision.url)
        replaceHostHeader(context.request.headers, context.request.url)
      }
      const targetHeaders = stage === 'request' ? context.request.headers : context.response?.headers
      if (targetHeaders) {
        for (const name of decision.removeHeaders ?? []) removeHeader(targetHeaders, name)
        for (const header of decision.headers ?? []) setHeader(targetHeaders, header.name, header.value)
      }
      if (decision.body !== undefined) {
        if (stage === 'request') {
          context.request.bodyText = decision.body
          removeHeader(context.request.headers, 'content-encoding')
          removeHeader(context.request.headers, 'content-length')
        } else if (context.response) {
          context.response.bodyText = decision.body
          removeHeader(context.response.headers, 'content-encoding')
          removeHeader(context.response.headers, 'content-length')
        }
      }
    }

    const requestContext: RuleContext = {
      stage: 'request',
      protocol: input.protocol,
      request,
      onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
    }
    if (engine.hasRules('request')) {
      try {
        requestResult = await engine.request(requestContext)
        trace.push(...requestResult.trace)
        matched.push(...requestResult.matched)
      } catch (error) {
        if (error instanceof BreakpointStop) {
          input.body.destroy()
          await finish({ error: 'The breakpoint expired or was released before it was resumed.' })
          return
        }
        if (error instanceof BreakpointError) {
          await fail(503, error.message, error.message)
          return
        }
        this.options.log.error('A request rule could not be applied', error)
        await fail(500, 'Roar could not apply the network rules to this request.', error instanceof Error ? error.message : String(error))
        return
      }
    }
    if (requestResult?.terminal === 'abort') {
      input.body.destroy()
      input.responder.destroy()
      await finish({ error: 'Aborted by a network rule.' })
      return
    }
    const bodyReplaced = request.bodyText !== originalRequestText
    if (bodyReplaced) {
      rewritten = true
      requestCaptured = bodyFromText(request.bodyText ?? '', contentTypeOf(request.headers), settings.bodyLimit)
      if (!read.complete) input.body.resume()
    } else if (!read.complete) {
      // The rest of the request will be streamed; the prefix is already read.
    }

    const responseFromRules = requestContext.response
    if (responseFromRules) {
      if (!read.complete) input.body.resume()
      mocked = requestResult?.terminal === 'mock' || requestResult?.terminal === 'redirect' || requestResult?.terminal === 'block' || breakpointMocked
      const response: MutableResponse = {
        status: responseFromRules.status,
        statusText: responseFromRules.statusText,
        headers: responseFromRules.headers.map((header) => ({ ...header })),
        bodyText: responseFromRules.bodyText
      }
      const originalText = response.bodyText
      if (engine.hasRules('response')) {
        try {
          const result = await engine.response({
            stage: 'response',
            protocol: input.protocol,
            request,
            response,
            onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
          })
          trace.push(...result.trace)
          matched.push(...result.matched)
          if (result.terminal === 'abort') {
            input.body.destroy()
            input.responder.destroy()
            await finish({ error: 'Aborted by a network rule.' })
            return
          }
        } catch (error) {
          if (error instanceof BreakpointStop) {
            input.body.destroy()
            input.responder.destroy()
            await finish({ error: 'The breakpoint expired or was released before it was resumed.' })
            return
          }
          if (error instanceof BreakpointError) {
            await fail(503, error.message, error.message)
            return
          }
          this.options.log.error('A response rule could not be applied to a mock response', error)
          await fail(500, 'Roar could not apply the network rules to this response.', error instanceof Error ? error.message : String(error))
          return
        }
      }
      mocked = mocked || breakpointMocked
      rewritten = rewritten || response.bodyText !== originalText
      status = response.status
      statusText = response.statusText
      responseHeaders = response.headers
      const text = response.bodyText ?? ''
      responseBody = bodyFromText(text, contentTypeOf(response.headers), settings.bodyLimit)
      const bytes = Buffer.from(text, 'utf8')
      const allowed = responseAllowsBody()
      const downstream = allowed
        ? responseHeadersForDownstream(response.headers, flowId, bytes.length)
        : headersWithoutBody(response.headers, flowId, status!, input.method, bytes.length)
      try {
        input.responder.writeHead(status, statusText || statusTextOf(status), downstream)
        if (allowed && bytes.length > 0) input.responder.write(bytes)
        input.responder.end()
      } catch (error) {
        input.responder.destroy()
        await finish({ error: error instanceof Error ? error.message : String(error) })
        return
      }
      await finish({})
      return
    }

    const forwardedHeaders = stripRoarHeaders(request.headers).headers
    requestHeaders = forwardedHeaders
    const forwardBody = bodyReplaced
      ? Buffer.from(request.bodyText ?? '', 'utf8')
      : read.complete
        ? read.prefix
        : null
    const forwardPrefix = !bodyReplaced && !read.complete ? read.consumed : null
    const forwardStream = !bodyReplaced && !read.complete ? input.body : null
    const originalUrl = new URL(input.url)
    const ruleMovedOrigin = request.url.origin !== originalUrl.origin
    if (ruleMovedOrigin) this.warnRuleMovedOrigin(originalUrl, request.url, forwardedHeaders, matched)
    try {
      upstream = await executeUpstream(
        {
          url: request.url,
          method: request.method,
          headers: forwardedHeaders,
          body: forwardBody,
          bodyPrefix: forwardPrefix,
          stream: forwardStream,
          timeoutMs: UPSTREAM_TIMEOUT_MS
        },
        this.options.log
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (ruleMovedOrigin) security = await ruleOriginSecurity(originalUrl, request.url, initialHeaders, forwardedHeaders, null)
      if (isTlsFailure(error)) {
        this.options.diagnostic({
          kind: 'tls-upstream',
          severity: 'error',
          host: request.url.hostname,
          message: tlsFailureMessage(error),
          detail: 'Roar verifies server certificates. It does not disable verification to make an intercepted connection succeed.'
        })
        await fail(502, tlsFailureMessage(error), message)
      } else {
        const code = (error as NodeJS.ErrnoException | null)?.code
        await fail(code === 'ETIMEDOUT' ? 504 : 502, `Roar could not reach ${request.url.host}: ${message}`, message)
      }
      return
    }
    upstreamTls = upstream.tls
    upstreamServer = upstream.server
    upstreamLocalPort = upstream.upstreamLocalPort
    if (ruleMovedOrigin) security = await ruleOriginSecurity(originalUrl, request.url, initialHeaders, forwardedHeaders, upstream.server)
    status = upstream.status
    statusText = upstream.statusText
    responseHeaders = upstream.headers.map((header) => ({ ...header }))
    const response: MutableResponse = {
      status,
      statusText,
      headers: responseHeaders.map((header) => ({ ...header })),
      bodyText: null
    }
    const responseIsSse = isEventStream(upstream.headers)
    const responseHasRules = engine.hasRules('response')
    const responseContentType = contentTypeOf(upstream.headers)
    const responseEncoding = headerValue(upstream.headers, 'content-encoding')
    const responseContentLength = contentLengthOf(upstream.headers)

    const sendBuffered = async (bytes: Buffer, captured: CapturedBody | null, allowBody: boolean): Promise<void> => {
      responseBody = captured
      const downstream = allowBody
        ? responseHeadersForDownstream(response.headers, flowId, bytes.length)
        : headersWithoutBody(response.headers, flowId, status!, input.method, bytes.length)
      try {
        input.responder.writeHead(status!, statusText || statusTextOf(status!), downstream)
        if (allowBody && bytes.length > 0) input.responder.write(bytes)
        input.responder.end()
      } catch (error) {
        input.responder.destroy()
        await finish({ error: error instanceof Error ? error.message : String(error) })
      }
    }

    const runResponseRules = async (bodyText: string | null): Promise<RuleResult | null> => {
      if (!responseHasRules) return null
      response.bodyText = bodyText
      const originalText = bodyText
      try {
        const result = await engine.response({
          stage: 'response',
          protocol: input.protocol,
          request,
          response,
          onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
        })
        trace.push(...result.trace)
        matched.push(...result.matched)
        if (result.terminal === 'abort') {
          input.responder.destroy()
          upstream?.cancel()
          await finish({ error: 'Aborted by a network rule.' })
          return result
        }
        if (response.bodyText !== originalText) {
          rewritten = true
        }
        return result
      } catch (error) {
        if (error instanceof BreakpointStop) {
          input.responder.destroy()
          upstream?.cancel()
          await finish({ error: 'The breakpoint expired or was released before it was resumed.' })
          return null
        }
        if (error instanceof BreakpointError) {
          upstream?.cancel()
          await fail(503, error.message, error.message)
          return null
        }
        this.options.log.error('A response rule could not be applied', error)
        upstream?.cancel()
        await fail(500, 'Roar could not apply the network rules to this response.', error instanceof Error ? error.message : String(error))
        return null
      }
    }

    if (responseHasRules && !responseIsSse) {
      let readResponse: ReadBodyResult
      try {
        readResponse = await readIncoming(upstream.stream, settings.bodyLimit, RESPONSE_BODY_TIMEOUT_MS)
      } catch (error) {
        upstream.cancel()
        await fail(502, 'The response body could not be read.', error instanceof Error ? error.message : String(error))
        return
      }
      const captured = await prepareBody(readResponse.prefix, {
        contentType: responseContentType,
        contentEncoding: responseEncoding,
        receivedBytes: responseContentLength ?? readResponse.totalSeen,
        truncated: !readResponse.complete,
        limit: settings.bodyLimit
      })
      const bodyText = captured.binary ? null : textOf(captured.data, captured.charset)
      responseBodyTruncated = !readResponse.complete
      const result = await runResponseRules(bodyText)
      if (finished) return
      if (result?.terminal === 'abort') return
      // A response rule or breakpoint may have replaced the status, headers or
      // body. Everything below — the body decision, the client response and the
      // recorded flow — must use the response as it will be sent.
      status = response.status
      statusText = response.statusText
      responseHeaders = response.headers
      const replaced = response.bodyText !== bodyText
      if (replaced) {
        upstream.stream.destroy()
        const bytes = Buffer.from(response.bodyText ?? '', 'utf8')
        const capturedReplacement = bodyFromText(response.bodyText ?? '', contentTypeOf(response.headers), settings.bodyLimit)
        mocked = mocked || breakpointMocked
        await sendBuffered(bytes, capturedReplacement, responseAllowsBody())
        await finish({})
        return
      }
      responseBody = captured
      mocked = mocked || breakpointMocked
      const bytes = readResponse.prefix
      const allowBody = responseAllowsBody()
      const downstream = allowBody
        ? responseHeadersForDownstream(response.headers, flowId, readResponse.complete ? bytes.length : null)
        : headersWithoutBody(response.headers, flowId, status!, input.method, responseContentLength)
      try {
        input.responder.writeHead(status!, statusText || statusTextOf(status!), downstream)
      } catch (error) {
        upstream.cancel()
        await finish({ error: error instanceof Error ? error.message : String(error) })
        return
      }
      if (!allowBody) {
        upstream.stream.destroy()
        input.responder.end()
        await finish({})
        return
      }
      if (readResponse.complete) {
        if (bytes.length > 0) input.responder.write(bytes)
        input.responder.end()
        await finish({})
        return
      }
      if (readResponse.consumed.length > 0) input.responder.write(readResponse.consumed)
      let streamed = readResponse.consumed.length
      pipeStream(
        upstream.stream,
        input.responder,
        (chunk) => {
          streamed += chunk.length
        },
        () => {
          void (async () => {
            try {
              responseBody = await prepareBody(readResponse.prefix, {
                contentType: responseContentType,
                contentEncoding: responseEncoding,
                receivedBytes: responseContentLength ?? streamed,
                truncated: true,
                limit: settings.bodyLimit
              })
            } catch (bodyError) {
              this.options.log.debug('The response body could not be captured', bodyError)
            }
            await finish({})
          })()
        },
        (error) => {
          void finish({ error: error.message })
        }
      )
      return
    }

    if (responseHasRules && responseIsSse) {
      const result = await runResponseRules(null)
      if (finished) return
      if (result?.terminal === 'abort') return
      status = response.status
      statusText = response.statusText
      responseHeaders = response.headers
      if (response.bodyText !== null) {
        upstream.stream.destroy()
        sse = true
        const bytes = Buffer.from(response.bodyText, 'utf8')
        const captured = bodyFromText(response.bodyText, contentTypeOf(response.headers), settings.bodyLimit)
        mocked = mocked || breakpointMocked
        await sendBuffered(bytes, captured, responseAllowsBody())
        await finish({})
        return
      }
      mocked = mocked || breakpointMocked
    }

    if (!responseAllowsBody()) {
      upstream.stream.destroy()
      const downstream = headersWithoutBody(response.headers, flowId, status!, input.method, responseContentLength)
      try {
        input.responder.writeHead(status!, statusText || statusTextOf(status!), downstream)
        input.responder.end()
      } catch (error) {
        await finish({ error: error instanceof Error ? error.message : String(error) })
        return
      }
      responseBody = emptyBody(responseContentType)
      await finish({})
      return
    }

    const capture = new StreamCapture(settings.bodyLimit)
    sseTap = responseIsSse
      ? new SseTap({
          onEvent: (event) => {
            messages.push({ direction: 'down', kind: 'event', text: event.text, bytes: event.bytes, truncated: event.truncated })
          }
        })
      : null
    if (responseIsSse) sse = true
    const downstream = responseHeadersForDownstream(response.headers, flowId, responseContentLength)
    try {
      input.responder.writeHead(status!, statusText || statusTextOf(status!), downstream)
    } catch (error) {
      upstream.cancel()
      await finish({ error: error instanceof Error ? error.message : String(error) })
      return
    }
    const finalize = async (error: string | null): Promise<void> => {
      sseTap?.end()
      try {
        responseBody = await prepareBody(capture.prefix(), {
          contentType: responseContentType,
          contentEncoding: responseEncoding,
          receivedBytes: responseContentLength ?? capture.total,
          truncated: capture.truncated || error !== null,
          limit: settings.bodyLimit
        })
      } catch (bodyError) {
        this.options.log.debug('The response body could not be captured', bodyError)
      }
      await finish(error === null ? {} : { error })
    }
    pipeStream(
      upstream.stream,
      input.responder,
      (chunk) => {
        capture.push(chunk)
        sseTap?.push(chunk)
      },
      () => {
        void finalize(null)
      },
      (error) => {
        void finalize(error.message)
      }
    )
  }

  private async handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    this.track(socket)
    const tunnel = this.targets.get(socket)
    let url: URL
    let target: ProxyTarget
    if (tunnel) {
      url = urlForTunnel(tunnel, req.url ?? '/')
      target = tunnel
    } else {
      const parsed = absoluteRequest(req.url ?? '')
      if (!parsed) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
      url = parsed.url
      target = parsed.target
    }
    const headers = fromNodeHeaders(req.headers)
    if (tunnel) {
      if (!headerValue(headers, 'host')) headers.unshift({ name: 'host', value: url.host })
    } else {
      setHeader(headers, 'host', url.host)
    }
    await this.handleWebSocket(req.method ?? 'GET', url, target, headers, socket, head)
  }

  private async handleWebSocket(
    method: string,
    url: URL,
    target: ProxyTarget,
    headers: NetworkHeader[],
    socket: Socket,
    head: Buffer
  ): Promise<void> {
    const settings = this.options.settings()
    const sessionId = this.options.sessionId()
    if (!sessionId) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const { headers: initialHeaders, tabId } = stripRoarHeaders(headers)
    let inserted
    try {
      inserted = this.options.store.insert({
        sessionId,
        protocol: 'http/1.1',
        scheme: url.protocol === 'https:' ? 'https' : 'http',
        method: method.toUpperCase(),
        url: url.toString(),
        host: url.hostname,
        port: portOf(url),
        requestHeaders: initialHeaders,
        clientAddress: socket.remoteAddress ?? '',
        clientPort: socket.remotePort ?? 0,
        serverAddress: target.host,
        serverPort: target.port,
        tabId,
        startedAt: this.now()
      })
    } catch (error) {
      this.options.log.error('A WebSocket flow could not be recorded', error)
      socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    this.emitFlow(inserted.flow)
    this.emitRemoved(inserted.removed)
    const flowId = inserted.flow.id
    let finished = false
    let requestHeaders: NetworkHeader[] = initialHeaders
    let responseHeaders: NetworkHeader[] = []
    let responseBody: CapturedBody | null = null
    let trace: NetworkRuleTrace[] = []
    let matched: string[] = []
    const messages = new MessageCollector(() => this.now(), { maxMessages: MAX_MESSAGES })
    let upstream: UpstreamUpgrade | null = null
    let upstreamTls: UpstreamTls | null = null
    let upstreamServer: NetworkServerInfo | null = null
    let upstreamLocalPort: number | null = null
    let mocked = false
    let websocket = true
    let rewritten = false
    let processInfo: NetworkProcessInfo | null = null
    let status = 101
    let statusText = 'Switching Protocols'
    let flushTimer: NodeJS.Timeout | null = null
    let security: NetworkSendSecurity | null = null

    const finish = async (error: string | null): Promise<void> => {
      if (finished) return
      finished = true
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = null
      try {
        const result = await this.options.store.finish(flowId, {
          status,
          statusText,
          requestHeaders,
          responseHeaders,
          requestBody: null,
          responseBody,
          tls: mergeTls(downstreamTlsOf(socket), upstreamTls),
          messages: messages.finish(),
          ruleTrace: trace,
          rules: matched,
          error,
          mocked,
          websocket,
          sse: false,
          rewritten,
          pausedAt: null,
          upstreamLocalPort,
          server: upstreamServer,
          process: processInfo,
          security
        })
        if (result.flow) this.emitFlow(result.flow)
        this.emitRemoved(result.removed)
      } catch (finishError) {
        this.options.log.error(`The WebSocket flow ${flowId} could not be finished`, finishError)
      }
    }

    /** Records the 503 a rejected breakpoint sends instead of the handshake. */
    const rejectHandshake = (message: string): void => {
      status = 503
      statusText = 'Service Unavailable'
      responseHeaders = [{ name: 'content-type', value: 'text/plain; charset=utf-8' }]
      responseBody = bodyFromText(message, 'text/plain; charset=utf-8', settings.bodyLimit)
      websocket = false
    }

    if (this.options.processFor) {
      void this.options.processFor(socket.remoteAddress ?? '', socket.remotePort ?? 0).then((process) => {
        if (!process) return
        processInfo = process
        const summary = this.options.store.updateLive(flowId, { process })
        if (summary) this.emitFlow(summary)
      }).catch((error: unknown) => this.options.log.debug('A process could not be attributed to a WebSocket flow', error))
    }

    const request: MutableRequest = {
      method: method.toUpperCase(),
      url: new URL(url),
      headers: initialHeaders.map((header) => ({ ...header })),
      bodyText: null
    }
    requestHeaders = request.headers
    const engine = this.options.engine()
    let breakpointMocked = false

    const runBreakpoint = async (rule: { name: string }, context: RuleContext): Promise<void> => {
      const stage = context.stage
      const response = context.response
      let decision: BreakpointResume | null
      try {
        decision = await this.options.breakpoints.hold({
          flowId,
          stage,
          method: context.request.method,
          url: context.request.url.toString(),
          status: response?.status,
          headers: stage === 'request' ? context.request.headers : response?.headers ?? [],
          body: stage === 'request' ? context.request.bodyText : response?.bodyText ?? null,
          bodyTruncated: false,
          reason: `Rule "${rule.name}" paused this WebSocket handshake ${stage}.`
        })
      } finally {
        this.options.store.updateLive(flowId, { pausedAt: null })
      }
      if (!decision) throw new BreakpointStop('The breakpoint expired or was released before it was resumed.')
      if (decision.drop) {
        context.terminal = 'abort'
        return
      }
      if (decision.mock) {
        const mockHeaders: NetworkHeader[] = Object.entries(decision.mock.headers ?? {}).map(([name, value]) => ({ name, value }))
        if (decision.mock.mimeType && !mockHeaders.some((header) => header.name.toLowerCase() === 'content-type')) {
          mockHeaders.push({ name: 'content-type', value: decision.mock.mimeType })
        }
        const mock = { status: decision.mock.status, statusText: 'Answered by a breakpoint', headers: mockHeaders, bodyText: decision.mock.body ?? '' }
        if (context.response) {
          context.response.status = mock.status
          context.response.statusText = mock.statusText
          context.response.headers = mock.headers
          context.response.bodyText = mock.bodyText
        } else {
          context.response = mock
        }
        breakpointMocked = true
        if (stage === 'request') context.terminal = 'mock'
        return
      }
      if (decision.url !== undefined) {
        context.request.url = new URL(decision.url)
        replaceHostHeader(context.request.headers, context.request.url)
      }
      const targetHeaders = stage === 'request' ? context.request.headers : context.response?.headers
      if (targetHeaders) {
        for (const name of decision.removeHeaders ?? []) removeHeader(targetHeaders, name)
        for (const header of decision.headers ?? []) setHeader(targetHeaders, header.name, header.value)
      }
      if (decision.body !== undefined && stage === 'response' && context.response) {
        context.response.bodyText = decision.body
        removeHeader(context.response.headers, 'content-encoding')
        removeHeader(context.response.headers, 'content-length')
      }
    }

    const requestContext: RuleContext = {
      stage: 'request',
      protocol: 'http/1.1',
      request,
      onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
    }
    if (engine.hasRules('request')) {
      try {
        const result = await engine.request(requestContext)
        trace.push(...result.trace)
        matched.push(...result.matched)
        if (result.terminal === 'abort') {
          socket.destroy()
          await finish('Aborted by a network rule.')
          return
        }
      } catch (error) {
        if (error instanceof BreakpointStop) {
          socket.destroy()
          await finish('The breakpoint expired or was released before it was resumed.')
          return
        }
        if (error instanceof BreakpointError) {
          rawHttpResponse(socket, 503, 'Service Unavailable', [{ name: 'content-type', value: 'text/plain; charset=utf-8' }], Buffer.from(error.message), flowId)
          rejectHandshake(error.message)
          await finish(error.message)
          return
        }
        socket.destroy()
        await finish(error instanceof Error ? error.message : String(error))
        return
      }
    }

    if (requestContext.response) {
      mocked = true
      const response: MutableResponse = {
        status: requestContext.response.status,
        statusText: requestContext.response.statusText,
        headers: requestContext.response.headers.map((header) => ({ ...header })),
        bodyText: requestContext.response.bodyText
      }
      const original = response.bodyText
      if (engine.hasRules('response')) {
        try {
          const result = await engine.response({
            stage: 'response',
            protocol: 'http/1.1',
            request,
            response,
            onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
          })
          trace.push(...result.trace)
          matched.push(...result.matched)
          if (result.terminal === 'abort') {
            socket.destroy()
            await finish('Aborted by a network rule.')
            return
          }
        } catch (error) {
          if (error instanceof BreakpointStop) {
            socket.destroy()
            await finish('The breakpoint expired or was released before it was resumed.')
            return
          }
          if (error instanceof BreakpointError) {
            rawHttpResponse(socket, 503, 'Service Unavailable', [{ name: 'content-type', value: 'text/plain; charset=utf-8' }], Buffer.from(error.message), flowId)
            rejectHandshake(error.message)
            await finish(error.message)
            return
          }
          socket.destroy()
          await finish(error instanceof Error ? error.message : String(error))
          return
        }
      }
      mocked = mocked || breakpointMocked
      websocket = false
      status = response.status
      statusText = response.statusText
      responseHeaders = response.headers
      rewritten = response.bodyText !== original
      const bytes = Buffer.from(response.bodyText ?? '', 'utf8')
      responseBody = bodyFromText(response.bodyText ?? '', contentTypeOf(response.headers), settings.bodyLimit)
      rawHttpResponse(socket, status, statusText, responseHeaders, bytes, flowId)
      await finish(null)
      return
    }

    const forwardedHeaders = stripRoarHeaders(request.headers).headers
    requestHeaders = forwardedHeaders
    const ruleMovedOrigin = request.url.origin !== url.origin
    if (ruleMovedOrigin) this.warnRuleMovedOrigin(url, request.url, forwardedHeaders, matched)
    let result
    try {
      result = await executeUpgrade(
        {
          url: request.url,
          method: request.method,
          headers: forwardedHeaders,
          keepUpgrade: true,
          timeoutMs: UPSTREAM_TIMEOUT_MS
        },
        this.options.log
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (ruleMovedOrigin) security = await ruleOriginSecurity(url, request.url, initialHeaders, forwardedHeaders, null)
      rawHttpResponse(socket, 502, 'Bad Gateway', [{ name: 'content-type', value: 'text/plain; charset=utf-8' }], Buffer.from(`Roar could not reach ${request.url.host}: ${message}`), flowId)
      status = 502
      statusText = 'Bad Gateway'
      await finish(message)
      return
    }

    if (result.kind === 'response') {
      upstream = null
      const upstreamResponse = result.response
      upstreamTls = upstreamResponse.tls
      upstreamServer = upstreamResponse.server
      upstreamLocalPort = upstreamResponse.upstreamLocalPort
      if (ruleMovedOrigin) security = await ruleOriginSecurity(url, request.url, initialHeaders, forwardedHeaders, upstreamResponse.server)
      let read
      try {
        read = await readIncoming(upstreamResponse.stream, settings.bodyLimit, RESPONSE_BODY_TIMEOUT_MS)
      } catch (error) {
        upstreamResponse.cancel()
        rawHttpResponse(socket, 502, 'Bad Gateway', [{ name: 'content-type', value: 'text/plain; charset=utf-8' }], Buffer.from('The response body could not be read.'), flowId)
        await finish(error instanceof Error ? error.message : String(error))
        return
      }
      const response: MutableResponse = {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: upstreamResponse.headers.map((header) => ({ ...header })),
        bodyText: null
      }
      const captured = await prepareBody(read.prefix, {
        contentType: contentTypeOf(upstreamResponse.headers),
        contentEncoding: headerValue(upstreamResponse.headers, 'content-encoding'),
        receivedBytes: contentLengthOf(upstreamResponse.headers) ?? read.totalSeen,
        truncated: !read.complete,
        limit: settings.bodyLimit
      })
      response.bodyText = captured.binary ? null : textOf(captured.data, captured.charset)
      const original = response.bodyText
      if (engine.hasRules('response')) {
        try {
          const rules = await engine.response({
            stage: 'response',
            protocol: 'http/1.1',
            request,
            response,
            onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
          })
          trace.push(...rules.trace)
          matched.push(...rules.matched)
          if (rules.terminal === 'abort') {
            upstreamResponse.cancel()
            socket.destroy()
            await finish('Aborted by a network rule.')
            return
          }
        } catch (error) {
          upstreamResponse.cancel()
          if (error instanceof BreakpointError) {
            rawHttpResponse(socket, 503, 'Service Unavailable', [{ name: 'content-type', value: 'text/plain; charset=utf-8' }], Buffer.from(error.message), flowId)
            rejectHandshake(error.message)
            await finish(error.message)
            return
          }
          socket.destroy()
          await finish(error instanceof Error ? error.message : String(error))
          return
        }
      }
      mocked = mocked || breakpointMocked
      websocket = false
      status = response.status
      statusText = response.statusText
      responseHeaders = response.headers
      const replaced = response.bodyText !== original
      const allowBody = statusHasBody(status) && method.toUpperCase() !== 'HEAD'
      const responseContentLength = contentLengthOf(upstreamResponse.headers)
      if (!allowBody) {
        upstreamResponse.stream.destroy()
        responseBody = emptyBody(contentTypeOf(response.headers))
        rawHttpResponse(socket, status, statusText, responseHeaders, Buffer.alloc(0), flowId)
        await finish(null)
        return
      }
      if (replaced) {
        upstreamResponse.stream.destroy()
        const text = response.bodyText ?? ''
        responseBody = bodyFromText(text, contentTypeOf(response.headers), settings.bodyLimit)
        rewritten = true
        rawHttpResponse(socket, status, statusText, responseHeaders, Buffer.from(text, 'utf8'), flowId)
        await finish(null)
        return
      }
      responseBody = captured
      if (read.complete) {
        rawHttpResponse(socket, status, statusText, responseHeaders, read.prefix, flowId)
        await finish(null)
        return
      }
      const downstream = responseHeadersForDownstream(responseHeaders, flowId, responseContentLength)
      if (responseContentLength === null) setHeader(downstream, 'connection', 'close')
      try {
        socket.write(rawHead(status, statusText, downstream))
      } catch (error) {
        upstreamResponse.cancel()
        await finish(error instanceof Error ? error.message : String(error))
        return
      }
      if (read.consumed.length > 0) socket.write(read.consumed)
      pipeRaw(upstreamResponse.stream, socket, () => { void finish(null) }, (error) => { void finish(error.message) })
      return
    }

    upstream = result
    upstreamTls = result.tls
    upstreamServer = result.server
    upstreamLocalPort = result.upstreamLocalPort
    if (ruleMovedOrigin) security = await ruleOriginSecurity(url, request.url, initialHeaders, forwardedHeaders, result.server)
    status = result.status
    statusText = result.statusText
    const response: MutableResponse = {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers.map((header) => ({ ...header })),
      bodyText: null
    }
    if (engine.hasRules('response')) {
      try {
        const rules = await engine.response({
          stage: 'response',
          protocol: 'http/1.1',
          request,
          response,
          onBreakpoint: (rule, _trace, context) => runBreakpoint(rule, context)
        })
        trace.push(...rules.trace)
        matched.push(...rules.matched)
        if (rules.terminal === 'abort') {
          result.cancel()
          socket.destroy()
          await finish('Aborted by a network rule.')
          return
        }
      } catch (error) {
        if (error instanceof BreakpointStop) {
          result.cancel()
          socket.destroy()
          await finish('The breakpoint expired or was released before it was resumed.')
          return
        }
        if (error instanceof BreakpointError) {
          result.cancel()
          rawHttpResponse(socket, 503, 'Service Unavailable', [{ name: 'content-type', value: 'text/plain; charset=utf-8' }], Buffer.from(error.message), flowId)
          rejectHandshake(error.message)
          await finish(error.message)
          return
        }
        result.cancel()
        socket.destroy()
        await finish(error instanceof Error ? error.message : String(error))
        return
      }
    }
    mocked = mocked || breakpointMocked
    responseHeaders = response.headers
    if (response.status === 101 && response.bodyText !== null) {
      result.cancel()
      websocket = false
      status = 500
      statusText = 'Internal Server Error'
      const message = 'A response rule added a body to a WebSocket handshake, which cannot carry one.'
      responseHeaders = [{ name: 'content-type', value: 'text/plain; charset=utf-8' }]
      responseBody = bodyFromText(message, 'text/plain; charset=utf-8', settings.bodyLimit)
      rawHttpResponse(socket, status, statusText, responseHeaders, Buffer.from(message, 'utf8'), flowId)
      await finish(message)
      return
    }
    if (response.status !== 101) {
      result.cancel()
      websocket = false
      status = response.status
      statusText = response.statusText
      const text = response.bodyText ?? ''
      responseBody = bodyFromText(text, contentTypeOf(response.headers), settings.bodyLimit)
      rewritten = response.bodyText !== null
      rawHttpResponse(socket, status, statusText, responseHeaders, Buffer.from(text, 'utf8'), flowId)
      await finish(null)
      return
    }

    const tap = new FrameTap({
      onMessage: (message: TappedMessage) => {
        messages.push({
          direction: message.direction,
          kind: message.kind,
          text: message.text,
          bytes: message.bytes,
          truncated: message.truncated
        })
        scheduleFlush()
      },
      onError: (message) => this.options.log.debug(`WebSocket capture: ${message}`)
    })
    const scheduleFlush = (): void => {
      if (flushTimer) return
      flushTimer = setTimeout(() => {
        flushTimer = null
        const summary = this.options.store.updateLive(flowId, { messages: messages.snapshot() })
        if (summary) this.emitFlow(summary)
      }, 250)
      flushTimer.unref?.()
    }
    messages.push({ direction: 'down', kind: 'open', text: 'WebSocket open', bytes: 0, truncated: false })
    try {
      writeUpgradeResponse(socket, response.headers, flowId)
    } catch (error) {
      result.cancel()
      socket.destroy()
      await finish(error instanceof Error ? error.message : String(error))
      return
    }
    const upstreamSocket = result.socket
    if (result.head.length > 0) {
      socket.write(result.head)
      tap.push('down', result.head)
    }
    if (head.length > 0) {
      upstreamSocket.write(head)
      tap.push('up', head)
    }
    socket.on('data', (chunk: Buffer) => tap.push('up', chunk))
    upstreamSocket.on('data', (chunk: Buffer) => tap.push('down', chunk))
    socket.on('error', (error) => {
      upstreamSocket.destroy()
      void finish(error.message)
    })
    upstreamSocket.on('error', (error) => {
      socket.destroy()
      void finish(error.message)
    })
    socket.on('close', () => {
      upstreamSocket.destroy()
      void finish(null)
    })
    upstreamSocket.on('close', () => {
      socket.destroy()
      void finish(null)
    })
    socket.pipe(upstreamSocket)
    upstreamSocket.pipe(socket)
  }
}
