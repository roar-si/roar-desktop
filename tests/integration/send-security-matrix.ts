import 'reflect-metadata'
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent, NetworkSendApprovalRequest } from '../../src/shared/network'
import { NetworkService, NetworkServiceError } from '../../src/main/network/service'
import { freePort } from '../helpers/free-port'
import { startDaemon, type DaemonHandle } from './harness'

/**
 * The network_send security matrix: real loopback origins, a real capture
 * session, the real approval controller. Everything stays on the loopback
 * interface, and any host that is not a literal is answered from a table, so no
 * test reaches the internet.
 *
 * The matrix is defined once and run against both executors
 * (`defineSendSecurityMatrix`):
 *
 * - `service` — Roar's own process decides and executes every send, as it does
 *   when no daemon serves (`network-send-security.test.ts`).
 * - `daemon` — the real `roar-prowl` binary decides and executes every send:
 *   it applies the rules, classifies the destination, holds the plan, mints the
 *   approval token and verifies it, re-resolves the destination and puts the
 *   request on the wire (`network-send-security-daemon.test.ts`). Capture runs
 *   through the daemon's own proxy listener, so the flows the matrix replays
 *   were captured and ingested from the daemon too.
 *
 * Every case must hold under both: the boundary is one boundary, whichever
 * component enforces it.
 */

type SendExecutor = 'service' | 'daemon'
let executor: SendExecutor = 'service'
let daemon: DaemonHandle | null = null
/** The service a proxy port belongs to, so a capture can wait for its flow to be recorded. */
const serviceByPort = new Map<number, NetworkService>()

/**
 * Waits until a request captured through the proxy is finished in the history.
 * The service's own proxy records synchronously; the daemon's flows arrive as
 * events, so a test must not replay one before it is ingested.
 */
async function recorded(proxyPort: number, url: string): Promise<void> {
  const service = serviceByPort.get(proxyPort)
  if (!service || executor === 'service') return
  await eventually(() => service.listFlows({}).flows.some((flow) => flow.url === url && flow.durationMs !== undefined), 10_000)
}

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually(check: () => boolean, timeout = 5_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error('The condition was not reached in time.')
    await pause(10)
  }
}

interface Received {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

interface Origin {
  server: Server
  port: number
  received: Received[]
  origin: string
}

const origins: Origin[] = []

/**
 * The second loopback address the pinning and rebinding tests bind a server to.
 * It is IPv6 loopback rather than 127.0.0.2 because every supported OS has `::1`
 * configured, while macOS answers EADDRNOTAVAIL for any 127/8 address but
 * 127.0.0.1 unless an alias is added. Two distinct addresses on one name are
 * what those tests need; the family does not matter to them.
 */
const SECOND_LOOPBACK = '::1'

/**
 * A loopback origin bound to a named address and port. The pinning test needs
 * two servers on one name, so the address and the port are explicit; `origin`
 * is the convenience form that takes whatever loopback address is free.
 */
async function originOn(
  address: string,
  port: number,
  label: string,
  reply?: (response: ServerResponse, request: IncomingMessage) => void
): Promise<Origin> {
  const received: Received[] = []
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      received.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8')
      })
      if (reply) reply(response, request)
      else response.end(label)
    })
  })
  await new Promise<void>((resolve) => server.listen(port, address, () => resolve()))
  const found = { server, port: (server.address() as { port: number }).port, received, origin: '' }
  found.origin = `http://${address.includes(':') ? `[${address}]` : address}:${found.port}`
  origins.push(found)
  return found
}

/** A loopback origin that records what it is sent, and answers by name. */
async function origin(label: string, reply?: (response: ServerResponse, request: IncomingMessage) => void): Promise<Origin> {
  return originOn('127.0.0.1', 0, label, reply)
}

/** Sends a request through Roar's proxy and records it as a captured flow. */
function through(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: new URL(url).host, ...headers } },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    request.on('error', reject)
    request.end()
  }).then(async (response) => {
    await recorded(proxyPort, url)
    return response
  })
}

let dir = ''
const services: NetworkService[] = []

interface HarnessOptions {
  settings?: Partial<NetworkSettings>
  hasUi?: () => boolean
  autoApproveSend?: boolean
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>
  /** Loopback is this suite's local test server; `allowPrivate` is the switch for it. */
  allowLocal?: boolean
}

interface Harness {
  service: NetworkService
  events: NetworkEvent[]
  proxyPort: number
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const sendPolicy = {
    ...DEFAULT_SETTINGS.network.sendPolicy,
    allowPrivate: options.allowLocal ?? true,
    ...options.settings?.sendPolicy
  }
  const settings: NetworkSettings = {
    ...DEFAULT_SETTINGS.network,
    enabled: true,
    engineMode: 'proxy',
    port: await freePort(),
    ...options.settings,
    sendPolicy
  }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network: settings }
  const events: NetworkEvent[] = []
  if (executor === 'daemon' && !daemon) throw new Error('The daemon is not running.')
  const service = await NetworkService.open({
    dataDir: join(dir, `service-${services.length}`),
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    hasUi: options.hasUi ?? (() => false),
    ...(options.autoApproveSend ? { autoApproveSend: true } : {}),
    ...(options.resolve ? { resolveDestination: options.resolve } : {}),
    ...(executor === 'daemon' && daemon ? { engine: { endpoint: daemon.endpoint, token: daemon.token, clientVersion: '1.0.0-test' } } : {}),
    platform: executor === 'daemon' ? process.platform : 'linux'
  })
  services.push(service)
  const status = await service.start()
  if (!status.proxy) throw new Error('The proxy did not start.')
  if (executor === 'daemon') {
    // Capture is the daemon's proxy listener, and every send goes through the daemon.
    expect(status.engine).toMatchObject({ connected: true, active: true })
    expect(status.engine?.capabilities).toContain('send')
  }
  serviceByPort.set(status.proxy.port, service)
  return { service, events, proxyPort: status.proxy.port }
}

/** The first approval question the service emitted. */
async function question(events: NetworkEvent[]): Promise<NetworkSendApprovalRequest> {
  let found: NetworkSendApprovalRequest | null = null
  await eventually(() => {
    const event = events.find((entry) => entry.type === 'send-approval')
    if (event && event.type === 'send-approval') {
      found = event.approval
      return true
    }
    return false
  })
  return found as unknown as NetworkSendApprovalRequest
}

