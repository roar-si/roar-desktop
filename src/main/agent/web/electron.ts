import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { net, session as electronSession } from 'electron'
import type { ClientRequest, IncomingMessage } from 'electron'
import type { Logger } from '../../logger'
import { ToolError } from '../files'
import {
  DEFAULT_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_REDIRECTS,
  deadline,
  describeFailure,
  isAbort,
  parseUrl,
  type DownloadResult,
  type HttpClient,
  type HttpRedirect,
  type HttpRequest,
  type HttpResponse
} from './http'

/** Electron's types omit the Readable methods its IncomingMessage implements at runtime. */
type ResponseStream = IncomingMessage & { pause?: () => void; resume?: () => void; destroy?: () => void }

interface OpenResponse {
  response: ResponseStream
  /** The underlying request, kept so a body read can stop the transfer early. */
  request: ClientRequest
  /** URL after every redirect that was followed before the response arrived. */
  url: string
  redirects: HttpRedirect[]
  status: number
  statusText: string
  headers: Headers
  contentType: string
  /** Combined caller/timeout signal; aborting it destroys the response stream. */
  signal: AbortSignal
  timedOut: () => boolean
  timeoutMs: number
  /** Detaches the abort listener once the body has been consumed. */
  cleanup: () => void
}

/**
 * The app's real network transport: Electron's Chromium network stack, so
 * system proxies, the OS certificate store, cookies and HTTP/2 behave exactly
 * as they do in a browser. Unlike `net.fetch`, `net.request` reports each
 * redirect through its `redirect` event, which gives the final URL and the
 * whole chain.
 */
export class ElectronHttpClient implements HttpClient {
  private readonly webSession: Electron.Session

  constructor(
    private readonly log: Logger,
    partition = 'roar-web'
  ) {
    // A separate in-memory session: cookies and caches from research never mix
    // with the app's own session, and nothing is written to disk.
    this.webSession = electronSession.fromPartition(partition)
  }

