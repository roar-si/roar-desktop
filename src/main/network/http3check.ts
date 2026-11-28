import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { Resolver } from 'node:dns/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, net, session as electronSession, type Session } from 'electron'
import { DEFAULT_NETWORK_SETTINGS, DEFAULT_SETTINGS, type AppSettings } from '../../shared/schemas'
import type { NetworkFlowSummary } from '../../shared/network'
import type { Logger } from '../logger'
import { BrowserManager } from '../browser/manager'
import { leafSpkiSync } from './quicPin'
import { NetworkService, type NetworkBrowserIntegration } from './service'

/**
 * HTTP/3 end to end, inside the real app: the plan's Phase 3 check.
 *
 * `tests/e2e/http3.mjs` starts the real daemon with privilege, then launches
 * the built app twice with `ROAR_NETWORK_HTTP3_SELFCHECK`. The `prepare` run
 * creates the network environment's authority and its shared leaf key in the
 * app data folder and exits; the `check` run starts with that key's pin on its
 * command line — exactly as a normal launch after the first does — and runs:
 *
 *   - transparent interception through the daemon, with QUIC and DNS on;
 *   - the Chrome the browser manager starts (Roar's profile, Roar's pin) loads
 *     a public HTTP/3 origin, and the daemon terminates its QUIC: an http/3
 *     flow, decrypted, negotiated as h3 with the browser;
 *   - Roar's own browser (an Electron session with the pin) fetches the same
 *     origin over HTTP/3, decrypted;
 *   - an unmanaged Chrome — no pin, its own profile — loads the origin over
 *     QUIC, and the daemon records its connection as metadata only while the
 *     page still loads: never blocked, never forced to fall back;
 *   - DNS queries are recorded, and a DNS rule answers a name.
 *
 * QUIC is forced for the origin with `--origin-to-force-quic-on`, the switch
 * Chromium's own QUIC tests use, so the first request already travels over
 * QUIC instead of waiting for Alt-Svc discovery.
 */

export interface Http3Check {
  name: string
  ok: boolean
  detail: string
}

export interface Http3Report {
  ok: boolean
  checks: Http3Check[]
}