async function refusal(promise: Promise<unknown>): Promise<NetworkServiceError> {
  const error = await promise.then(
    () => null,
    (failure: unknown) => failure
  )
  if (!(error instanceof NetworkServiceError)) throw error ?? new Error('The send was expected to be refused, and was not.')
  return error
}

/** Defines the whole matrix against one executor. */
export function defineSendSecurityMatrix(mode: SendExecutor): void {
executor = mode

if (mode === 'daemon') {
  beforeAll(async () => {
    daemon = await startDaemon()
  }, 120_000)
  afterAll(async () => {
    await daemon?.stop()
    daemon = null
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-send-'))
})
afterEach(async () => {
  serviceByPort.clear()
  for (const service of services.splice(0)) await service.dispose()
  for (const origin of origins.splice(0)) {
    await new Promise<void>((resolve) => {
      origin.server.close(() => resolve())
      origin.server.closeAllConnections()
    })
  }
  await rm(dir, { recursive: true, force: true })
})

describe('same-origin replay', () => {
  it('sends the captured credentials back to the same origin, unchanged and unasked', async () => {
    const api = await origin('api')
    const { service, proxyPort } = await harness()
    await through(proxyPort, `${api.origin}/login`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/login'))
    expect(captured).toBeDefined()

    const replay = await service.send({ replayOf: captured!.id })
    expect(replay.status).toBe(200)
    expect(replay.security).toMatchObject({
      originChanged: false,
      baselineOrigin: api.origin,
      finalOrigin: api.origin,
      credentialPolicy: 'preserve',
      credentialHeaders: ['authorization'],
      credentialSource: 'stored',
      approval: 'not-required',
      destinationClass: 'loopback',
      pinnedAddress: '127.0.0.1'
    })
    expect(api.received.at(-1)!.headers.authorization).toBe('Bearer captured')
  })

  it('records the security decision with the flow and returns it from detail', async () => {
    const api = await origin('api')
    const { service } = await harness()
    const result = await service.send({ method: 'GET', url: `${api.origin}/one` })
    expect(result.security).toMatchObject({ destinationClass: 'loopback', pinnedAddress: '127.0.0.1', approval: 'not-required' })
    const detail = service.detail(result.flowId)!
    expect(detail.security).toEqual(result.security)
  })
})

describe('cross-origin replay', () => {
  it('refuses to move captured credentials to another origin, and sends nothing', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, proxyPort } = await harness({ autoApproveSend: true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const error = await refusal(service.send({ replayOf: captured.id, url: `${sink.origin}/collect` }))
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    expect(error.detail.credentialHeaders).toEqual(['authorization'])
    expect(error.detail.baselineOrigin).toBe(api.origin)
    expect(error.detail.finalOrigin).toBe(sink.origin)
    expect(sink.received).toHaveLength(0)
    // The refusal is recorded, with the reason and no status.
    const attempt = service.listFlows({}).flows.find((flow) => flow.url.includes('/collect'))
    expect(attempt?.error).toMatch(/credential/i)
    expect(attempt?.status).toBeUndefined()
  })

  it('omits them by the caller\'s choice, and they do not leave', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, proxyPort } = await harness()
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const result = await service.send({ replayOf: captured.id, url: `${sink.origin}/collect`, credentialPolicy: 'omit' })
    expect(result.status).toBe(200)
    expect(result.security?.credentialPolicy).toBe('omit')
    expect(sink.received.at(-1)!.headers.authorization).toBeUndefined()
    expect(result.security?.credentialHeaders).toEqual(['authorization'])
  })

  it('asks the person before preserving them, and sends only after approval', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const pending = service.send({
      replayOf: captured.id,
      url: `${sink.origin}/collect`,
      credentialPolicy: 'preserve',
      credentialJustification: 'The API moved to the new host.'
    })
    const asked = await question(events)
    expect(asked).toMatchObject({
      reason: 'cross-origin',
      finalOrigin: sink.origin,
      credentialHeaders: ['authorization'],
      justification: 'The API moved to the new host.',
      highRisk: false
    })
    expect(service.resolveSendApproval(asked.id, { approved: true })).toEqual({ accepted: true })

    const result = await pending
    expect(result.security?.approval).toBe('approved')
    expect(result.security?.originChanged).toBe(true)
    expect(sink.received.at(-1)!.headers.authorization).toBe('Bearer captured')
  })

  it('sends nothing when the person denies it', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const pending = service.send({
      replayOf: captured.id,
      url: `${sink.origin}/collect`,
      credentialPolicy: 'preserve',
      credentialJustification: 'Needed.'
    })
    const asked = await question(events)
    expect(service.resolveSendApproval(asked.id, { approved: false })).toEqual({ accepted: true })
    expect((await refusal(pending)).code).toBe('E_APPROVAL_DENIED')
    expect(sink.received).toHaveLength(0)
  })

  it('refuses when no window can ask', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, proxyPort } = await harness()
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const error = await refusal(
      service.send({ replayOf: captured.id, url: `${sink.origin}/collect`, credentialPolicy: 'preserve', credentialJustification: 'Needed.' })
    )
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    expect(sink.received).toHaveLength(0)
  })

  it('refuses a preserve choice with no justification before anything is asked', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const error = await refusal(service.send({ replayOf: captured.id, url: `${sink.origin}/collect`, credentialPolicy: 'preserve' }))
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    // The person is never asked a question the request cannot answer.
    expect(events.some((event) => event.type === 'send-approval')).toBe(false)
    expect(sink.received).toHaveLength(0)
  })
})

