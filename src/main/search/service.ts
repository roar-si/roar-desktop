import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { SearchServiceStatus, SearchTestResult } from '@shared/ipc'
import type { Logger } from '../logger'
import { bundleIsInstalled, type SearchPaths } from './paths'
import { probeSearch } from './probe'
import { ensureSearchData } from './settings'

export interface SearchServiceOptions {
  log: Logger
  paths: SearchPaths
  /** Called on every state transition and restart. */
  onStatus?: (status: SearchServiceStatus) => void
  /**
   * Transport for health checks and the settings "Test" query. The app passes
   * Electron's `net.fetch`, so a proxy or private CA the OS trusts is honoured
   * for an external instance too. Defaults to the global fetch.
   */
  fetchImpl?: typeof fetch
  startupTimeoutMs?: number
  stopTimeoutMs?: number
  healthIntervalMs?: number
  /** Consecutive failed health checks before the service is restarted. */
  unhealthyAfter?: number
  now?: () => number
}

/** An expected, user-facing failure to start or reach the service. */
export class SearchServiceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SearchServiceError'
  }
}

const READY_PREFIX = 'ROAR-SEARXNG-READY '
const ERROR_PREFIX = 'ROAR-SEARXNG-ERROR '
const MAX_LOG_TAIL = 40

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Supervises the bundled SearXNG process.
 *
 * Lifecycle guarantees:
 *
 * - one process per app session, bound to an ephemeral loopback port;
 * - readiness is reported by the runner itself, not assumed from a timer;
 * - unexpected exits and failed health checks restart with capped exponential
 *   backoff, while a missing or broken bundle fails once with a clear message;
 * - shutdown closes the child's stdin, which the runner treats as a stop
 *   signal; if the child ignores it, it is killed. A crashed or killed parent
 *   closes the same pipe, so orphaned servers exit on their own.
 */
export class SearchService {
  private readonly log: Logger
  private readonly paths: SearchPaths
  private readonly fetchImpl: typeof fetch
  private readonly startupTimeoutMs: number
  private readonly stopTimeoutMs: number
  private readonly healthIntervalMs: number
  private readonly unhealthyAfter: number
  private readonly now: () => number
  private readonly onStatus: ((status: SearchServiceStatus) => void) | undefined

  private child: ChildProcessWithoutNullStreams | null = null
  private status: SearchServiceStatus = { state: 'stopped', url: null, pid: null, startedAt: null, restarts: 0, error: null }
  private desired = false
  private disposed = false
  private startPromise: Promise<SearchServiceStatus> | null = null
  /** Rejects the pending readiness wait when its process is stopped on purpose. */
  private cancelReady: ((error: Error) => void) | null = null
  /** Identifies the current launch so a superseded one cannot touch its state. */
  private launchId = 0
  private healthTimer: NodeJS.Timeout | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private failures = 0
  private backoff = 0
  private logTail: string[] = []
  private stdoutBuffer = ''
  private stderrBuffer = ''

  constructor(options: SearchServiceOptions) {
    this.log = options.log
    this.paths = options.paths
    this.fetchImpl = options.fetchImpl ?? fetch
    this.onStatus = options.onStatus
    this.startupTimeoutMs = options.startupTimeoutMs ?? 45_000
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000
    this.healthIntervalMs = options.healthIntervalMs ?? 15_000
    this.unhealthyAfter = options.unhealthyAfter ?? 3
    this.now = options.now ?? Date.now
  }

  /** The loopback base URL while the service is running. */
  get url(): string | null {
    return this.status.state === 'running' ? this.status.url : null
  }

  statusSnapshot(): SearchServiceStatus {
    return { ...this.status }
  }

