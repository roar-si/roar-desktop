import 'reflect-metadata'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent } from '../../src/shared/network'
import { NetworkService } from '../../src/main/network/service'
import { freePort } from '../helpers/free-port'
import { buildDaemon, buildDaemonAt, haveGo, root, startDaemon, type DaemonHandle } from './harness'

/**
 * The helper version policy, against real helpers: the production
 * NetworkService talking to a real `roar-prowl` built at the app's version,
 * at an older one and at a newer one. Transparent interception runs only with
 * the matching helper; an explicit transparent choice fails with the remedy,
 * and auto mode falls back visibly to the protocol-compatible proxy listener.
 */

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const GO = haveGo()
let appVersion = ''
const daemons: DaemonHandle[] = []
const services: NetworkService[] = []
const dirs: string[] = []

beforeAll(async () => {
  appVersion = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose().catch(() => undefined)
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

async function open(daemon: DaemonHandle, engineMode: NetworkSettings['engineMode'], expected: string | undefined): Promise<{ service: NetworkService; events: NetworkEvent[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'roar-helper-version-'))
  dirs.push(dir)
  const network: NetworkSettings = { ...DEFAULT_SETTINGS.network, enabled: true, engineMode, port: await freePort(), browserProxy: false, systemProxy: false }
  const app: AppSettings = { ...DEFAULT_SETTINGS, network }
  const events: NetworkEvent[] = []
  const service = await NetworkService.open({
    dataDir: dir,
    log: silent,
    settings: () => app,
    emit: (event) => events.push(event),
    engine: { endpoint: daemon.endpoint, token: daemon.token, clientVersion: appVersion, expectedHelperVersion: expected }
  })
  services.push(service)
  return { service, events }
}

describe.skipIf(!GO)('the helper version policy against real helpers', () => {
  it('reports a matching helper as compatible before capture starts', async () => {
    const daemon = await startDaemon({ binary: buildDaemon() })
    daemons.push(daemon)
    const { service } = await open(daemon, 'auto', appVersion)
    await service.probeHelper(5)
    const status = await service.status()
    expect(status.helper).toMatchObject({ installed: true, connected: true, version: appVersion, expected: appVersion, compatibility: 'compatible', remedy: null })
  })

  it('refuses an explicit transparent start with an older helper, naming the remedy', async () => {
    const daemon = await startDaemon({ binary: buildDaemonAt('0.0.1') })
    daemons.push(daemon)
    const { service } = await open(daemon, 'transparent', appVersion)
    await expect(service.start()).rejects.toThrow(/network helper is version 0\.0\.1 and Roar is/)
    const status = await service.status()
    expect(status.state).toBe('failed')
    expect(status.engine?.active).toBe(false)
    expect(status.helper).toMatchObject({ version: '0.0.1', compatibility: 'outdated' })
    expect(status.helper.remedy).toMatch(/Update the helper from Network > Setup/)
  })

  it('falls back visibly in auto mode to the proxy listener a newer helper still serves', async () => {
    const daemon = await startDaemon({ binary: buildDaemonAt('99.0.0') })
    daemons.push(daemon)
    const { service } = await open(daemon, 'auto', appVersion)
    const status = await service.start()
    expect(status.state).toBe('running')
    // The daemon serves proxy mode, which needs no version agreement beyond
    // the protocol; transparent interception was refused.
    expect(status.engine).toMatchObject({ connected: true, active: true })
    expect(status.helper.compatibility).toBe('newer')
    const warning = service.diagnostics().find((entry) => entry.message.startsWith('Transparent interception is unavailable'))
    expect(warning?.detail).toMatch(/newer than Roar/)
  })

  it('applies no policy when the build sets none', async () => {
    const daemon = await startDaemon({ binary: buildDaemonAt('0.0.1') })
    daemons.push(daemon)
    const { service } = await open(daemon, 'auto', undefined)
    await service.probeHelper(5)
    const status = await service.status()
    expect(status.helper).toMatchObject({ version: '0.0.1', expected: null, compatibility: 'compatible' })
  })
})
