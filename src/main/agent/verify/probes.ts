import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { CheckResult, Diagnostic } from '@shared/schemas'
import { privateDir } from '../output'
import { checkId, saveLog } from './runner'

/**
 * Runtime checks of a running application: an HTTP request that must answer
 * with the expected status and content, or a page loaded in a real (hidden)
 * browser window that must render without errors. A probe can keep retrying
 * while a server it depends on is still starting.
 */

export interface ProbeSpec {
  name: string
  url: string
  /** Expected status; any status below 400 when absent. */
  status?: number
  /** Text the response body (or the page's text) must contain. */
  contains?: string
  /** Keep retrying until the probe passes or this much time has passed. */
  waitMs: number
  /** Load the page in a browser window instead of making a plain request. */
  browser: boolean
  /** A CSS selector that must appear on the page (browser only). */
  selector?: string
  /** Console errors do not fail the page (browser only). */
  allowConsoleErrors: boolean
}

export interface PageObservation {
  finalUrl: string
  /** HTTP status of the page itself, when it came over HTTP. */
  status?: number
  title: string
  /** The page's visible text. */
  text: string
  consoleErrors: string[]
  failedRequests: Array<{ url: string; status?: number; error?: string }>
  /** Why the page did not load at all. */
  loadError?: string
  selectorFound?: boolean
  screenshotPath?: string
}

/** Loads a page in an isolated, hidden browser window and reports what happened. */
export interface PageInspector {
  inspect(options: { url: string; selector?: string; timeoutMs: number; screenshotPath?: string; signal: AbortSignal }): Promise<PageObservation>
}

export interface ProbeDeps {
  fetch: typeof fetch
  pages?: PageInspector
  outputDir?: string
  signal: AbortSignal
}