  /**
   * Starts the service if it is not already running. Concurrent calls share one
   * start attempt. Errors are reported through the status as well as thrown, so
   * a caller that wants to ignore them can simply log the rejection.
   */
  async start(): Promise<SearchServiceStatus> {
    this.desired = true
    if (this.status.state === 'running' && this.child) return this.statusSnapshot()
    if (this.startPromise) return this.startPromise
    const id = ++this.launchId
    this.startPromise = this.launch(id).finally(() => {
      // A superseded launch must not clear the promise of the current one.
      if (this.launchId === id) this.startPromise = null
    })
    return this.startPromise
  }

  /** Stops the service and prevents automatic restarts until `start` is called again. */
  async stop(): Promise<void> {
    this.desired = false
    this.clearRestartTimer()
    // A launch waiting for readiness would otherwise block until its timeout,
    // because the exit handler no longer owns that deferred once the child is
    // detached below.
    this.cancelPendingReady(new SearchServiceError('The local search service was stopped.'))
    await this.terminateChild()
    // Let an in-flight launch settle before the final status is written, so its
    // failure path cannot overwrite the stopped state afterwards.
    const inFlight = this.startPromise
    if (inFlight) await inFlight.catch(() => undefined)
    this.setStatus({ state: 'stopped', url: null, pid: null, startedAt: null, error: null })
  }

  /** Stops and starts the service, resetting the restart backoff. */
  async restart(): Promise<SearchServiceStatus> {
    this.backoff = 0
    await this.stop()
    this.desired = true
    this.status = { ...this.status, restarts: this.status.restarts + 1 }
    this.emit()
    return this.start()
  }

  /**
   * Runs a real query through the service so the settings screen can prove that
   * engines are reachable. This uses the public HTTP interface, exactly like the
   * agent's search tool does.
   */
  async test(query = 'desktop software'): Promise<SearchTestResult> {
    const base = this.url
    if (!base) {
      return { ok: false, message: 'The local search service is not running.', latencyMs: 0, results: 0 }
    }
    return probeSearch(base, query, this.fetchImpl)
  }

  /** Releases the process without blocking application shutdown. */
  dispose(): void {
    this.disposed = true
    this.desired = false
    this.clearRestartTimer()
    this.clearHealthTimer()
    this.cancelPendingReady(new SearchServiceError('The application is shutting down.'))
    this.setStatus({ state: 'stopped', url: null, pid: null, startedAt: null, error: null })
    const child = this.child
    this.child = null
    if (!child) return
    // Closing stdin is the graceful signal; the kill is a safety net for a
    // child that is stuck before it notices EOF.
    try {
      child.stdin.end()
    } catch {
      // Already closed.
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, 3_000)
    timer.unref?.()
  }

  private async launch(id: number): Promise<SearchServiceStatus> {
    if (this.disposed || !this.desired) return this.statusSnapshot()
    if (!bundleIsInstalled(this.paths)) {
      const error = new SearchServiceError(
        'The bundled search service is missing. Run `npm run search:prepare` when building from source.'
      )
      this.setStatus({ state: 'failed', url: null, pid: null, startedAt: null, error: error.message })
      throw error
    }

    this.setStatus({ state: 'starting', url: null, pid: null, startedAt: null, error: null })
    try {
      await ensureSearchData(this.paths)
      // A stop may have arrived while the data directory was being prepared.
      if (this.disposed || !this.desired) throw new SearchServiceError('The local search service was stopped before it started.')
      await this.spawnAndAwaitReady(id)
      return this.statusSnapshot()
    } catch (error) {
      // A stop, restart or newer launch has taken over; this attempt is stale
      // and must not kill the new child or report a failure over its status.
      if (this.launchId !== id) throw error
      await this.terminateChild()
      if (this.disposed || !this.desired) {
        this.setStatus({ state: 'stopped', url: null, pid: null, startedAt: null, error: null })
        throw error
      }
      this.setStatus({ state: 'failed', url: null, pid: null, startedAt: null, error: messageOf(error) })
      if (!this.disposed) this.scheduleRestart(messageOf(error))
      throw error
    }
  }

