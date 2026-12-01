import 'reflect-metadata'
import { X509Certificate, createPublicKey, createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { prowlLeafResultSchema } from '../../src/shared/prowl'
import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import { toProwlRules } from '../../src/main/network/engine/rules'
import { FakeProwlDaemon } from '../helpers/prowl-daemon'
import { freePort } from '../helpers/free-port'

/**
 * The control plane's half of the protocol stack: the leaves it issues the
 * daemon, the history it builds from the daemon's flows, the breakpoints it
 * holds for the daemon, and the rules it keeps the daemon running. The daemon
 * is the wire-accurate fake; the service, store, authority and breakpoint
 * controller are the real ones.
 */

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually(check: () => boolean | Promise<boolean>, timeout = 5_000): Promise<void> {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > timeout) throw new Error('The condition was not reached in time.')
    await pause(10)
  }
}

let dir = ''
const services: NetworkService[] = []

async function harness(settings: Partial<NetworkSettings> = {}): Promise<{ service: NetworkService; daemon: FakeProwlDaemon; events: NetworkEvent[]; app: AppSettings }> {
  const network: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, port: await freePort(), ...settings }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network }
  const events: NetworkEvent[] = []
  const daemon = new FakeProwlDaemon()
  const service = await NetworkService.open({
    dataDir: join(dir, `service-${services.length}`),
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    platform: 'linux',
    engine: { endpoint: 'test://daemon', token: 'test-token', clientVersion: '1.0.0-test', dial: daemon.dial }
  })
  services.push(service)
  return { service, daemon, events, app }
}

function flowStart(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    source: 'transparent',
    protocol: 'http/2',
    transport: 'tcp',
    scheme: 'https',
    method: 'POST',
    url: 'https://api.example.test/v1/items?x=1',
    host: 'api.example.test',
    port: 443,
    client: { address: '10.0.0.5', port: 51515 },
    server: { address: '203.0.113.7', port: 443 },
    startedAt: 1_800_000_000_000,
    inspection: 'decrypted',
    requestHeaders: [
      { name: 'host', value: 'api.example.test' },
      { name: 'authorization', value: 'Bearer secret-token' },
      { name: 'content-type', value: 'application/json' }
    ],
    ...overrides
  }
}

