import 'reflect-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as http2Connect } from 'node:http2'
import { connect as netConnect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import * as x509 from '@peculiar/x509'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent, NetworkRuleDraft } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import { freePort } from '../helpers/free-port'
import { haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * The scenarios of the retired TypeScript proxy's tests (ported case for case
 * to `internal/httpstack/proxy_test.go`), run end to end against the real
 * daemon: the production NetworkService in proxy mode, the real
 * `roar-prowl` binary serving its explicit proxy listener over a real control
 * channel, and real sockets on both sides. The daemon asks the service for every
 * leaf (`ca.leaf`), runs the rules the service pushed, pauses at breakpoints the
 * service holds, and the service records every exchange in its history.
 *
 * Proxy mode needs no privilege, so this runs on every CI runner and every
 * developer machine with Go.
 */

x509.cryptoProvider.set(globalThis.crypto)

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const GO = haveGo()

async function eventually(check: () => boolean | Promise<boolean>, timeout = 10_000): Promise<void> {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > timeout) throw new Error('The condition was not reached in time.')
    await pause(20)
  }
}

let daemon: DaemonHandle | null = null
let dir = ''
const services: NetworkService[] = []
const servers: Array<Server | NetServer> = []

interface Harness {
  service: NetworkService
  events: NetworkEvent[]
  port: number
}

async function harness(settings: Partial<NetworkSettings> = {}, rules: NetworkRuleDraft[] = []): Promise<Harness> {
  if (!daemon) throw new Error('the daemon is not running')
  const network: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, engineMode: 'proxy', port: await freePort(), browserProxy: false, systemProxy: false, ...settings }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network }
  const events: NetworkEvent[] = []
  const service = await NetworkService.open({
    dataDir: join(dir, `service-${services.length}`),
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    engine: { endpoint: daemon.endpoint, token: daemon.token, clientVersion: '1.0.0-test' }
  })
  services.push(service)
  for (const rule of rules) await service.createRule(rule)
  const status = await service.start()
  // Proxy mode is served by the daemon's listener, not the legacy proxy.
  expect(status.engine).toMatchObject({ connected: true, active: true })
  expect(status.proxy?.port).toBe(network.port)
  return { service, events, port: network.port }
}

interface Response {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

function through(proxyPort: number, url: string, options: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port: proxyPort, method: options.method ?? 'GET', path: url, headers: { host: new URL(url).host, ...options.headers } },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    request.on('error', reject)
    request.end(options.body)
  })
}

function until(stream: Socket | TLSSocket, marker: string, timeout = 10_000): Promise<Buffer> {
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
      reject(new Error(`Timed out waiting for ${marker}; read ${buffer.toString('utf8').slice(0, 200)}`))
    }, timeout)
    stream.on('data', onData)
    stream.on('error', onError)
  })
}

async function connectTunnel(port: number, target: string): Promise<Socket> {
  const socket = netConnect(port, '127.0.0.1')
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
  await until(socket, '200 Connection Established')
  return socket
}

function httpUpstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number }> {
  return new Promise((resolve) => {
    const server = createHttpServer(handler)
    servers.push(server)
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as { port: number }).port }))
  })
}

function echoUpstream(): Promise<{ port: number }> {
  return new Promise((resolve) => {
    const server = createNetServer((socket) => socket.pipe(socket))
    servers.push(server)
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as { port: number }).port }))
  })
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

/** Whether the machine reaches a public HTTPS host, for the cases that need a real, trusted origin. */
async function online(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host, port: 443, servername: host, timeout: 5_000 })
    socket.once('secureConnect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

beforeAll(async () => {
  if (!GO) return
  daemon = await startDaemon()
}, 180_000)

afterAll(async () => {
  await daemon?.stop()
  daemon = null
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-daemon-proxy-'))
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') server.closeAllConnections()
    })
  }
  await rm(dir, { recursive: true, force: true })
})