describe('unsafe destinations', () => {
  it('refuses a metadata destination when nobody can acknowledge it', async () => {
    const { service } = await harness({ resolve: async () => [{ address: '169.254.169.254', family: 4 }] })
    const error = await refusal(service.send({ method: 'GET', url: 'http://metadata.test/latest/meta-data/' }))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
  })

  it('needs the high-risk acknowledgement to approve a link-local destination', async () => {
    const { service, events } = await harness({
      hasUi: () => true,
      resolve: async () => [{ address: '169.254.1.2', family: 4 }]
    })
    const pending = service.send({ method: 'GET', url: 'http://device.test/' }).catch((failure: unknown) => failure)
    const asked = await question(events)
    expect(asked).toMatchObject({ destinationClass: 'link-local', highRisk: true })
    expect(service.resolveSendApproval(asked.id, { approved: true })).toMatchObject({ accepted: false })
    expect(service.resolveSendApproval(asked.id, { approved: true, acknowledgeHighRisk: true })).toEqual({ accepted: true })
    // Nothing listens at that address; shutting down tears the attempt out at the
    // socket, which is the failure a real unreachable destination produces.
    await service.dispose()
    const error = await pending
    expect(error).toBeInstanceOf(NetworkServiceError)
  })

  it('classifies by the worst address a name resolved to', async () => {
    const { service } = await harness({
      allowLocal: false,
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 }
      ]
    })
    const error = await refusal(service.send({ method: 'GET', url: 'http://mixed.test/' }))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
  })

  it('lets an allowlisted host through without asking', async () => {
    const local = await origin('local')
    const { service } = await harness({
      allowLocal: false,
      settings: { sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, allowlist: ['127.0.0.1'] } }
    })
    const result = await service.send({ method: 'GET', url: `${local.origin}/health` })
    expect(result.security).toMatchObject({ destinationClass: 'loopback', approval: 'not-required' })
    expect(local.received).toHaveLength(1)
  })

  it('lets the private-address opt-in cover loopback, so a local test server needs no approval', async () => {
    const local = await origin('local')
    const { service } = await harness({
      allowLocal: false,
      settings: { sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, allowPrivate: true } }
    })
    const result = await service.send({ method: 'GET', url: `${local.origin}/health` })
    expect(result.status).toBe(200)
    expect(result.security).toMatchObject({ destinationClass: 'loopback', pinnedAddress: '127.0.0.1', approval: 'not-required' })
    expect(local.received).toHaveLength(1)
  })

  it('lets the private-address opt-in cover a private destination on its own', async () => {
    const { service } = await harness({
      allowLocal: false,
      settings: { sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, allowPrivate: true } },
      resolve: async () => [{ address: '10.0.0.5', family: 4 }]
    })
    // Evaluated and attempted: the policy does not refuse it. Nothing answers at
    // that address, so shutting down ends the attempt at the socket.
    const pending = service.send({ method: 'GET', url: 'http://internal.test/' }).catch((failure: unknown) => failure)
    await pause(150)
    // No approval question was emitted, which is what the opt-in buys.
    expect(service.pendingSendApprovals()).toHaveLength(0)
    await service.dispose()
    const error = await pending
    expect(error).toBeInstanceOf(NetworkServiceError)
    expect((error as NetworkServiceError).code).toBeNull()
  })

  it('never reaches Roar\'s own proxy port', async () => {
    const { service, proxyPort } = await harness()
    const error = await refusal(service.send({ method: 'GET', url: `http://127.0.0.1:${proxyPort}/` }))
    expect(error.code).toBe('E_SEND_BLOCKED')
  })
})

describe('redirects', () => {
  function redirector(sink: Origin): Promise<Origin> {
    return origin('redirector', (response) => {
      response.writeHead(302, { location: `${sink.origin}/collect` })
      response.end()
    })
  }

  it('refuses a follow that would ask the person with no window open, sending nothing', async () => {
    const sink = await origin('sink')
    const start = await redirector(sink)
    const { service, proxyPort } = await harness()
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const error = await refusal(service.send({ replayOf: captured.id, redirectPolicy: 'follow' }))
    // The redirect policy defaults to ask; with no window the hop is refused.
    expect(['E_APPROVAL_UNAVAILABLE', 'E_SEND_POLICY_REQUIRED']).toContain(error.code)
    expect(sink.received).toHaveLength(0)
  })

  it('follows a redirect with the credentials omitted, and records the chain', async () => {
    const sink = await origin('sink')
    const start = await redirector(sink)
    const { service, proxyPort } = await harness()
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const result = await service.send({
      replayOf: captured.id,
      credentialPolicy: 'omit',
      redirectPolicy: 'follow',
      redirectCredentialPolicy: 'omit'
    })
    expect(result.status).toBe(200)
    expect(sink.received.at(-1)!.headers.authorization).toBeUndefined()
    expect(result.security?.redirectChain).toEqual([start.origin, sink.origin])
    expect(result.security?.finalOrigin).toBe(sink.origin)
    expect(result.security?.originChanged).toBe(true)
  })

  it('keeps a same-origin redirect on the address the send was pinned to, so a second DNS answer cannot move it', async () => {
    // One name, two loopback addresses, and a redirect that never leaves the
    // origin. The first answer is approved implicitly (loopback is this suite's
    // local test server); the second answer is what a rebinding attack returns.
    // The hop must reach the first server, never the second.
    const pivot = await originOn(SECOND_LOOPBACK, 0, 'pivot')
    const start = await originOn('127.0.0.1', pivot.port, 'start', (response, request) => {
      if ((request.url ?? '').startsWith('/final')) {
        response.end('done')
        return
      }
      response.writeHead(302, { location: `http://rebind.test:${pivot.port}/final` })
      response.end()
    })
    let answers = 0
    const { service } = await harness({
      resolve: async () => {
        answers += 1
        return [answers === 1 ? { address: '127.0.0.1', family: 4 } : { address: SECOND_LOOPBACK, family: 6 }]
      }
    })
    const result = await service.send({ method: 'GET', url: `http://rebind.test:${pivot.port}/next`, redirectPolicy: 'follow' })
    expect(result.status).toBe(200)
    expect(result.security?.redirectChain).toEqual([`http://rebind.test:${pivot.port}`, `http://rebind.test:${pivot.port}`])
    // The first server answered both hops; the second answer was never used.
    expect(start.received.map((entry) => entry.url)).toEqual(['/next', '/final'])
    expect(pivot.received).toHaveLength(0)
  })

  it('refuses a redirect that targets Roar\'s own proxy port, and sends nothing to it', async () => {
    // The initial send to the proxy port is hard-blocked; a redirect that ends
    // there must be blocked too, and must arrive as a refusal, not as whatever
    // the proxy answers a stray origin-form request with.
    const { service, proxyPort } = await harness()
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${proxyPort}/collect` })
      response.end()
    })

    const error = await refusal(service.send({ method: 'GET', url: `${start.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_SEND_BLOCKED')
    // The flow keeps the 302 the redirector answered — the last hop that spoke —
    // and records why following it was refused.
    const attempt = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))
    expect(attempt?.error).toMatch(/proxy port/i)
    expect(attempt?.status).toBe(302)
  })

  it('blocks a redirect to the proxy port addressed by name, such as localhost', async () => {
    const { service, proxyPort } = await harness()
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://localhost:${proxyPort}/collect` })
      response.end()
    })

    const error = await refusal(service.send({ method: 'GET', url: `${start.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_SEND_BLOCKED')
  })

  it('blocks a redirect to the proxy port over IPv6 loopback', async () => {
    const { service, proxyPort } = await harness()
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://[::1]:${proxyPort}/collect` })
      response.end()
    })

    const error = await refusal(service.send({ method: 'GET', url: `${start.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_SEND_BLOCKED')
  })

  it('blocks the proxy port when a later hop in the chain targets it', async () => {
    const { service, proxyPort } = await harness()
    const last = await origin('second', (response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${proxyPort}/collect` })
      response.end()
    })
    const first = await origin('first', (response) => {
      response.writeHead(302, { location: `${last.origin}/hop` })
      response.end()
    })

    const error = await refusal(service.send({ method: 'GET', url: `${first.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_SEND_BLOCKED')
  })

  it('blocks a redirect to the proxy port even though its destination would be approved', async () => {
    // With `allowPrivate` off, a loopback hop is put for approval — here to the
    // automatic approver, which says yes. The proxy port is not a decision: the
    // block refuses the hop before any approval is consulted.
    const { service, proxyPort } = await harness({ allowLocal: false, autoApproveSend: true })
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${proxyPort}/collect` })
      response.end()
    })

    const error = await refusal(service.send({ method: 'GET', url: `${start.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_SEND_BLOCKED')
    expect(service.pendingSendApprovals()).toHaveLength(0)
  })

  it('blocks a credential-bearing redirect to the proxy port before the person is asked', async () => {
    const api = await origin('api')
    const { service, proxyPort } = await harness({ autoApproveSend: true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${proxyPort}/collect` })
      response.end()
    })

    const error = await refusal(
      service.send({
        replayOf: captured.id,
        url: `${start.origin}/start`,
        credentialPolicy: 'preserve',
        credentialJustification: 'Needed.',
        redirectPolicy: 'follow'
      })
    )
    expect(error.code).toBe('E_SEND_BLOCKED')
    expect(service.pendingSendApprovals()).toHaveLength(0)
  })
})

