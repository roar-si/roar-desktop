import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createFetchClient } from '../../src/main/agent/web/http'
import { DEFAULT_ENDPOINTS, search } from '../../src/main/agent/web/search'
import type { Logger } from '../../src/main/logger'
import { bundleIsInstalled, searchPaths } from '../../src/main/search/paths'
import { SearchService } from '../../src/main/search/service'
import { describe, expect, it } from 'vitest'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const ROOT = resolve(import.meta.dirname, '..', '..')
const BUNDLE = join(ROOT, 'resources', 'searxng')
const installed = bundleIsInstalled(searchPaths(BUNDLE, tmpdir()))

/**
 * Proves the whole search path: the agent's `web_search` code, talking over the
 * real HTTP client to the real bundled SearXNG process, returning real results.
 * Skipped only when the bundle has not been built (`npm run search:prepare`).
 */
describe.skipIf(!installed)('web_search through the bundled service', () => {
  it('returns engine results from the bundled instance (not the fallback)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roar-searxng-web-'))
    const service = new SearchService({ log: silent, paths: searchPaths(BUNDLE, dir), startupTimeoutMs: 90_000, healthIntervalMs: 60_000 })
    try {
      const status = await service.start()
      expect(status.state).toBe('running')

      const client = createFetchClient(fetch)
      const response = await search(
        {
          query: 'desktop software',
          source: 'web',
          maxResults: 5,
          page: 1,
          allowedDomains: [],
          blockedDomains: [],
          recency: undefined,
          language: 'en'
        },
        { client, signal: AbortSignal.timeout(60_000), endpoints: DEFAULT_ENDPOINTS, settings: { searxngUrl: status.url ?? '' } }
      )

      // The name carries the loopback host, so this cannot be the fallback source.
      expect(response.engine).toMatch(/^searxng \(127\.0\.0\.1:\d+\)$/)
      expect(response.results.length).toBeGreaterThan(0)
      expect(response.results.every((result) => result.url.startsWith('http'))).toBe(true)
      expect(response.notes.join(' ')).not.toMatch(/showing Mwmbl/i)
    } finally {
      await service.stop()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }, 180_000)
})
