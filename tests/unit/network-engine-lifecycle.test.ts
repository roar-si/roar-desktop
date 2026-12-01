import { describe, expect, it } from 'vitest'

import { ProwlClient } from '../../src/main/network/engine/client'
import {
  defaultEndpoint,
  defaultTokenPath,
  ProwlLifecycle,
  ProwlProtocolMismatchError,
  resolveEndpoint
} from '../../src/main/network/engine/lifecycle'
import { PROWL_PROTOCOL_VERSION, ProwlError } from '../../src/shared/prowl'
import { FakeProwlDaemon } from '../helpers/prowl-daemon'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

describe('platform facts', () => {
  it('names the endpoint each daemon platform listens on', () => {
    expect(defaultEndpoint('win32')).toBe('\\\\.\\pipe\\roar-prowl')
    expect(defaultEndpoint('darwin')).toBe('/var/run/roar-prowl.sock')
    expect(defaultEndpoint('linux')).toBe('/run/roar-prowl.sock')
  })

  it('names the token file each installer platform writes', () => {
    expect(defaultTokenPath('linux')).toBe('/var/lib/roar-prowl/token')
    expect(defaultTokenPath('darwin')).toBe('/Library/Application Support/Roar/prowl/token')
    expect(defaultTokenPath('win32')).toMatch(/Roar\\prowl\\token$/)
  })

  it('prefers an explicit override, then the environment, then the platform default', () => {
    const previous = process.env['ROAR_PROWL_ENDPOINT']
    try {
      delete process.env['ROAR_PROWL_ENDPOINT']
      expect(resolveEndpoint(undefined, 'linux')).toBe('/run/roar-prowl.sock')
      process.env['ROAR_PROWL_ENDPOINT'] = '/custom/daemon.sock'
      expect(resolveEndpoint(undefined, 'linux')).toBe('/custom/daemon.sock')
      expect(resolveEndpoint('/explicit.sock', 'linux')).toBe('/explicit.sock')
    } finally {
      if (previous === undefined) delete process.env['ROAR_PROWL_ENDPOINT']
      else process.env['ROAR_PROWL_ENDPOINT'] = previous
    }
  })
})