describe.skipIf(!GO)('the daemon proxy, end to end', () => {
  it('captures a plain HTTP exchange with its bodies and events', async () => {
    const seen: Array<{ url?: string; host?: string }> = []
    const upstream = await httpUpstream((req, res) => {
      seen.push({ url: req.url, host: req.headers.host })
      res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'yes' })
      res.end('world')
    })
    const { service, events, port } = await harness()
    const response = await through(port, `http://127.0.0.1:${upstream.port}/hello?x=1`)
    expect(response).toMatchObject({ status: 200, body: 'world' })
    expect(response.headers['x-upstream']).toBe('yes')
    expect(response.headers['x-roar-flow']).toBeTruthy()
    expect(seen).toEqual([{ url: '/hello?x=1', host: `127.0.0.1:${upstream.port}` }])

    await eventually(() => service.listFlows({}).flows[0]?.status === 200)
    const summary = service.listFlows({}).flows[0]!
    expect(summary).toMatchObject({ method: 'GET', url: `http://127.0.0.1:${upstream.port}/hello?x=1`, status: 200, scheme: 'http', source: 'proxy', protocol: 'http/1.1' })
    const detail = service.detail(summary.id)
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([{ name: 'x-upstream', value: 'yes' }]))
    expect((await service.body({ flowId: summary.id, part: 'response' })).text).toBe('world')
    expect(events.some((event) => event.type === 'flow' && event.flow.id === summary.id)).toBe(true)
  })

  it('applies request and response rules and explains them', async () => {
    let received: string | undefined
    const upstream = await httpUpstream((req, res) => {
      received = req.headers['x-from-rule'] as string | undefined
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })
    const { service, port } = await harness({}, [
      { name: 'Add request header', stage: 'request', order: 10, match: {}, actions: [{ type: 'set_header', name: 'x-from-rule', value: 'yes' }] },
      { name: 'Add response header', stage: 'response', order: 20, match: {}, actions: [{ type: 'set_header', name: 'x-response-rule', value: 'yes' }] }
    ])
    const response = await through(port, `http://127.0.0.1:${upstream.port}/rules`)
    expect(response.headers['x-response-rule']).toBe('yes')
    expect(received).toBe('yes')
    await eventually(() => service.listFlows({}).flows[0]?.status === 200)
    const detail = service.detail(service.listFlows({}).flows[0]!.id)
    expect(detail.ruleTrace.map((trace) => trace.actions)).toEqual([['Set request header x-from-rule to yes.'], ['Set response header x-response-rule to yes.']])
    expect(detail.rules).toEqual(['Add request header', 'Add response header'])
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([{ name: 'x-response-rule', value: 'yes' }]))
  })

  it('applies a response breakpoint mock to the client and the recorded flow', async () => {
    const upstream = await httpUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-server': 'yes' })
      res.end('real body')
    })
    const { service, port } = await harness({}, [{ name: 'Pause', stage: 'response', match: {}, actions: [{ type: 'breakpoint' }] }])
    const pending = through(port, `http://127.0.0.1:${upstream.port}/answer`)
    await eventually(() => service.breakpoints().length === 1)
    const held = service.breakpoints()[0]!
    expect(held).toMatchObject({ stage: 'response', status: 200 })
    service.resumeBreakpoint(held.id, { mock: { status: 418, body: 'mocked answer', mimeType: 'text/plain', headers: { 'x-mocked': 'yes' } } })
    const response = await pending
    expect(response).toMatchObject({ status: 418, body: 'mocked answer' })
    expect(response.headers['x-mocked']).toBe('yes')
    await eventually(() => service.listFlows({}).flows[0]?.status === 418)
    const summary = service.listFlows({}).flows[0]!
    expect(summary.mocked).toBe(true)
    expect((await service.body({ flowId: summary.id, part: 'response' })).text).toBe('mocked answer')
  })

  it('answers a mock without contacting the server', async () => {
    let calls = 0
    const upstream = await httpUpstream((_req, res) => {
      calls += 1
      res.end('real')
    })
    const { service, port } = await harness({}, [{ name: 'Mock', stage: 'request', match: {}, actions: [{ type: 'mock', status: 201, body: 'mocked', mimeType: 'text/plain' }] }])
    expect(await through(port, `http://127.0.0.1:${upstream.port}/mocked`)).toMatchObject({ status: 201, body: 'mocked' })
    await pause(100)
    expect(calls).toBe(0)
    await eventually(() => service.listFlows({}).flows[0]?.status === 201)
    expect(service.listFlows({}).flows[0]!.mocked).toBe(true)
  })

  it('blocks an exchange with the rule reason', async () => {
    let calls = 0
    const upstream = await httpUpstream((_req, res) => {
      calls += 1
      res.end('real')
    })
    const { port } = await harness({}, [{ name: 'Block', stage: 'request', match: {}, actions: [{ type: 'block', reason: 'Not in this test.' }] }])
    const response = await through(port, `http://127.0.0.1:${upstream.port}/blocked`)
    expect(response).toMatchObject({ status: 403, body: 'Not in this test.' })
    await pause(50)
    expect(calls).toBe(0)
  })

  it('refuses a request addressed to its own port', async () => {
    const { port } = await harness()
    const response = await through(port, `http://127.0.0.1:${port}/loop`)
    expect(response.status).toBe(508)
    expect(response.body).toContain('would forward to itself')
  })

  it('passes a CONNECT tunnel through untouched when HTTPS capture is off', async () => {
    const echo = await echoUpstream()
    const { port } = await harness({ captureHttps: false })
    const socket = await connectTunnel(port, `127.0.0.1:${echo.port}`)
    socket.write('ping')
    expect((await until(socket, 'ping')).toString('utf8')).toContain('ping')
    socket.destroy()
  })

  it('passes a non-TLS CONNECT through and explains why', async () => {
    const echo = await echoUpstream()
    const { service, port } = await harness({ captureHttps: true })
    const socket = await connectTunnel(port, `127.0.0.1:${echo.port}`)
    socket.write('GET / HTTP/1.1\r\nHost: echo\r\n\r\n')
    expect((await until(socket, 'Host: echo')).toString('utf8')).toContain('GET / HTTP/1.1')
    await eventually(() => service.diagnostics().some((diagnostic) => diagnostic.message.includes('did not begin with TLS')))
    socket.destroy()
  })

  it('decrypts a CONNECT tunnel with a leaf the service issued, and refuses an untrusted upstream certificate', async () => {
    const certificate = await selfSigned()
    const https = await new Promise<{ port: number }>((resolve) => {
      const server = createHttpsServer({ cert: certificate.cert, key: certificate.key }, (_req, res) => res.end('secret'))
      servers.push(server)
      server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as { port: number }).port }))
    })
    const { service, port } = await harness({ captureHttps: true })
    const ca = await service.certificatePem()
    const socket = await connectTunnel(port, `127.0.0.1:${https.port}`)
    const secure = tlsConnect({ socket, host: '127.0.0.1', ca: [ca], ALPNProtocols: ['http/1.1'], rejectUnauthorized: true })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve())
      secure.once('error', reject)
    })
    expect(secure.authorized).toBe(true)
    secure.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${https.port}\r\nConnection: close\r\n\r\n`)
    expect((await until(secure, 'HTTP/1.1 502')).toString('utf8')).toContain('502')
    await eventually(() => service.diagnostics().some((diagnostic) => diagnostic.message.includes("could not verify the server's certificate")))
    await eventually(() => service.listFlows({}).flows.some((flow) => flow.status === 502))
    const flow = service.listFlows({}).flows.find((candidate) => candidate.status === 502)!
    const detail = service.detail(flow.id)
    expect(detail.scheme).toBe('https')
    expect(detail.error).toBeTruthy()
    expect(detail.tls).not.toBeNull()
    secure.destroy()
  })

  it('keeps only the configured body bytes while forwarding the whole body', async () => {
    let size = 0
    const upstream = await httpUpstream((req, res) => {
      req.on('data', (chunk: Buffer) => (size += chunk.length))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('b'.repeat(3_000))
      })
    })
    const { service, port } = await harness({ bodyLimit: 1_024 })
    const response = await through(port, `http://127.0.0.1:${upstream.port}/large`, { method: 'POST', body: 'a'.repeat(5_000) })
    expect(response.status).toBe(200)
    expect(size).toBe(5_000)
    expect(response.body).toHaveLength(3_000)
    await eventually(() => service.listFlows({}).flows[0]?.status === 200)
    const detail = service.detail(service.listFlows({}).flows[0]!.id)
    expect(detail.bodies.request).toMatchObject({ size: 5_000, stored: 1_024, truncated: true })
    expect(detail.bodies.response).toMatchObject({ size: 3_000, stored: 1_024, truncated: true })
    expect((await service.body({ flowId: detail.id, part: 'request' })).text).toHaveLength(1_024)
  })

  it('reads a large body from the daemon in chunks', async () => {
    const payload = 'x'.repeat(700_000)
    const upstream = await httpUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(payload)
    })
    const { service, port } = await harness({ bodyLimit: 1_048_576 })
    const response = await through(port, `http://127.0.0.1:${upstream.port}/big`)
    expect(response.body).toHaveLength(payload.length)
    await eventually(() => service.listFlows({}).flows[0]?.status === 200)
    const detail = service.detail(service.listFlows({}).flows[0]!.id)
    expect(detail.bodies.response).toMatchObject({ size: payload.length, stored: payload.length, truncated: false })
  })

  it('pauses at a breakpoint, masks the held view and resumes with a patch', async () => {
    let received: string | undefined
    const upstream = await httpUpstream((req, res) => {
      received = req.headers['x-added'] as string | undefined
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('done')
    })
    const { service, port } = await harness({}, [{ name: 'Pause', stage: 'request', match: {}, actions: [{ type: 'breakpoint' }] }])
    const pending = through(port, `http://127.0.0.1:${upstream.port}/pause`, { method: 'POST', body: 'hello', headers: { 'content-type': 'text/plain', authorization: 'Bearer secret-token' } })
    await eventually(() => service.breakpoints().length === 1)
    const held = service.breakpoints()[0]!
    expect(held).toMatchObject({ stage: 'request', method: 'POST' })
    expect(held.body).toContain('hello')
    expect(held.headers.find((header) => header.name === 'authorization')?.value).not.toContain('secret-token')
    service.resumeBreakpoint(held.id, { headers: [{ name: 'x-added', value: 'yes' }] })
    expect(await pending).toMatchObject({ status: 200, body: 'done' })
    expect(received).toBe('yes')
    await eventually(() => service.listFlows({}).flows[0]?.status === 200)
    const detail = service.detail(service.listFlows({}).flows[0]!.id)
    expect(detail.pausedAt).toBeNull()
    expect(detail.ruleTrace[0]?.actions).toEqual(['Paused at the request breakpoint.'])
  })

  it('decrypts a real HTTPS origin over HTTP/2 and over HTTP/1.1 with the authority it trusts', async () => {
    const host = 'www.google.com'
    if (!(await online(host))) {
      console.warn(`[daemon-proxy] ${host} is not reachable from this machine; the public-origin case was not run.`)
      return
    }
    const { service, port } = await harness({ captureHttps: true })
    const ca = await service.certificatePem()

    // HTTP/2 inside the tunnel: the daemon offers h2 because the client did,
    // and speaks h2 to the origin.
    const socket = await connectTunnel(port, `${host}:443`)
    const session = http2Connect(`https://${host}`, { createConnection: () => tlsConnect({ socket, servername: host, ca: [ca], ALPNProtocols: ['h2'] }) })
    const status = await new Promise<number>((resolve, reject) => {
      const stream = session.request({ ':path': '/generate_204', ':method': 'GET' })
      stream.on('response', (headers) => resolve(Number(headers[':status'])))
      stream.on('error', reject)
      stream.resume()
      stream.end()
    })
    session.close()
    expect(status).toBe(204)
    await eventually(() => service.listFlows({}).flows.some((flow) => flow.url.includes('/generate_204') && flow.status === 204))
    const h2 = service.listFlows({}).flows.find((flow) => flow.url.includes('/generate_204'))!
    expect(h2).toMatchObject({ protocol: 'http/2', scheme: 'https', inspection: 'decrypted', source: 'proxy' })
    expect(service.detail(h2.id).tls).toMatchObject({ alpn: 'h2', upstreamProtocol: 'http/2' })

    // HTTP/1.1 inside a second tunnel.
    const plain = await connectTunnel(port, `${host}:443`)
    const secure = tlsConnect({ socket: plain, servername: host, ca: [ca], ALPNProtocols: ['http/1.1'] })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', () => resolve())
      secure.once('error', reject)
    })
    secure.write(`GET /generate_204?v=1 HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
    expect((await until(secure, 'HTTP/1.1 204')).toString('utf8')).toContain('204')
    secure.destroy()
    await eventually(() => service.listFlows({}).flows.some((flow) => flow.url.includes('generate_204?v=1') && flow.status === 204))
    const h1 = service.listFlows({}).flows.find((flow) => flow.url.includes('generate_204?v=1'))!
    expect(h1.protocol).toBe('http/1.1')
  })
})
