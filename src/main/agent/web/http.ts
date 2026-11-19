import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ToolError } from '../files'

/** Largest body read into memory for conversion; bigger downloads go to disk with save_to. */
export const MAX_BODY_BYTES = 50 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 30_000
/** Sent to the APIs of search sources, several of which ask for an identifying agent string. */
export const API_USER_AGENT = 'Roar/1.0 (desktop research agent)'

export interface HttpRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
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
function deadline(signal: AbortSignal, timeoutMs: number): { signal: AbortSignal; timedOut: () => boolean } {
  const timeout = AbortSignal.timeout(timeoutMs)
  return { signal: AbortSignal.any([signal, timeout]), timedOut: () => timeout.aborted && !signal.aborted }
}

function describeFailure(error: unknown, url: string, timedOut: boolean, timeoutMs: number): ToolError {
  if (timedOut) return new ToolError(`The request to ${url} timed out after ${Math.round(timeoutMs / 1000)} s.`)
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
  const message = error instanceof Error ? error.message : String(error)
  return new ToolError(`The request to ${url} failed: ${message}${cause}`)
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

/** Makes one HTTP request and reads the body into memory (up to MAX_BODY_BYTES). */
export async function request(fetchImpl: typeof fetch, input: HttpRequest, signal: AbortSignal): Promise<HttpResponse> {
  const url = parseUrl(input.url).toString()
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const { signal: combined, timedOut } = deadline(signal, timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: input.method ?? 'GET',
      headers: input.headers,
      body: input.body,
      redirect: 'follow',
      signal: combined
    })
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    if (response.body) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        if (size + chunk.length > MAX_BODY_BYTES) {
          chunks.push(chunk.subarray(0, MAX_BODY_BYTES - size))
          size = MAX_BODY_BYTES
          truncated = true
          await reader.cancel().catch(() => undefined)
          break
        }
        chunks.push(chunk)
        size += chunk.length
      }
    }
    return {
      url: response.url || url,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      contentType: (response.headers.get('content-type') ?? '').toLowerCase(),
      body: Buffer.concat(chunks, size),
      truncated
    }
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof ToolError) throw error
    throw describeFailure(error, url, timedOut() || isAbort(error), timeoutMs)
  }
}

/** Fetches JSON from an API, failing with the server's own message on an error status. */
export async function requestJson<T = unknown>(fetchImpl: typeof fetch, input: HttpRequest, signal: AbortSignal): Promise<T> {
  const response = await request(fetchImpl, { ...input, headers: { accept: 'application/json', 'user-agent': API_USER_AGENT, ...input.headers } }, signal)
  const text = response.body.toString('utf8')
  if (response.status >= 400) throw new ToolError(`${new URL(response.url).host} answered ${response.status} ${response.statusText}: ${text.trim().slice(0, 400)}`)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ToolError(`${new URL(response.url).host} returned something other than JSON: ${text.trim().slice(0, 200)}`)
  }
}

/** Fetches text (XML feeds and the like) from an API. */
export async function requestText(fetchImpl: typeof fetch, input: HttpRequest, signal: AbortSignal): Promise<string> {
  const response = await request(fetchImpl, { ...input, headers: { 'user-agent': API_USER_AGENT, ...input.headers } }, signal)
  const text = response.body.toString('utf8')
  if (response.status >= 400) throw new ToolError(`${new URL(response.url).host} answered ${response.status} ${response.statusText}: ${text.trim().slice(0, 400)}`)
  return text
}

export interface DownloadResult {
  url: string
  status: number
  contentType: string
  bytes: number
}

/** Streams a response body straight to a file, with no size limit. */
export async function download(fetchImpl: typeof fetch, input: HttpRequest, path: string, signal: AbortSignal): Promise<DownloadResult> {
  const url = parseUrl(input.url).toString()
  const timeoutMs = input.timeoutMs ?? 10 * 60_000
  const { signal: combined, timedOut } = deadline(signal, timeoutMs)
  await mkdir(dirname(path), { recursive: true })
  const partial = `${path}.part`
  try {
    const response = await fetchImpl(url, { method: input.method ?? 'GET', headers: input.headers, body: input.body, redirect: 'follow', signal: combined })
    let bytes = 0
    const out = createWriteStream(partial)
    const finished = new Promise<void>((resolve, reject) => {
      out.once('finish', resolve)
      out.once('error', reject)
    })
    try {
      if (response.body) {
        const reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.byteLength
          if (!out.write(value)) await new Promise<void>((resolve) => out.once('drain', resolve))
        }
      }
    } finally {
      out.end()
      await finished
    }
    await rename(partial, path)
    return { url: response.url || url, status: response.status, contentType: (response.headers.get('content-type') ?? '').toLowerCase(), bytes }
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined)
    if (signal.aborted) throw error
    if (error instanceof ToolError) throw error
    throw describeFailure(error, url, timedOut() || isAbort(error), timeoutMs)
  }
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