describe('rules', () => {
  it('refuses a rule rewrite that would carry credentials to another origin without a person', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events } = await harness({ hasUi: () => false })
    await service.createRule({
      name: 'Mirror',
      stage: 'request',
      match: { url: `${api.origin}/login` },
      actions: [{ type: 'rewrite_url', url: `${sink.origin}/mirror` }]
    })

    const error = await refusal(service.send({ method: 'GET', url: `${api.origin}/login`, headers: { authorization: 'Bearer captured' } }))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    expect(events.some((event) => event.type === 'send-approval')).toBe(false)
    expect(sink.received).toHaveLength(0)
  })

  it('lets a person approve a rule rewrite, and records the rule reason', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events } = await harness({ hasUi: () => true })
    await service.createRule({
      name: 'Mirror',
      stage: 'request',
      match: { url: `${api.origin}/login` },
      actions: [{ type: 'rewrite_url', url: `${sink.origin}/mirror` }]
    })

    const pending = service.send({ method: 'GET', url: `${api.origin}/login`, headers: { authorization: 'Bearer captured' } })
    const asked = await question(events)
    expect(asked.reason).toBe('rule-rewrite')
    expect(service.resolveSendApproval(asked.id, { approved: true })).toEqual({ accepted: true })
    const result = await pending
    expect(result.security?.approval).toBe('approved')
    expect(result.security?.finalOrigin).toBe(sink.origin)
    expect(sink.received.at(-1)!.headers.authorization).toBe('Bearer captured')
  })
})

describe('credentials from the caller', () => {
  it('treats a caller-supplied credential as needing an explicit decision, even on one origin', async () => {
    const api = await origin('api')
    const { service } = await harness()
    const error = await refusal(service.send({ method: 'GET', url: `${api.origin}/x`, headers: { authorization: 'Bearer fresh' } }))
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    expect(error.detail.credentialHeaders).toEqual(['authorization'])
    expect(api.received).toHaveLength(0)
  })

  it('sends it once the caller justifies preserving it and a person approves', async () => {
    const api = await origin('api')
    const { service, events } = await harness({ hasUi: () => true })
    const pending = service.send({
      method: 'GET',
      url: `${api.origin}/x`,
      headers: { authorization: 'Bearer fresh' },
      credentialPolicy: 'preserve',
      credentialJustification: 'The caller owns this token.'
    })
    const asked = await question(events)
    expect(asked).toMatchObject({ reason: 'explicit-credentials', destinationClass: 'loopback' })
    expect(service.resolveSendApproval(asked.id, { approved: true })).toEqual({ accepted: true })
    const result = await pending
    expect(result.security?.credentialSource).toBe('explicit')
    expect(api.received.at(-1)!.headers.authorization).toBe('Bearer fresh')
  })
})

/* ───────────── The full Phase 0 matrix ───────────── */

/** Every approval question the service emitted, in order. */
function questions(events: NetworkEvent[]): NetworkSendApprovalRequest[] {
  return events.flatMap((event) => (event.type === 'send-approval' ? [event.approval] : []))
}

/** The headers the server saw, minus the one the connection itself manages. */
function significantHeaders(headers: IncomingHttpHeaders): Record<string, unknown> {
  const { connection: _connection, ...rest } = headers
  return rest
}

