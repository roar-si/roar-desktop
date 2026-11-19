import type { SearchServiceStatus, SearchTestResult } from '@shared/ipc'
import type { AppSettings } from '@shared/schemas'
import type { Logger } from '../logger'
import { probeSearch } from './probe'
import { SearchService, SearchServiceError } from './service'

export interface SearchSettings {
  searchBackend: AppSettings['searchBackend']
  searxngUrl: string
}

export interface SearchControllerOptions {
  service: SearchService
  log: Logger
  settings: () => SearchSettings
  env?: NodeJS.ProcessEnv
  /** Transport for probes against an external instance; the app passes `net.fetch`. */
  fetchImpl?: typeof fetch
}

const DEFAULT_QUERY = 'desktop software'

/**
 * Decides where searches go and keeps the bundled service in sync with the
 * setting.
 *
 * - `builtin`: the supervised SearXNG process, started lazily on app launch and
 *   restarted whenever the backend is selected again;
 * - `custom`: an address the user runs themselves;
 * - `ROAR_SEARXNG_URL`: an explicit override for tests and deployments. It wins
 *   over the setting and keeps the bundled process stopped.
 *
 * The agent asks for `url()` on every search, so a service that becomes ready
 * (or fails and restarts) is picked up without restarting the app.
 */
export class SearchController {
  private readonly service: SearchService
  private readonly log: Logger
  private readonly settings: () => SearchSettings
  private readonly env: NodeJS.ProcessEnv
  private readonly fetchImpl: typeof fetch
  private queue: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(options: SearchControllerOptions) {
    this.service = options.service
    this.log = options.log
    this.settings = options.settings
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  status(): SearchServiceStatus {
    return this.service.statusSnapshot()
  }

  /** The SearXNG base URL searches should use, or '' to use the built-in sources. */
  url(): string {
    const override = this.env['ROAR_SEARXNG_URL']?.trim()
    if (override) return override
    const settings = this.settings()
    if (settings.searchBackend === 'custom') return settings.searxngUrl.trim()
    return this.service.url ?? ''
  }

  /** Explains an empty URL to the agent, so its tool output says what happened. */
  hint(): string | undefined {
    if (this.env['ROAR_SEARXNG_URL']?.trim()) return undefined
    const settings = this.settings()
    if (settings.searchBackend === 'custom') {
      return settings.searxngUrl.trim()
        ? undefined
        : 'No external SearXNG address is configured, so the built-in fallback sources were used. Choose an address or switch to the built-in search service in Settings.'
    }
    const status = this.service.statusSnapshot()
    if (status.state === 'running') return undefined
    const detail = status.error ? ` ${status.error}` : ''
    return `The built-in search service is not running, so the built-in fallback sources were used.${detail}`
  }

  /**
   * Applies the current setting: starts the bundled service for `builtin`,
   * stops it otherwise. Calls are serialised, so rapid setting changes cannot
   * race two start attempts.
   */
  sync(): Promise<void> {
    this.queue = this.queue.then(() => this.apply()).catch(() => undefined)
    return this.queue
  }

  async restart(): Promise<SearchServiceStatus> {
    if (this.env['ROAR_SEARXNG_URL']?.trim() || this.settings().searchBackend !== 'builtin') {
      throw new SearchServiceError('The built-in search service is not in use, so there is nothing to restart.')
    }
    return this.service.restart()
  }

  /** Runs a real query through whichever backend is active. */
  test(): Promise<SearchTestResult> {
    const url = this.url()
    if (!url) {
      return Promise.resolve({
        ok: false,
        message:
          this.settings().searchBackend === 'custom'
            ? 'Enter the address of your SearXNG server first.'
            : 'The built-in search service is not running yet.',
        latencyMs: 0,
        results: 0
      })
    }
    if (url === this.service.url) return this.service.test(DEFAULT_QUERY)
    return probeSearch(url, DEFAULT_QUERY, this.fetchImpl)
  }

  dispose(): void {
    this.disposed = true
    this.service.dispose()
  }

  private async apply(): Promise<void> {
    if (this.disposed) return
    if (this.env['ROAR_SEARXNG_URL']?.trim() || this.settings().searchBackend === 'custom') {
      await this.service.stop()
      return
    }
    try {
      await this.service.start()
    } catch (error) {
      // The status already carries the reason and a restart is scheduled when
      // appropriate; this only records that the first attempt failed.
      if (error instanceof SearchServiceError) this.log.warn(`Search service unavailable: ${error.message}`)
    }
  }
}
