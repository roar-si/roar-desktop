import 'reflect-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import { NetworkService, NetworkServiceError } from '../../src/main/network/service'
import { daemonBesideItsRuntime, elevated, haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * network_send while the daemon intercepts the whole device: Phase 5 under real
 * privilege.
 *
 * The production NetworkService starts the real daemon in transparent mode —
 * a real tunnel, real routes, HTTPS decryption and DNS interception on — and
 * sends through it. The daemon executes the send itself, over the data plane's
 * dialer bound to the bypass interface: the send must leave the machine
 * directly, never re-enter the tunnel the daemon is running. If it did, the
 * daemon would terminate its own TLS with a Roar leaf, which the send's
 * verification against the system roots refuses; and the daemon would record
 * a transparent flow for the send's own socket. Both are asserted absent.
 *
 * Needs privilege and the internet; ROAR_E2E_ALLOW_PRIVILEGED=1 opts in, as for
 * the data-plane suite.
 */

const ALLOWED = process.env['ROAR_E2E_ALLOW_PRIVILEGED'] === '1'
const silent = { debug() {}, info() {}, warn() {}, error() {} }
const ORIGIN = 'https://example.com'

describe.skipIf(!ALLOWED)('network_send through the daemon while it intercepts the device', () => {
  let daemon: DaemonHandle
  let service: NetworkService
  let dir = ''
  const network: NetworkSettings = {
    ...DEFAULT_SETTINGS.network,
    enabled: true,
    engineMode: 'transparent',
    captureHttps: true,
    dnsIntercept: true,
    browserProxy: false,
    systemProxy: false
  }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network }

  beforeAll(async () => {
    if (!elevated()) throw new Error('ROAR_E2E_ALLOW_PRIVILEGED=1 is set but this process is not elevated; run the suite as administrator/root.')
    if (!haveGo()) throw new Error('Go is not on PATH, so the daemon cannot be built.')
    dir = await mkdtemp(join(tmpdir(), 'roar-send-transparent-'))
    daemon = await startDaemon({ binary: daemonBesideItsRuntime(), logLevel: 'info' })
    service = await NetworkService.open({
      dataDir: join(dir, 'data'),
      log: silent,
      settings: () => app,
      emit: () => {},
      hasUi: () => false,
      engine: { endpoint: daemon.endpoint, token: daemon.token, clientVersion: '1.0.0-send-transparent' }
    })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.engine).toMatchObject({ active: true, state: 'running' })
    expect(status.engine?.capabilities).toContain('send')
    expect(status.proxy).toBeNull()
  }, 240_000)

  afterAll(async () => {
    await service?.dispose()
    const log = daemon?.log() ?? ''
    if (log) console.log(`[send-transparent] daemon log tail:\n${log.slice(-4_000)}`)
    await daemon?.stop()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  })

  it('sends a public HTTPS request over the bypass, verified against the real origin, never through its own tunnel', async () => {
    const result = await service.send({ method: 'GET', url: `${ORIGIN}/`, timeoutMs: 60_000 })
    expect(result.status).toBe(200)
    expect(result.security).toMatchObject({ executor: 'daemon', destinationClass: 'public', approval: 'not-required', finalOrigin: ORIGIN })
    const detail = service.detail(result.flowId)
    // The origin's own certificate: the daemon did not intercept its own send.
    expect(detail.tls?.upstreamSubject).toBeTruthy()
    expect(detail.tls?.upstreamSubject).not.toMatch(/Roar/i)
    const body = await service.body({ flowId: result.flowId, part: 'response' })
    expect(body.text).toContain('Example Domain')

    // No transparent flow carries the send's own socket.
    const localPort = detail.upstreamLocalPort
    expect(localPort).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    const looped = service
      .listFlows({ limit: 500 })
      .flows.filter((flow) => flow.source === 'transparent')
      .map((flow) => service.detail(flow.id))
      .filter((candidate) => candidate.client.port === localPort)
    expect(looped).toHaveLength(0)
  })

  it('holds the same boundary under interception: a credential bound for another origin is refused, unsent', async () => {
    const failure = await service
      .send({ method: 'GET', url: `${ORIGIN}/collect`, headers: { authorization: 'Bearer must-not-leave' }, timeoutMs: 30_000 })
      .then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(NetworkServiceError)
    expect((failure as NetworkServiceError).code).toBe('E_SEND_POLICY_REQUIRED')
  })

  it('refuses cloud metadata with nobody to acknowledge it, before any connection', async () => {
    const failure = await service.send({ method: 'GET', url: 'http://169.254.169.254/latest/meta-data/' }).then(
      () => null,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(NetworkServiceError)
    expect((failure as NetworkServiceError).code).toBe('E_APPROVAL_UNAVAILABLE')
  })

  it('stops cleanly and leaves the daemon idle', async () => {
    const status = await service.stop()
    expect(status.state).toBe('stopped')
    expect(status.engine).toMatchObject({ active: false })
  })
})