describe('engine lifecycle', () => {
  it('negotiates a handshake and drives start, status and stop', async () => {
    const daemon = new FakeProwlDaemon()
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    const hello = await lifecycle.negotiate()
    expect(hello.protocol).toBe(PROWL_PROTOCOL_VERSION)
    expect(lifecycle.checkProtocol(hello)).toBe(hello)

    const started = await lifecycle.start({ transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 2_097_152 , decrypt: false})
    expect(started.state).toBe('running')
    expect(daemon.requests.find((request) => request.method === 'system.start')).toMatchObject({
      params: { transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 2_097_152 , decrypt: false}
    })

    const status = await lifecycle.status()
    expect(status.state).toBe('running')

    const stopped = await lifecycle.stop()
    expect(stopped.state).toBe('idle')
    client.close()
  })

  it('types a protocol mismatch from the daemon refusal', async () => {
    const daemon = new FakeProwlDaemon({ protocol: 99 })
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    const failure = await lifecycle.negotiate().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlProtocolMismatchError)
    const mismatch = failure as ProwlProtocolMismatchError
    expect(mismatch.clientProtocol).toBe(PROWL_PROTOCOL_VERSION)
    expect(mismatch.daemonProtocol).toBe(99)
    expect(mismatch.message).toMatch(/Update Roar or the Roar network service/)
  })

  it('reports the doctor checks', async () => {
    const daemon = new FakeProwlDaemon()
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()
    const doctor = await lifecycle.doctor()
    expect(doctor.ok).toBe(true)
    expect(doctor.checks[0]).toMatchObject({ id: 'backend', status: 'ok' })
    client.close()
  })

  it('carries the daemon typed start refusal as-is', async () => {
    const daemon = new FakeProwlDaemon()
    daemon.handle('system.start', () => {
      throw new ProwlError(-32000, 'A full-tunnel VPN is present.', 'E_VPN_DETECTED', {})
    })
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()
    const failure = await lifecycle
      .start({ transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 2_097_152 , decrypt: false})
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlError)
    expect((failure as ProwlError).type).toBe('E_VPN_DETECTED')
    client.close()
  })
  it('starts, lists and stops a live capture with validated parameters and results', async () => {
    const daemon = new FakeProwlDaemon()
    const open = { id: '20261129T101500Z-abcdef-001', path: '/var/lib/roar-prowl/captures/roar-capture-20261129T101500Z-abcdef-001.pcapng', startedAt: 1_764_411_300_000, bytes: 96, packets: 0, drops: 0, active: true }
    const recovered = { ...open, id: '20261128T090000Z-012345-001', active: false, endedAt: 1_764_320_400_000, packets: 12, bytes: 2_048, recovered: true }
    daemon.handle('capture.start', () => ({ captures: [open, recovered] }))
    daemon.handle('capture.list', () => ({ captures: [{ ...open, packets: 40, bytes: 4_000 }, recovered] }))
    daemon.handle('capture.stop', () => ({ captures: [{ ...open, active: false, endedAt: 1_764_411_360_000, packets: 41, bytes: 4_100 }, recovered] }))
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()

    const started = await lifecycle.startCapture({ mode: 'tun', rotateMb: 64 })
    expect(started.captures[0]).toMatchObject({ id: open.id, active: true })
    expect(started.captures[1]).toMatchObject({ recovered: true, packets: 12 })
    // The schema's defaults are applied before the request leaves, so the
    // daemon always sees every field it validates.
    expect(daemon.requests.find((request) => request.method === 'capture.start')?.params).toEqual({ mode: 'tun', lan: false, rotateMb: 64, rotateMinutes: 0 })

    expect((await lifecycle.listCaptures()).captures[0]).toMatchObject({ packets: 40, active: true })
    const stopped = await lifecycle.stopCapture()
    expect(stopped.captures[0]).toMatchObject({ active: false, packets: 41, endedAt: 1_764_411_360_000 })

    // Parameters the daemon would refuse never leave the app.
    await expect(lifecycle.startCapture({ mode: 'tun', rotateMb: -1 })).rejects.toThrow()
    expect(daemon.requests.filter((request) => request.method === 'capture.start')).toHaveLength(1)

    // An answer that breaks the contract is refused, not trusted.
    daemon.handle('capture.list', () => ({ captures: [{ ...open, packets: -5 }] }))
    await expect(lifecycle.listCaptures()).rejects.toThrow()
    client.close()
  })

  it('reads, queries, exports and removes a capture with validated parameters and results', async () => {
    const daemon = new FakeProwlDaemon()
    const packet = {
      index: 0,
      at: 1_764_411_300_000,
      direction: 'outbound',
      length: 74,
      transport: 'tcp',
      protocol: 'tcp',
      source: '10.0.0.5',
      sourcePort: 50_123,
      destination: '93.184.216.34',
      destinationPort: 443,
      dns: { qname: 'example.com', qtype: 'A', rcode: 'NOERROR', answers: ['A 192.0.2.1'] },
      quic: { version: '1', dcid: '01', scid: '02' }
    }
    daemon.handle('capture.read', () => ({ packets: [packet], nextOffset: 1, done: true }))
    daemon.handle('packets.query', () => ({ packets: [packet], nextOffset: 1, done: true, scanned: 3 }))
    daemon.handle('capture.export', (params) => ({ data: Buffer.from('abc').toString('base64'), offset: params.offset, total: 3, done: true }))
    daemon.handle('capture.remove', () => ({ removed: true }))
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()
    const id = '20261129T101500Z-abcdef-001'

    const read = await lifecycle.readCapture({ id })
    expect(read.packets[0]).toMatchObject({ protocol: 'tcp', dns: { qname: 'example.com' }, quic: { version: '1' } })
    // Defaults are applied before the request leaves.
    expect(daemon.requests.find((request) => request.method === 'capture.read')?.params).toEqual({ id, offset: 0, limit: 200, raw: false })

    const query = await lifecycle.queryPackets({ captureId: id, protocol: 'dns', limit: 50 })
    expect(query).toMatchObject({ done: true, scanned: 3 })
    expect(daemon.requests.find((request) => request.method === 'packets.query')?.params).toMatchObject({ captureId: id, protocol: 'dns', offset: 0, limit: 50 })

    const exported = await lifecycle.exportCapture(id, 0, 3)
    expect(Buffer.from(exported.data, 'base64').toString()).toBe('abc')
    expect(exported).toMatchObject({ total: 3, done: true })

    expect(await lifecycle.removeCapture(id)).toEqual({ removed: true })

    // Parameters the daemon would refuse never leave the app.
    await expect(lifecycle.readCapture({ id, limit: 0 })).rejects.toThrow()
    await expect(lifecycle.queryPackets({ captureId: id, port: 70_000 })).rejects.toThrow()
    await expect(lifecycle.exportCapture(id, 0, 0)).rejects.toThrow()
    expect(daemon.requests.filter((request) => request.method === 'capture.read')).toHaveLength(1)
    client.close()
  })

  it("carries the capture file's own flow record, packet joins, flags and raw bytes", async () => {
    const daemon = new FakeProwlDaemon()
    const packet = {
      index: 4,
      at: 1_764_411_300_000,
      direction: 'outbound',
      length: 74,
      transport: 'tcp',
      protocol: 'tcp',
      source: '10.0.0.5',
      sourcePort: 50_123,
      destination: '93.184.216.34',
      destinationPort: 443,
      flowId: 'tcp-9',
      pid: 4242,
      flags: ['SYN', 'ACK'],
      raw: Buffer.from('raw bytes').toString('base64')
    }
    const flow = {
      id: 'tcp-9',
      protocol: 'tcp',
      transport: 'tcp',
      client: '10.0.0.5:50123',
      server: '93.184.216.34:443',
      pid: 4242,
      process: 'app.exe',
      startedAt: 1_764_411_290_000,
      endedAt: 1_764_411_310_000,
      sentBytes: 74,
      receivedBytes: 1_024
    }
    daemon.handle('capture.read', () => ({ packets: [packet], nextOffset: 5, done: true, flows: [flow] }))
    daemon.handle('packets.query', () => ({ packets: [{ ...packet, flowId: undefined, pid: 0 }], nextOffset: 5, done: true, scanned: 9 }))
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()
    const id = '20261129T101500Z-abcdef-001'

    const read = await lifecycle.readCapture({ id, offset: 4, limit: 10, raw: true })
    expect(read.packets[0]).toMatchObject({ flowId: 'tcp-9', pid: 4242, flags: ['SYN', 'ACK'] })
    expect(Buffer.from(read.packets[0]!.raw ?? '', 'base64').toString()).toBe('raw bytes')
    expect(read.flows).toHaveLength(1)
    expect(read.flows[0]).toMatchObject({ id: 'tcp-9', pid: 4242, process: 'app.exe', sentBytes: 74 })
    expect(daemon.requests.find((request) => request.method === 'capture.read')?.params).toEqual({ id, offset: 4, limit: 10, raw: true })

    // A query can narrow to one flow's own packets and ask for raw bytes.
    const query = await lifecycle.queryPackets({ captureId: id, flowId: 'tcp-9', raw: true })
    expect(daemon.requests.find((request) => request.method === 'packets.query')?.params).toMatchObject({ captureId: id, flowId: 'tcp-9', raw: true })
    expect(query.packets[0]!.flowId).toBeUndefined()

    // A flow record the daemon did not write is refused, not merged.
    daemon.handle('capture.read', () => ({ packets: [], nextOffset: 0, done: true, flows: [{ id: '' }] }))
    await expect(lifecycle.readCapture({ id })).rejects.toThrow()
    client.close()
  })
})

