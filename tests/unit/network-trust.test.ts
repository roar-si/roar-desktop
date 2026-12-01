import 'reflect-metadata'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import type { CommandResult, CommandRunner } from '../../src/main/network/certificates'
import { FakeAccountEngine, FakeProwlDaemon } from '../helpers/prowl-daemon'
import { freePort } from '../helpers/free-port'

/**
 * The trust gate at start: HTTPS decryption is offered to an engine only when
 * the applications being captured can trust the certificates Roar issues —
 * the account's or the machine's store already holds the authority, or it can
 * be installed without administrator rights. Otherwise the engine is started
 * with decryption off and says so, and Roar's own connections are protected
 * regardless.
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

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })
const failed = (stderr = 'failed'): CommandResult => ({ code: 1, stdout: '', stderr })

/** A Linux certutil (NSS) stand-in. `trusted` is the store's state before any install. */
function nssRunner(trusted: boolean, installWorks = true): CommandRunner & { calls: Array<{ file: string; args: string[] }> } {
  const calls: Array<{ file: string; args: string[] }> = []
  let installed = false
  return {
    calls,
    async run(file, args) {
      calls.push({ file, args })
      if (!args.includes('-L')) {
        if (!installWorks) return failed('The NSS store could not be opened')
        installed = true
        return ok()
      }
      return trusted || installed ? ok('Roar Network CA') : failed('not trusted')
    }
  }
}

let dir = ''
const services: NetworkService[] = []

interface Harness {
  service: NetworkService
  daemon: FakeProwlDaemon
  events: NetworkEvent[]
}

interface HarnessOptions {
  settings?: Partial<NetworkSettings>
  runner?: CommandRunner
  protectedHosts?: () => string[]
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const settings: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, port: await freePort(), ...options.settings }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network: settings }
  const events: NetworkEvent[] = []
  const daemon = new FakeProwlDaemon()
  const account = new FakeAccountEngine()
  const service = await NetworkService.open({
    dataDir: join(dir, `service-${services.length}`),
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    platform: 'linux',
    ...(options.runner ? { runner: options.runner } : {}),
    ...(options.protectedHosts ? { protectedHosts: options.protectedHosts } : {}),
    engine: {
      endpoint: 'test://daemon',
      token: 'test-token',
      clientVersion: '1.0.0-test',
      dial: daemon.dial
    },
    account: { engine: account, clientVersion: '1.0.0-test', dial: account.daemon.dial }
  })
  services.push(service)
  return { service, daemon, events }
}

async function diagnosticOf(events: NetworkEvent[], fragment: string): Promise<{ kind: string; severity: string; message: string; detail?: string }> {
  let found: { kind: string; severity: string; message: string; detail?: string } | null = null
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
  dir = await mkdtemp(join(tmpdir(), 'roar-trust-'))
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
  await rm(dir, { recursive: true, force: true })
})

describe('the trust gate at start', () => {
  it('decrypts when the account already trusts the authority', async () => {
    const { service, daemon } = await harness({ runner: nssRunner(true) })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(daemon.lastStart).toMatchObject({ decrypt: true, quic: true })
    // No browsers had started, so the QUIC trust list is empty.
    expect(daemon.lastStart.quicTrust ?? []).toEqual([])
  })

  it('installs the authority into the account store without administrator rights, then decrypts', async () => {
    const runner = nssRunner(false)
    const { service, daemon, events } = await harness({ runner })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(daemon.lastStart).toMatchObject({ decrypt: true })
    expect(runner.calls.some((call) => call.args.includes('-A'))).toBe(true)
    const installed = await diagnosticOf(events, 'NSS trust store')
    expect(installed.severity).toBe('info')
  })

  it('captures without decryption when the authority cannot be installed, and says what to do', async () => {
    const runner = nssRunner(false, false)
    const { service, daemon, events } = await harness({ runner })
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(daemon.lastStart).toMatchObject({ decrypt: false, quic: false })
    const warning = await diagnosticOf(events, 'captured without decryption')
    expect(warning.severity).toBe('warning')
    expect(warning.detail).toContain('Install trust')
  })

  it('captures without decryption on a platform whose trust install needs a prompt', async () => {
    const settings: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, port: await freePort() }
    const app: AppSettings = { ...DEFAULT_SETTINGS, network: settings }
    const events: NetworkEvent[] = []
    const daemon = new FakeProwlDaemon()
    const account = new FakeAccountEngine()
    const service = await NetworkService.open({
      dataDir: join(dir, 'darwin'),
      log: silent,
      settings: () => app,
      emit: (event) => events.push(event),
      platform: 'darwin',
      runner: { run: async () => failed('not trusted') },
      engine: { endpoint: 'test://daemon', token: 'test-token', clientVersion: '1.0.0-test', dial: daemon.dial },
      account: { engine: account, clientVersion: '1.0.0-test', dial: account.daemon.dial }
    })
    services.push(service)
    const status = await service.start()
    expect(status.state).toBe('running')
    expect(daemon.lastStart).toMatchObject({ decrypt: false, quic: false })
    const warning = await diagnosticOf(events, 'captured without decryption')
    expect(warning.detail).toContain('Install trust')
  })

  it('leaves decryption off when the person chose not to decrypt HTTPS', async () => {
    const { service, daemon } = await harness({ runner: nssRunner(true), settings: { captureHttps: false } })
    await service.start()
    expect(daemon.lastStart).toMatchObject({ decrypt: false })
  })
})

describe('the engine start carries the capture scope and the protected hosts', () => {
  it('protects the configured providers and names the app as a trusted tree', async () => {
    const { service, daemon } = await harness({
      runner: nssRunner(true),
      protectedHosts: () => ['api.anthropic.com', 'Api.OpenAI.COM.', '', 'gateway.example.test']
    })
    await service.start()
    expect(daemon.lastStart.protectedHosts).toEqual(['api.anthropic.com', 'api.openai.com', 'gateway.example.test'])
    const own = daemon.lastStart.tlsTrust?.find((entry: { pid: number }) => entry.pid === process.pid)
    expect(own?.path).toBe(process.execPath)
    // The scope defaults to every application.
    expect(daemon.lastStart.decryptScope).toBeUndefined()
  })

  it('asks the engine for the trusted scope when the person chose it', async () => {
    const { service, daemon } = await harness({ runner: nssRunner(true), settings: { decryptScope: 'trusted' } })
    await service.start()
    expect(daemon.lastStart.decryptScope).toBe('trusted')
    expect(daemon.lastStart.tlsTrust?.some((entry: { pid: number }) => entry.pid === process.pid)).toBe(true)
  })
})
