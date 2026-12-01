import 'reflect-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import { RuleError, connectionTarget, validateDraft } from '../../src/main/network/rules'
import { FakeProwlDaemon } from '../helpers/prowl-daemon'
import { freePort } from '../helpers/free-port'

/**
 * The control plane's half of Phase 3: QUIC, HTTP/3, DNS and UDP facts in the
 * history, migration updates, diagnostics that offer their fix, the QUIC trust
 * list, connection rules, and the embedded browser's pin. The daemon is the
 * wire-accurate fake; the service, store and authority are real.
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

async function harness(settings: Partial<NetworkSettings> = {}): Promise<{ service: NetworkService; daemon: FakeProwlDaemon; events: NetworkEvent[]; dataDir: string }> {
  const network: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, port: await freePort(), ...settings }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network }
  const events: NetworkEvent[] = []
  const daemon = new FakeProwlDaemon()
  const dataDir = join(dir, `service-${services.length}`)
  const service = await NetworkService.open({
    dataDir,
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    platform: 'linux',
    // The account's NSS store answers as already trusting Roar's authority,
    // so the trust gate turns HTTPS decryption on, the way an installed
    // authority does on a real machine.
    runner: { run: async (_file, args) => (args.includes('-L') ? { code: 0, stdout: 'Roar Network CA', stderr: '' } : { code: 0, stdout: '', stderr: '' }) },
    engine: { endpoint: 'test://daemon', token: 'test-token', clientVersion: '1.0.0-test', dial: daemon.dial }
  })
  services.push(service)
  return { service, daemon, events, dataDir }
}

const quic = { version: '1', dcid: '0a0b0c0d0e0f1011', scid: 'a1a2a3a4', alpn: 'h3', zeroRtt: false, migrated: false, migrationCount: 0, connectionId: '0a0b0c0d0e0f1011' }

function start(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    source: 'transparent',
    protocol: 'http/3',
    transport: 'quic',
    scheme: 'https',
    method: '',
    url: 'https://video.example.test/',
    host: 'video.example.test',
    port: 443,
    client: { address: '10.0.0.5', port: 50000 },
    server: { address: '203.0.113.9', port: 443 },
    startedAt: 1_800_000_000_000,
    inspection: 'metadata-only',
    requestHeaders: [],
    ...overrides
  }
}

function finish(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    endedAt: 1_800_000_003_000,
    requestHeaders: [],
    responseHeaders: [],
    requestBytes: 4_200,
    responseBytes: 98_000,
    rules: [],
    ruleTrace: [],
    messages: [],
    bodies: {},
    ...overrides
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-phase3-'))
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('QUIC, DNS and UDP in the history', () => {
  it('records unmanaged QUIC as metadata only, with its byte counts, and follows its migration', async () => {
    const { service, daemon } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'flow-started', flow: start('q-1', { quic }) })
    await eventually(() => service.listFlows({}).flows.length === 1)
    const id = service.listFlows({}).flows[0]!.id
    expect(service.listFlows({}).flows[0]).toMatchObject({ protocol: 'http/3', transport: 'quic', inspection: 'metadata-only', quic: { dcid: quic.dcid, alpn: 'h3' } })

    daemon.emitEvent({ type: 'flow-updated', id: 'q-1', quic: { ...quic, migrated: true, migrationCount: 1 }, client: { address: '10.0.0.5', port: 50999 } })
    await eventually(() => service.detail(id)?.quic?.migrated === true)
    expect(service.detail(id)!.client).toMatchObject({ address: '10.0.0.5', port: 50999 })

    daemon.emitEvent({
      type: 'flow-finished',
      flow: finish('q-1', { quic: { ...quic, migrated: true, migrationCount: 1 }, datagrams: { sent: 12, received: 80, dropped: 0, dtls: false } })
    })
    await eventually(() => service.detail(id)?.durationMs !== undefined)
    const detail = service.detail(id)!
    expect(detail.requestBytes).toBe(4_200)
    expect(detail.responseBytes).toBe(98_000)
    expect(detail.quic).toMatchObject({ migrationCount: 1 })
    expect(detail.datagrams).toEqual({ sent: 12, received: 80, dropped: 0, dtls: false })
  })

  it('records a DNS exchange with its question and answer', async () => {
    const { service, daemon } = await harness()
    await service.start()
    const dns = { qname: 'h3.example.test', qtype: 'HTTPS', rcode: '', answers: [], doh: false, echPresent: false }
    daemon.emitEvent({
      type: 'flow-started',
      flow: start('d-1', { protocol: 'dns', transport: 'udp', scheme: '', method: 'HTTPS', url: 'dns://h3.example.test/HTTPS', host: 'h3.example.test', port: 53, inspection: 'decrypted', dns })
    })
    await eventually(() => service.listFlows({}).flows.length === 1)
    const id = service.listFlows({}).flows[0]!.id
    daemon.emitEvent({
      type: 'flow-finished',
      flow: finish('d-1', { requestBytes: 40, responseBytes: 120, dns: { ...dns, rcode: 'NOERROR', answers: ['HTTPS 1 . alpn=h3,h2 ech'], echPresent: true } })
    })
    await eventually(() => service.detail(id)?.dns?.rcode === 'NOERROR')
    expect(service.detail(id)!.dns).toMatchObject({ answers: ['HTTPS 1 . alpn=h3,h2 ech'], echPresent: true })
    expect(service.listFlows({}).flows[0]).toMatchObject({ protocol: 'dns', transport: 'udp', requestBytes: 40, responseBytes: 120 })
  })

  it('keeps a diagnostic kind and host so its passthrough fix can be offered', async () => {
    const { service, daemon, events } = await harness()
    await service.start()
    daemon.emitEvent({ type: 'diagnostic', level: 'error', kind: 'mtls', host: 'bank.example.test', message: 'bank.example.test requires a client certificate (mutual TLS).' })
    await eventually(() => events.some((event) => event.type === 'diagnostic' && event.diagnostic.kind === 'mtls'))
    const diagnostic = events.find((event) => event.type === 'diagnostic' && event.diagnostic.kind === 'mtls')
    expect(diagnostic).toMatchObject({ diagnostic: { kind: 'mtls', host: 'bank.example.test', severity: 'error' } })
  })
})

describe('QUIC trust', () => {
  it('sends the trusted clients at start and pushes every change while intercepting', async () => {
    const { service, daemon } = await harness()
    await service.setQuicTrust('roar', { pid: 4242, path: '/opt/roar/roar' })
    await service.start()
    const started = daemon.requests.find((request) => request.method === 'system.start')
    expect(started?.params).toMatchObject({ quic: true, dns: true, upstreamHttp3: 'auto', quicTrust: [{ pid: 4242, path: '/opt/roar/roar' }] })

    await service.setQuicTrust('managed-chrome', { pid: 5151, path: '/opt/google/chrome/chrome' })
    await eventually(() => daemon.quicTrust.length === 1)
    expect(daemon.quicTrust[0]).toEqual([
      { pid: 4242, path: '/opt/roar/roar' },
      { pid: 5151, path: '/opt/google/chrome/chrome' }
    ])
    await service.setQuicTrust('managed-chrome', null)
    await eventually(() => daemon.quicTrust.length === 2)
    expect(daemon.quicTrust[1]).toEqual([{ pid: 4242, path: '/opt/roar/roar' }])
  })

  it('turns QUIC and DNS interception off when the person does', async () => {
    const { service, daemon } = await harness({ quicIntercept: false, dnsIntercept: false, upstreamHttp3: 'never' })
    await service.start()
    const started = daemon.requests.find((request) => request.method === 'system.start')
    expect(started?.params).toMatchObject({ quic: false, dns: false, upstreamHttp3: 'never' })
  })

  it('tells the browser when QUIC is terminated and trusts Roar leaves for it in transparent mode', async () => {
    const calls: string[] = []
    const network: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, port: await freePort() }
    const app: AppSettings = { ...DEFAULT_SETTINGS, network }
    const daemon = new FakeProwlDaemon()
    const service = await NetworkService.open({
      dataDir: join(dir, 'browser-quic'),
      log: silent,
      settings: () => app,
      emit: () => {},
      platform: 'linux',
      // The account's store already trusts Roar's authority (see the harness).
      runner: { run: async (_file, args) => (args.includes('-L') ? { code: 0, stdout: 'Roar Network CA', stderr: '' } : { code: 0, stdout: '', stderr: '' }) },
      browser: {
        async setNetworkProxy(proxy) {
          calls.push(`proxy ${proxy ? `${proxy.host}:${proxy.port}` : 'none'}`)
        },
        setCertificateTrust(accepts) {
          calls.push(`trust ${accepts ? 'roar' : 'none'}`)
        },
        setQuicTermination(active) {
          calls.push(`quic ${active}`)
        }
      },
      engine: { endpoint: 'test://daemon', token: 'test-token', clientVersion: '1.0.0-test', dial: daemon.dial }
    })
    services.push(service)
    await service.start()
    // Transparent: no proxy for the browser, Roar's leaves trusted, QUIC terminated.
    expect(calls).toEqual(expect.arrayContaining(['quic true', 'proxy none', 'trust roar']))
    calls.length = 0
    await service.stop()
    expect(calls).toEqual(expect.arrayContaining(['quic false', 'trust none']))
  })
})

describe('connection rules', () => {
  it('accepts passthrough, block, redirect and DNS mocks, and saves and pushes them', async () => {
    const { service, daemon } = await harness()
    await service.start()
    await service.createRule({ name: 'pinned', stage: 'request', match: { hosts: ['*.bank.test'], protocols: ['tcp', 'quic'] }, actions: [{ type: 'passthrough' }] })
    await service.createRule({ name: 'lab', stage: 'request', match: { hosts: ['lab.test'], protocols: ['dns'] }, actions: [{ type: 'mock', status: 200, body: '192.0.2.7, 2001:db8::7' }] })
    await service.createRule({ name: 'resolver', stage: 'request', match: { url: 'dns://*/TXT', protocols: ['dns'] }, actions: [{ type: 'redirect', to: 'dns://9.9.9.9' }] })
    await service.createRule({ name: 'no telemetry', stage: 'request', match: { url: 'udp://*:9999/', protocols: ['udp'] }, actions: [{ type: 'block' }] })
    await eventually(() => (daemon.ruleUpdates.at(-1)?.rules.length ?? 0) === 4)
    const pushed = daemon.ruleUpdates.at(-1)!.rules as Array<{ name: string; match: unknown; actions: unknown[] }>
    expect(pushed.find((rule) => rule.name === 'pinned')).toMatchObject({ match: { protocols: ['tcp', 'quic'] }, actions: [{ type: 'passthrough' }] })
    expect(pushed.find((rule) => rule.name === 'resolver')!.actions[0]).toEqual({ type: 'redirect', to: 'dns://9.9.9.9' })
  })

  it('refuses what a connection rule cannot do, with the daemon words', () => {
    const refused = (draft: Parameters<typeof validateDraft>[0], message: RegExp): void => {
      expect(() => validateDraft(draft)).toThrow(RuleError)
      expect(() => validateDraft(draft)).toThrow(message)
    }
    refused({ name: 'x', stage: 'request', match: { protocols: ['tcp', 'http/2'] }, actions: [{ type: 'block' }] }, /either HTTP exchanges/)
    refused({ name: 'x', stage: 'response', match: { protocols: ['udp'] }, actions: [{ type: 'block' }] }, /belongs to the request stage/)
    refused({ name: 'x', stage: 'request', match: { protocols: ['tcp'] }, actions: [{ type: 'set_header', name: 'a', value: 'b' }] }, /belongs to HTTP rules/)
    refused({ name: 'x', stage: 'request', match: { methods: ['GET'], protocols: ['tcp'] }, actions: [{ type: 'block' }] }, /can match only hosts/)
    refused({ name: 'x', stage: 'request', match: { protocols: ['udp'] }, actions: [{ type: 'mock', status: 200, body: '1.2.3.4' }] }, /applies to DNS/)
    refused({ name: 'x', stage: 'request', match: { protocols: ['dns'] }, actions: [{ type: 'mock', status: 200, body: 'nope' }] }, /is not one/)
    refused({ name: 'x', stage: 'request', match: { protocols: ['udp'] }, actions: [{ type: 'redirect', to: 'https://example.test' }] }, /IP address and port/)
    refused({ name: 'x', stage: 'request', match: {}, actions: [{ type: 'passthrough' }] }, /set the rule's protocols to tcp or quic/)
    refused({ name: 'x', stage: 'request', match: {}, actions: [{ type: 'redirect', to: 'https://example.test/' }] }, /needs a status/)
  })

  it('reads connection redirect targets the way the daemon does', () => {
    expect(connectionTarget('192.0.2.1:5353')).toEqual({ address: '192.0.2.1', port: 5353 })
    expect(connectionTarget('[2001:db8::1]:53')).toEqual({ address: '2001:db8::1', port: 53 })
    expect(connectionTarget('dns://9.9.9.9')).toEqual({ address: '9.9.9.9', port: 53 })
    expect(connectionTarget('udp://192.0.2.1:7001/')).toEqual({ address: '192.0.2.1', port: 7001 })
    expect(connectionTarget('example.test:53')).toBeNull()
    expect(connectionTarget('192.0.2.1:70000')).toBeNull()
  })
})