describe('sends through the daemon', () => {
  const view = {
    id: 'plan_0123456789abcdef01234567',
    hash: 'a'.repeat(64),
    expiresAt: 1_764_411_960_000,
    cause: 'send',
    baselineOrigin: 'https://api.example.com',
    finalOrigin: 'https://api.example.com',
    originChanged: false,
    destinationClass: 'public',
    addresses: ['93.184.216.34'],
    pinnedAddress: '93.184.216.34',
    credentialHeaders: [],
    credentialPolicy: null,
    credentialSource: 'none',
    justification: null,
    approvalReason: null,
    requiresApproval: false,
    highRisk: false
  }
  const planParams = {
    method: 'POST',
    url: 'https://api.example.com/items',
    headers: [{ name: 'content-type', value: 'application/octet-stream' }],
    requestRules: true,
    responseRules: true,
    baselineUrl: 'https://api.example.com/items',
    explicitHeaders: [],
    cause: 'send' as const,
    policy: { allowlist: [], allowPrivate: false, allowLinkLocal: false, allowMetadata: false },
    bodyLimit: 2_097_152
  }

  function connected(daemon: FakeProwlDaemon): { lifecycle: ProwlLifecycle; client: ProwlClient } {
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    return { lifecycle: new ProwlLifecycle(client), client }
  }

  it('carries a small body inline and a large one by ordered upload chunks', async () => {
    const daemon = new FakeProwlDaemon()
    const uploaded: Buffer[] = []
    daemon.handle('send.upload', (params) => {
      const chunk = params as { upload?: string; offset: number; total: number; data: string }
      const data = Buffer.from(chunk.data, 'base64')
      expect(chunk.offset).toBe(uploaded.reduce((sum, part) => sum + part.length, 0))
      uploaded.push(data)
      const received = chunk.offset + data.length
      return { upload: chunk.upload ?? 'up_1', received, complete: received === chunk.total }
    })
    daemon.handle('send.plan', () => ({ outcome: 'plan', request: { method: 'POST', url: planParams.url, headers: planParams.headers }, ruleTrace: [], rules: [], plan: view }))
    const { lifecycle, client } = connected(daemon)
    await lifecycle.negotiate()

    await lifecycle.planSend(planParams, Buffer.from('small'))
    const inline = daemon.requests.filter((request) => request.method === 'send.plan').at(-1)?.params as { body?: { data?: string; upload?: string } }
    expect(inline.body).toEqual({ data: Buffer.from('small').toString('base64') })
    expect(daemon.requests.some((request) => request.method === 'send.upload')).toBe(false)

    const large = Buffer.alloc(1024 * 1024 + 300_000, 7)
    await lifecycle.planSend(planParams, large)
    expect(Buffer.concat(uploaded).equals(large)).toBe(true)
    expect(uploaded.length).toBe(Math.ceil(large.length / (256 * 1024)))
    const byUpload = daemon.requests.filter((request) => request.method === 'send.plan').at(-1)?.params as { body?: { data?: string; upload?: string } }
    expect(byUpload.body).toEqual({ upload: 'up_1' })

    await lifecycle.planSend(planParams, null)
    const bodiless = daemon.requests.filter((request) => request.method === 'send.plan').at(-1)?.params as { body?: unknown }
    expect(bodiless.body).toBeUndefined()
    client.close()
  })

  it('authorizes and executes a plan by id, and refuses answers outside the contract', async () => {
    const daemon = new FakeProwlDaemon()
    daemon.handle('send.authorize', () => ({ token: 'tok_once', expiresAt: 1_764_411_400_000 }))
    daemon.handle('send.execute', () => ({
      response: {
        status: 200,
        statusText: 'OK',
        headers: [{ name: 'content-type', value: 'text/plain' }],
        body: { size: 2, stored: 2, truncated: false, bodyId: 'sendbody_1' },
        mocked: false,
        ruleTrace: [],
        rules: [],
        rewritten: false,
        aborted: false
      },
      tls: { version: 'TLSv1.3', cipher: 'TLS_AES_128_GCM_SHA256', upstreamProtocol: 'http/1.1', upstreamReused: false },
      server: { address: '93.184.216.34', port: 443 },
      localPort: 50123,
      destinationClass: 'public',
      reresolved: true
    }))
    const { lifecycle, client } = connected(daemon)
    await lifecycle.negotiate()
    expect(await lifecycle.authorizeSend(view.id, view.hash)).toEqual({ token: 'tok_once', expiresAt: 1_764_411_400_000 })
    const executed = await lifecycle.executeSend({ planId: view.id, token: 'tok_once', timeoutMs: 30_000, followRedirects: false })
    expect(executed.response.status).toBe(200)
    expect(executed.reresolved).toBe(true)
    expect(daemon.requests.find((request) => request.method === 'send.execute')?.params).toEqual({ planId: view.id, token: 'tok_once', timeoutMs: 30_000, followRedirects: false })

    // A hash that is not a SHA-256 never leaves the app.
    await expect(lifecycle.authorizeSend(view.id, 'not-a-hash')).rejects.toThrow()
    // An execution result that breaks the contract is refused, not trusted.
    daemon.handle('send.execute', () => ({ response: { status: 200 }, destinationClass: 'everywhere', reresolved: true }))
    await expect(lifecycle.executeSend({ planId: view.id, timeoutMs: 30_000, followRedirects: false })).rejects.toThrow()
    client.close()
  })

  it('carries the daemon typed send refusals as-is', async () => {
    const daemon = new FakeProwlDaemon()
    daemon.handle('send.plan', () => {
      throw new ProwlError(-32000, 'Choose a credential policy.', 'E_SEND_POLICY_REQUIRED', { credentialHeaders: ['authorization'] })
    })
    daemon.handle('send.execute', () => {
      throw new ProwlError(-32000, 'The host now resolves to a private address.', 'E_SEND_BLOCKED', { destinationClass: 'private' })
    })
    const { lifecycle, client } = connected(daemon)
    await lifecycle.negotiate()
    const planned = await lifecycle.planSend(planParams, null).catch((error: unknown) => error)
    expect((planned as ProwlError).type).toBe('E_SEND_POLICY_REQUIRED')
    expect((planned as ProwlError).detail).toEqual({ credentialHeaders: ['authorization'] })
    const executed = await lifecycle.executeSend({ planId: view.id, timeoutMs: 30_000, followRedirects: false }).catch((error: unknown) => error)
    expect((executed as ProwlError).type).toBe('E_SEND_BLOCKED')
    client.close()
  })
})
