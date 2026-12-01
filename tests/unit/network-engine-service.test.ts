import 'reflect-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ProwlError } from '../../src/shared/prowl'
import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import { FakeAccountEngine, FakeProwlDaemon } from '../helpers/prowl-daemon'
import { freePort } from '../helpers/free-port'

/**
 * The service's engine wiring: the transparent/proxy mode switch, the takeover
 * by the per-account engine, and what the engines' events do to the
 * environment. Both engines are the wire-accurate fake over in-memory pairs;
 * everything else is the real service and store.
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

interface EngineHarness {
  service: NetworkService
  daemon: FakeProwlDaemon
  account: FakeAccountEngine
  events: NetworkEvent[]
  app: AppSettings
}

interface EngineHarnessOptions {
  settings?: Partial<NetworkSettings>
  prepare?: (daemon: FakeProwlDaemon) => void
  lostGraceMs?: number
  /** Whether the helper is installed. */
  engine?: boolean
  /** Whether the service has a per-account engine. */
  accountEngine?: boolean
}

async function engineHarness(options: EngineHarnessOptions = {}): Promise<EngineHarness> {
  const settings: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, port: await freePort(), ...options.settings }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network: settings }
  const events: NetworkEvent[] = []
  const daemon = new FakeProwlDaemon()
  options.prepare?.(daemon)
  const engine =
    options.engine === false
      ? undefined
      : {
          endpoint: 'test://daemon',
          token: 'test-token',
          clientVersion: '1.0.0-test',
          dial: daemon.dial,
          ...(options.lostGraceMs === undefined ? {} : { lostGraceMs: options.lostGraceMs })
        }
  const account = new FakeAccountEngine()
  const service = await NetworkService.open({
    dataDir: join(dir, `service-${services.length}`),
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    platform: 'linux',
    // The account's NSS store answers as already trusting Roar's authority,
    // so the trust gate turns HTTPS decryption on, the way an installed
    // authority does on a real machine.
    runner: { run: async (_file, args) => (args.includes('-L') ? { code: 0, stdout: 'Roar Network CA', stderr: '' } : { code: 0, stdout: '', stderr: '' }) },
    engine,
    ...(options.accountEngine === false ? {} : { account: { engine: account, clientVersion: '1.0.0-test', dial: account.daemon.dial } })
  })
  services.push(service)
  return { service, daemon, account, events, app }
}

