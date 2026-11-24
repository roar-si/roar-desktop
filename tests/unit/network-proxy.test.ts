import 'reflect-metadata'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as x509 from '@peculiar/x509'
import { DEFAULT_NETWORK_SETTINGS, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkDiagnostic, NetworkEvent, NetworkHeader, NetworkRule } from '../../src/shared/network'
import { BreakpointController } from '../../src/main/network/breakpoints'
import { CertificateAuthority } from '../../src/main/network/certificates'
import { FlowStore } from '../../src/main/network/flowStore'
import { NetworkProxy } from '../../src/main/network/proxy'
import { RuleEngine } from '../../src/main/network/ruleEngine'

/**
 * The proxy against real sockets: a local server on one side, a client on the
 * other, and the flow store, rules and breakpoints the proxy actually uses.
 * No Electron and no network beyond loopback.
 */

x509.cryptoProvider.set(globalThis.crypto)

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const identity = <T>(value: T): T => value
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually(check: () => boolean, timeout = 5_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error('The condition was not reached in time.')
    await pause(10)
  }
}

function rule(overrides: Partial<NetworkRule> & Pick<NetworkRule, 'actions'>): NetworkRule {
  return {
    id: `r_${Math.random().toString(36).slice(2, 10)}`,
    name: 'Rule',
    enabled: true,
    order: 10,
    stage: 'request',
    match: {},
    stop: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function header(name: string, value: string): NetworkHeader {
  return { name, value }
}

interface Response {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

function through(proxyPort: number, url: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: options.method ?? 'GET',
        path: url,
        headers: { host: new URL(url).host, ...options.headers }
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    request.on('error', reject)
    request.end(options.body)
  })
}

function until(stream: Socket, marker: string, timeout = 5_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const finish = (): void => {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('error', onError)
    }
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.includes(marker)) {
        finish()
        resolve(buffer)
      }
    }
    const onError = (error: Error): void => {
      finish()
      reject(error)
    }
    const timer = setTimeout(() => {
      finish()
      reject(new Error(`Timed out waiting for ${marker}.`))
    }, timeout)
    stream.on('data', onData)
    stream.on('error', onError)
  })
}

function connect(port: number, target: string): Socket {
  const socket = netConnect(port, '127.0.0.1')
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
  return socket
}

type KeyPair = Parameters<typeof x509.X509CertificateGenerator.createSelfSigned>[0]['keys']