/** The public HTTP/3 origin the check loads; overridable for a network that cannot reach it. */
export function http3Origin(): string {
  return (process.env['ROAR_E2E_H3_ORIGIN'] ?? 'cloudflare-quic.com').trim()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually<T>(check: () => T | null | undefined | false, timeout: number, what: string): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${what}.`)
    await pause(200)
  }
}

/** The installed Chromium-based browser the check drives, or the one CHROME_PATH names. */
function chromeExecutable(): string {
  const configured = process.env['CHROME_PATH']
  if (configured && existsSync(configured)) return configured
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['LOCALAPPDATA'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe')
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error(`No Chrome was found; set CHROME_PATH. Looked in: ${candidates.join(', ')}`)
  return found
}

/** Fetches a URL through an Electron session's Chromium stack. */
function sessionFetch(ses: Session, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = net.request({ url, session: ses, useSessionCookies: false })
    const timer = setTimeout(() => {
      request.abort()
      reject(new Error(`${url} did not answer within 30 seconds.`))
    }, 30_000)
    request.on('response', (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        clearTimeout(timer)
        resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') })
      })
      response.on('error', (error: Error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    request.on('error', (error: Error) => {
      clearTimeout(timer)
      reject(error)
    })
    request.end()
  })
}

/** Runs Chrome with its own profile and no pin, the way any other installed browser runs, and returns the page it loaded. */
async function unmanagedChromeLoad(executable: string, url: string, origin: string): Promise<string> {
  const profile = await mkdtemp(join(tmpdir(), 'roar-unmanaged-chrome-'))
  try {
    const args = [
      '--headless=new',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--enable-quic',
      `--origin-to-force-quic-on=${origin}:443`,
      ...(typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : []),
      '--dump-dom',
      url
    ]
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0 && out.includes('<html')) resolve(out)
        else reject(new Error(`The unmanaged Chrome exited ${code} without the page. ${err.slice(-500)}`))
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  }
}

/** The network environment's settings for the check: transparent through the daemon, everything on. */
function checkSettings(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    browserProfile: 'chrome-roar',
    browserExecutable: process.env['CHROME_PATH'] ?? '',
    network: {
      ...DEFAULT_NETWORK_SETTINGS,
      enabled: true,
      engineMode: 'transparent',
      captureHttps: true,
      quicIntercept: true,
      dnsIntercept: true,
      upstreamHttp3: 'auto',
      browserProxy: false,
      systemProxy: false
    }
  }
}

/** `prepare`: creates the authority and the shared leaf key, so the next launch carries the pin. */
export async function prepareHttp3SelfCheck(log: Logger): Promise<Http3Report> {
  const settings = checkSettings()
  const service = await NetworkService.open({ dataDir: app.getPath('userData'), log, settings: () => settings, emit: () => {} })
  try {
    const spki = await service.leafSpki()
    return { ok: true, checks: [{ name: 'the shared leaf key exists', ok: true, detail: `pin ${spki.slice(0, 12)}…` }] }
  } finally {
    await service.dispose()
  }
}

/** `check`: every Phase 3 end-to-end check, recorded rather than thrown so one failure still shows the rest. */
export async function runHttp3SelfCheck(log: Logger): Promise<Http3Report> {
  const checks: Http3Check[] = []
  // A failure carries what the run saw, so a CI log explains itself: the
  // latest diagnostics, the flows by protocol and inspection, and the
  // daemon's tunnel state.
  let context = (): string => ''
  const record = async (name: string, run: () => Promise<string>): Promise<boolean> => {
    try {
      checks.push({ name, ok: true, detail: await run() })
      return true
    } catch (error) {
      checks.push({ name, ok: false, detail: `${errorMessage(error)}${context()}` })
      return false
    }
  }
  const origin = http3Origin()
  const dataDir = app.getPath('userData')
  const settings = checkSettings()
  const embedded = electronSession.fromPartition(`roar-http3-selfcheck-${Date.now()}`)
  let network: NetworkService | null = null
  let browser: BrowserManager | null = null

  try {
    browser = new BrowserManager({
      dataDir: join(dataDir, 'browser'),
      log,
      fetch: globalThis.fetch,
      settings: () => settings,
      getWindow: () => null,
      emit: () => {},
      quicPin: async () => (network ? await network.leafSpki() : null),
      onManagedChrome: (chrome) => void network?.setQuicTrust('managed-chrome', chrome)
    })
    const manager = browser
    // The browser integration the app uses, plus the embedded session under test.
    const integration: NetworkBrowserIntegration = {
      async setNetworkProxy(proxy) {
        await manager.setNetworkProxy(proxy)
      },
      setCertificateTrust(accepts) {
        manager.setCertificateTrust(accepts)
        if (!accepts) {
          embedded.setCertificateVerifyProc(null)
          return
        }
        embedded.setCertificateVerifyProc((request, callback) => callback(request.certificate && accepts(request.hostname, request.certificate.data) ? 0 : -3))
      }
    }
    network = await NetworkService.open({ dataDir, log, settings: () => settings, emit: () => {}, browser: integration, engine: { clientVersion: app.getVersion() } })
    const service = network
    const flows = (): NetworkFlowSummary[] => service.listFlows({ limit: 500 }).flows
    context = () => {
      const counts = new Map<string, number>()
      for (const flow of flows()) {
        const key = `${flow.protocol}/${flow.transport}/${flow.inspection}${flow.process ? '' : '/unattributed'}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      const hosts = [...new Set(flows().filter((flow) => flow.transport !== 'tcp').map((flow) => `${flow.protocol}:${flow.host}`))].slice(0, 12)
      const diagnostics = service
        .diagnostics()
        .slice(-8)
        .map((diagnostic) => `${diagnostic.kind}${diagnostic.host ? `(${diagnostic.host})` : ''}: ${diagnostic.message}`)
      return ` || flows ${JSON.stringify(Object.fromEntries(counts))} || udp/quic hosts ${hosts.join(', ') || 'none'} || diagnostics ${diagnostics.join(' | ') || 'none'}`
    }
    const hostFlows = (match: (flow: NetworkFlowSummary) => boolean): NetworkFlowSummary | undefined =>
      flows().find((flow) => (flow.host === origin || flow.host.endsWith(`.${origin}`)) && match(flow))

    const started = await record('transparent interception runs through the daemon with QUIC and DNS', async () => {
      const status = await service.start()
      if (status.state !== 'running') throw new Error(`The service reported ${status.state}: ${status.error ?? 'no detail'}`)
      const engine = status.engine
      if (!engine?.active || !engine.interface) throw new Error(`The daemon is not intercepting through its tunnel: ${JSON.stringify(engine)}`)
      if (!engine.capabilities.includes('http3') || !engine.capabilities.includes('dns')) throw new Error(`The daemon lacks http3 or dns: ${engine.capabilities.join(', ')}`)
      return `daemon ${engine.version ?? ''} on ${engine.interface}`
    })

    if (started) {
      const pin = await service.leafSpki()
      const pinned = leafSpkiSync(dataDir) === pin && app.commandLine.getSwitchValue('ignore-certificate-errors-spki-list') === pin
      if (pinned) await service.setQuicTrust('roar', { pid: process.pid, path: process.execPath })

      await record("Roar's managed Chrome loads an HTTP/3 origin, and its QUIC is decrypted", async () => {
        await manager.newTab(`https://${origin}/`)
        const flow = await eventually(() => hostFlows((f) => f.protocol === 'http/3' && f.inspection === 'decrypted' && f.status !== undefined), 45_000, `a decrypted http/3 flow for ${origin}`)
        const detail = service.detail(flow.id)
        if (detail?.tls?.alpn !== 'h3') throw new Error(`The browser negotiated ${detail?.tls?.alpn ?? 'nothing'}, not h3.`)
        return `${flow.method} ${flow.url} ${flow.status} · upstream ${detail.tls.upstreamProtocol ?? 'unknown'} · process ${flow.process?.name ?? 'unresolved'}`
      })

      await record("Roar's own browser fetches over HTTP/3, decrypted", async () => {
        if (!pinned) throw new Error("This launch does not carry the leaf pin on its command line, so Roar's browser cannot accept Roar's leaves over QUIC.")
        const before = new Set(flows().map((flow) => flow.id))
        const response = await sessionFetch(embedded, `https://${origin}/?roar-embedded=1`)
        if (response.status >= 500) throw new Error(`The embedded browser got HTTP ${response.status}.`)
        const flow = await eventually(
          () => flows().find((f) => !before.has(f.id) && f.url.includes('roar-embedded=1') && f.protocol === 'http/3' && f.inspection === 'decrypted'),
          30_000,
          "a decrypted http/3 flow from Roar's browser"
        )
        return `${flow.url} ${flow.status ?? 'pending'}`
      })

      await record("an unmanaged Chrome's QUIC is recorded as metadata only and still loads", async () => {
        const executable = chromeExecutable()
        const before = new Set(flows().map((flow) => flow.id))
        const page = await unmanagedChromeLoad(executable, `https://${origin}/?roar-unmanaged=1`, origin)
        const flow = await eventually(
          () => flows().find((f) => !before.has(f.id) && (f.host === origin || f.host.endsWith(`.${origin}`)) && f.transport === 'quic' && f.inspection === 'metadata-only'),
          30_000,
          `a metadata-only QUIC flow for ${origin}`
        )
        if (!flow.quic?.dcid || !flow.quic.version) throw new Error(`The metadata-only flow lacks its QUIC facts: ${JSON.stringify(flow.quic)}`)
        return `page ${page.length} bytes · QUIC v${flow.quic.version} dcid ${flow.quic.dcid.slice(0, 16)} · ${flow.host}`
      })

      await record('DNS queries are recorded with their answers', async () => {
        const flow = await eventually(() => flows().find((f) => f.protocol === 'dns' && f.dns && f.dns.qname.length > 0 && f.dns.rcode !== ''), 30_000, 'a recorded DNS exchange')
        return `${flow.dns!.qname} ${flow.dns!.qtype} → ${flow.dns!.rcode} ${flow.dns!.answers.slice(0, 2).join('; ')}`
      })

      await record('a DNS rule answers a name', async () => {
        const name = `roar-e2e-${Date.now().toString(36)}.example.com`
        await service.createRule({ name: 'e2e DNS answer', stage: 'request', match: { hosts: [name], protocols: ['dns'] }, actions: [{ type: 'mock', status: 200, body: '192.0.2.123' }] })
        await pause(500)
        const answers = await new Resolver({ timeout: 5_000, tries: 2 }).resolve4(name)
        if (!answers.includes('192.0.2.123')) throw new Error(`The resolver answered ${answers.join(', ')}.`)
        return `${name} → ${answers.join(', ')}`
      })
    }
  } catch (error) {
    checks.push({ name: 'the HTTP/3 check ran', ok: false, detail: errorMessage(error) })
  } finally {
    try {
      await browser?.dispose()
    } catch (error) {
      log.warn('The browser manager did not close cleanly', error)
    }
    try {
      await network?.stop()
      await network?.dispose()
    } catch (error) {
      log.warn('The network service did not stop cleanly', error)
    }
  }
  return { ok: checks.length > 0 && checks.every((check) => check.ok), checks }
}