/** The first diagnostic of a kind and message fragment, once it arrives. */
async function diagnosticOf(events: NetworkEvent[], fragment: string): Promise<{ kind: string; severity: string; message: string }> {
  let found: { kind: string; severity: string; message: string } | null = null
  await eventually(() => {
    for (const event of events) {
      if (event.type === 'diagnostic' && event.diagnostic.message.includes(fragment)) {
        found = event.diagnostic
        return true
      }
    }
    return false
  })
  if (!found) throw new Error(`No diagnostic matching "${fragment}" was emitted.`)
  return found
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-engine-'))
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('transparent mode through the daemon', () => {
  it('starts interception on the daemon and leaves the local proxy out', async () => {
    const { service, daemon } = await engineHarness()
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.proxy).toBeNull()
    expect(status.engine).toMatchObject({ connected: true, active: true, state: 'running', version: '0.1.0-test' })
    expect(status.engine?.capabilities).toContain('tun')
    expect(daemon.requests.find((request) => request.method === 'system.start')).toMatchObject({
      params: { transparent: true, capture: false, captureLan: false, quic: true, dns: true, bodyLimit: 2_097_152, decrypt: true, upstreamHttp3: 'auto' }
    })
    expect(daemon.requests.some((request) => request.method === 'system.heartbeat')).toBe(false)
  })

  it('stops the daemon when the environment stops', async () => {
    const { service, daemon } = await engineHarness()
    await service.start()
    const status = await service.stop()
    expect(status.state).toBe('stopped')
    expect(status.engine).toMatchObject({ active: false, state: 'idle' })
    expect(daemon.requests.some((request) => request.method === 'system.stop')).toBe(true)
  })

  it('adopts a daemon that was already running', async () => {
    const { service } = await engineHarness({
      prepare: (daemon) => {
        daemon.becomeRunning()
      }
    })
    const status = await service.start()
    expect(status.engine).toMatchObject({ active: true, state: 'running' })
  })

  it('carries the daemon diagnostics to the environment', async () => {
    const { service, daemon, events } = await engineHarness()
    await service.start()
    daemon.emitEvent({ type: 'diagnostic', level: 'warning', message: 'The bypass interface moved to wlp3s0.' })
    daemon.emitEvent({ type: 'network-changed', reason: 'link flapped' })
    const warning = await diagnosticOf(events, 'bypass interface moved')
    expect(warning.kind).toBe('engine')
    expect(warning.severity).toBe('warning')
    await diagnosticOf(events, 'link flapped')
  })

  it('reports the daemon flows count from the daemon status', async () => {
    const { service, daemon } = await engineHarness()
    await service.start()
    daemon.countFlow()
    daemon.countFlow()
    daemon.emitEvent({ type: 'state', status: daemonStatus(daemon, 'running') })
    await eventually(async () => (await service.status()).engine?.flows === 2)
  })

  it("serves proxy mode through the daemon's proxy listener", async () => {
    const { service, daemon, app } = await engineHarness({ settings: { engineMode: 'proxy' } })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.proxy).toEqual({ host: '127.0.0.1', port: app.network.port })
    expect(status.engine).toMatchObject({ connected: true, active: true })
    expect(daemon.lastStart).toMatchObject({ transparent: false, decrypt: true, proxy: { host: '127.0.0.1', port: app.network.port } })
    // The daemon runs the person's rules for the traffic it proxies.
    expect(daemon.ruleUpdates).toHaveLength(1)
  })

  it("uses the per-account engine when the helper cannot serve proxy mode", async () => {
    const { service, daemon, account, events, app } = await engineHarness({
      settings: { engineMode: 'proxy' },
      prepare: (daemon) => {
        daemon.handle('system.start', () => {
          throw new ProwlError(-32000, 'The proxy could not listen.', 'E_UNAVAILABLE', {})
        })
      }
    })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.proxy).toEqual({ host: '127.0.0.1', port: app.network.port })
    expect(status.engine).toMatchObject({ kind: 'account', connected: true, active: true })
    expect(status.helper).toMatchObject({ installed: true, connected: true })
    expect(daemon.requests.some((request) => request.method === 'system.start')).toBe(true)
    expect(account.daemon.lastStart).toMatchObject({ transparent: false, proxy: { host: '127.0.0.1', port: app.network.port } })
    // The engine that serves runs the person's rules.
    expect(account.daemon.ruleUpdates).toHaveLength(1)
    const diagnostic = await diagnosticOf(events, "helper's proxy is unavailable")
    expect(diagnostic.severity).toBe('warning')
  })

  it('serves proxy mode through the per-account engine when no helper is installed', async () => {
    const { service, account, events } = await engineHarness({ engine: false })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.proxy).not.toBeNull()
    expect(status.engine).toMatchObject({ kind: 'account', connected: true, active: true })
    expect(status.helper).toMatchObject({ installed: false, connected: false })
    expect(account.starts).toBe(1)
    expect(account.daemon.lastStart).toMatchObject({ transparent: false })
    const diagnostic = await diagnosticOf(events, 'helper is not installed')
    expect(diagnostic.severity).toBe('info')
    // Stopping capture stops the engine process too: nothing runs while capture is off.
    await service.stop()
    expect(account.stops).toBe(1)
    expect((await service.status()).engine).toBeNull()
  })

  it('refuses explicit transparent mode when no helper is installed, starting nothing', async () => {
    const { service, account } = await engineHarness({ engine: false, settings: { engineMode: 'transparent' } })
    await expect(service.start()).rejects.toThrow(/needs the network helper/)
    expect((await service.status()).state).toBe('failed')
    expect(account.starts).toBe(0)
  })

  it('fails the environment when no engine can serve, never capturing outside one', async () => {
    const { service, account } = await engineHarness({ engine: false })
    account.unavailable = 'This build of Roar does not carry its network engine.'
    await expect(service.start()).rejects.toThrow(/does not carry its network engine/)
    const status = await service.status()
    expect(status.state).toBe('failed')
    expect(status.proxy).toBeNull()
  })

  it('reports a missing engine when none is configured', async () => {
    const { service } = await engineHarness({ engine: false, accountEngine: false })
    await expect(service.start()).rejects.toThrow(/none is configured/)
    const status = await service.status()
    expect(status.engine).toBeNull()
    expect(status.proxy).toBeNull()
    expect(status.state).toBe('failed')
  })
})