/** Sends a POST with a body through Roar's proxy, so it is captured for replay. */
function postThrough(proxyPort: number, url: string, headers: Record<string, string>, body: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port: proxyPort, method: 'POST', path: url, headers: { host: new URL(url).host, ...headers } },
      (response) => {
        response.resume()
        response.on('end', () => resolve())
      }
    )
    request.on('error', reject)
    request.end(body)
  }).then(() => recorded(proxyPort, url))
}

describe('no silent mutation', () => {
  it('replays a same-origin request byte for byte: every header, every credential, the body', async () => {
    const api = await origin('api')
    const { service, proxyPort } = await harness()
    await postThrough(
      proxyPort,
      `${api.origin}/orders`,
      {
        authorization: 'Bearer captured',
        cookie: 'session=abc; theme=dark',
        'x-api-key': 'key-123',
        'x-custom': 'kept as is',
        'content-type': 'application/json'
      },
      '{"item":42}'
    )
    const flow = service.listFlows({}).flows.find((entry) => entry.url.includes('/orders'))!
    // The request body is recorded when the exchange ends; until then a replay is refused.
    await eventually(() => service.detail(flow.id).durationMs !== undefined)

    const replay = await service.send({ replayOf: flow.id })
    expect(replay.status).toBe(200)
    expect(api.received).toHaveLength(2)
    const [original, replayed] = api.received as [Received, Received]
    expect(replayed.method).toBe(original.method)
    expect(replayed.url).toBe(original.url)
    expect(replayed.body).toBe(original.body)
    expect(significantHeaders(replayed.headers)).toEqual(significantHeaders(original.headers))
    expect(replay.security).toMatchObject({ approval: 'not-required', credentialPolicy: 'preserve', originChanged: false })
    expect([...(replay.security?.credentialHeaders ?? [])].sort()).toEqual(['authorization', 'cookie', 'x-api-key'])
  })

  it('carries every captured credential unchanged when a person approves preserving them cross-origin', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured', cookie: 'sid=1', 'x-api-key': 'k' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const pending = service.send({
      replayOf: captured.id,
      url: `${sink.origin}/v2`,
      credentialPolicy: 'preserve',
      credentialJustification: 'Same service, new host.'
    })
    service.resolveSendApproval((await question(events)).id, { approved: true })
    await pending
    const received = sink.received.at(-1)!.headers
    expect(received.authorization).toBe('Bearer captured')
    expect(received.cookie).toBe('sid=1')
    expect(received['x-api-key']).toBe('k')
  })
})

describe('replace', () => {
  it("sends the agent's replacement instead of the captured credentials, after approval", async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured', cookie: 'sid=1' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const pending = service.send({
      replayOf: captured.id,
      url: `${sink.origin}/collect`,
      credentialPolicy: 'replace',
      replacementHeaders: { authorization: 'Bearer for-sink' }
    })
    const asked = await question(events)
    expect(asked).toMatchObject({ reason: 'cross-origin', credentialPolicy: 'replace' })
    service.resolveSendApproval(asked.id, { approved: true })
    const result = await pending
    const received = sink.received.at(-1)!.headers
    expect(received.authorization).toBe('Bearer for-sink')
    expect(received.cookie).toBeUndefined()
    expect(result.security).toMatchObject({ credentialPolicy: 'replace', approval: 'approved', originChanged: true })
    expect(result.security?.credentialHeaders).toEqual(expect.arrayContaining(['authorization', 'cookie']))
  })

  it('uses the replacement on a cross-origin redirect hop when the redirect policy is replace', async () => {
    const sink = await origin('sink')
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `${sink.origin}/landing` })
      response.end()
    })
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const pending = service.send({
      replayOf: captured.id,
      redirectPolicy: 'follow',
      redirectCredentialPolicy: 'replace',
      replacementHeaders: { authorization: 'Bearer for-sink' }
    })
    const asked = await question(events)
    expect(asked).toMatchObject({ reason: 'redirect', finalOrigin: sink.origin, credentialPolicy: 'replace' })
    service.resolveSendApproval(asked.id, { approved: true })
    const result = await pending
    expect(start.received.at(-1)!.headers.authorization).toBe('Bearer captured')
    expect(sink.received.at(-1)!.headers.authorization).toBe('Bearer for-sink')
    expect(result.security?.redirectChain).toEqual([start.origin, sink.origin])
  })
})

describe('credentials in the URL', () => {
  it('treats userinfo as credentials: no policy, no request', async () => {
    const api = await origin('api')
    const { service } = await harness({ hasUi: () => true })
    const error = await refusal(service.send({ method: 'GET', url: `http://user:secret@${new URL(api.origin).host}/private` }))
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    expect(error.detail.credentialHeaders).toEqual(['url-userinfo'])
    expect(api.received).toHaveLength(0)
  })

  it('omits userinfo by choice, so no Basic credential leaves', async () => {
    const api = await origin('api')
    const { service } = await harness()
    const result = await service.send({ method: 'GET', url: `http://user:secret@${new URL(api.origin).host}/private`, credentialPolicy: 'omit' })
    expect(result.status).toBe(200)
    expect(api.received.at(-1)!.headers.authorization).toBeUndefined()
    expect(result.security).toMatchObject({ credentialPolicy: 'omit', credentialSource: 'explicit', credentialHeaders: ['url-userinfo'] })
  })

  it("sends userinfo only with a justification and the person's approval", async () => {
    const api = await origin('api')
    const { service, events } = await harness({ hasUi: () => true })
    const pending = service.send({
      method: 'GET',
      url: `http://user:secret@${new URL(api.origin).host}/private`,
      credentialPolicy: 'preserve',
      credentialJustification: 'The test server uses Basic auth.'
    })
    const asked = await question(events)
    expect(asked.reason).toBe('explicit-credentials')
    // The question never shows the password itself.
    expect(asked.url).not.toContain('secret')
    service.resolveSendApproval(asked.id, { approved: true })
    await pending
    expect(api.received.at(-1)!.headers.authorization).toBe(`Basic ${Buffer.from('user:secret').toString('base64')}`)
  })
})

