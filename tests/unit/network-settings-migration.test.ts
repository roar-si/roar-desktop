import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_NETWORK_SETTINGS } from '../../src/shared/schemas'
import { ConfigStore, type Vault } from '../../src/main/store/config'

/**
 * Settings written by earlier versions load through the real config store:
 * every field this version added takes its default, every choice the person
 * made survives, and a value this version cannot accept falls back on its own
 * rather than resetting the rest of the settings.
 */

const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }
const silent = { debug() {}, info() {}, warn() {}, error() {} }
let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-settings-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function load(settings: Record<string, unknown>): Promise<ConfigStore> {
  await writeFile(join(dir, 'config.json'), JSON.stringify({ settings, providers: [], personas: [], projects: [] }), 'utf8')
  const config = new ConfigStore(dir, vault, silent)
  await config.load()
  return config
}

describe('network settings from earlier versions', () => {
  it("loads the first network release's settings, keeping its choices and defaulting what it never had", async () => {
    // The network section exactly as commit 3885fa7 wrote it.
    const config = await load({
      theme: 'dark',
      network: {
        enabled: true,
        port: 9911,
        captureHttps: false,
        browserProxy: false,
        systemProxy: true,
        agent: false,
        bodyLimit: 65_536,
        historyFlows: 2_000,
        historyMb: 128,
        keepSessions: 5,
        redactHeaders: 'authorization,x-team-secret',
        redactBodies: false
      }
    })
    const settings = config.getSettings()
    expect(settings.theme).toBe('dark')
    expect(settings.network).toMatchObject({
      enabled: true,
      port: 9911,
      captureHttps: false,
      browserProxy: false,
      systemProxy: true,
      agent: false,
      bodyLimit: 65_536,
      historyFlows: 2_000,
      historyMb: 128,
      keepSessions: 5,
      redactHeaders: 'authorization,x-team-secret',
      redactBodies: false
    })
    // Everything added since takes the default.
    expect(settings.network).toMatchObject({
      engineMode: DEFAULT_NETWORK_SETTINGS.engineMode,
      quicIntercept: DEFAULT_NETWORK_SETTINGS.quicIntercept,
      dnsIntercept: DEFAULT_NETWORK_SETTINGS.dnsIntercept,
      upstreamHttp3: DEFAULT_NETWORK_SETTINGS.upstreamHttp3,
      liveCapture: false,
      captureMode: 'tun',
      captureLan: 'unicast',
      captureRotateMb: DEFAULT_NETWORK_SETTINGS.captureRotateMb,
      captureRetentionMb: DEFAULT_NETWORK_SETTINGS.captureRetentionMb,
      sendPolicy: DEFAULT_NETWORK_SETTINGS.sendPolicy
    })
    expect(settings.network.engineMode).toBe('auto')
  })

  it('loads settings that predate the network environment with the whole default section', async () => {
    const config = await load({ theme: 'light', sendOnEnter: false })
    const settings = config.getSettings()
    expect(settings.theme).toBe('light')
    expect(settings.sendOnEnter).toBe(false)
    expect(settings.network).toEqual(DEFAULT_NETWORK_SETTINGS)
  })

  it('falls back field by field for values this version cannot accept, keeping the rest', async () => {
    const config = await load({
      theme: 'dark',
      network: {
        enabled: true,
        port: 80,
        engineMode: 'kernel-module',
        captureMode: 'wifi',
        upstreamHttp3: 'sometimes',
        captureRetentionMb: -1,
        sendPolicy: { allowPrivate: 'yes', allowlist: 'not a list' },
        historyFlows: 3_000
      }
    })
    const settings = config.getSettings()
    expect(settings.theme).toBe('dark')
    expect(settings.network.enabled).toBe(true)
    expect(settings.network.historyFlows).toBe(3_000)
    expect(settings.network.port).toBe(DEFAULT_NETWORK_SETTINGS.port)
    expect(settings.network.engineMode).toBe('auto')
    expect(settings.network.captureMode).toBe('tun')
    expect(settings.network.upstreamHttp3).toBe('auto')
    expect(settings.network.captureRetentionMb).toBe(DEFAULT_NETWORK_SETTINGS.captureRetentionMb)
    expect(settings.network.sendPolicy.allowPrivate).toBe(DEFAULT_NETWORK_SETTINGS.sendPolicy.allowPrivate)
    expect(settings.network.sendPolicy.allowlist).toEqual(DEFAULT_NETWORK_SETTINGS.sendPolicy.allowlist)
  })

  it('keeps an explicit engine choice made under the previous release', async () => {
    const config = await load({ network: { enabled: false, engineMode: 'proxy', liveCapture: true, captureMode: 'device' } })
    expect(config.getSettings().network).toMatchObject({ engineMode: 'proxy', liveCapture: true, captureMode: 'device' })
  })
})
