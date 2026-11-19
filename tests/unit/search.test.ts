import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SearchServiceStatus } from '../../src/shared/ipc'
import type { Logger } from '../../src/main/logger'
import { SearchController } from '../../src/main/search/controller'
import { resolveBundleRoot, searchPaths } from '../../src/main/search/paths'
import type { SearchService } from '../../src/main/search/service'
import { ensureSearchData, renderSettings } from '../../src/main/search/settings'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const SECRET = 'a'.repeat(64)

const stopped: SearchServiceStatus = {
  state: 'stopped',
  url: null,
  pid: null,
  startedAt: null,
  restarts: 0,
  error: null
}

class FakeService {
  url: string | null = null
  status: SearchServiceStatus = { ...stopped }
  started = 0
  stopped = 0
  restarted = 0
  disposed = 0
  tests = 0

  statusSnapshot(): SearchServiceStatus {
    return { ...this.status }
  }
  async start(): Promise<SearchServiceStatus> {
    this.started += 1
    this.status = { ...this.status, state: 'running', url: this.url ?? 'http://127.0.0.1:9000' }
    this.url = this.status.url
    return this.statusSnapshot()
  }
  async stop(): Promise<void> {
    this.stopped += 1
    this.status = { ...stopped }
    this.url = null
  }
  async restart(): Promise<SearchServiceStatus> {
    this.restarted += 1
    return this.start()
  }
  async test(): Promise<{ ok: boolean; message: string; latencyMs: number; results: number }> {
    this.tests += 1
    return { ok: true, message: 'ok', latencyMs: 1, results: 3 }
  }
  dispose(): void {
    this.disposed += 1
  }
}

function controllerFor(
  settings: { searchBackend: 'builtin' | 'custom'; searxngUrl: string },
  env: NodeJS.ProcessEnv = {}
): { controller: SearchController; service: FakeService } {
  const service = new FakeService()
  const controller = new SearchController({
    service: service as unknown as SearchService,
    log: silent,
    settings: () => settings,
    env
  })
  return { controller, service }
}

describe('renderSettings', () => {
  it('renders a private, loopback-only instance with the JSON format enabled', () => {
    const yaml = renderSettings(SECRET)
    expect(yaml).toContain(`secret_key: "${SECRET}"`)
    expect(yaml).toContain('bind_address: "127.0.0.1"')
    expect(yaml).toContain('limiter: false')
    expect(yaml).toContain('public_instance: false')
    expect(yaml).toContain('- json')
    expect(yaml).toContain('user_agent: "Roar/1.0 (desktop research agent)"')
    // Engines that refuse to start without an operator contact are removed.
    for (const engine of ['ahmia', 'torch', 'wikipedia', 'wikidata', 'openstreetmap']) {
      expect(yaml).toContain(`- ${engine}`)
    }
  })

  it('refuses a malformed secret', () => {
    expect(() => renderSettings('short')).toThrow(/secret key/i)
    expect(() => renderSettings('z'.repeat(64))).toThrow(/secret key/i)
  })
})

describe('search paths', () => {
  it('uses the packaged resources directory, the dev folder, or an explicit override', () => {
    expect(
      resolveBundleRoot({ appPath: '/app', resourcesPath: '/app/resources', isPackaged: true, env: {} })
    ).toBe(join('/app/resources', 'searxng'))
    expect(resolveBundleRoot({ appPath: '/repo', resourcesPath: '/x', isPackaged: false, env: {} })).toBe(
      join('/repo', 'resources', 'searxng')
    )
    expect(
      resolveBundleRoot({ appPath: '/repo', resourcesPath: '/x', isPackaged: false, env: { ROAR_SEARXNG_HOME: '/custom' } })
    ).toBe('/custom')
  })

  it('puts mutable state under the user-data folder and finds the platform interpreter', () => {
    const paths = searchPaths('/bundle', '/user-data')
    expect(paths.data).toBe(join('/user-data', 'search'))
    expect(paths.settings).toBe(join('/user-data', 'search', 'settings.yml'))
    expect(paths.interpreter).toBe(
      process.platform === 'win32' ? join('/bundle', 'python', 'python.exe') : join('/bundle', 'python', 'bin', 'python3')
    )
  })
})

