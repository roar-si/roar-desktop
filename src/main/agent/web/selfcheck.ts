import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Logger } from '../../logger'
import { ElectronHttpClient } from './electron'
import { WebTools } from './index'
import { ToolError } from '../files'

/**
 * Exercises the app's real network transport — Electron's Chromium stack, the
 * same one `web_fetch` uses — against public endpoints.
 *
 * It runs inside the Electron main process (see `main/index.ts`), because
 * `net.request` only exists there. `tests/e2e/network.mjs` launches the app
 * with `ROAR_NETWORK_SELFCHECK=1`, parses the report printed on stdout and
 * fails if any check does. Nothing here is simulated: these are real TLS
 * handshakes, real redirects and real downloads.
 */

export interface NetworkCheck {
  name: string
  ok: boolean
  detail: string
}

export interface NetworkReport {
  ok: boolean
  checks: NetworkCheck[]
}

const BROWSER_LIKE = {
  'User-Agent': 'Roar/1.0 (desktop research agent)',
  Accept: '*/*'
}

function describeBody(body: Buffer, limit = 300): string {
  return body.toString('utf8').slice(0, limit).replace(/\s+/g, ' ')
}

async function expectStatus(client: ElectronHttpClient, url: string, status: number, signal: AbortSignal): Promise<string> {
  const response = await client.request({ url, headers: BROWSER_LIKE }, signal)
  if (response.status !== status) throw new Error(`Expected HTTP ${status}, got ${response.status} for ${url}`)
  return describeBody(response.body)
}

