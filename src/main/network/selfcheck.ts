import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { connect as netConnect, createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, net, session as electronSession, type Session } from 'electron'
import { DEFAULT_NETWORK_SETTINGS, DEFAULT_SETTINGS, type AppSettings } from '../../shared/schemas'
import type { NetworkFlowSummary } from '../../shared/network'
import type { Logger } from '../logger'
import { NetworkService, type NetworkBrowserIntegration } from './service'
import { bundledHelper, prowlBinariesDir } from './engine/helper'
import { LocalEngine } from './engine/local'

/**
 * End-to-end check of Roar's own network environment, run inside the Electron
 * main process against real Chromium traffic.
 *
 * `tests/e2e/network.mjs` launches the built app with
 * `ROAR_NETWORK_PROXY_SELFCHECK=1`, reads the report printed on stdout and
 * fails when any check did. The transport self-check in
 * `agent/web/selfcheck.ts` proves Chromium's stack works; this one proves the
 * proxy in front of it captures, applies rules and decrypts HTTPS, using an
 * isolated Chromium session and a loopback upstream. Only the HTTPS check
 * leaves the machine, and it uses example.com, the same stable endpoint the
 * transport checks use.
 */

export interface NetworkProxyCheck {
  name: string
  ok: boolean
  detail: string
}

export interface NetworkProxyReport {
  ok: boolean
  checks: NetworkProxyCheck[]
}

interface ChromiumResponse {
  status: number
  headers: Record<string, string[]>
  body: Buffer
}

interface UpstreamRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Polls until `check` returns a value; used because flows finish asynchronously. */
async function eventually<T>(check: () => T | null | undefined | false, timeout = 10_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error('The condition was not reached in time.')
    await pause(25)
  }
}

/** A port the proxy can listen on; the small gap before the proxy binds is acceptable in a self-check. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('No port was assigned.')))
        return
      }
      server.close(() => resolve(address.port))
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

/** A local HTTP server whose answers and received requests are the self-check's evidence. */
async function startUpstream(): Promise<{ server: Server; port: number; requests: UpstreamRequest[] }> {
  const requests: UpstreamRequest[] = []
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const url = request.url ?? '/'
      requests.push({ method: request.method ?? 'GET', url, headers: request.headers, body })
      if (url.startsWith('/capture')) {
        response.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'capture' })
        response.end('capture-ok')
      } else if (url === '/rules') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('rules-ok')
      } else if (url === '/mocked') {
        // A mock rule must keep the request from ever arriving here.
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('real-server')
      } else if (url === '/send') {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end(`sent:${body}`)
      } else {
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end('unknown')
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('The upstream server did not start.')
  return { server, port: address.port, requests }
}

/** A request through Chromium's own stack, in the session the proxy integration configured. */
function chromiumRequest(
  ses: Session,
  url: string,
  options: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number } = {}
): Promise<ChromiumResponse> {
  const timeoutMs = options.timeoutMs ?? 30_000
  return new Promise((resolve, reject) => {
    const request = net.request({ method: options.method ?? 'GET', url, session: ses, redirect: 'follow' })
    for (const [name, value] of Object.entries(options.headers ?? {})) request.setHeader(name, value)
    let settled = false
    const settle = (error: Error | null, response?: ChromiumResponse): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(response!)
    }
    const timer = setTimeout(() => {
      settle(new Error(`Chromium did not answer ${url} within ${timeoutMs} ms.`))
      request.abort()
    }, timeoutMs)
    request.on('response', (response) => {
      const chunks: Buffer[] = []
      const headers: Record<string, string[]> = {}
      for (const [name, value] of Object.entries(response.headers)) headers[name] = Array.isArray(value) ? value : [value]
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => settle(null, { status: response.statusCode, headers, body: Buffer.concat(chunks) }))
      response.on('error', (error: Error) => settle(error))
    })
    request.on('error', (error: Error) => settle(error))
    request.end(options.body)
  })
}

/** The production browser integration's behaviour, against an isolated session. */
function browserIntegration(ses: Session, counters: { verified: number; accepted: number }): NetworkBrowserIntegration {
  return {
    async setNetworkProxy(proxy) {
      // `<-loopback>` keeps Chromium from bypassing the proxy for the local upstream.
      await ses.setProxy(proxy ? { proxyRules: `${proxy.host}:${proxy.port}`, proxyBypassRules: '<-loopback>' } : { mode: 'system' })
    },
    setCertificateTrust(accepts) {
      if (!accepts) {
        ses.setCertificateVerifyProc(null)
        return
      }
      ses.setCertificateVerifyProc((request, callback) => {
        counters.verified += 1
        const accepted = Boolean(request.certificate && accepts(request.hostname, request.certificate.data))
        if (accepted) counters.accepted += 1
        // 0 accepts the certificate; -3 keeps Chromium's own result.
        callback(accepted ? 0 : -3)
      })
    }
  }
}

