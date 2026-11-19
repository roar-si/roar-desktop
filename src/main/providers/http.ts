import { ProviderError, isAbortError, type AdapterContext } from './types'

export type Json = Record<string, unknown>

export function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function tokenCount(value: unknown): number | undefined {
  const number = asNumber(value)
  return number === undefined || number < 0 ? undefined : Math.round(number)
}

/**
 * Appends `path` to the base URL's path, keeping any query string the base
 * carries (Azure-style `?api-version=…` bases depend on that).
 */
export function endpoint(baseUrl: string, path: string, query?: Record<string, string>): string {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new ProviderError(`The provider's base URL is not valid: ${baseUrl}`)
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
  return url.toString()
}

function clip(text: string, max = 600): string {
  const clean = text.trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** Pulls the human-readable message out of the error shapes providers use. */
export function extractErrorMessage(body: unknown): string | undefined {
  if (typeof body === 'string') return body.trim() === '' ? undefined : clip(body)
  if (Array.isArray(body)) return extractErrorMessage(body[0])
  const record = asRecord(body)
  if (!record) return undefined
  const error = record.error
  if (typeof error === 'string') return clip(error)
  const nested = asRecord(error)
  if (nested) {
    const message = asString(nested.message)
    if (message) return clip(message)
  }
  const message = asString(record.message) ?? asString(record.detail) ?? asString(record.msg)
  return message ? clip(message) : undefined
}

const STATUS_HINTS: Record<number, string> = {
  401: 'Authentication failed — check the API key.',
  403: 'Access denied — the key may lack permission for this model.',
  404: 'Not found — check the base URL and model name.',
  413: 'The request is too large for this provider.',
  429: 'Rate limit or quota reached.'
}

export async function errorFromResponse(response: Response): Promise<ProviderError> {
  let text = ''
  try {
    text = await response.text()
  } catch {
    // The body is optional context; the status alone is still reported.
  }
  let detail: string | undefined
  try {
    detail = extractErrorMessage(JSON.parse(text))
  } catch {
    detail = text.trim().startsWith('<') ? undefined : extractErrorMessage(text)
  }
  const hint = STATUS_HINTS[response.status] ?? (response.status >= 500 ? 'The provider had a server error.' : undefined)
  const parts = [hint, detail].filter((part): part is string => part !== undefined)
  return new ProviderError(
    parts.length > 0 ? parts.join(' ') : `Request failed with HTTP ${response.status}.`,
    response.status
  )
}

export function networkError(error: unknown, url: string): ProviderError {
  let host = url
  try {
    host = new URL(url).host
  } catch {
    // Keep the raw value.
  }
  const reason = error instanceof Error ? error.message : String(error)
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : ''
  return new ProviderError(`Could not reach ${host}: ${reason}${cause}. Check the base URL and your connection.`)
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529])

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function retryDelay(response: Response | null, attempt: number): number {
  const header = response?.headers.get('retry-after')
  const seconds = header ? Number(header) : NaN
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 15_000)
  return Math.min(700 * 2 ** attempt, 8000) + Math.floor(Math.random() * 250)
}

/**
 * Sends a request and returns only successful responses. Transient failures
 * (network errors, 408/429/5xx) are retried with backoff before any of the
 * response has been consumed, so a retry can never duplicate streamed output.
 */
export async function request(
  context: AdapterContext,
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
  maxRetries = 2
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await context.fetch(url, { ...init, signal: context.signal })
    } catch (error) {
      if (isAbortError(error) || context.signal.aborted) throw error
      if (attempt >= maxRetries) throw networkError(error, url)
      await wait(retryDelay(null, attempt), context.signal)
      continue
    }
    if (response.ok) return response
    if (RETRYABLE.has(response.status) && attempt < maxRetries) {
      const delay = retryDelay(response, attempt)
      await response.body?.cancel().catch(() => undefined)
      await wait(delay, context.signal)
      continue
    }
    throw await errorFromResponse(response)
  }
}

export async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text()
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new ProviderError('The provider returned a response that is not valid JSON. Check the base URL.')
  }
}