describe('the fail-open fallback', () => {
  it('captures through the per-account engine when the helper refuses to start in auto mode', async () => {
    const { service, events } = await engineHarness({
      prepare: (daemon) => {
        daemon.handle('system.start', () => {
          throw new ProwlError(-32000, 'The daemon runs without the privileges interception needs.', 'E_NO_PRIVILEGE', {})
        })
      }
    })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.proxy).not.toBeNull()
    expect(status.engine).toMatchObject({ kind: 'account', active: true })
    const diagnostic = await diagnosticOf(events, 'Transparent interception is unavailable')
    expect(diagnostic.severity).toBe('warning')
  })

  it('fails the environment when the daemon refuses in explicit transparent mode', async () => {
    const { service, events } = await engineHarness({
      settings: { engineMode: 'transparent' },
      prepare: (daemon) => {
        daemon.handle('system.start', () => {
          throw new ProwlError(-32000, 'A full-tunnel VPN is present.', 'E_VPN_DETECTED', {})
        })
      }
    })
    await expect(service.start()).rejects.toThrow(/full-tunnel VPN/)
    const status = await service.status()
    expect(status.state).toBe('failed')
    expect(status.proxy).toBeNull()
    const diagnostic = await diagnosticOf(events, 'could not start')
    expect(diagnostic.severity).toBe('error')
  })

  it('hands capture to the per-account engine when the helper fails open, in auto mode', async () => {
    const { service, daemon, account, events } = await engineHarness()
    await service.start()
    expect((await service.status()).engine).toMatchObject({ kind: 'helper', active: true })
    daemon.failOpen()
    await eventually(async () => (await service.status()).proxy !== null)
    const status = await service.status()
    expect(status.state).toBe('running')
    expect(status.engine).toMatchObject({ kind: 'account', active: true })
    expect(account.starts).toBe(1)
    const diagnostic = await diagnosticOf(events, 'stopped intercepting')
    expect(diagnostic.severity).toBe('warning')
  })

  it('fails the environment when the daemon fails open in explicit transparent mode', async () => {
    const { service, daemon } = await engineHarness({ settings: { engineMode: 'transparent' } })
    await service.start()
    daemon.failOpen()
    await eventually(async () => (await service.status()).state === 'failed')
    expect((await service.status()).proxy).toBeNull()
  })

  it('hands capture over when the helper restarts idle behind a reconnect', async () => {
    const { service, daemon, events } = await engineHarness()
    await service.start()
    daemon.restart()
    await eventually(async () => (await service.status()).proxy !== null)
    const status = await service.status()
    expect(status.engine).toMatchObject({ kind: 'account', active: true })
    expect(status.helper).toMatchObject({ connected: true })
    await diagnosticOf(events, 'restarted without interception')
  })

  it('hands capture over when the helper never comes back', async () => {
    const { service, daemon } = await engineHarness({ lostGraceMs: 60 })
    await service.start()
    daemon.crash()
    daemon.offline = true
    await eventually(async () => (await service.status()).proxy !== null)
    const status = await service.status()
    expect(status.engine).toMatchObject({ kind: 'account', active: true })
    expect(status.helper).toMatchObject({ connected: false })
    expect(status.state).toBe('running')
  })

  it('starts the per-account engine again once when it exits, and fails rather than loop', async () => {
    const { service, account, events } = await engineHarness({ engine: false, lostGraceMs: 60 })
    await service.start()
    account.exit()
    await eventually(() => account.starts === 2)
    await eventually(async () => (await service.status()).engine?.active === true)
    expect((await service.status()).state).toBe('running')
    await diagnosticOf(events, 'per-account network engine exited')
    // A second exit in the same run is reported, not restarted.
    account.exit()
    await eventually(async () => (await service.status()).state === 'failed')
    expect(account.starts).toBe(2)
    expect((await service.status()).proxy).toBeNull()
  })
})

describe('switching modes while running', () => {
  it('restarts the environment on the other capture path', async () => {
    const { service, daemon, app } = await engineHarness()
    await service.start()
    expect((await service.status()).engine?.active).toBe(true)

    app.network = { ...app.network, engineMode: 'proxy' }
    service.settingsChanged(app.network)
    await eventually(async () => (await service.status()).proxy !== null)
    expect(daemon.requests.some((request) => request.method === 'system.stop')).toBe(true)
    // Proxy mode runs on the daemon's listener, not the tunnel.
    expect((await service.status()).engine?.active).toBe(true)
    expect(daemon.lastStart).toMatchObject({ transparent: false })

    app.network = { ...app.network, engineMode: 'auto' }
    service.settingsChanged(app.network)
    await eventually(async () => {
      const status = await service.status()
      return status.proxy === null && status.engine?.active === true
    })
    expect(daemon.lastStart).toMatchObject({ transparent: true })
    expect(daemon.requests.filter((request) => request.method === 'system.start')).toHaveLength(3)
  })

  it('leaves a stopped environment alone when the mode changes', async () => {
    const { service, daemon, app } = await engineHarness()
    app.network = { ...app.network, engineMode: 'transparent' }
    service.settingsChanged(app.network)
    await pause(60)
    expect(daemon.requests).toHaveLength(0)
    expect((await service.status()).state).toBe('stopped')
  })
})

/** The daemon's own status shape, as its state events carry it. */
function daemonStatus(daemon: FakeProwlDaemon, state: string): Record<string, unknown> {
  return {
    state,
    addresses: state === 'running' ? ['198.18.0.1'] : [],
    routes: [],
    resolvers: [],
    flows: daemon.flowCount,
    bytes: { in: 0, out: 0 },
    drops: { tun: 0, queue: 0 },
    diagnostics: [],
    heartbeat: { lastAt: 1_700_000_000_000, lost: false }
  }
}
