import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction, type Socket } from 'node:net'
import type { Duplex, Readable } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import type { NetworkHeader, NetworkServerInfo } from '@shared/network'
import type { Logger } from '../logger'
import { fromNodeHeaders, headerValue, hostHeaderFor, removeHeader, setHeader, stripHopByHop, toNodeHeaders } from './headers'

/**
 * The upstream side of the proxy. Requests are sent with HTTP/1.1, the protocol
 * every server speaks; a downstream HTTP/2 request is translated rather than
 * risking a second negotiation whose failure would be hard to undo after a
 * request has been sent. Connections are reused per origin, and the metadata
 * the flow needs â€” the TLS version, the server certificate, the local port a
 * packet capture can match â€” is read from the socket that actually carried it.
 */

const MAX_HEADER_SIZE = 64 * 1024
const DEFAULT_TIMEOUT_MS = 60_000

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly code: string | null = null,
    cause?: unknown
  ) {
    super(message, cause === undefined ? undefined : { cause })
  }
}

export interface UpstreamTls {
  version: string | null
  cipher: string | null
  /** Requests to servers are always HTTP/1.1; HTTP/2 is negotiated only with the client. */
  upstreamProtocol: 'http/1.1'
  upstreamReused: boolean
  upstreamSubject: string | null
  verificationError: string | null
}

export interface UpstreamRequestOptions {
  url: URL
  method: string
  headers: NetworkHeader[]
  /** A complete body, including an empty body read to its end. */
  body?: Buffer | null
  /** A prefix already read from a body that continues on `stream`. */
  bodyPrefix?: Buffer | null
  /** The paused client request stream, forwarded after the prefix. */
  stream?: Readable | null
  /** Keep Connection and Upgrade for a WebSocket handshake. */
  keepUpgrade?: boolean
  timeoutMs?: number
  /**
   * Addresses the policy already validated. The connection resolves to these
   * and nothing else, so a second DNS answer cannot move it.
   */
  pinnedAddresses?: string[]
}

export interface UpstreamResponse {
  status: number
  statusText: string
  headers: NetworkHeader[]
  stream: IncomingMessage
  tls: UpstreamTls
  upstreamLocalPort: number | null
  server: NetworkServerInfo | null
  /** Stops the upstream request and its response. */
  cancel(): void
}

export interface UpstreamUpgrade {
  kind: 'upgrade'
  status: number
  statusText: string
  headers: NetworkHeader[]
  socket: Duplex
  head: Buffer
  tls: UpstreamTls
  upstreamLocalPort: number | null
  server: NetworkServerInfo | null
  cancel(): void
}

export interface UpstreamNormalResponse {
  kind: 'response'
  response: UpstreamResponse
}

export type UpstreamUpgradeResult = UpstreamUpgrade | UpstreamNormalResponse

function stripBrackets(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1')
}

function isIp(host: string): boolean {
  return isIP(stripBrackets(host)) !== 0
}

/**
 * A resolver that answers only with the addresses the policy validated, so the
 * connection cannot land on an address nobody classified. Node consults `all`
 * when `autoSelectFamily` tries each address, which keeps Happy Eyeballs
 * working inside the pinned set.
 */
function pinnedLookup(addresses: string[]): LookupFunction {
  const resolved = addresses
    .map((address) => stripBrackets(address))
    .map((address) => ({ address, family: isIP(address) }))
    .filter((entry) => entry.family === 4 || entry.family === 6)
  return (_hostname, options, callback) => {
    const reply = callback as unknown as (
      error: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number
    ) => void
    const family = options?.family
    const wanted = family === 4 || family === 6 ? resolved.filter((entry) => entry.family === family) : resolved
    if (wanted.length === 0) {
      const error = new Error(`No pinned address of family ${String(family)} is available.`) as NodeJS.ErrnoException
      error.code = 'ENOTFOUND'
      reply(error, [])
      return
    }
    if (options?.all) {
      reply(null, wanted)
      return
    }
    reply(null, wanted[0]!.address, wanted[0]!.family)
  }
}