/** Fails unless the stopped proxy's port refuses a connection. */
function expectRefused(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    const finish = (error: Error | null): void => {
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => finish(new Error('The stopped proxy still accepted a connection.')), 3_000)
    socket.once('connect', () => finish(new Error('The stopped proxy still accepted a connection.')))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') finish(null)
      else finish(new Error(`Connecting to the stopped proxy failed with ${error.code ?? error.message}.`))
    })
  })
}

/** Runs every check and returns a report instead of throwing, so one failure still shows the rest. */
export async function runNetworkProxySelfCheck(log: Logger): Promise<NetworkProxyReport> {
  const checks: NetworkProxyCheck[] = []
  const record = async (name: string, run: () => Promise<string>): Promise<void> => {
    try {
      checks.push({ name, ok: true, detail: await run() })
    } catch (error) {
      checks.push({ name, ok: false, detail: errorMessage(error) })
    }
  }

  const dataDir = await mkdtemp(join(tmpdir(), 'roar-network-proxy-'))
  const upstream = await startUpstream()
  const ses = electronSession.fromPartition(`roar-network-selfcheck-${Date.now()}`)
  const counters = { verified: 0, accepted: 0 }
  const port = await freePort()
  const settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    network: {
      ...DEFAULT_NETWORK_SETTINGS,
      enabled: true,
      port,
      captureHttps: true,
      browserProxy: true,
      systemProxy: false,
      // The origin is on loopback, standing in for the internet: the check is
      // of sending and replaying, not of the destination boundary, which the
      // security matrix and the exfiltration check prove.
      sendPolicy: { ...DEFAULT_NETWORK_SETTINGS.sendPolicy, allowPrivate: true }
    }
  }
  let service: NetworkService | null = null
  let running = false

  try {
    service = await NetworkService.open({
      dataDir,
      log,
      settings: () => settings,
      emit: () => {},
      browser: browserIntegration(ses, counters),
      // The per-account engine serves proxy mode: the same binary and data
      // plane the app runs when no helper is installed.
      account: { engine: new LocalEngine({ binary: bundledHelper(prowlBinariesDir(app), app.getVersion()).binary, stateDir: join(dataDir, 'engine'), log }) }
    })
    const network = service
    const findFlow = (match: (flow: NetworkFlowSummary) => boolean, timeout = 10_000): Promise<NetworkFlowSummary> =>
      eventually(() => network.listFlows({ limit: 200 }).flows.find(match), timeout)

    await record('service starts on a loopback port', async () => {
      const status = await network.start()
      if (status.state !== 'running') throw new Error(`The service reported ${status.state}: ${status.error ?? 'no detail'}`)
      if (!status.proxy || status.proxy.host !== '127.0.0.1' || status.proxy.port !== port) {
        throw new Error(`The proxy is ${JSON.stringify(status.proxy)}, expected 127.0.0.1:${port}`)
      }
      if (!status.ca || status.ca.fingerprint.length === 0) throw new Error('No certificate authority was created.')
      if (!status.browserProxied) throw new Error('The browser integration was not routed through the proxy.')
      running = true
      return `127.0.0.1:${port}, CA ${status.ca.subject} (${status.ca.fingerprint.slice(0, 16)}…)`
    })

    if (running) {
      await record('a Chromium HTTP request is captured with headers and bodies', async () => {
        const url = `http://127.0.0.1:${upstream.port}/capture?page=selfcheck`
        const response = await chromiumRequest(ses, url)
        if (response.status !== 200) throw new Error(`Chromium got HTTP ${response.status}.`)
        const text = response.body.toString('utf8')
        if (text !== 'capture-ok') throw new Error(`Chromium received ${JSON.stringify(text.slice(0, 100))}.`)
        if (response.headers['x-upstream']?.[0] !== 'capture') throw new Error('The upstream response header did not reach Chromium.')

        const flow = await findFlow((candidate) => candidate.url === url && candidate.status === 200)
        const detail = network.detail(flow.id)
        if (detail.scheme !== 'http' || detail.method !== 'GET') throw new Error(`Captured ${detail.method} over ${detail.scheme}.`)
        if (!detail.requestHeaders.some((header) => header.name.toLowerCase() === 'host')) {
          throw new Error('The captured request headers are missing host.')
        }
        if (!detail.responseHeaders.some((header) => header.name.toLowerCase() === 'x-upstream' && header.value === 'capture')) {
          throw new Error('The captured response headers are missing x-upstream.')
        }
        const body = await network.body({ flowId: flow.id, part: 'response' })
        if (body.text !== 'capture-ok') throw new Error(`The stored response body is ${JSON.stringify(body.text)}.`)
        const range = await network.body({ flowId: flow.id, part: 'response', offset: 1, length: 4 })
        if (range.text !== 'aptu') throw new Error(`The body range returned ${JSON.stringify(range.text)}.`)
        return `captured GET /capture with a ${body.total}-byte body and a working byte range`
      })

      await record('request and response rules apply and are explained', async () => {
        const requestRule = await network.createRule({
          name: 'Self-check request header',
          stage: 'request',
          match: { hosts: ['127.0.0.1'] },
          actions: [{ type: 'set_header', name: 'x-from-selfcheck', value: 'yes' }]
        })
        const responseRule = await network.createRule({
          name: 'Self-check response header',
          stage: 'response',
          match: { hosts: ['127.0.0.1'] },
          actions: [{ type: 'set_header', name: 'x-roar-rule', value: 'applied' }]
        })
        try {
          const url = `http://127.0.0.1:${upstream.port}/rules`
          const response = await chromiumRequest(ses, url)
          if (response.status !== 200) throw new Error(`Chromium got HTTP ${response.status}.`)
          if (response.headers['x-roar-rule']?.[0] !== 'applied') {
            throw new Error('The response rule header did not reach Chromium.')
          }
          const seen = upstream.requests.find((request) => request.url === '/rules')
          if (seen?.headers['x-from-selfcheck'] !== 'yes') throw new Error('The upstream did not receive the request rule header.')

          const flow = await findFlow((candidate) => candidate.url === url && candidate.status === 200 && candidate.rules.length === 2)
          const detail = network.detail(flow.id)
          if (!detail.rules.includes('Self-check request header') || !detail.rules.includes('Self-check response header')) {
            throw new Error(`The flow names ${JSON.stringify(detail.rules)}.`)
          }
          const actions = detail.ruleTrace.flatMap((entry) => entry.actions)
          if (!actions.includes('Set request header x-from-selfcheck to yes.')) {
            throw new Error(`The trace does not explain the request action: ${JSON.stringify(actions)}.`)
          }
          if (!actions.includes('Set response header x-roar-rule to applied.')) {
            throw new Error(`The trace does not explain the response action: ${JSON.stringify(actions)}.`)
          }
          return 'both rules applied; the flow trace names each action'
        } finally {
          await network.removeRule(requestRule.id)
          await network.removeRule(responseRule.id)
        }
      })

      await record('a mock rule answers without contacting the server', async () => {
        const url = `http://127.0.0.1:${upstream.port}/mocked`
        const mock = await network.createRule({
          name: 'Self-check mock',
          stage: 'request',
          match: { url },
          actions: [{ type: 'mock', status: 201, body: 'mocked-by-roar', mimeType: 'text/plain' }]
        })
        try {
          const before = upstream.requests.filter((request) => request.url === '/mocked').length
          const response = await chromiumRequest(ses, url)
          if (response.status !== 201) throw new Error(`Chromium got HTTP ${response.status}.`)
          if (response.body.toString('utf8') !== 'mocked-by-roar') {
            throw new Error(`Chromium received ${JSON.stringify(response.body.toString('utf8').slice(0, 100))}.`)
          }
          const after = upstream.requests.filter((request) => request.url === '/mocked').length
          if (after !== before) throw new Error('The upstream was contacted for a mocked request.')

          const flow = await findFlow((candidate) => candidate.url === url && candidate.status === 201)
          if (!flow.mocked) throw new Error('The flow is not marked as mocked.')
          if (!flow.rules.includes('Self-check mock')) throw new Error(`The flow names ${JSON.stringify(flow.rules)}.`)
          return 'answered 201 from the rule; the upstream saw no request'
        } finally {
          await network.removeRule(mock.id)
        }
      })

      await record('Chromium HTTPS is decrypted and captured', async () => {
        const response = await chromiumRequest(ses, 'https://example.com/', { timeoutMs: 60_000 })
        if (response.status !== 200) throw new Error(`Chromium got HTTP ${response.status}.`)
        if (!/<html/i.test(response.body.toString('utf8'))) throw new Error('The HTTPS response did not look like example.com HTML.')
        if (counters.verified === 0) throw new Error('Chromium never consulted Roar for certificate verification.')
        if (counters.accepted === 0) throw new Error('Roar did not accept its own leaf certificate.')

        const flow = await findFlow((candidate) => candidate.scheme === 'https' && candidate.host === 'example.com' && candidate.status === 200, 15_000)
        const detail = network.detail(flow.id)
        if (!detail.tls) throw new Error('The HTTPS flow has no TLS metadata.')
        if (detail.tls.verificationError !== null) throw new Error(`Upstream verification failed: ${detail.tls.verificationError}`)
        if (!detail.tls.upstreamSubject) throw new Error('The upstream certificate subject was not recorded.')
        if (!detail.tls.alpn) throw new Error('The protocol negotiated with Chromium was not recorded.')
        if (!detail.tls.upstreamProtocol) throw new Error('The upstream protocol was not recorded.')
        const body = await network.body({ flowId: flow.id, part: 'response', length: 512 })
        if (!body.text || !/<html/i.test(body.text)) throw new Error('The decrypted response body was not stored.')
        return `${detail.tls.alpn} to Chromium, ${detail.tls.upstreamProtocol} upstream, verified as ${detail.tls.upstreamSubject}`
      })

      await record('sending and replaying a request records both flows', async () => {
        const sent = await network.send({
          method: 'POST',
          url: `http://127.0.0.1:${upstream.port}/send`,
          headers: { 'content-type': 'text/plain' },
          body: 'from-the-agent'
        })
        if (sent.status !== 200) throw new Error(`The sent request got HTTP ${sent.status}.`)
        if (!sent.preview.includes('sent:from-the-agent')) throw new Error(`The send preview was ${JSON.stringify(sent.preview.slice(0, 80))}.`)

        const replayed = await network.send({ replayOf: sent.flowId })
        if (replayed.status !== 200) throw new Error(`The replayed request got HTTP ${replayed.status}.`)
        const detail = network.detail(replayed.flowId)
        if (detail.replayOf !== sent.flowId) throw new Error(`The replay records replayOf ${String(detail.replayOf)}.`)

        const bodies = upstream.requests.filter((request) => request.url === '/send').map((request) => request.body)
        if (bodies.length !== 2 || bodies.some((body) => body !== 'from-the-agent')) {
          throw new Error(`The upstream received ${JSON.stringify(bodies)}.`)
        }
        return 'sent and replayed POST /send; both bodies arrived'
      })

      await record('HAR export writes the captured flows', async () => {
        const path = join(dataDir, 'selfcheck.har')
        const exported = await network.exportHar({ path })
        if (exported.flows < 4) throw new Error(`Only ${exported.flows} flows were exported.`)
        const raw = await readFile(path, 'utf8')
        const har = JSON.parse(raw) as {
          log?: { version?: string; creator?: { name?: string }; entries?: Array<{ _roar?: { id?: string } }> }
        }
        if (har.log?.version !== '1.2') throw new Error(`The HAR version is ${String(har.log?.version)}.`)
        if (har.log?.creator?.name !== 'Roar') throw new Error(`The HAR creator is ${String(har.log?.creator?.name)}.`)
        const entries = har.log?.entries ?? []
        if (entries.length !== exported.flows) {
          throw new Error(`The HAR has ${entries.length} entries but the export reported ${exported.flows}.`)
        }
        if (!entries.every((entry) => typeof entry._roar?.id === 'string')) throw new Error('A HAR entry is missing its Roar id.')
        return `${entries.length} entries, ${Buffer.byteLength(raw)} bytes`
      })

      await record('stopping releases the proxy port', async () => {
        const status = await network.stop()
        if (status.state !== 'stopped') throw new Error(`The service reported ${status.state}.`)
        await expectRefused(port)
        return `127.0.0.1:${port} is closed and capture is stopped`
      })
    }
  } catch (error) {
    checks.push({ name: 'network environment opens', ok: false, detail: errorMessage(error) })
  } finally {
    try {
      await service?.dispose()
    } catch (error) {
      log.warn('The self-check network environment did not close cleanly', error)
    }
    try {
      await ses.setProxy({ mode: 'system' })
    } catch {
      // The session is discarded with the process.
    }
    ses.setCertificateVerifyProc(null)
    await closeServer(upstream.server).catch(() => undefined)
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined)
  }

  return { ok: checks.every((check) => check.ok), checks }
}