async function selfSigned(): Promise<{ cert: string; key: string }> {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as unknown as KeyPair
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: '01',
    name: 'CN=127.0.0.1',
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 3_600_000),
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    keys,
    extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'ip', value: '127.0.0.1' }], false)]
  })
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keys.privateKey)
  const body = Buffer.from(pkcs8).toString('base64').replace(/.{1,64}/g, (line) => `${line}\n`).trimEnd()
  return { cert: cert.toString('pem'), key: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----` }
}

let dir = ''
const proxies: NetworkProxy[] = []
const stores: FlowStore[] = []
const servers: Array<Server | NetServer> = []

interface Harness {
  proxy: NetworkProxy
  store: FlowStore
  breakpoints: BreakpointController
  events: NetworkEvent[]
  diagnostics: Array<Omit<NetworkDiagnostic, 'id' | 'at'>>
  sessionId: string
}

async function harness(options: { rules?: NetworkRule[]; settings?: Partial<NetworkSettings> } = {}): Promise<Harness> {
  const flows = join(dir, 'flows')
  const certificates = join(dir, 'ca')
  await mkdir(flows, { recursive: true })
  const store = await FlowStore.open({ dir: flows, log: silent, maxFlows: 1_000, maxTotalBytes: 10 * 1024 * 1024, keepSessions: 10 })
  stores.push(store)
  const session = store.startSession('Proxy')
  const ca = new CertificateAuthority({ dir: certificates, log: silent })
  await ca.ensure()
  const events: NetworkEvent[] = []
  const diagnostics: Array<Omit<NetworkDiagnostic, 'id' | 'at'>> = []
  const breakpoints = new BreakpointController({
    log: silent,
    emit: (event) => events.push(event),
    maskUrl: identity,
    maskHeaders: identity,
    redactText: identity
  })
  const engine = new RuleEngine(options.rules ?? [])
  const settings: NetworkSettings = { ...DEFAULT_NETWORK_SETTINGS, enabled: true, ...options.settings }
  const proxy = new NetworkProxy({
    host: '127.0.0.1',
    port: 0,
    store,
    certificates: ca,
    engine: () => engine,
    sessionId: () => session.id,
    settings: () => settings,
    log: silent,
    emit: (event) => events.push(event),
    breakpoints,
    diagnostic: (diagnostic) => diagnostics.push(diagnostic),
    maskUrl: identity,
    maskHeaders: identity,
    redactText: identity
  })
  proxies.push(proxy)
  await proxy.start()
  return { proxy, store, breakpoints, events, diagnostics, sessionId: session.id }
}

function httpUpstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createHttpServer(handler)
    servers.push(server)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
}

function echoUpstream(): Promise<{ server: NetServer; port: number }> {
  return new Promise((resolve) => {
    const server = createNetServer((socket) => socket.pipe(socket))
    servers.push(server)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-proxy-'))
})
afterEach(async () => {
  for (const proxy of proxies.splice(0)) await proxy.stop()
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') server.closeAllConnections()
    })
  }
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // Already closed.
    }
  }
  await rm(dir, { recursive: true, force: true })
})

describe('network proxy', () => {
  it('captures a plain HTTP exchange with its bodies and events', async () => {
    const seen: Array<{ url?: string; host?: string }> = []
    const upstream = await httpUpstream((req, res) => {
      seen.push({ url: req.url, host: req.headers.host })
      res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'yes' })
      res.end('world')
    })
    const { proxy, store, events } = await harness()
    const response = await through(proxy.port(), `http://127.0.0.1:${upstream.port}/hello?x=1`)
    expect(response).toMatchObject({ status: 200, body: 'world' })
    expect(response.headers['x-upstream']).toBe('yes')
    expect(seen).toEqual([{ url: '/hello?x=1', host: `127.0.0.1:${upstream.port}` }])

    await eventually(() => store.list({}).flows[0]?.status === 200)
    const summary = store.list({}).flows[0]!
    expect(summary).toMatchObject({ method: 'GET', url: `http://127.0.0.1:${upstream.port}/hello?x=1`, status: 200, scheme: 'http' })
    const detail = store.detail(summary.id)!
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([header('x-upstream', 'yes')]))
    expect((await store.body({ flowId: summary.id, part: 'response' })).text).toBe('world')
    expect(events.some((event) => event.type === 'flow' && event.flow.id === summary.id)).toBe(true)
  })

  it('applies request and response rules and explains them', async () => {
    let received: string | undefined
    const upstream = await httpUpstream((req, res) => {
      received = req.headers['x-from-rule'] as string | undefined
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })
    const { proxy, store } = await harness({
      rules: [
        rule({ name: 'Add request header', stage: 'request', actions: [{ type: 'set_header', name: 'x-from-rule', value: 'yes' }] }),
        rule({ name: 'Add response header', stage: 'response', order: 20, actions: [{ type: 'set_header', name: 'x-response-rule', value: 'yes' }] })
      ]
    })
    const response = await through(proxy.port(), `http://127.0.0.1:${upstream.port}/rules`)
    expect(response.headers['x-response-rule']).toBe('yes')
    expect(received).toBe('yes')

    await eventually(() => store.list({}).flows[0]?.status === 200)
    const detail = store.detail(store.list({}).flows[0]!.id)!
    expect(detail.ruleTrace).toHaveLength(2)
    expect(detail.ruleTrace.map((trace) => trace.actions)).toEqual([
      ['Set request header x-from-rule to yes.'],
      ['Set response header x-response-rule to yes.']
    ])
    expect(detail.rules).toEqual(['Add request header', 'Add response header'])
    // The recorded headers must be the ones the rule changed and the client
    // received, not the copy read from the server before the rules ran.
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([header('x-response-rule', 'yes')]))
  })

  it('applies a response breakpoint mock to the client and the recorded flow', async () => {
    const upstream = await httpUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-server': 'yes' })
      res.end('real body')
    })
    const { proxy, store, breakpoints } = await harness({ rules: [rule({ stage: 'response', actions: [{ type: 'breakpoint' }] })] })
    const pending = through(proxy.port(), `http://127.0.0.1:${upstream.port}/answer`)
    await eventually(() => breakpoints.count() === 1)
    const held = breakpoints.list()[0]!
    expect(held).toMatchObject({ stage: 'response', status: 200 })

    breakpoints.resume(held.id, { mock: { status: 418, body: 'mocked answer', mimeType: 'text/plain', headers: { 'x-mocked': 'yes' } } })
    const response = await pending
    expect(response.status).toBe(418)
    expect(response.body).toBe('mocked answer')
    expect(response.headers['x-mocked']).toBe('yes')

    await eventually(() => store.list({}).flows[0]?.status === 418)
    const summary = store.list({}).flows[0]!
    expect(summary.mocked).toBe(true)
    const detail = store.detail(summary.id)!
    expect(detail.status).toBe(418)
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([header('x-mocked', 'yes')]))
    expect((await store.body({ flowId: summary.id, part: 'response' })).text).toBe('mocked answer')
  })

  it('records a WebSocket handshake refused by a breakpoint as the 503 it sends', async () => {
    const { proxy, store, breakpoints } = await harness({ rules: [rule({ actions: [{ type: 'breakpoint' }] })] })
    // The controller refuses a hold once its bound is reached; a handshake that
    // meets that refusal is answered with 503 and must be recorded that way.
    for (let index = 0; index < 100; index += 1) {
      void breakpoints.hold({
        flowId: 'f_fill',
        stage: 'request',
        method: 'GET',
        url: 'http://fill.test/',
        headers: [],
        body: null,
        bodyTruncated: false,
        reason: 'Filling the bound.'
      })
    }
    const response = await through(proxy.port(), 'http://127.0.0.1:9/ws', { headers: { connection: 'Upgrade', upgrade: 'websocket' } })
    expect(response.status).toBe(503)
    expect(response.body).toContain('Too many flows are waiting at breakpoints')

    await eventually(() => store.list({}).flows[0]?.status === 503)
    const summary = store.list({}).flows[0]!
    expect(summary.status).toBe(503)
    // The summary only carries the flag when the exchange is a WebSocket.
    expect(summary.websocket).toBeUndefined()
    const detail = store.detail(summary.id)!
    expect(detail.responseHeaders).toEqual([header('content-type', 'text/plain; charset=utf-8')])
    expect(detail.error).toContain('Too many flows are waiting at breakpoints')
    expect((await store.body({ flowId: summary.id, part: 'response' })).text).toContain('Too many flows are waiting at breakpoints')
    breakpoints.clear()
  })

  it('answers a mock without contacting the server', async () => {
    let calls = 0
    const upstream = await httpUpstream((_req, res) => {
      calls += 1
      res.end('real')
    })
    const { proxy, store } = await harness({
      rules: [rule({ actions: [{ type: 'mock', status: 201, body: 'mocked', mimeType: 'text/plain' }] })]
    })
    const response = await through(proxy.port(), `http://127.0.0.1:${upstream.port}/mocked`)
    expect(response).toMatchObject({ status: 201, body: 'mocked' })
    await pause(100)
    expect(calls).toBe(0)
    await eventually(() => store.list({}).flows[0]?.status === 201)
    expect(store.list({}).flows[0]!.mocked).toBe(true)
  })

  it('blocks an exchange with the rule reason', async () => {
    let calls = 0
    const upstream = await httpUpstream((_req, res) => {
      calls += 1
      res.end('real')
    })
    const { proxy } = await harness({ rules: [rule({ actions: [{ type: 'block', reason: 'Not in this test.' }] })] })
    const response = await through(proxy.port(), `http://127.0.0.1:${upstream.port}/blocked`)
    expect(response.status).toBe(403)
    expect(response.body).toBe('Not in this test.')
    await pause(50)
    expect(calls).toBe(0)
  })

  it('refuses a request addressed to its own port', async () => {
    const { proxy } = await harness()
    const response = await through(proxy.port(), `http://127.0.0.1:${proxy.port()}/loop`)
    expect(response.status).toBe(508)
    expect(response.body).toContain('would forward to itself')
  })

  it('passes a CONNECT tunnel through untouched when HTTPS capture is off', async () => {
    const echo = await echoUpstream()
    const { proxy } = await harness({ settings: { captureHttps: false } })
    const socket = connect(proxy.port(), `127.0.0.1:${echo.port}`)
    await until(socket, '200 Connection Established')
    socket.write('ping')
    const echoed = await until(socket, 'ping')
    expect(echoed.toString('utf8')).toContain('ping')
    socket.destroy()
  })

  it('passes a non-TLS CONNECT through and explains why', async () => {
    const echo = await echoUpstream()
    const { proxy, diagnostics } = await harness({ settings: { captureHttps: true } })
    const socket = connect(proxy.port(), `127.0.0.1:${echo.port}`)
    await until(socket, '200 Connection Established')
    socket.write('GET / HTTP/1.1\r\nHost: echo\r\n\r\n')
    const echoed = await until(socket, 'Host: echo')
    expect(echoed.toString('utf8')).toContain('GET / HTTP/1.1')
    await eventually(() => diagnostics.some((diagnostic) => diagnostic.kind === 'capture'))
    socket.destroy()
  })

  it('decrypts a CONNECT tunnel and refuses an untrusted upstream certificate', async () => {
    const certificate = await selfSigned()
    const https = await new Promise<{ server: Server; port: number }>((resolve) => {
      const server = createHttpsServer({ cert: certificate.cert, key: certificate.key }, (_req, res) => res.end('secret'))
      servers.push(server)
      server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
    })
    const { proxy, store, diagnostics } = await harness({ settings: { captureHttps: true } })
    const ca = new CertificateAuthority({ dir: join(dir, 'ca'), log: silent })
    await ca.ensure()

    const socket = connect(proxy.port(), `127.0.0.1:${https.port}`)
    await until(socket, '200 Connection Established')
    const secure = tlsConnect({ socket, host: '127.0.0.1', ca: [ca.certPem], ALPNProtocols: ['http/1.1'], rejectUnauthorized: true })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve())
      secure.once('error', reject)
    })
    expect(secure.authorized).toBe(true)
    secure.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${https.port}\r\nConnection: close\r\n\r\n`)

    // The proxy decrypted the request, then refused the self-signed upstream.
    const answer = await until(secure, 'HTTP/1.1 502')
    expect(answer.toString('utf8')).toContain('502')
    await eventually(() => diagnostics.some((diagnostic) => diagnostic.kind === 'tls-upstream'))
    await eventually(() => store.list({}).flows[0]?.status === 502)
    const detail = store.detail(store.list({}).flows[0]!.id)!
    expect(detail.scheme).toBe('https')
    expect(detail.error).toBeTruthy()
    expect(detail.tls).not.toBeNull()
    secure.destroy()
  })

  it('keeps only the configured body bytes while forwarding the whole body', async () => {
    let size = 0
    const upstream = await httpUpstream((req, res) => {
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
      })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('b'.repeat(3_000))
      })
    })
    const { proxy, store } = await harness({ settings: { bodyLimit: 1_024 } })
    const response = await through(proxy.port(), `http://127.0.0.1:${upstream.port}/large`, { method: 'POST', body: 'a'.repeat(5_000) })
    expect(response.status).toBe(200)
    expect(size).toBe(5_000)
    expect(response.body).toHaveLength(3_000)

    await eventually(() => store.list({}).flows[0]?.status === 200)
    const detail = store.detail(store.list({}).flows[0]!.id)!
    expect(detail.bodies.request).toMatchObject({ size: 5_000, stored: 1_024, truncated: true })
    expect(detail.bodies.response).toMatchObject({ size: 3_000, stored: 1_024, truncated: true })
    expect((await store.body({ flowId: detail.id, part: 'request' })).text).toHaveLength(1_024)
  })

  it('pauses at a breakpoint, masks the held view and resumes with a patch', async () => {
    let received: string | undefined
    const upstream = await httpUpstream((req, res) => {
      received = req.headers['x-added'] as string | undefined
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('done')
    })
    const { proxy, store, breakpoints } = await harness({ rules: [rule({ actions: [{ type: 'breakpoint' }] })] })
    const pending = through(proxy.port(), `http://127.0.0.1:${upstream.port}/pause`, { method: 'POST', body: 'hello' })
    await eventually(() => breakpoints.count() === 1)
    const held = breakpoints.list()[0]!
    expect(held).toMatchObject({ stage: 'request', method: 'POST' })
    expect(held.body).toContain('hello')

    breakpoints.resume(held.id, { headers: [{ name: 'x-added', value: 'yes' }] })
    const response = await pending
    expect(response).toMatchObject({ status: 200, body: 'done' })
    expect(received).toBe('yes')

    await eventually(() => store.list({}).flows[0]?.status === 200)
    const detail = store.detail(store.list({}).flows[0]!.id)!
    expect(detail.pausedAt).toBeNull()
    expect(detail.ruleTrace[0]?.actions).toEqual(['Paused at the request breakpoint.'])
  })
})