  private spawnAndAwaitReady(id: number): Promise<void> {
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      SEARXNG_SETTINGS_PATH: this.paths.settings,
      SEARXNG_DISABLE_ETC_SETTINGS: '1',
      PYTHONUTF8: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
      TEMP: this.paths.tmp,
      TMP: this.paths.tmp,
      TMPDIR: this.paths.tmp
    }
    for (const key of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONUSERBASE']) delete environment[key]

    const child = spawn(this.paths.interpreter, ['-s', '-P', this.paths.runner], {
      cwd: this.paths.data,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child
    this.stdoutBuffer = ''
    this.stderrBuffer = ''
    this.logTail = []

    const ready = deferred<void>()
    const timer = setTimeout(() => {
      if (this.launchId !== id) return
      ready.reject(
        new SearchServiceError(
          `The local search service did not become ready within ${Math.round(this.startupTimeoutMs / 1000)} s.`
        )
      )
    }, this.startupTimeoutMs)
    timer.unref?.()
    const settleError = (error: Error): void => {
      clearTimeout(timer)
      ready.reject(error)
    }
    // `stop()` rejects the wait directly, since it detaches the child before the
    // exit handler runs and that handler would then return without settling.
    this.cancelReady = (error) => {
      clearTimeout(timer)
      ready.reject(error)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')

    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.stdoutBuffer += chunk
      let newline: number
      while ((newline = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '')
        this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
        this.handleProtocolLine(child, line, ready, timer)
      }
    })

    child.stderr.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.stderrBuffer += chunk
      let newline: number
      while ((newline = this.stderrBuffer.indexOf('\n')) !== -1) {
        const line = this.stderrBuffer.slice(0, newline).replace(/\r$/, '')
        this.stderrBuffer = this.stderrBuffer.slice(newline + 1)
        if (line.trim()) this.record(line)
      }
    })