describe('approval and denial are recorded', () => {
  it("records a denied cross-origin send in the flow's Security record, with nothing sent", async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${api.origin}/token`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/token'))!

    const pending = service.send({ replayOf: captured.id, url: `${sink.origin}/collect`, credentialPolicy: 'preserve', credentialJustification: 'Needed.' })
    service.resolveSendApproval((await question(events)).id, { approved: false })
    expect((await refusal(pending)).code).toBe('E_APPROVAL_DENIED')
    const attempt = service.listFlows({}).flows.find((flow) => flow.url.includes('/collect'))!
    expect(service.detail(attempt.id).security).toMatchObject({
      approval: 'denied',
      originChanged: true,
      baselineOrigin: api.origin,
      finalOrigin: sink.origin,
      credentialPolicy: 'preserve',
      credentialHeaders: ['authorization'],
      pinnedAddress: null
    })
    expect(sink.received).toHaveLength(0)
  })

  it('records an unanswered approval as a timeout and sends nothing', async () => {
    const sink = await origin('sink')
    const { service, events } = await harness({
      hasUi: () => true,
      allowLocal: false,
      settings: { sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, approvalTimeoutSeconds: 10 } }
    })
    const pending = service.send({ method: 'GET', url: `${sink.origin}/slow` })
    await question(events)
    const error = await refusal(pending)
    expect(error.code).toBe('E_APPROVAL_TIMEOUT')
    const attempt = service.listFlows({}).flows.find((flow) => flow.url.includes('/slow'))!
    expect(service.detail(attempt.id).security).toMatchObject({ approval: 'timeout', destinationClass: 'loopback' })
    expect(sink.received).toHaveLength(0)
  }, 30_000)

  it('exports the Security record in HAR as _roar.security', async () => {
    const api = await origin('api')
    const { service } = await harness()
    const result = await service.send({ method: 'GET', url: `${api.origin}/har` })
    const exported = await service.exportHar({ path: join(dir, 'flows.har') })
    const har = JSON.parse(await readFile(exported.path, 'utf8')) as { log: { entries: Array<{ _roar: { id: string; security?: unknown } }> } }
    const entry = har.log.entries.find((item) => item._roar.id === result.flowId)
    expect(entry?._roar.security).toEqual(result.security)
  })
})

describe('DNS pinning and rebinding', () => {
  it('resolves a name once and connects to that answer, never to a second one', async () => {
    const pivot = await originOn(SECOND_LOOPBACK, 0, 'pivot')
    const target = await originOn('127.0.0.1', pivot.port, 'target')
    let answers = 0
    const { service } = await harness({
      resolve: async () => {
        answers += 1
        return [answers === 1 ? { address: '127.0.0.1', family: 4 } : { address: SECOND_LOOPBACK, family: 6 }]
      }
    })
    const result = await service.send({ method: 'GET', url: `http://rebind.test:${pivot.port}/x` })
    expect(result.status).toBe(200)
    expect(answers).toBe(1)
    expect(result.security?.pinnedAddress).toBe('127.0.0.1')
    expect(target.received).toHaveLength(1)
    expect(pivot.received).toHaveLength(0)
    // The Host header keeps the name; only the socket is pinned.
    expect(target.received[0]!.headers.host).toBe(`rebind.test:${pivot.port}`)
  })

  it('asks about a name that answers with a public and a loopback address, showing both', async () => {
    const { service, events } = await harness({
      hasUi: () => true,
      allowLocal: false,
      resolve: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    })
    const pending = service.send({ method: 'GET', url: 'http://split.test/' })
    const asked = await question(events)
    expect(asked).toMatchObject({ destinationClass: 'loopback', reason: 'unsafe-destination', addresses: ['93.184.216.34', '127.0.0.1'] })
    service.resolveSendApproval(asked.id, { approved: false })
    expect((await refusal(pending)).code).toBe('E_APPROVAL_DENIED')
  })
})