  private build(input: HttpRequest, url: string): ClientRequest {
    const method = (input.method ?? 'GET').toUpperCase()
    const request = net.request({
      method,
      url,
      session: this.webSession,
      redirect: 'follow',
      useSessionCookies: true
    })
    request.setHeader('User-Agent', 'Roar/1.0 (desktop research agent)')
    const hasBody = input.body !== undefined && method !== 'GET' && method !== 'HEAD'
    let contentTypeSet = false
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      // Chromium owns these; setting them is rejected or breaks framing.
      if (/^(host|connection|content-length|transfer-encoding|upgrade|proxy-connection)$/i.test(name)) continue
      if (name.toLowerCase() === 'content-type') contentTypeSet = true
      try {
        request.setHeader(name, value)
      } catch (error) {
        this.log.debug(`Ignored header ${name} on ${url}`, error)
      }
    }
    if (hasBody && !contentTypeSet) request.setHeader('Content-Type', 'text/plain;charset=UTF-8')
    return request
  }

  /**
   * Starts a request and resolves as soon as response headers arrive. The
   * caller consumes the body stream (which keeps backpressure) and must call
   * `cleanup` when done.
   */
  private open(input: HttpRequest, signal: AbortSignal, timeoutMs: number): Promise<OpenResponse> {
    const started = parseUrl(input.url).toString()
    const { signal: combined, timedOut } = deadline(signal, timeoutMs)
    const redirects: HttpRedirect[] = []
    let currentUrl = started
    let settled = false

    return new Promise((resolve, reject) => {
      let request: ClientRequest
      try {
        request = this.build(input, started)
      } catch (error) {
        reject(describeFailure(error, started, false, timeoutMs))
        return
      }

      const onAbort = (): void => {
        try {
          request.abort()
        } catch {
          // Already finished.
        }
        if (settled) return
        settled = true
        combined.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(new DOMException('Aborted', 'AbortError'))
        else reject(describeFailure(new Error(`The server did not answer within ${Math.round(timeoutMs / 1000)} s`), currentUrl, true, timeoutMs))
      }
      combined.addEventListener('abort', onAbort, { once: true })

      request.on('redirect', (status, method, redirectUrl) => {
        if (settled) return
        let next = redirectUrl
        try {
          next = new URL(redirectUrl, currentUrl).toString()
        } catch {
          // Keeps Chromium's own value.
        }
        redirects.push({ from: currentUrl, to: next, status, method })
        if (redirects.length > MAX_REDIRECTS) {
          try {
            request.abort()
          } catch {
            // Already finished.
          }
          settled = true
          combined.removeEventListener('abort', onAbort)
          reject(new ToolError(`The request to ${started} was redirected more than ${MAX_REDIRECTS} times.`))
          return
        }
        currentUrl = next
      })

      request.on('response', (raw: IncomingMessage) => {
        const response = raw as ResponseStream
        if (settled) {
          response.destroy?.()
          return
        }
        settled = true
        const headers = new Headers()
        for (const [name, values] of Object.entries(response.headers)) {
          for (const value of Array.isArray(values) ? values : [values]) {
            try {
              headers.append(name, String(value))
            } catch {
              // Invalid header characters are dropped rather than failing the request.
            }
          }
        }
        resolve({
          response,
          request,
          url: currentUrl,
          redirects,
          status: response.statusCode,
          statusText: response.statusMessage ?? '',
          headers,
          contentType: (headers.get('content-type') ?? '').toLowerCase(),
          signal: combined,
          timedOut,
          timeoutMs,
          cleanup: () => combined.removeEventListener('abort', onAbort)
        })
      })

      request.on('error', (error: Error) => {
        if (settled) return
        settled = true
        combined.removeEventListener('abort', onAbort)
        if (signal.aborted) reject(error)
        else reject(describeFailure(error, currentUrl, timedOut(), timeoutMs))
      })

      try {
        if (input.body !== undefined && (input.method ?? 'GET').toUpperCase() !== 'GET' && (input.method ?? 'GET').toUpperCase() !== 'HEAD') {
          request.write(input.body)
        }
        request.end()
      } catch (error) {
        if (!settled) {
          settled = true
          combined.removeEventListener('abort', onAbort)
          reject(describeFailure(error, currentUrl, false, timeoutMs))
        }
      }
    })
  }

  async request(input: HttpRequest, signal: AbortSignal): Promise<HttpResponse> {
    const open = await this.open(input, signal, input.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const chunks: Buffer[] = []
    let size = 0
    let truncated = false
    try {
      await new Promise<void>((resolve, reject) => {
        let done = false
        const settle = (error?: Error): void => {
          if (done) return
          done = true
          open.response.removeAllListeners('data')
          open.response.removeAllListeners('end')
          open.response.removeAllListeners('error')
          open.response.removeAllListeners('aborted')
          if (error) reject(error)
          else resolve()
        }
        open.response.on('data', (value: Buffer) => {
          const chunk = Buffer.from(value)
          if (size + chunk.length > MAX_BODY_BYTES) {
            chunks.push(chunk.subarray(0, MAX_BODY_BYTES - size))
            size = MAX_BODY_BYTES
            truncated = true
            try {
              open.request.abort()
            } catch {
              // The stream may already have finished.
            }
            settle()
            return
          }
          chunks.push(chunk)
          size += chunk.length
        })
        open.response.on('end', () => settle())
        open.response.on('aborted', () => settle(new Error('The server closed the connection before the response was complete')))
        open.response.on('error', (error: Error) => settle(error))
      })
    } catch (error) {
      if (!truncated) {
        if (signal.aborted) throw error
        throw describeFailure(error, open.url, open.signal.aborted && open.timedOut(), open.timeoutMs)
      }
    } finally {
      open.cleanup()
    }
    return {
      url: open.url,
      status: open.status,
      statusText: open.statusText,
      headers: open.headers,
      contentType: open.contentType,
      body: Buffer.concat(chunks, size),
      truncated,
      redirects: open.redirects
    }
  }

  async download(input: HttpRequest, path: string, signal: AbortSignal): Promise<DownloadResult> {
    await mkdir(dirname(path), { recursive: true })
    const partial = `${path}.part`
    const timeoutMs = input.timeoutMs ?? 10 * 60_000
    const open = await this.open({ ...input, timeoutMs }, signal, timeoutMs)
    const out = createWriteStream(partial)
    let bytes = 0
    try {
      await new Promise<void>((resolve, reject) => {
        let done = false
        const settle = (error?: Error): void => {
          if (done) return
          done = true
          open.response.removeAllListeners('data')
          open.response.removeAllListeners('end')
          open.response.removeAllListeners('error')
          open.response.removeAllListeners('aborted')
          if (error) reject(error)
          else resolve()
        }
        // A disk-full or permission error emits on the write stream while the
        // response is still flowing; without this listener it would be an
        // unhandled 'error' and take down the main process.
        out.on('error', (error: Error) => {
          try {
            open.request.abort()
          } catch {
            // The request may already have finished.
          }
          settle(error)
        })
        open.response.on('data', (value: Buffer) => {
          const chunk = Buffer.from(value)
          bytes += chunk.length
          if (!out.write(chunk)) {
            open.response.pause?.()
            out.once('drain', () => open.response.resume?.())
          }
        })
        open.response.on('end', () => settle())
        open.response.on('aborted', () => settle(new Error('The server closed the connection before the transfer was complete')))
        open.response.on('error', (error: Error) => settle(error))
      })
      out.end()
      await once(out, 'finish')
      await rename(partial, path)
      return { url: open.url, status: open.status, contentType: open.contentType, bytes, redirects: open.redirects }
    } catch (error) {
      out.destroy()
      await rm(partial, { force: true }).catch(() => undefined)
      if (signal.aborted) throw error
      if (error instanceof ToolError || open.signal.aborted) throw describeFailure(error, open.url, open.timedOut(), open.timeoutMs)
      if (isAbort(error)) throw error
      throw describeFailure(error, open.url, false, open.timeoutMs)
    } finally {
      open.cleanup()
    }
  }
}
