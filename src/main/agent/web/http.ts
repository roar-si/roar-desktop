import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ToolError } from '../files'

/** Largest body read into memory for conversion; bigger downloads go to disk with save_to. */
export const MAX_BODY_BYTES = 50 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 30_000
/** Sent to the APIs of search sources, several of which ask for an identifying agent string. */
export const API_USER_AGENT = 'Roar/1.0 (desktop research agent)'
/** Chromium and most HTTP clients stop after this many hops; matching it keeps both transports consistent. */
export const MAX_REDIRECTS = 20

export interface HttpRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

/** One hop of a redirect chain, as observed while following it. */
export interface HttpRedirect {
  /** The URL that answered with the redirect. */
  from: string
  /** The location it pointed at, resolved against `from`. */
  to: string
  status: number
  /** The method used for the request that was redirected. */
  method: string
}

export interface HttpResponse {
  /** The URL after redirects. */
  url: string
  status: number
  statusText: string
  headers: Headers
  contentType: string
  body: Buffer
  /** True when the body was cut at MAX_BODY_BYTES. */
  truncated: boolean
  /** Every redirect followed to reach the final response. */
  redirects: HttpRedirect[]
}

export interface DownloadResult {
  url: string
  status: number
  contentType: string
  bytes: number
  redirects: HttpRedirect[]
}

/**
 * The HTTP transport used by the web tools. The app uses Electron's network
 * stack (`net.request`), which shares Chromium's proxy, certificate and cookie
 * handling and exposes every redirect hop. Unit tests and headless callers can
 * use the fetch-based client instead.
 */
export interface HttpClient {
  request(input: HttpRequest, signal: AbortSignal): Promise<HttpResponse>
  download(input: HttpRequest, path: string, signal: AbortSignal): Promise<DownloadResult>
}