const REQUEST_TIMEOUT_MS = 15_000
const RETRY_DELAY_MS = 500
const MAX_BODY_CHARS = 1_000_000

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: { code?: string; message?: string } }).cause
    if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ''}`
    return error.message
  }
  return String(error)
}

function statusMatches(actual: number | undefined, expected: number | undefined): boolean {
  if (actual === undefined) return expected === undefined
  return expected === undefined ? actual < 400 : actual === expected
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

interface HttpObservation {
  status?: number
  error?: string
  body: string
  elapsedMs: number
  contentType?: string
}

async function httpOnce(url: string, deps: ProbeDeps): Promise<HttpObservation> {
  const started = Date.now()
  try {
    const response = await deps.fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.any([deps.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      headers: { accept: 'text/html,application/json;q=0.9,*/*;q=0.8' }
    })
    const body = (await response.text()).slice(0, MAX_BODY_CHARS)
    return { status: response.status, body, elapsedMs: Date.now() - started, contentType: response.headers.get('content-type') ?? undefined }
  } catch (error) {
    return { error: errorText(error), body: '', elapsedMs: Date.now() - started }
  }
}

function base(spec: ProbeSpec, root: string, startedAt: number): Pick<CheckResult, 'id' | 'name' | 'kind' | 'source' | 'root' | 'url' | 'startedAt'> {
  return { id: checkId(root, spec.name), name: spec.name, kind: 'probe', source: 'agent', root, url: spec.url, startedAt }
}

async function httpProbe(spec: ProbeSpec, root: string, deps: ProbeDeps): Promise<CheckResult> {
  const startedAt = Date.now()
  const deadline = startedAt + spec.waitMs
  let attempts = 0
  let last: HttpObservation
  let passed = false
  for (;;) {
    attempts++
    last = await httpOnce(spec.url, deps)
    passed = !last.error && statusMatches(last.status, spec.status) && (spec.contains === undefined || last.body.includes(spec.contains))
    if (passed || deps.signal.aborted || Date.now() + RETRY_DELAY_MS > deadline) break
    await sleep(RETRY_DELAY_MS, deps.signal)
  }
  const durationMs = Date.now() - startedAt
  const retried = attempts > 1 ? ` after ${attempts} attempts over ${seconds(durationMs)}` : ''
  let summary: string
  if (deps.signal.aborted && !passed) summary = 'stopped before it finished'
  else if (last.error) summary = `no response: ${last.error}${retried}`
  else if (!statusMatches(last.status, spec.status)) summary = `HTTP ${last.status}, expected ${spec.status ?? 'a status below 400'}${retried}`
  else if (!passed) summary = `HTTP ${last.status}, but the response does not contain "${spec.contains}"${retried}`
  else summary = `HTTP ${last.status} in ${last.elapsedMs} ms${spec.contains !== undefined ? `, contains "${spec.contains}"` : ''}${retried}`
  let outputPath: string | undefined
  try {
    outputPath = await saveLog(deps.outputDir, spec.name, [`probe: GET ${spec.url}`, `result: ${summary}`, `content-type: ${last.contentType ?? 'n/a'}`], last.body)
  } catch {
    // The excerpt still shows the start of the body.
  }
  return {
    ...base(spec, root, startedAt),
    status: deps.signal.aborted && !passed ? 'cancelled' : passed ? 'passed' : 'failed',
    exitCode: null,
    durationMs,
    summary,
    ...(!passed && last.body ? { excerpt: last.body.slice(0, 2_000) } : {}),
    ...(outputPath ? { outputPath } : {})
  }
}

async function browserProbe(spec: ProbeSpec, root: string, deps: ProbeDeps): Promise<CheckResult> {
  const startedAt = Date.now()
  if (!deps.pages) {
    return { ...base(spec, root, startedAt), status: 'error', exitCode: null, durationMs: 0, summary: 'could not run: browser checks need the Roar desktop app, and no browser is available here' }
  }
  let screenshotPath: string | undefined
  if (deps.outputDir) {
    try {
      const dir = await privateDir(join(deps.outputDir, 'verification'))
      screenshotPath = join(dir, `${spec.name.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 40) || 'page'}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}.png`)
    } catch {
      // The page is still checked; only the screenshot is lost.
    }
  }
  const deadline = startedAt + spec.waitMs
  let attempts = 0
  let page: PageObservation
  for (;;) {
    attempts++
    const remaining = deadline - Date.now()
    page = await deps.pages.inspect({ url: spec.url, ...(spec.selector ? { selector: spec.selector } : {}), timeoutMs: Math.max(10_000, Math.min(30_000, remaining)), ...(screenshotPath ? { screenshotPath } : {}), signal: deps.signal })
    // Only a page that did not load at all is retried: a server may still be starting.
    if (!page.loadError || deps.signal.aborted || Date.now() + RETRY_DELAY_MS > deadline) break
    await sleep(RETRY_DELAY_MS, deps.signal)
  }
  const problems: string[] = []
  if (page.loadError) problems.push(`the page did not load: ${page.loadError}`)
  else {
    if (!statusMatches(page.status, spec.status) && page.status !== undefined) problems.push(`HTTP ${page.status}, expected ${spec.status ?? 'a status below 400'}`)
    if (spec.selector && !page.selectorFound) problems.push(`nothing on the page matches ${spec.selector}`)
    if (spec.contains !== undefined && !page.text.includes(spec.contains) && !page.title.includes(spec.contains)) problems.push(`the page does not contain "${spec.contains}"`)
    if (page.consoleErrors.length > 0 && !spec.allowConsoleErrors) problems.push(`${page.consoleErrors.length} console error${page.consoleErrors.length === 1 ? '' : 's'}`)
  }
  const diagnostics: Diagnostic[] = [
    ...page.consoleErrors.slice(0, 30).map((message): Diagnostic => ({ severity: spec.allowConsoleErrors ? 'warning' : 'error', code: 'console', message: message.slice(0, 2000) })),
    ...page.failedRequests.slice(0, 20).map((request): Diagnostic => ({ severity: 'warning', code: 'network', message: `${request.status ? `HTTP ${request.status}` : request.error ?? 'failed'}: ${request.url}`.slice(0, 2000) }))
  ]
  const durationMs = Date.now() - startedAt
  const cancelled = deps.signal.aborted && problems.length > 0
  const passed = problems.length === 0
  const title = page.title ? ` "${page.title.slice(0, 80)}"` : ''
  const retried = attempts > 1 ? ` (after ${attempts} attempts over ${seconds(durationMs)})` : ''
  const summary = cancelled
    ? 'stopped before it finished'
    : passed
      ? `page${title} loaded${page.status !== undefined ? ` (HTTP ${page.status})` : ''} with no console errors${spec.selector ? `; ${spec.selector} is present` : ''}${retried}`
      : `${problems.join('; ')}${retried}`
  let outputPath: string | undefined
  try {
    outputPath = await saveLog(
      deps.outputDir,
      spec.name,
      [`page: ${spec.url}`, `final URL: ${page.finalUrl}`, `result: ${summary}`, `title: ${page.title}`, ...page.consoleErrors.map((error) => `console error: ${error}`), ...page.failedRequests.map((request) => `failed request: ${request.status ?? request.error} ${request.url}`)],
      page.text
    )
  } catch {
    // The excerpt still shows the page text.
  }
  return {
    ...base(spec, root, startedAt),
    status: cancelled ? 'cancelled' : passed ? 'passed' : 'failed',
    exitCode: null,
    durationMs,
    summary,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(!passed && page.text ? { excerpt: page.text.slice(0, 2_000) } : {}),
    ...(outputPath ? { outputPath } : {}),
    ...(page.screenshotPath ? { screenshotPath: page.screenshotPath } : {})
  }
}

export function runProbe(spec: ProbeSpec, root: string, deps: ProbeDeps): Promise<CheckResult> {
  return spec.browser ? browserProbe(spec, root, deps) : httpProbe(spec, root, deps)
}
