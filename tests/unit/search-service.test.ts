import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { bundleIsInstalled, searchPaths, type SearchPaths } from '../../src/main/search/paths'
import { SearchService } from '../../src/main/search/service'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const ROOT = resolve(import.meta.dirname, '..', '..')
const BUNDLE = join(ROOT, 'resources', 'searxng')
const installed = bundleIsInstalled(searchPaths(BUNDLE, tmpdir()))

/**
 * Runs the real bundled SearXNG process: real CPython, real dependencies, real
 * search engines. The suite is skipped only when the bundle has not been built
 * (`npm run search:prepare`), never mocked.
 */
describe.skipIf(!installed)('bundled SearXNG service', () => {
  let dir: string
  let paths: SearchPaths
  let service: SearchService

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'roar-searxng-'))
    paths = searchPaths(BUNDLE, dir)
    service = new SearchService({
      log: silent,
      paths,
      startupTimeoutMs: 90_000,
      stopTimeoutMs: 15_000,
      healthIntervalMs: 60_000
    })
    const status = await service.start()
    if (status.state !== 'running') throw new Error(`Service did not start: ${status.error ?? status.state}`)
  }, 120_000)

  afterAll(async () => {
    await service?.stop()
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }, 30_000)

  it('binds an ephemeral loopback port and answers health checks', async () => {
    const status = service.statusSnapshot()
    expect(status.state).toBe('running')
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(status.pid).toBeGreaterThan(0)

    const response = await fetch(`${status.url}/healthz`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('OK')
  }, 30_000)

  it('returns real search results through the JSON API', async () => {
    const result = await service.test('desktop software')
    expect(result.ok, result.message).toBe(true)
    expect(result.results).toBeGreaterThan(0)
  }, 60_000)

  it('restarts on request and serves results again', async () => {
    const before = service.statusSnapshot()
    const restarted = await service.restart()
    expect(restarted.state).toBe('running')
    expect(restarted.restarts).toBe(before.restarts + 1)
    expect(await (await fetch(`${restarted.url}/healthz`)).text()).toBe('OK')

    const result = await service.test('open source licenses')
    expect(result.ok, result.message).toBe(true)
    expect(result.results).toBeGreaterThan(0)
  }, 120_000)

  it('shuts the child down and starts it again cleanly', async () => {
    await service.stop()
    expect(service.statusSnapshot().state).toBe('stopped')
    expect(service.statusSnapshot().pid).toBeNull()

    const status = await service.start()
    expect(status.state).toBe('running')
    expect(await (await fetch(`${status.url}/healthz`)).text()).toBe('OK')
  }, 120_000)

  it('stops promptly while a launch is still starting', async () => {
    await service.stop()
    // Start, then stop before the process can report readiness. Without an
    // explicit rejection the pending readiness wait would hold this for the
    // whole startup timeout.
    const starting = service.start()
    const stopped = await Promise.race([
      service.stop().then(() => 'stopped' as const),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 10_000))
    ])
    expect(stopped).toBe('stopped')
    await expect(starting).rejects.toThrow()
    expect(service.statusSnapshot().state).toBe('stopped')

    const status = await service.start()
    expect(status.state).toBe('running')
    expect(await (await fetch(`${status.url}/healthz`)).text()).toBe('OK')
  }, 120_000)
})