export function parseUrl(raw: string): URL {
  let text = raw.trim()
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new ToolError(`"${raw}" is not a valid URL.`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError(`Only http and https URLs can be fetched, not ${url.protocol}`)
  return url
}

/** Combines the caller's signal with a timeout, so either ends the request. */
export function deadline(signal: AbortSignal, timeoutMs: number): { signal: AbortSignal; timedOut: () => boolean } {
  const timeout = AbortSignal.timeout(timeoutMs)
  return { signal: AbortSignal.any([signal, timeout]), timedOut: () => timeout.aborted && !signal.aborted }
}

export function describeFailure(error: unknown, url: string, timedOut: boolean, timeoutMs: number): ToolError {
  if (timedOut) return new ToolError(`The request to ${url} timed out after ${Math.round(timeoutMs / 1000)} s.`)
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
  const message = error instanceof Error ? error.message : String(error)
  const detail = error instanceof Error && error.cause instanceof Error && error.cause.message ? error.cause.message : message
  // Chromium's error codes are precise but bare; name the common ones in plain language.
  const hints: Array<[RegExp, string]> = [
    [/ERR_NAME_NOT_RESOLVED/, 'the domain name could not be resolved'],
    [/ERR_NAME_RESOLUTION_FAILED/, 'the domain name could not be resolved'],
    [/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/, 'the network connection is unavailable'],
    [/ERR_CONNECTION_REFUSED/, 'the server refused the connection'],
    [/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT/, 'the server did not respond in time'],
    [/ERR_CERT_DATE_INVALID/, 'the server certificate has expired or is not yet valid'],
    [/ERR_CERT_AUTHORITY_INVALID|ERR_CERT_COMMON_NAME_INVALID|ERR_CERT_REVOKED/, 'the server certificate is not trusted'],
    [/ERR_SSL_PROTOCOL_ERROR/, 'the TLS handshake failed'],
    [/ERR_TOO_MANY_REDIRECTS/, 'there were too many redirects'],
    [/ERR_INVALID_URL/, 'the URL is invalid'],
    [/ERR_EMPTY_RESPONSE/, 'the server closed the connection without answering'],
    [/ERR_HTTP2_PROTOCOL_ERROR/, 'the server sent an invalid HTTP/2 response']
  ]
  const hint = hints.find(([pattern]) => pattern.test(detail))?.[1]
  return new ToolError(`The request to ${url} failed: ${hint ? `${hint} (${detail})` : `${message}${cause}`}`)
}

export function isAbort(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ''
  return name === 'AbortError' || name === 'TimeoutError' || (error instanceof DOMException && error.name === 'AbortError')
}

/** The headers that must not be replayed after a redirect that changes the request method. */
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']

/** Credentials are not sent to a different origin after a redirect (the browser rule). */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** 303 always becomes GET; 301/302 turn a POST into GET, as browsers do. 307/308 keep method and body. */
function redirectMethod(status: number, method: string): string {
  if (status === 303) return 'GET'
  if ((status === 301 || status === 302) && method === 'POST') return 'GET'
  return method
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Follows redirects by hand so every hop is recorded and the final URL is
 * known. (Electron's `net.fetch` reports an empty `response.url` after
 * redirects, which silently loses the destination of the request.)
 */
export function createFetchClient(fetchImpl: typeof fetch): HttpClient {
  async function send(
    input: HttpRequest,
    signal: AbortSignal
  ): Promise<{ response: Response; url: string; redirects: HttpRedirect[]; combined: AbortSignal; timedOut: () => boolean; timeoutMs: number }> {
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const { signal: combined, timedOut } = deadline(signal, timeoutMs)
    let url = parseUrl(input.url).toString()
    let method = (input.method ?? 'GET').toUpperCase()
    let body: string | undefined = input.body
    let headers = { ...(input.headers ?? {}) }
    if (body !== undefined && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'text/plain;charset=UTF-8'
    }
    const redirects: HttpRedirect[] = []
    try {
      for (let hop = 0; ; hop++) {
        const response = await fetchImpl(url, {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: combined
        })
        if (!REDIRECT_STATUSES.has(response.status)) return { response, url, redirects, combined, timedOut, timeoutMs }
        const location = response.headers.get('location')
        if (!location) return { response, url, redirects, combined, timedOut, timeoutMs }
        await response.body?.cancel().catch(() => undefined)
        if (hop >= MAX_REDIRECTS) throw new ToolError(`The request to ${parseUrl(input.url).toString()} was redirected more than ${MAX_REDIRECTS} times.`)
        const next = new URL(location, url).toString()
        redirects.push({ from: url, to: next, status: response.status, method })
        const nextMethod = redirectMethod(response.status, method)
        if (nextMethod !== method) {
          method = nextMethod
          body = undefined
          headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !BODY_HEADERS.includes(name.toLowerCase())))
        }
        if (!sameOrigin(url, next)) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(([name]) => !['authorization', 'cookie', 'proxy-authorization'].includes(name.toLowerCase()))
          )
        }
        url = next
      }
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof ToolError) throw error
      throw describeFailure(error, parseUrl(input.url).toString(), timedOut() || isAbort(error), timeoutMs)
    }
  }

  return {
    async request(input, signal) {
      const { response, url, redirects, combined, timedOut, timeoutMs } = await send(input, signal)
      const reader = response.body?.getReader()
      const chunks: Buffer[] = []
      let size = 0
      let truncated = false
      try {
        for (;;) {
          const { done, value } = reader ? await reader.read() : { done: true, value: undefined }
          if (done) break
          if (!value) continue
          const chunk = Buffer.from(value)
          if (size + chunk.length > MAX_BODY_BYTES) {
            chunks.push(chunk.subarray(0, MAX_BODY_BYTES - size))
            size = MAX_BODY_BYTES
            truncated = true
            await reader?.cancel().catch(() => undefined)
            break
          }
          chunks.push(chunk)
          size += chunk.length
        }
      } catch (error) {
        if (signal.aborted) throw error
        if (combined.aborted) throw describeFailure(error, url, timedOut(), timeoutMs)
        throw error instanceof ToolError ? error : describeFailure(error, url, false, timeoutMs)
      }
      return {
        url,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        contentType: (response.headers.get('content-type') ?? '').toLowerCase(),
        body: Buffer.concat(chunks, size),
        truncated,
        redirects
      }
    },

    async download(input, path, signal) {
      const { response, url, redirects, combined, timedOut, timeoutMs } = await send({ ...input, timeoutMs: input.timeoutMs ?? 10 * 60_000 }, signal)
      await mkdir(dirname(path), { recursive: true })
      const partial = `${path}.part`
      try {
        let bytes = 0
        const out = createWriteStream(partial)
        const finished = new Promise<void>((resolve, reject) => {
          out.once('finish', resolve)
          out.once('error', reject)
        })
        try {
          const reader = response.body?.getReader()
          for (;;) {
            const { done, value } = reader ? await reader.read() : { done: true, value: undefined }
            if (done) break
            if (!value) continue
            bytes += value.byteLength
            if (!out.write(value)) await new Promise<void>((resolve) => out.once('drain', resolve))
          }
        } finally {
          out.end()
          await finished
        }
        await rename(partial, path)
        return { url, status: response.status, contentType: (response.headers.get('content-type') ?? '').toLowerCase(), bytes, redirects }
      } catch (error) {
        await rm(partial, { force: true }).catch(() => undefined)
        if (signal.aborted) throw error
        if (combined.aborted) throw describeFailure(error, url, timedOut(), timeoutMs)
        throw error instanceof ToolError ? error : describeFailure(error, url, false, timeoutMs)
      }
    }
  }
}

/** Fetches JSON from an API, failing with the server's own message on an error status. */
export async function requestJson<T = unknown>(client: HttpClient, input: HttpRequest, signal: AbortSignal): Promise<T> {
  const response = await client.request({ ...input, headers: { accept: 'application/json', 'user-agent': API_USER_AGENT, ...input.headers } }, signal)
  const text = response.body.toString('utf8')
  if (response.status >= 400) throw new ToolError(`${new URL(response.url).host} answered ${response.status} ${response.statusText}: ${text.trim().slice(0, 400)}`)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ToolError(`${new URL(response.url).host} returned something other than JSON: ${text.trim().slice(0, 200)}`)
  }
}

/** Fetches text (XML feeds and the like) from an API. */
export async function requestText(client: HttpClient, input: HttpRequest, signal: AbortSignal): Promise<string> {
  const response = await client.request({ ...input, headers: { 'user-agent': API_USER_AGENT, ...input.headers } }, signal)
  const text = response.body.toString('utf8')
  if (response.status >= 400) throw new ToolError(`${new URL(response.url).host} answered ${response.status} ${response.statusText}: ${text.trim().slice(0, 400)}`)
  return text
}

/** A small time-limited cache, so paging through or re-reading a page needs no new request. */
export class TtlCache<Value> {
  private readonly entries = new Map<string, { value: Value; expires: number }>()

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number
  ) {}

  get(key: string): Value | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expires < Date.now()) {
      this.entries.delete(key)
      return undefined
    }
    // Re-inserting keeps the map in least-recently-used order.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: Value): void {
    this.entries.delete(key)
    this.entries.set(key, { value, expires: Date.now() + this.ttlMs })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}
