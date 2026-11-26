import 'reflect-metadata'
import { createServer as createHttpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent, NetworkSendApprovalRequest } from '../../src/shared/network'
import { NetworkService, NetworkServiceError } from '../../src/main/network/service'

/**
 * The security boundary as the service enforces it: real loopback origins, a
 * real capture session, the real approval controller. Everything stays on the
 * loopback interface, and any host that is not a literal is answered from a
 * table, so no test reaches the internet.
 */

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
  found.origin = `http://${address}:${found.port}`
  origins.push(found)
  return found
}

/** A loopback origin that records what it is sent, and answers by name. */
async function origin(label: string, reply?: (response: ServerResponse, request: IncomingMessage) => void): Promise<Origin> {
  return originOn('127.0.0.1', 0, label, reply)
}

/** Sends a request through Roar's proxy and records it as a captured flow. */
function through(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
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
  const settings: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, ...options.settings, sendPolicy }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network: settings }
  const events: NetworkEvent[] = []
  const service = await NetworkService.open({
    dataDir: join(dir, `service-${services.length}`),
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    hasUi: options.hasUi ?? (() => false),
    ...(options.autoApproveSend ? { autoApproveSend: true } : {}),
    ...(options.resolve ? { resolveDestination: options.resolve } : {}),
    platform: 'linux'
  })
  services.push(service)
  const status = await service.start()
  if (!status.proxy) throw new Error('The proxy did not start.')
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

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-send-'))
})
afterEach(async () => {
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
    const pivot = await originOn('127.0.0.2', 0, 'pivot')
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
        return [{ address: answers === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }]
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
