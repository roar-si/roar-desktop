import 'reflect-metadata'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type BrowserServer } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent, NetworkFlowSummary } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import { daemonBesideItsRuntime, elevated, haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * Real Chromium through transparent mode: the plan's Phase 2 end-to-end check.
 *
 * The production NetworkService starts the real daemon in transparent mode
 * with HTTPS decryption on. A real Chrome (or Edge) is launched with no proxy
 * at all — the tunnel and the routes are the only reason its traffic reaches
 * Roar — and with Roar's leaf pin (`--ignore-certificate-errors-spki-list`), the
 * managed-browser trust the plan specifies. It loads public HTTPS pages; the
 * daemon terminates TLS with leaves the service issues, runs the service's
 * rules, and the service records every exchange as decrypted, transparent,
 * attributed to the browser process.
 *
 * QUIC and Encrypted Client Hello are Phase 3 (the daemon relays QUIC blind and
 * handles ECH as metadata only), so this browser is started with both off: it
 * then speaks TLS over TCP, which is exactly what Phase 2 decrypts.
 *
 * Needs privilege (a real tunnel and routes), a Chromium-based browser and the
 * internet; ROAR_E2E_ALLOW_PRIVILEGED=1 opts in, as for the data-plane suite.
 */

const ALLOWED = process.env['ROAR_E2E_ALLOW_PRIVILEGED'] === '1'
const silent = { debug() {}, info() {}, warn() {}, error() {} }
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const ORIGIN = 'https://example.com'

async function eventually<T>(what: string, probe: () => T | undefined | false, timeout = 30_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value as T
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`)
    await pause(100)
  }
}

/** A Chromium-based browser installed on this machine, or the one CHROME_PATH names. */
function chromiumExecutable(): string {
  const configured = process.env['CHROME_PATH']
  if (configured && existsSync(configured)) return configured
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error(`No Chromium-based browser was found; set CHROME_PATH. Looked in: ${candidates.join(', ')}`)
  return found
}

describe.skipIf(!ALLOWED)('real Chromium through transparent mode', () => {
  let daemon: DaemonHandle
  let service: NetworkService
  let browser: Browser
  let browserServer: BrowserServer | undefined
  let dir = ''
  const events: NetworkEvent[] = []

  beforeAll(async () => {
    if (!elevated()) throw new Error('ROAR_E2E_ALLOW_PRIVILEGED=1 is set but this process is not elevated; run the suite as administrator/root.')
    if (!haveGo()) throw new Error('Go is not on PATH, so the daemon cannot be built.')
    dir = await mkdtemp(join(tmpdir(), 'roar-chromium-'))
    daemon = await startDaemon({ binary: daemonBesideItsRuntime(), logLevel: 'info' })
    const network: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, engineMode: 'transparent', captureHttps: true, browserProxy: false, systemProxy: false }
    const app: AppSettings = { ...DEFAULT_SETTINGS, network }
    service = await NetworkService.open({
      dataDir: join(dir, 'data'),
      log: silent,
      settings: () => app,
      emit: (event) => events.push(event),
      engine: { endpoint: daemon.endpoint, token: daemon.token, clientVersion: '1.0.0-chromium' }
    })
    await service.createRule({
      name: 'Answer the probe page',
      stage: 'request',
      match: { url: `${ORIGIN}/roar-transparent-probe*` },
      actions: [{ type: 'mock', status: 200, mimeType: 'text/html', body: '<html><head><title>Mocked by Roar</title></head><body>answered by a rule</body></html>' }]
    })
    await service.createRule({
      name: 'Tag responses',
      stage: 'response',
      match: { hosts: ['example.com'] },
      actions: [{ type: 'set_header', name: 'x-roar-transparent', value: 'yes' }]
    })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.engine).toMatchObject({ active: true, state: 'running' })
    // Transparent mode needs no proxy: none is offered to the browser.
    expect(status.proxy).toBeNull()

    browserServer = await chromium.launchServer({
      executablePath: chromiumExecutable(),
      headless: true,
      args: [
        `--ignore-certificate-errors-spki-list=${await service.leafSpki()}`,
        '--disable-quic',
        '--disable-features=EncryptedClientHello',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server'
      ]
    })
    browser = await chromium.connect(browserServer.wsEndpoint())
  }, 240_000)

  afterAll(async () => {
    // A browser that does not close in time is killed: a lingering Chrome
    // would keep the test process, and the CI job, alive indefinitely.
    // Either bound stepping in is reported, never hidden: it is the trace a
    // recurrence of the Windows teardown hang (CI run 46099432402) leaves.
    const settled = (work: Promise<void> | undefined): Promise<boolean> =>
      Promise.race([(work ?? Promise.resolve()).then(() => true, () => true), pause(15_000).then(() => false)])
    if (!(await settled(browser?.close()))) console.warn('[chromium] the browser did not close within 15 s; killing it')
    if (!(await settled(browserServer?.kill()))) console.warn('[chromium] the browser server did not exit within 15 s of kill')
    await service?.dispose()
    const log = daemon?.log() ?? ''
    if (log) console.log(`[chromium] daemon log tail:\n${log.slice(-4_000)}`)
    await daemon?.stop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  })

  function flowsMatching(predicate: (flow: NetworkFlowSummary) => boolean): NetworkFlowSummary[] {
    return service.listFlows({}).flows.filter(predicate)
  }

  it('loads a public HTTPS page decrypted with a Roar leaf the browser trusts by pin', async () => {
    const page = await browser.newPage()
    const response = await page.goto(`${ORIGIN}/`, { waitUntil: 'load', timeout: 60_000 })
    expect(response?.status()).toBe(200)
    expect(await page.title()).toBe('Example Domain')
    // The response the browser received went through the daemon's rules.
    expect(response?.headers()['x-roar-transparent']).toBe('yes')
    expect(response?.headers()['x-roar-flow']).toBeTruthy()
    // The certificate the browser accepted is Roar's leaf, not the origin's.
    const security = await response?.securityDetails()
    expect(security?.issuer).toContain('Roar')

    const flow = await eventually('the decrypted page flow', () =>
      flowsMatching((candidate) => candidate.url === `${ORIGIN}/` && candidate.status === 200)[0]
    )
    expect(flow).toMatchObject({ source: 'transparent', inspection: 'decrypted', scheme: 'https', method: 'GET', transport: 'tcp' })
    expect(['http/2', 'http/1.1']).toContain(flow.protocol)
    const detail = service.detail(flow.id)
    expect(detail.tls).toMatchObject({ upstreamSubject: expect.any(String) })
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([{ name: 'x-roar-transparent', value: 'yes' }]))
    expect(detail.rules).toContain('Tag responses')
    const body = await service.body({ flowId: flow.id, part: 'response' })
    expect(body.text).toContain('Example Domain')
    // Attributed to the browser by the daemon's native source.
    const attributed = await eventually('the browser process attribution', () => {
      const current = service.detail(flow.id)
      return current.process?.status === 'resolved' ? current.process : undefined
    })
    expect(attributed.pid).toBeGreaterThan(0)
    await page.close()
  })

  it('answers a request with a rule mock before it reaches the origin', async () => {
    const page = await browser.newPage()
    const response = await page.goto(`${ORIGIN}/roar-transparent-probe?case=mock`, { waitUntil: 'load', timeout: 60_000 })
    expect(response?.status()).toBe(200)
    expect(await page.title()).toBe('Mocked by Roar')
    expect(await page.textContent('body')).toContain('answered by a rule')
    const flow = await eventually('the mocked flow', () => flowsMatching((candidate) => candidate.url.includes('roar-transparent-probe') && candidate.mocked === true)[0])
    expect(flow).toMatchObject({ source: 'transparent', inspection: 'decrypted', status: 200 })
    await page.close()
  })

  it('stops cleanly and leaves the daemon idle', async () => {
    const status = await service.stop()
    expect(status.state).toBe('stopped')
    expect(status.engine).toMatchObject({ active: false })
    expect(['idle', null]).toContain(status.engine?.state ?? null)
  })
})