function flowFinish(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    endedAt: 1_800_000_000_250,
    status: 201,
    statusText: 'Created',
    requestHeaders: [
      { name: 'host', value: 'api.example.test' },
      { name: 'authorization', value: 'Bearer secret-token' },
      { name: 'content-type', value: 'application/json' }
    ],
    responseHeaders: [{ name: 'content-type', value: 'application/json' }],
    requestBytes: 13,
    responseBytes: 12,
    rules: [],
    ruleTrace: [],
    mocked: false,
    websocket: false,
    sse: false,
    rewritten: false,
    messages: [],
    bodies: {
      request: { data: Buffer.from('{"name":"a"}').toString('base64'), encoding: 'base64', size: 12, truncated: false, contentType: 'application/json', replaced: false, stored: 0 },
      response: { data: '', encoding: 'base64', size: 12, truncated: false, contentType: 'application/json', replaced: false, stored: 12 }
    },
    tls: { version: 'TLSv1.3', cipher: 'TLS_AES_128_GCM_SHA256', alpn: 'h2', upstreamProtocol: 'http/2', upstreamReused: false },
    ...overrides
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-ingest-'))
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('leaves for the daemon', () => {
  it('issues a leaf for the host the daemon names, with the shared SPKI', async () => {
    const { service, daemon } = await harness()
    await service.start()
    const first = prowlLeafResultSchema.parse(await daemon.request('ca.leaf', { host: 'api.example.test', alpn: ['h2'] }))
    const second = prowlLeafResultSchema.parse(await daemon.request('ca.leaf', { host: 'other.example.test' }))
    const certificate = new X509Certificate(first.certificate)
    expect(certificate.checkHost('api.example.test')).toBe('api.example.test')
    // Every leaf certifies one key, so one pin covers them all, and the pin is
    // the SPKI hash of that key.
    expect(first.spki).toBe(second.spki)
    const spki = createHash('sha256').update(createPublicKey(first.key).export({ type: 'spki', format: 'der' })).digest('base64')
    expect(first.spki).toBe(spki)
    expect(first.expiresAt).toBeGreaterThan(Date.now())
  })

  it('issues an IP leaf for a client that sent no server name', async () => {
    const { service, daemon } = await harness()
    await service.start()
    const leaf = prowlLeafResultSchema.parse(await daemon.request('ca.leaf', { host: '', address: '203.0.113.7' }))
    expect(new X509Certificate(leaf.certificate).checkIP('203.0.113.7')).toBe('203.0.113.7')
  })

  it('refuses a malformed request and a method it does not offer', async () => {
    const { service, daemon } = await harness()
    await service.start()
    await expect(daemon.request('ca.leaf', { host: '' })).rejects.toMatchObject({ prowlCode: 'E_INVALID_ARGUMENT' })
    await expect(daemon.request('system.shell', { command: 'id' })).rejects.toMatchObject({ prowlCode: 'E_INVALID_ARGUMENT' })
  })
})

describe('daemon flows in the history', () => {
  it('records a decrypted exchange with its bodies, TLS facts and native process', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('h1-1') })
    let flowId = ''
    await eventually(() => {
      const page = service.listFlows({})
      flowId = page.flows[0]?.id ?? ''
      return flowId !== ''
    })
    daemon.emitEvent({ type: 'flow-updated', id: 'h1-1', process: { pid: 4321, name: 'chrome', path: '/opt/chrome', source: 'procfs', status: 'resolved' } })
    daemon.holdBody('h1-1', 'response', Buffer.from('{"id":"777"}'))
    daemon.emitEvent({ type: 'flow-finished', flow: flowFinish('h1-1') })
    await eventually(() => service.listFlows({}).flows[0]?.status === 201)

    const detail = service.detail(flowId)!
    expect(detail).toMatchObject({
      protocol: 'http/2',
      source: 'transparent',
      transport: 'tcp',
      inspection: 'decrypted',
      method: 'POST',
      status: 201,
      process: { pid: 4321, name: 'chrome', path: '/opt/chrome', source: 'procfs', status: 'resolved' }
    })
    expect(detail.tls).toMatchObject({ alpn: 'h2', upstreamProtocol: 'http/2', version: 'TLSv1.3' })
    // Values are masked for display, exactly as for the proxy's flows.
    expect(detail.requestHeaders.find((header) => header.name === 'authorization')?.value).not.toContain('secret-token')
    expect((await service.body({ flowId, part: 'request' })).text).toBe('{"name":"a"}')
    expect((await service.body({ flowId, part: 'response' })).text).toBe('{"id":"777"}')
    // The daemon released the body once it was read.
    expect(daemon.requests.filter((request) => request.method === 'flows.body')).toHaveLength(1)
  })

  it('keeps a process that is known only after a short exchange finished', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('h1-late') })
    daemon.emitEvent({ type: 'flow-finished', flow: flowFinish('h1-late', { bodies: {} }) })
    await eventually(() => service.listFlows({}).flows[0]?.status === 201)
    // The daemon's attribution lands after the finish, as it does for a short
    // exchange on a platform whose lookup is slower than the exchange.
    daemon.emitEvent({ type: 'flow-updated', id: 'h1-late', process: { pid: 999, name: 'chrome', source: 'lsof', status: 'resolved' } })
    const id = service.listFlows({}).flows[0]!.id
    await eventually(() => service.detail(id).process?.pid === 999)
    expect(service.detail(id).process).toMatchObject({ name: 'chrome', source: 'lsof', status: 'resolved' })
  })

  it('records the live capture a flow started in, and the signer of its process', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({
      type: 'flow-started',
      flow: flowStart('h1-cap', { captureId: 'cap-0007', process: { pid: 51, name: 'chrome.exe', path: 'C:/chrome.exe', signer: 'Google LLC', source: 'ip-helper', status: 'resolved' } })
    })
    daemon.emitEvent({ type: 'flow-finished', flow: flowFinish('h1-cap', { bodies: {} }) })
    await eventually(() => service.listFlows({ captureId: 'cap-0007' }).flows[0]?.status === 201)
    const id = service.listFlows({ captureId: 'cap-0007' }).flows[0]!.id
    expect(service.detail(id)).toMatchObject({ captureId: 'cap-0007', process: { signer: 'Google LLC' } })
    expect(service.listFlows({ captureId: 'cap-other' }).flows).toEqual([])
  })

  it('records a blind relay with a listing address and passthrough inspection', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('c-9', { protocol: 'tcp', scheme: '', method: '', url: '', host: '203.0.113.7', port: 22, inspection: 'passthrough', requestHeaders: [] }) })
    daemon.emitEvent({
      type: 'flow-finished',
      flow: { ...flowFinish('c-9'), status: null, statusText: null, requestHeaders: [], responseHeaders: [], bodies: {}, tls: null, error: 'the peer reset the connection' }
    })
    await eventually(() => service.listFlows({}).flows[0]?.error !== undefined)
    const summary = service.listFlows({}).flows[0]!
    expect(summary).toMatchObject({ protocol: 'tcp', scheme: '', url: 'tcp://203.0.113.7:22', inspection: 'passthrough' })
  })

  it('records the security section when a rule moved the request to another origin', async () => {
    const { service, daemon, events } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('h1-2') })
    await eventually(() => service.listFlows({}).flows.length === 1)
    daemon.emitEvent({ type: 'flow-finished', flow: flowFinish('h1-2', { finalUrl: 'https://mirror.example.net/v1/items?x=1', rules: ['Mirror'], bodies: {} }) })
    await eventually(() => service.listFlows({}).flows[0]?.security !== undefined)
    const summary = service.listFlows({}).flows[0]!
    expect(summary.security).toMatchObject({
      originChanged: true,
      baselineOrigin: 'https://api.example.test',
      finalOrigin: 'https://mirror.example.net',
      credentialHeaders: expect.arrayContaining(['authorization'])
    })
    expect(events.some((event) => event.type === 'diagnostic' && event.diagnostic.message.includes('A rule sent a request for https://api.example.test'))).toBe(true)
  })

  it('updates a WebSocket flow with its live messages', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('ws-1', { protocol: 'http/1.1', method: 'GET', url: 'wss://chat.example.test/socket' }) })
    await eventually(() => service.listFlows({}).flows.length === 1)
    const id = service.listFlows({}).flows[0]!.id
    daemon.emitEvent({ type: 'flow-updated', id: 'ws-1', messages: [{ seq: 1, at: 1, direction: 'up', kind: 'text', text: 'hello', bytes: 5, truncated: false }] })
    await eventually(() => service.detail(id).messages.length === 1)
    expect(service.detail(id)!.messages[0]).toMatchObject({ direction: 'up', text: 'hello' })
  })
})