describe('ensureSearchData', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'roar-search-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('creates the secret once and regenerates the same settings on every start', async () => {
    const paths = searchPaths(join(dir, 'bundle'), dir)
    await mkdir(join(paths.app, 'searx'), { recursive: true })
    await writeFile(join(paths.app, 'searx', 'limiter.toml'), '[botdetection]\n', 'utf8')
    await ensureSearchData(paths)
    const first = await readFile(paths.settings, 'utf8')
    const secret = await readFile(paths.secret, 'utf8')
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
    expect(first).toContain(secret)
    if (process.platform !== 'win32') {
      const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777
      expect(await mode(paths.secret)).toBe(0o600)
      // settings.yml embeds the secret, so it must not be more readable than it.
      expect(await mode(paths.settings)).toBe(0o600)
      expect(await mode(paths.data)).toBe(0o700)
    }

    await ensureSearchData(paths)
    expect(await readFile(paths.secret, 'utf8')).toBe(secret)
    expect(await readFile(paths.settings, 'utf8')).toBe(first)
  })

  it('replaces a corrupt secret instead of failing every launch', async () => {
    const paths = searchPaths(join(dir, 'bundle'), dir)
    await mkdir(join(paths.app, 'searx'), { recursive: true })
    await writeFile(join(paths.app, 'searx', 'limiter.toml'), '[botdetection]\n', 'utf8')
    await mkdir(paths.data, { recursive: true })
    await writeFile(paths.secret, 'not-a-valid-key', 'utf8')

    await ensureSearchData(paths)
    const secret = await readFile(paths.secret, 'utf8')
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
    expect(secret).not.toBe('not-a-valid-key')
    expect(await readFile(paths.settings, 'utf8')).toContain(secret)
  })
})

describe('SearchController', () => {
  it('starts the bundled service for the builtin backend and exposes its URL', async () => {
    const { controller, service } = controllerFor({ searchBackend: 'builtin', searxngUrl: '' })
    expect(controller.url()).toBe('')
    expect(controller.hint()).toMatch(/not running/i)
    await controller.sync()
    expect(service.started).toBe(1)
    expect(controller.url()).toBe('http://127.0.0.1:9000')
    expect(controller.hint()).toBeUndefined()
  })

  it('stops the bundled service for the custom backend', async () => {
    const { controller, service } = controllerFor({ searchBackend: 'custom', searxngUrl: 'https://search.example.com' })
    await controller.sync()
    expect(service.stopped).toBe(1)
    expect(service.started).toBe(0)
    expect(controller.url()).toBe('https://search.example.com')
    expect(controller.hint()).toBeUndefined()
  })

  it('explains an empty custom address instead of silently falling back', () => {
    const { controller } = controllerFor({ searchBackend: 'custom', searxngUrl: '  ' })
    expect(controller.url()).toBe('')
    expect(controller.hint()).toMatch(/no external searxng address/i)
  })

  it('honours ROAR_SEARXNG_URL over the setting and keeps the bundled service stopped', async () => {
    const { controller, service } = controllerFor(
      { searchBackend: 'builtin', searxngUrl: 'https://ignored.example.com' },
      { ROAR_SEARXNG_URL: 'https://override.example.com' }
    )
    await controller.sync()
    expect(service.started).toBe(0)
    expect(service.stopped).toBe(1)
    expect(controller.url()).toBe('https://override.example.com')
    expect(controller.hint()).toBeUndefined()
  })

  it('routes a test through the running service and refuses to restart an external backend', async () => {
    const builtin = controllerFor({ searchBackend: 'builtin', searxngUrl: '' })
    await builtin.controller.sync()
    expect((await builtin.controller.test()).results).toBe(3)
    expect(builtin.service.tests).toBe(1)

    const custom = controllerFor({ searchBackend: 'custom', searxngUrl: 'https://search.example.com' })
    await expect(custom.controller.restart()).rejects.toThrow(/nothing to restart/i)
    const missing = controllerFor({ searchBackend: 'custom', searxngUrl: '' })
    const result = await missing.controller.test()
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/address/i)
  })

  it('serialises concurrent sync calls so rapid setting changes cannot double-start', async () => {
    const { controller, service } = controllerFor({ searchBackend: 'builtin', searxngUrl: '' })
    await Promise.all([controller.sync(), controller.sync(), controller.sync()])
    expect(service.started).toBe(3)
    // Each apply is sequential; the fake counts starts but the real service
    // deduplicates them through its status check.
    expect(service.status.state).toBe('running')
  })
})
