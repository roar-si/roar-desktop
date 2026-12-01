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
 *   - a Chrome pinned to Roar's key (the flags Roar's managed Chrome used to
 *     carry) loads a public HTTP/3 origin, and the daemon terminates its QUIC:
 *     an http/3 flow, decrypted, negotiated as h3 with the browser;
 *   - Roar's own browser decrypts HTTPS through the tunnel, and its QUIC —
 *     which Chromium would refuse to accept Roar's leaf for — is relayed
 *     untouched with its metadata;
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

/** The public HTTP/3 origin the managed Chrome loads: one without Encrypted Client Hello, which is relayed blind by design. */
export function http3ManagedOrigin(): string {
  return (process.env['ROAR_E2E_H3_MANAGED_ORIGIN'] ?? 'www.google.com').trim()
}

/** The public resolver DNS queries are sent to through the tunnel. */
function dnsServer(): string {
  return (process.env['ROAR_E2E_DNS_SERVER'] ?? '8.8.8.8').trim()
}

/** The public HTTP/3 origin the check loads; overridable for a network that cannot reach it. */
export function http3Origin(): string {
  // www.google.com speaks HTTP/3 and does not use Encrypted Client Hello,
  // so a blind connection to it is named by its real server name. (An
  // ECH origin such as cloudflare-quic.com is named by its public name,
  // cloudflare-ech.com, which is exactly what metadata-only means.)
  return (process.env['ROAR_E2E_H3_ORIGIN'] ?? 'www.google.com').trim()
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

/** Runs headless Chrome with a throwaway profile and returns the page it loaded. */
async function chromeDumpDom(label: string, executable: string, args: string[]): Promise<string> {
  const profile = await mkdtemp(join(tmpdir(), `roar-${label}-chrome-`))
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(executable, ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', ...args], {
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')))
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')))
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0 && out.includes('<html')) resolve(out)
        else reject(new Error(`The ${label} Chrome exited ${code} without the page. ${err.slice(-500)}`))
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

const SANDBOX = typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : []

/**
 * A Chrome that trusts exactly Roar's leaves (the SPKI pin) and forces QUIC —
 * the flags Roar's managed Chrome carried when the browser manager started
 * it. The check spawns its own so the daemon's QUIC termination can still be
 * verified end to end without Roar ever launching the person's browser.
 */
async function managedChromeLoad(executable: string, url: string, pin: string): Promise<string> {
  // Chromium accepts a certificate that is not from a public root over QUIC
  // only for origins forced onto QUIC; the daemon terminates this Chrome's
  // QUIC, so every origin is forced.
  return chromeDumpDom('managed', executable, ['--enable-quic', `--ignore-certificate-errors-spki-list=${pin}`, '--origin-to-force-quic-on=*', ...SANDBOX, '--dump-dom', url])
}

/** A Chrome with no pin and its own profile, the way any other installed browser runs. */
async function unmanagedChromeLoad(executable: string, url: string, origin: string): Promise<string> {
  return chromeDumpDom('unmanaged', executable, ['--enable-quic', `--origin-to-force-quic-on=${origin}:443`, ...SANDBOX, '--dump-dom', url])
}

/** The network environment's settings for the check: transparent through the daemon, everything on. */
function checkSettings(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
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

  try {
    // The embedded session under test, trusted the way Roar's own browser profiles are.
    const integration: NetworkBrowserIntegration = {
      async setNetworkProxy() {
        // The check's session runs transparent through the daemon; it needs no proxy settings.
      },
      setCertificateTrust(accepts) {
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

    const started = await record('transparent interception runs through the daemon with QUIC and DNS', async () => {
      const status = await service.start()
      if (status.state !== 'running') throw new Error(`The service reported ${status.state}: ${status.error ?? 'no detail'}`)
      const engine = status.engine
      if (!engine?.active || !engine.interface) throw new Error(`The daemon is not intercepting through its tunnel: ${JSON.stringify(engine)}`)
      if (!engine.capabilities.includes('http3') || !engine.capabilities.includes('dns')) throw new Error(`The daemon lacks http3 or dns: ${engine.capabilities.join(', ')}`)
      return `daemon ${engine.version ?? ''} on ${engine.interface}`
    })

    if (started) {
      const managedOrigin = http3ManagedOrigin()
      await record("a Chrome pinned to Roar's key loads an HTTP/3 origin, and its QUIC is decrypted", async () => {
        // A first navigation can race Chrome's first QUIC connection against the
        // trust install, or be answered from cache, leaving its flow TCP or
        // metadata-only. The probe is cache-busted and retried once after the
        // first wait, so the assertion is about decryption, not cold-start order.
        const executable = chromeExecutable()
        const pin = await service.leafSpki()
        const probe = (attempt: number): string => `https://${managedOrigin}/robots.txt?roar-http3-e2e=${Date.now()}-${attempt}`
        const decrypted = (): NetworkFlowSummary | undefined =>
          flows().find((f) => (f.host === managedOrigin || f.host.endsWith(`.${managedOrigin}`)) && f.protocol === 'http/3' && f.inspection === 'decrypted' && f.status !== undefined)
        const load = async (): Promise<NetworkFlowSummary> => {
          await managedChromeLoad(executable, probe(0), pin)
          try {
            return await eventually(decrypted, 20_000, `a decrypted http/3 flow for ${managedOrigin}`)
          } catch {
            await managedChromeLoad(executable, probe(1), pin)
            return await eventually(decrypted, 45_000, `a decrypted http/3 flow for ${managedOrigin}`)
          }
        }
        const flow = await load()
        const detail = service.detail(flow.id)
        if (detail?.tls?.alpn !== 'h3') throw new Error(`The browser negotiated ${detail?.tls?.alpn ?? 'nothing'}, not h3.`)
        if (!flow.process) throw new Error('The decrypted HTTP/3 exchange is not attributed to a process.')
        return `${flow.method} ${flow.url} ${flow.status} · upstream ${detail.tls.upstreamProtocol ?? 'unknown'} · ${flow.process.name} (${flow.process.pid})`
      })

      await record("Roar's own browser decrypts HTTPS through the tunnel and its QUIC is relayed untouched", async () => {
        // TLS over TCP: decrypted with the session's trust of Roar's leaves.
        const before = new Set(flows().map((flow) => flow.id))
        // github.com does not offer HTTP/3, so this request travels over TLS.
        const tcp = await sessionFetch(embedded, 'https://github.com/robots.txt?roar-embedded-tls=1')
        if (tcp.status !== 200) throw new Error(`Roar's browser got HTTP ${tcp.status} from github.com.`)
        const decrypted = await eventually(
          () => flows().find((f) => !before.has(f.id) && f.url.includes('roar-embedded-tls=1') && f.inspection === 'decrypted'),
          30_000,
          "a decrypted exchange from Roar's browser"
        )
        // QUIC: this launch forces the origin onto QUIC, and since Chromium
        // will not accept Roar's leaf over QUIC without that, the daemon
        // never terminates Roar's browser's QUIC: it is relayed with its
        // metadata, and the request still succeeds.
        const quicResponse = await sessionFetch(embedded, `https://${origin}/?roar-embedded=1`)
        if (quicResponse.status >= 500) throw new Error(`Roar's browser got HTTP ${quicResponse.status} over QUIC.`)
        const relayed = await eventually(
          () => flows().find((f) => !before.has(f.id) && (f.host === origin || f.host.endsWith(`.${origin}`)) && f.transport === 'quic' && f.inspection === 'metadata-only'),
          30_000,
          `a metadata-only QUIC flow from Roar's browser to ${origin}`
        )
        return `${decrypted.protocol} ${decrypted.status ?? 'pending'} decrypted · QUIC ${quicResponse.status} relayed with dcid ${relayed.quic?.dcid.slice(0, 16) ?? '?'}`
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

      // DNS through the tunnel. A public resolver is reached by the tunnel's
      // routes on every machine; the system's own resolver may be the router,
      // which no route can take into the tunnel without taking the router too.
      const resolver = new Resolver({ timeout: 5_000, tries: 2 })
      resolver.setServers([dnsServer()])

      await record('DNS queries through the tunnel are recorded with their answers', async () => {
        const answers = await resolver.resolve4(managedOrigin)
        const flow = await eventually(
          () => flows().find((f) => f.protocol === 'dns' && f.dns?.qname === managedOrigin && f.dns.rcode !== ''),
          15_000,
          `a recorded DNS exchange for ${managedOrigin}`
        )
        return `${flow.dns!.qname} ${flow.dns!.qtype} → ${flow.dns!.rcode} ${flow.dns!.answers.slice(0, 2).join('; ')} (resolver gave ${answers.length})`
      })

      await record('a DNS rule answers a name', async () => {
        const name = `roar-e2e-${Date.now().toString(36)}.example.com`
        await service.createRule({ name: 'e2e DNS answer', stage: 'request', match: { hosts: [name], protocols: ['dns'] }, actions: [{ type: 'mock', status: 200, body: '192.0.2.123' }] })
        await pause(500)
        const answers = await resolver.resolve4(name)
        if (!answers.includes('192.0.2.123')) throw new Error(`The resolver answered ${answers.join(', ')}.`)
        return `${name} → ${answers.join(', ')}`
      })
    }
  } catch (error) {
    checks.push({ name: 'the HTTP/3 check ran', ok: false, detail: errorMessage(error) })
  } finally {
    try {
      await network?.stop()
      await network?.dispose()
    } catch (error) {
      log.warn('The network service did not stop cleanly', error)
    }
  }
  return { ok: checks.length > 0 && checks.every((check) => check.ok), checks }
}