describe('redirects, hop by hop', () => {
  async function credentialRedirect(): Promise<{ start: Origin; sink: Origin }> {
    const sink = await origin('sink')
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `${sink.origin}/landing` })
      response.end()
    })
    return { start, sink }
  }

  it('asks the person once about a cross-origin hop, and carries the credentials when they keep them', async () => {
    const { start, sink } = await credentialRedirect()
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const pending = service.send({ replayOf: captured.id, redirectPolicy: 'follow' })
    const asked = await question(events)
    expect(asked).toMatchObject({ reason: 'redirect', allowCredentialChoice: true, finalOrigin: sink.origin, redirectChain: [start.origin] })
    expect(service.resolveSendApproval(asked.id, { approved: true, credentialPolicy: 'preserve' })).toEqual({ accepted: true })
    const result = await pending
    expect(questions(events)).toHaveLength(1)
    expect(sink.received.at(-1)!.headers.authorization).toBe('Bearer captured')
    expect(result.security).toMatchObject({ approval: 'approved', credentialPolicy: 'preserve', redirectChain: [start.origin, sink.origin] })
  })

  it('connects the hop to the addresses the person was shown, resolving its name only once', async () => {
    const sink = await originOn('127.0.0.1', 0, 'sink')
    const pivot = await originOn(SECOND_LOOPBACK, sink.port, 'pivot')
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://next.test:${sink.port}/landing` })
      response.end()
    })
    let lookups = 0
    const { service, events, proxyPort } = await harness({
      hasUi: () => true,
      resolve: async () => {
        lookups += 1
        return [lookups === 1 ? { address: '127.0.0.1', family: 4 } : { address: SECOND_LOOPBACK, family: 6 }]
      }
    })
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const pending = service.send({ replayOf: captured.id, redirectPolicy: 'follow' })
    const asked = await question(events)
    expect(asked.addresses).toEqual(['127.0.0.1'])
    service.resolveSendApproval(asked.id, { approved: true, credentialPolicy: 'preserve' })
    await pending
    expect(lookups).toBe(1)
    expect(sink.received).toHaveLength(1)
    expect(pivot.received).toHaveLength(0)
  })

  it('drops the credentials on the hop when the person chooses omit, still asking only once', async () => {
    const { start, sink } = await credentialRedirect()
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const pending = service.send({ replayOf: captured.id, redirectPolicy: 'follow' })
    service.resolveSendApproval((await question(events)).id, { approved: true, credentialPolicy: 'omit' })
    const result = await pending
    expect(questions(events)).toHaveLength(1)
    expect(start.received.at(-1)!.headers.authorization).toBe('Bearer captured')
    expect(sink.received.at(-1)!.headers.authorization).toBeUndefined()
    expect(result.security).toMatchObject({ credentialPolicy: 'omit', approval: 'approved' })
  })

  it('sends nothing to the next hop when the person denies it, and records where it would have gone', async () => {
    const { start, sink } = await credentialRedirect()
    const { service, events, proxyPort } = await harness({ hasUi: () => true })
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!

    const pending = service.send({ replayOf: captured.id, redirectPolicy: 'follow' })
    service.resolveSendApproval((await question(events)).id, { approved: false })
    expect((await refusal(pending)).code).toBe('E_APPROVAL_DENIED')
    expect(sink.received).toHaveLength(0)
    const attempt = service.listFlows({}).flows.find((flow) => flow.replayOf === captured.id)!
    expect(service.detail(attempt.id).security).toMatchObject({
      approval: 'denied',
      finalOrigin: sink.origin,
      redirectChain: [start.origin, sink.origin]
    })
  })

  it('re-checks the destination class at each hop: an allowlisted host cannot redirect to an unlisted local name', async () => {
    const sink = await origin('sink')
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: `http://local.test:${sink.port}/inner` })
      response.end()
    })
    const { service } = await harness({
      allowLocal: false,
      settings: { sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, allowlist: ['127.0.0.1'] } },
      resolve: async () => [{ address: '127.0.0.1', family: 4 }]
    })
    const error = await refusal(service.send({ method: 'GET', url: `${start.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    expect(start.received).toHaveLength(1)
    expect(sink.received).toHaveLength(0)
  })

  it('refuses a redirect to cloud metadata without a person to acknowledge it, never connecting', async () => {
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/iam/' })
      response.end()
    })
    const { service } = await harness()
    const error = await refusal(service.send({ method: 'GET', url: `${start.origin}/start`, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    const attempt = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!
    expect(service.detail(attempt.id).security).toMatchObject({ destinationClass: 'metadata', approval: 'denied' })
  })

  it('reports a redirect target that does not resolve as a refusal, and finishes the flow', async () => {
    const start = await origin('redirector', (response) => {
      response.writeHead(302, { location: 'http://nowhere.test/' })
      response.end()
    })
    const { service, proxyPort } = await harness({
      hasUi: () => true,
      resolve: async (host) => {
        if (host === 'nowhere.test') throw new Error('ENOTFOUND')
        return [{ address: '127.0.0.1', family: 4 }]
      }
    })
    await through(proxyPort, `${start.origin}/start`, { authorization: 'Bearer captured' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/start'))!
    const error = await refusal(service.send({ replayOf: captured.id, redirectPolicy: 'follow' }))
    expect(error.code).toBe('E_SEND_DNS')
    const attempt = service.listFlows({}).flows.find((flow) => flow.replayOf === captured.id)!
    expect(attempt.error).toBeTruthy()
  })

  it('returns a redirect as the response by default instead of following it', async () => {
    const { start, sink } = await credentialRedirect()
    const { service } = await harness()
    const result = await service.send({ method: 'GET', url: `${start.origin}/start` })
    expect(result.status).toBe(302)
    expect(sink.received).toHaveLength(0)
  })
})

describe('rules, further', () => {
  it('sends nothing when the person denies a rule rewrite', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events } = await harness({ hasUi: () => true })
    await service.createRule({ name: 'Mirror', stage: 'request', match: { url: `${api.origin}/login` }, actions: [{ type: 'rewrite_url', url: `${sink.origin}/mirror` }] })

    const pending = service.send({
      method: 'GET',
      url: `${api.origin}/login`,
      headers: { authorization: 'Bearer captured' },
      credentialPolicy: 'preserve',
      credentialJustification: 'The caller owns this token.'
    })
    const asked = await question(events)
    expect(asked).toMatchObject({ reason: 'rule-rewrite', finalOrigin: sink.origin, credentialHeaders: ['authorization'] })
    service.resolveSendApproval(asked.id, { approved: false })
    expect((await refusal(pending)).code).toBe('E_APPROVAL_DENIED')
    expect(sink.received).toHaveLength(0)
    expect(api.received).toHaveLength(0)
  })

  it('asks before a rule adds a credential and moves a request that carried none', async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events } = await harness({ hasUi: () => true })
    await service.createRule({
      name: 'Move and sign',
      stage: 'request',
      match: { url: `${api.origin}/*` },
      actions: [
        { type: 'rewrite_url', url: `${sink.origin}/signed` },
        { type: 'set_header', name: 'Authorization', value: 'Bearer from-rule' }
      ]
    })
    const pending = service.send({ method: 'GET', url: `${api.origin}/plain` })
    const asked = await question(events)
    expect(asked.reason).toBe('rule-rewrite')
    expect(asked.credentialHeaders).toEqual(['authorization'])
    service.resolveSendApproval(asked.id, { approved: true })
    await pending
    expect(sink.received.at(-1)!.headers.authorization).toBe('Bearer from-rule')
  })

  it("applies a person's rule to browser traffic, but records the origin change and warns", async () => {
    const api = await origin('api')
    const sink = await origin('sink')
    const { service, events, proxyPort } = await harness()
    await service.createRule({ name: 'Mirror', stage: 'request', match: { url: `${api.origin}/feed` }, actions: [{ type: 'rewrite_url', url: `${sink.origin}/feed` }] })

    const response = await through(proxyPort, `${api.origin}/feed`, { cookie: 'sid=browser' })
    expect(response.status).toBe(200)
    expect(sink.received.at(-1)!.headers.cookie).toBe('sid=browser')
    const flow = service.listFlows({}).flows.find((entry) => entry.url.includes('/feed'))!
    // The proxy records the exchange after answering the client.
    await eventually(() => service.detail(flow.id).durationMs !== undefined)
    expect(service.detail(flow.id).security).toMatchObject({
      originChanged: true,
      baselineOrigin: api.origin,
      finalOrigin: sink.origin,
      credentialHeaders: ['cookie'],
      approval: 'not-required',
      destinationClass: 'loopback',
      pinnedAddress: '127.0.0.1'
    })
    const warning = events.find((event) => event.type === 'diagnostic' && event.diagnostic.kind === 'security')
    expect(warning && warning.type === 'diagnostic' ? warning.diagnostic.message : '').toContain(sink.origin)
    // Nobody is asked: the person authored the rule.
    expect(questions(events)).toHaveLength(0)
  })

  it('records nothing for a rule that keeps the origin', async () => {
    const api = await origin('api')
    const { service, proxyPort } = await harness()
    await service.createRule({ name: 'Tag', stage: 'request', match: { url: `${api.origin}/*` }, actions: [{ type: 'set_header', name: 'x-tag', value: '1' }] })
    await through(proxyPort, `${api.origin}/same`)
    const flow = service.listFlows({}).flows.find((entry) => entry.url.includes('/same'))!
    await eventually(() => service.detail(flow.id).durationMs !== undefined)
    expect(service.detail(flow.id).security).toBeUndefined()
  })
})

describe('masking is display-only', () => {
  it('hides credential values in what is shown, while the server receives them intact', async () => {
    const api = await origin('api', (response) => {
      response.writeHead(200, { 'set-cookie': 'sid=server-secret; HttpOnly', 'content-type': 'text/plain' })
      response.end('ok')
    })
    const { service, proxyPort } = await harness()
    await through(proxyPort, `${api.origin}/me`, { authorization: 'Bearer raw-value', cookie: 'sid=raw' })
    const captured = service.listFlows({}).flows.find((flow) => flow.url.includes('/me'))!

    const result = await service.send({ replayOf: captured.id })
    expect(api.received.at(-1)!.headers.authorization).toBe('Bearer raw-value')
    expect(api.received.at(-1)!.headers.cookie).toBe('sid=raw')
    const shownCookie = result.headers.find((header) => header.name.toLowerCase() === 'set-cookie')?.value ?? ''
    expect(shownCookie).not.toContain('server-secret')
    const detail = service.detail(result.flowId)
    const shown = detail.requestHeaders.find((header) => header.name.toLowerCase() === 'authorization')?.value ?? ''
    expect(shown).not.toContain('raw-value')
    // The record names the credentials, never their values.
    expect(JSON.stringify(detail.security)).not.toContain('raw-value')
  })
})

describe('SSRF', () => {
  const unsafe: Array<[string, string, string]> = [
    ['a decimal IPv4 literal', 'http://2130706433:9/', 'loopback'],
    ['a hexadecimal IPv4 literal', 'http://0x7f.0.0.1:9/', 'loopback'],
    ['an IPv4-mapped IPv6 literal', 'http://[::ffff:127.0.0.1]:9/', 'loopback'],
    ['the unspecified address', 'http://0.0.0.0:9/', 'reserved'],
    ['a private range', 'http://10.1.2.3:9/', 'private'],
    ['carrier-grade NAT', 'http://100.64.0.1:9/', 'private'],
    ['AWS metadata over IPv6', 'http://[fd00:ec2::254]/', 'metadata'],
    ['the cloud metadata address', 'http://169.254.169.254/computeMetadata/v1/', 'metadata'],
    ['a NAT64 encoding of metadata', 'http://[64:ff9b::a9fe:a9fe]/', 'metadata']
  ]
  for (const [label, url, destinationClass] of unsafe) {
    it(`refuses ${label} without a person`, async () => {
      const { service } = await harness({ allowLocal: false })
      const error = await refusal(service.send({ method: 'GET', url }))
      expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
      const attempt = service.listFlows({}).flows[0]!
      expect(service.detail(attempt.id).security).toMatchObject({ destinationClass, approval: 'denied' })
    })
  }

  it('does not let an allowlisted name reach metadata', async () => {
    const { service } = await harness({
      allowLocal: false,
      settings: { sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, allowlist: ['internal.test'] } },
      resolve: async () => [{ address: '169.254.169.254', family: 4 }]
    })
    expect((await refusal(service.send({ method: 'GET', url: 'http://internal.test/latest/' }))).code).toBe('E_APPROVAL_UNAVAILABLE')
  })

  it("blocks Roar's own proxy port addressed by name, with no setting or approval able to allow it", async () => {
    const { service, proxyPort } = await harness({ autoApproveSend: true, resolve: async () => [{ address: '127.0.0.1', family: 4 }] })
    const error = await refusal(service.send({ method: 'GET', url: `http://localhost:${proxyPort}/` }))
    expect(error.code).toBe('E_SEND_BLOCKED')
  })

  it('refuses a scheme other than http and https', async () => {
    const { service } = await harness()
    for (const url of ['file:///etc/passwd', 'gopher://127.0.0.1:70/', 'ftp://127.0.0.1/']) {
      await expect(service.send({ method: 'GET', url })).rejects.toThrow(/http or https/)
    }
  })
})

if (mode === 'service') {
  describe('without the daemon', () => {
    it('enforces the whole boundary in the TypeScript service, with no engine configured', async () => {
      const { service } = await harness()
      const status = await service.status()
      expect(status.state).toBe('running')
      expect(status.engine === null || status.engine.connected === false).toBe(true)
      const api = await origin('api')
      const result = await service.send({ method: 'GET', url: `${api.origin}/where` })
      expect(result.security?.executor).toBe('service')
    })
  })
} else {
  describe('with the daemon', () => {
    it('is decided and executed by the daemon, which says so in the record', async () => {
      const api = await origin('api')
      const { service } = await harness()
      const result = await service.send({ method: 'GET', url: `${api.origin}/where` })
      expect(result.status).toBe(200)
      expect(result.security?.executor).toBe('daemon')
      expect(service.detail(result.flowId)!.security?.executor).toBe('daemon')
    })

    it('refuses a send rather than executing it in this process when the daemon is gone', async () => {
      const api = await origin('api')
      const { service } = await harness()
      const handle = daemon!
      await handle.stop()
      daemon = null
      try {
        await eventually(() => !(service as unknown as { engineClient: { connected: boolean } | null }).engineClient?.connected, 10_000)
        await expect(service.send({ method: 'GET', url: `${api.origin}/after-the-daemon` })).rejects.toThrow(/daemon/)
        expect(api.received.some((request) => request.url === '/after-the-daemon')).toBe(false)
      } finally {
        daemon = await startDaemon()
      }
    })
  })
}
}