describe("the daemon's buffered history", () => {
  it('does not ingest flows an earlier app instance already recorded, and keeps flows from its own start', async () => {
    const { service, daemon } = await harness()
    // Events the daemon buffered for a previous app instance: the handshake's
    // replay delivers them, and they must not become rows a second time.
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('old-1') })
    daemon.emitEvent({ type: 'flow-finished', flow: flowFinish('old-1', { bodies: {} }) })
    daemon.emitEvent({
      type: 'breakpoint',
      id: 'bp-old',
      stage: 'request',
      breakpoint: { flowId: 'old-1', method: 'GET', url: 'https://old.test/', headers: [], body: null, bodyTruncated: false, reason: 'old', expiresAt: Date.now() + 60_000 }
    })
    await service.start()
    await pause(100)
    expect(service.listFlows({}).flows).toHaveLength(0)
    expect(service.breakpoints()).toHaveLength(0)
    // Holds the earlier instance left are released at start.
    expect(daemon.requests.some((request) => request.method === 'breakpoints.clear')).toBe(true)
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('new-1') })
    await eventually(() => service.listFlows({}).flows.length === 1)
  })
})

describe('daemon breakpoints', () => {
  it('holds the exchange, masks what it shows and sends the decision back', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('h1-3') })
    await eventually(() => service.listFlows({}).flows.length === 1)
    daemon.emitEvent({
      type: 'breakpoint',
      id: 'bp7',
      stage: 'request',
      breakpoint: {
        flowId: 'h1-3',
        method: 'POST',
        url: 'https://api.example.test/v1/items?x=1',
        headers: [{ name: 'authorization', value: 'Bearer secret-token' }],
        body: '{"name":"a"}',
        bodyTruncated: false,
        reason: 'Rule "Pause" paused this request.',
        expiresAt: Date.now() + 120_000
      }
    })
    await eventually(() => service.breakpoints().length === 1)
    const held = service.breakpoints()[0]!
    expect(held.headers.find((header) => header.name === 'authorization')?.value).not.toContain('secret-token')
    expect(service.detail(service.listFlows({}).flows[0]!.id)?.pausedAt).toBe('request')
    service.resumeBreakpoint(held.id, { headers: [{ name: 'x-added', value: 'yes' }] })
    await eventually(() => daemon.resumes.length === 1)
    expect(daemon.resumes[0]).toMatchObject({ id: 'bp7', stage: 'request', headers: [{ name: 'x-added', value: 'yes' }], drop: false, expired: false })
    expect(service.breakpoints()).toHaveLength(0)
  })

  it('takes a hold off the screen when the daemon releases it', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: flowStart('h1-4') })
    await eventually(() => service.listFlows({}).flows.length === 1)
    daemon.emitEvent({
      type: 'breakpoint',
      id: 'bp8',
      stage: 'response',
      breakpoint: { flowId: 'h1-4', method: 'GET', url: 'https://api.example.test/', status: 200, headers: [], body: null, bodyTruncated: false, reason: 'Paused.', expiresAt: Date.now() + 120_000 }
    })
    await eventually(() => service.breakpoints().length === 1)
    daemon.emitEvent({ type: 'breakpoint-released', id: 'bp8' })
    await eventually(() => service.breakpoints().length === 0)
  })
})

describe('rules on the daemon', () => {
  it('sends the snapshot at start and every saved change after it', async () => {
    const { service, daemon } = await harness()
    await service.start()
    expect(daemon.ruleUpdates).toHaveLength(1)
    expect(daemon.ruleUpdates[0]!.rules).toEqual([])
    const rule = await service.createRule({ name: 'Tag', stage: 'request', match: { hosts: ['*.example.test'] }, actions: [{ type: 'set_header', name: 'x-tag', value: '1' }] })
    await eventually(() => daemon.ruleUpdates.length === 2)
    const sent = daemon.ruleUpdates[1]!
    expect(sent.rules).toEqual(toProwlRules(sent.version, service.ruleState().rules).rules)
    expect(sent.rules[0]).toMatchObject({ id: rule.id, enabled: true, match: { hosts: ['*.example.test'] } })
    await service.setRuleEnabled(rule.id, false)
    await eventually(() => daemon.ruleUpdates.length === 3)
    expect(daemon.ruleUpdates[2]!.rules[0]).toMatchObject({ id: rule.id, enabled: false })
    expect(daemon.ruleUpdates[2]!.version).toBeGreaterThan(sent.version)
  })
})