function portOf(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

function pathOf(url: URL): string {
  return `${url.pathname || '/'}${url.search}`
}

function authOf(url: URL): string | undefined {
  if (!url.username && !url.password) return undefined
  try {
    return `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
  } catch {
    return `${url.username}:${url.password}`
  }
}

function tlsInfoOf(socket: Socket, reused: boolean): UpstreamTls {
  const tls = socket as TLSSocket
  if (typeof tls.getProtocol !== 'function') {
    return {
      version: null,
      cipher: null,
      upstreamProtocol: 'http/1.1',
      upstreamReused: reused,
      upstreamSubject: null,
      verificationError: null
    }
  }
  let subject: string | null = null
  let verificationError: string | null = null
  try {
    const certificate = tls.getPeerCertificate()
    const name = certificate?.subject?.CN
    subject = typeof name === 'string' ? name : null
  } catch {
    subject = null
  }
  if (tls.authorized === false) {
    const reason = tls.authorizationError
    verificationError = reason instanceof Error ? reason.message : reason ? String(reason) : 'The server certificate was not trusted.'
  }
  let cipher: string | null = null
  try {
    cipher = tls.getCipher()?.name ?? null
  } catch {
    cipher = null
  }
  let version: string | null = null
  try {
    version = tls.getProtocol()
  } catch {
    version = null
  }
  return {
    version,
    cipher,
    upstreamProtocol: 'http/1.1',
    upstreamReused: reused,
    upstreamSubject: subject,
    verificationError
  }
}

function serverOf(socket: Socket): NetworkServerInfo | null {
  const address = socket.remoteAddress
  const port = socket.remotePort
  return address && port ? { address, port } : null
}

function localPortOf(socket: Socket): number | null {
  return socket.localPort ?? null
}

function requestOptions(options: UpstreamRequestOptions): {
  headers: NetworkHeader[]
  body: Buffer | null
  stream: Readable | null
} {
  const headers = stripHopByHop(options.headers, options.keepUpgrade === true)
  removeHeader(headers, 'expect')
  if (options.keepUpgrade) {
    // Compression would make WebSocket frames opaque to the message tap; the
    // handshake is forwarded without it, which every client accepts.
    removeHeader(headers, 'sec-websocket-extensions')
  }
  const body = options.body ?? null
  const stream = options.stream ?? null
  if (stream) {
    // The framing headers describe the whole body, of which only a prefix was
    // read. Content-Length, when present, stays; without it Node chunks.
    if (options.bodyPrefix && options.bodyPrefix.length > 0) {
      removeHeader(headers, 'content-length')
      removeHeader(headers, 'transfer-encoding')
    }
  } else if (body !== null) {
    removeHeader(headers, 'transfer-encoding')
    setHeader(headers, 'content-length', String(body.length))
  } else if (!options.keepUpgrade) {
    removeHeader(headers, 'transfer-encoding')
    removeHeader(headers, 'content-length')
  }
  if (!headerValue(headers, 'host')) setHeader(headers, 'host', hostHeaderFor(options.url))
  return { headers, body, stream }
}

function baseOptions(options: UpstreamRequestOptions): {
  protocol: string
  hostname: string
  port: number
  method: string
  path: string
  headers: Record<string, string | string[]>
  agent: HttpAgent | HttpsAgent
  maxHeaderSize: number
  servername?: string
  auth?: string
  lookup?: LookupFunction
} {
  const hostname = stripBrackets(options.url.hostname)
  const https = options.url.protocol === 'https:'
  const agents = ensureAgents()
  const { headers } = requestOptions(options)
  const pinned = options.pinnedAddresses?.length ? options.pinnedAddresses : null
  return {
    protocol: options.url.protocol,
    hostname,
    port: portOf(options.url),
    method: options.method.toUpperCase() || 'GET',
    path: pathOf(options.url),
    headers: toNodeHeaders(headers),
    agent: https ? agents.https : agents.http,
    maxHeaderSize: MAX_HEADER_SIZE,
    ...(https && !isIp(hostname) ? { servername: hostname } : {}),
    ...(authOf(options.url) ? { auth: authOf(options.url) } : {}),
    ...(pinned ? { lookup: pinnedLookup(pinned) } : {})
  }
}

let httpAgent: HttpAgent | null = null
let httpsAgent: HttpsAgent | null = null

function ensureAgents(): { http: HttpAgent; https: HttpsAgent } {
  if (!httpAgent || !httpsAgent) {
    httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 30_000 })
    httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 30_000, rejectUnauthorized: true })
  }
  return { http: httpAgent, https: httpsAgent }
}

export function closeUpstreamAgents(): void {
  httpAgent?.destroy()
  httpsAgent?.destroy()
  httpAgent = null
  httpsAgent = null
}

function makeRequest(options: UpstreamRequestOptions, upgrade: boolean): ClientRequest {
  const base = baseOptions(options)
  const headers = upgrade ? { ...base.headers, connection: 'Upgrade', upgrade: 'websocket' } : base.headers
  const request = upgrade
    ? (base.protocol === 'https:' ? httpsRequest : httpRequest)({ ...base, agent: false, headers })
    : (base.protocol === 'https:' ? httpsRequest : httpRequest)({ ...base, headers })
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  request.setTimeout(timeoutMs, () => {
    request.destroy(new UpstreamError(`The server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`, 'ETIMEDOUT'))
  })
  return request
}

function sendBody(request: ClientRequest, options: UpstreamRequestOptions): void {
  const stream = options.stream ?? null
  if (stream) {
    if (options.bodyPrefix && options.bodyPrefix.length > 0) request.write(options.bodyPrefix)
    stream.on('error', (error) => request.destroy(error))
    stream.pipe(request)
    return
  }
  request.end(options.body ?? undefined)
}

function responseFrom(res: IncomingMessage, request: ClientRequest): UpstreamResponse {
  request.setTimeout(0)
  const socket = res.socket as Socket
  return {
    status: res.statusCode ?? 0,
    statusText: res.statusMessage ?? '',
    headers: fromNodeHeaders(res.headers),
    stream: res,
    tls: tlsInfoOf(socket, request.reusedSocket === true),
    upstreamLocalPort: localPortOf(socket),
    server: serverOf(socket),
    cancel() {
      res.destroy()
      request.destroy()
    }
  }
}

export function executeUpstream(options: UpstreamRequestOptions, log: Logger): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    let request: ClientRequest
    try {
      request = makeRequest(options, false)
    } catch (error) {
      reject(new UpstreamError(error instanceof Error ? error.message : String(error), 'EREQUEST', error))
      return
    }
    let settled = false
    request.on('response', (res) => {
      if (settled) return
      settled = true
      resolve(responseFrom(res, request))
    })
    request.on('error', (error) => {
      if (settled) {
        log.debug('An upstream request failed after its response began', error)
        return
      }
      settled = true
      const code = (error as NodeJS.ErrnoException).code ?? null
      reject(new UpstreamError(error.message || 'The upstream request failed.', code, error))
    })
    sendBody(request, options)
  })
}

export function executeUpgrade(options: UpstreamRequestOptions, log: Logger): Promise<UpstreamUpgradeResult> {
  return new Promise((resolve, reject) => {
    let request: ClientRequest
    try {
      request = makeRequest(options, true)
    } catch (error) {
      reject(new UpstreamError(error instanceof Error ? error.message : String(error), 'EREQUEST', error))
      return
    }
    let settled = false
    request.on('upgrade', (res, socket, head) => {
      if (settled) return
      settled = true
      request.setTimeout(0)
      const plain = socket as Socket
      resolve({
        kind: 'upgrade',
        status: res.statusCode ?? 101,
        statusText: res.statusMessage ?? 'Switching Protocols',
        headers: fromNodeHeaders(res.headers),
        socket,
        head,
        tls: tlsInfoOf(plain, request.reusedSocket === true),
        upstreamLocalPort: localPortOf(plain),
        server: serverOf(plain),
        cancel() {
          socket.destroy()
          request.destroy()
        }
      })
    })
    request.on('response', (res) => {
      if (settled) return
      settled = true
      resolve({ kind: 'response', response: responseFrom(res, request) })
    })
    request.on('error', (error) => {
      if (settled) {
        log.debug('An upstream upgrade failed after it began', error)
        return
      }
      settled = true
      const code = (error as NodeJS.ErrnoException).code ?? null
      reject(new UpstreamError(error.message || 'The upstream request failed.', code, error))
    })
    // A WebSocket handshake has no body.
    request.end()
  })
}