/** Runs every check and returns a report instead of throwing, so one failure still shows the rest. */
export async function runNetworkSelfCheck(log: Logger): Promise<NetworkReport> {
  const client = new ElectronHttpClient(log)
  const checks: NetworkCheck[] = []
  const downloads = await mkdtemp(join(tmpdir(), 'roar-network-'))
  const record = async (name: string, run: (signal: AbortSignal) => Promise<string>): Promise<void> => {
    try {
      const detail = await run(AbortSignal.timeout(60_000))
      checks.push({ name, ok: true, detail })
    } catch (error) {
      checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
    }
  }

  try {
    await record('https GET', async (signal) => {
      const response = await client.request({ url: 'https://httpbingo.org/get', headers: BROWSER_LIKE }, signal)
      if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}`)
      if (response.truncated) throw new Error('The response was unexpectedly truncated')
      const body = JSON.parse(response.body.toString('utf8')) as { url?: string }
      return `${response.status} from ${response.url}; JSON body parsed (${response.body.length} bytes)`
    })

    await record('redirect chain', async (signal) => {
      const response = await client.request({ url: 'https://httpbingo.org/redirect/3', headers: BROWSER_LIKE }, signal)
      if (response.status !== 200) throw new Error(`Expected HTTP 200 after redirects, got ${response.status}`)
      if (response.redirects.length < 1) throw new Error('No redirect hop was recorded')
      if (!response.redirects.some((hop) => /\/redirect\//.test(hop.from))) {
        throw new Error(`The hops did not start at /redirect/3: ${response.redirects.map((hop) => hop.from).join(', ')}`)
      }
      return `${response.redirects.length} hops → ${response.url}`
    })

    await record('cross-origin redirect', async (signal) => {
      const start = 'https://httpbingo.org/redirect-to?url=https%3A%2F%2Fexample.com%2F'
      const response = await client.request({ url: start, headers: BROWSER_LIKE }, signal)
      if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}`)
      if (!response.url.startsWith('https://example.com/')) throw new Error(`Ended at ${response.url}`)
      const hop = response.redirects[0]
      if (!hop) throw new Error('No redirect hop was recorded')
      return `${hop.status} ${new URL(hop.from).host} → ${response.url}`
    })

    await record('TLS with a trusted certificate', async (signal) => {
      const detail = await expectStatus(client, 'https://example.com/', 200, signal)
      if (!/html/i.test(detail)) throw new Error('example.com did not return HTML')
      return detail.slice(0, 80)
    })

    await record('TLS rejects an expired certificate', async (signal) => {
      try {
        await client.request({ url: 'https://expired.badssl.com/', headers: BROWSER_LIKE }, signal)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        if (!/certificate/i.test(error.message)) throw new Error(`A TLS failure was not reported as a certificate problem: ${error.message}`)
        return error.message
      }
      throw new Error('An expired certificate was accepted')
    })

    await record('TLS rejects a self-signed certificate', async (signal) => {
      try {
        await client.request({ url: 'https://self-signed.badssl.com/', headers: BROWSER_LIKE }, signal)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        if (!/certificate/i.test(error.message)) throw new Error(`A TLS failure was not reported as a certificate problem: ${error.message}`)
        return error.message
      }
      throw new Error('A self-signed certificate was accepted')
    })

    await record('POST with JSON and a custom header', async (signal) => {
      const payload = JSON.stringify({ from: 'roar', n: 42 })
      const response = await client.request(
        {
          url: 'https://httpbingo.org/anything',
          method: 'POST',
          headers: { ...BROWSER_LIKE, 'Content-Type': 'application/json', 'X-Roar-Test': 'post-ok' },
          body: payload
        },
        signal
      )
      if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}`)
      const echo = JSON.parse(response.body.toString('utf8')) as {
        method?: string
        data?: string
        headers?: Record<string, string[]>
      }
      if (echo.method !== 'POST') throw new Error(`Server saw method ${echo.method}`)
      if (echo.data !== payload) throw new Error(`Server saw body ${String(echo.data)}`)
      if (echo.headers?.['X-Roar-Test']?.[0] !== 'post-ok') throw new Error('The custom header did not arrive')
      return `${echo.method} echoed with its body and X-Roar-Test header`
    })

    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      await record(`${method} echoes the method`, async (signal) => {
        const response = await client.request({
          url: `https://httpbingo.org/anything${method === 'PUT' ? '?x=1' : ''}`,
          method,
          headers: { ...BROWSER_LIKE, 'Content-Type': 'text/plain' },
          body: method === 'PUT' ? 'put-body' : undefined
        }, signal)
        if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}`)
        const echo = JSON.parse(response.body.toString('utf8')) as { method?: string; data?: string }
        if (echo.method !== method) throw new Error(`Server saw method ${echo.method}`)
        if (method === 'PUT' && echo.data !== 'put-body') throw new Error(`Server saw body ${String(echo.data)}`)
        return `${method} echoed`
      })
    }

    await record('HEAD returns headers without a body', async (signal) => {
      const response = await client.request({ url: 'https://httpbingo.org/get', method: 'HEAD', headers: BROWSER_LIKE }, signal)
      if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}`)
      if (response.body.length !== 0) throw new Error(`HEAD returned ${response.body.length} bytes`)
      return 'HEAD answered 200 with no body'
    })

    await record('content-encoding: gzip is decoded', async (signal) => {
      const response = await client.request(
        { url: 'https://httpbingo.org/gzip', headers: { ...BROWSER_LIKE, 'Accept-Encoding': 'gzip' } },
        signal
      )
      if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}`)
      const body = JSON.parse(response.body.toString('utf8')) as { gzipped?: boolean }
      if (body.gzipped !== true) throw new Error(`Unexpected body: ${describeBody(response.body)}`)
      return `gzip decoded to ${response.body.length} bytes of JSON`
    })

    await record('error status is reported, not thrown', async (signal) => {
      const response = await client.request({ url: 'https://httpbingo.org/status/418', headers: BROWSER_LIKE }, signal)
      if (response.status !== 418) throw new Error(`Expected HTTP 418, got ${response.status}`)
      return '418 teapot surfaced as a response'
    })

    await record('download streams 200 kB to disk', async (signal) => {
      const path = join(downloads, 'payload.bin')
      const result = await client.download({ url: 'https://httpbingo.org/bytes/204800' }, path, signal)
      if (result.status !== 200) throw new Error(`Expected HTTP 200, got ${result.status}`)
      const info = await stat(path)
      if (info.size !== 204800) throw new Error(`Wrote ${info.size} bytes, expected 204800`)
      if (result.bytes !== 204800) throw new Error(`Reported ${result.bytes} bytes`)
      return `${info.size} bytes written in one download`
    })

    await record('timeout aborts a slow response', async (signal) => {
      try {
        await client.request({ url: 'https://httpbingo.org/delay/5', headers: BROWSER_LIKE, timeoutMs: 2_000 }, signal)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        if (!/timed out/i.test(error.message)) throw new Error(`Unexpected failure: ${error.message}`)
        return error.message
      }
      throw new Error('The slow response did not time out')
    })

    await record('connection refused is reported clearly', async (signal) => {
      try {
        await client.request({ url: 'http://127.0.0.1:9/nothing', headers: BROWSER_LIKE, timeoutMs: 5_000 }, signal)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        return error.message
      }
      throw new Error('A refused connection was accepted')
    })

    await record('DNS failure is reported clearly', async (signal) => {
      try {
        // A reserved TLD that never resolves. DNS lookups can hang for several
        // seconds here, so give this check a generous budget.
        await client.request({ url: 'https://does-not-exist.invalid/', headers: BROWSER_LIKE, timeoutMs: 30_000 }, signal)
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
        if (!/could not be resolved|invalid URL/i.test(error.message)) throw new Error(`Unexpected failure: ${error.message}`)
        return error.message
      }
      throw new Error('An unresolvable domain was accepted')
    })

    // The production wiring, not just the client in isolation: this is the
    // exact object `web_fetch` builds, so a redirect break here is a break in
    // the agent's tools.
    await record('web_fetch follows redirects through the production client', async (signal) => {
      const web = new WebTools(fetch, log, { settings: () => ({ searxngUrl: '' }), client })
      const outcome = await web.fetch({ url: 'https://httpbingo.org/redirect/2', format: 'text' }, (path) => path, signal)
      if (outcome.isError) throw new Error(`web_fetch reported an error: ${outcome.output.slice(0, 200)}`)
      if (!/URL: https:\/\/httpbingo\.org\/get/.test(outcome.output)) {
        throw new Error(`web_fetch did not land on the redirect target: ${outcome.output.slice(0, 300)}`)
      }
      if (!/Redirect chain: 302 /.test(outcome.output)) throw new Error('web_fetch did not report the redirect chain')
      return 'web_fetch resolved the final URL and reported the 302 hop'
    })
  } finally {
    await rm(downloads, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined)
  }

  return { ok: checks.every((check) => check.ok), checks }
}