    child.on('error', (error) => {
      if (this.child !== child) return
      this.record(`Failed to start the bundled interpreter: ${messageOf(error)}`)
      settleError(new SearchServiceError(`The bundled Python runtime could not be started: ${messageOf(error)}`))
    })

    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      this.clearHealthTimer()
      const detail = this.logTail.length > 0 ? `\n${this.logTail.slice(-8).join('\n')}` : ''
      const reason = `The local search service exited (${signal ?? `code ${code ?? 'unknown'}`}).${detail}`
      if (this.status.state !== 'running') {
        settleError(new SearchServiceError(reason))
        return
      }
      this.log.warn(reason)
      this.setStatus({ state: 'failed', url: null, pid: null, startedAt: null, error: reason })
      if (this.desired && !this.disposed) this.scheduleRestart('the service exited unexpectedly')
    })

    return ready.promise.finally(() => {
      clearTimeout(timer)
      this.cancelReady = null
    })
  }

  private handleProtocolLine(
    child: ChildProcessWithoutNullStreams,
    line: string,
    ready: ReturnType<typeof deferred<void>>,
    timer: NodeJS.Timeout
  ): void {
    if (line.startsWith(READY_PREFIX)) {
      try {
        const payload = JSON.parse(line.slice(READY_PREFIX.length)) as { port?: unknown; pid?: unknown }
        if (typeof payload.port !== 'number' || !Number.isInteger(payload.port) || payload.port <= 0) {
          throw new Error('The readiness message did not contain a valid port.')
        }
        clearTimeout(timer)
        const url = `http://127.0.0.1:${payload.port}`
        this.child = child
        this.backoff = 0
        this.failures = 0
        this.log.info(`Local search service ready at ${url} (pid ${payload.pid ?? child.pid ?? 'unknown'})`)
        this.setStatus({ state: 'running', url, pid: child.pid ?? null, startedAt: this.now(), error: null })
        this.startHealthChecks()
        ready.resolve()
      } catch (error) {
        ready.reject(new SearchServiceError(`The local search service sent an invalid readiness message: ${messageOf(error)}`))
        void this.terminateChild()
      }
      return
    }
    if (line.startsWith(ERROR_PREFIX)) {
      let message = line.slice(ERROR_PREFIX.length)
      try {
        const payload = JSON.parse(message) as { message?: unknown }
        if (typeof payload.message === 'string') message = payload.message
      } catch {
        // Keep the raw text.
      }
      this.record(`Startup failure: ${message}`)
      ready.reject(new SearchServiceError(`The local search service failed to start: ${message}`))
      return
    }
    if (line.trim()) this.record(line)
  }

  private record(line: string): void {
    this.logTail.push(line)
    if (this.logTail.length > MAX_LOG_TAIL) this.logTail.shift()
    if (/\bERROR\b|\bCRITICAL\b/.test(line)) this.log.error(`[searxng] ${line}`)
    else if (/\bWARNING\b/.test(line)) this.log.warn(`[searxng] ${line}`)
    else this.log.debug(`[searxng] ${line}`)
  }

  private startHealthChecks(): void {
    this.clearHealthTimer()
    this.healthTimer = setInterval(() => void this.checkHealth(), this.healthIntervalMs)
    this.healthTimer.unref?.()
  }

  private async checkHealth(): Promise<void> {
    const base = this.status.url
    if (!base || this.status.state !== 'running') return
    let healthy = false
    try {
      const response = await this.fetchImpl(`${base}/healthz`, { signal: AbortSignal.timeout(4_000) })
      healthy = response.ok
      await response.body?.cancel().catch(() => undefined)
    } catch {
      healthy = false
    }
    if (healthy) {
      this.failures = 0
      return
    }
    this.failures += 1
    this.log.warn(`Local search service failed a health check (${this.failures}/${this.unhealthyAfter})`)
    if (this.failures < this.unhealthyAfter) return
    this.failures = 0
    await this.terminateChild()
    this.setStatus({ state: 'failed', url: null, pid: null, startedAt: null, error: 'The service stopped answering health checks.' })
    if (this.desired && !this.disposed) this.scheduleRestart('it stopped answering health checks')
  }

  private scheduleRestart(reason: string): void {
    if (this.disposed || !this.desired || this.restartTimer) return
    const delay = Math.min(30_000, 1_000 * 2 ** this.backoff)
    this.backoff = Math.min(this.backoff + 1, 5)
    this.status = { ...this.status, restarts: this.status.restarts + 1 }
    this.emit()
    this.log.warn(`Restarting the local search service in ${Math.round(delay / 1000)} s because ${reason}`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.disposed || !this.desired) return
      // A manual start may have won the race; never run two servers.
      if (this.child || this.status.state === 'starting' || this.status.state === 'running') return
      // Through `start()` so a concurrent caller shares this attempt instead of
      // launching a second process beside it.
      void this.start().catch(() => undefined)
    }, delay)
    this.restartTimer.unref?.()
  }

  private async terminateChild(): Promise<void> {    const child = this.child
    this.child = null
    this.clearHealthTimer()
    if (!child) return
    await new Promise<void>((resolve) => {
      let finished = false
      const finish = (): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
        finish()
      }, this.stopTimeoutMs)
      timer.unref?.()
      child.once('exit', finish)
      child.once('error', finish)
      try {
        child.stdin.end()
      } catch {
        finish()
      }
    })
  }

  /** Rejects a launch that is still waiting for readiness, so stopping is immediate. */
  private cancelPendingReady(error: Error): void {
    const cancel = this.cancelReady
    this.cancelReady = null
    cancel?.(error)
  }

  private clearHealthTimer(): void {    if (this.healthTimer) clearInterval(this.healthTimer)
    this.healthTimer = null
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
  }

  private setStatus(next: Omit<SearchServiceStatus, 'restarts'> & { restarts?: number }): void {
    this.status = { ...next, restarts: this.status.restarts }
    this.emit()
  }

  private emit(): void {
    this.onStatus?.({ ...this.status })
  }
}
