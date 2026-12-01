import type { AppUpdateState } from '@shared/ipc'
import type { Logger } from './logger'

/**
 * Application updates through electron-updater, from the GitHub releases the
 * `publish` configuration in package.json names.
 *
 * Updates replace the app; the network helper is versioned with it and moves
 * with it where the platform's installer can do that — the Windows installer
 * updates the service in place, the Linux packages' scripts update the unit —
 * and otherwise the app detects the version mismatch on the next handshake and
 * offers to update the helper (macOS, AppImage). See
 * src/main/network/engine/helper.ts for the version policy.
 *
 * Updates are checked only in a packaged build, and never when
 * ROAR_DISABLE_UPDATES=1 (managed deployments that ship updates themselves).
 * A downloaded update installs when the app quits, or at once on request.
 */

/** The part of electron-updater's AppUpdater this module uses. */
export interface UpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  logger: unknown
  checkForUpdates(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: 'checking-for-update', listener: () => void): unknown
  on(event: 'update-available' | 'update-not-available' | 'update-downloaded', listener: (info: { version: string }) => void): unknown
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface UpdaterOptions {
  updater: UpdaterLike
  packaged: boolean
  env: NodeJS.ProcessEnv
  log: Logger
  currentVersion: string
  emit: (state: AppUpdateState) => void
  /** How often to look again; six hours by default. */
  intervalMs?: number
}

const DEFAULT_INTERVAL_MS = 6 * 60 * 60_000

export class Updater {
  private current: AppUpdateState
  private timer: NodeJS.Timeout | null = null
  private checking: Promise<AppUpdateState> | null = null

  constructor(private readonly options: UpdaterOptions) {
    this.current = { state: 'idle', currentVersion: options.currentVersion, version: null, progress: null, error: null }
  }

  /** Starts checking, or records why updates are off. */
  start(): void {
    if (!this.options.packaged) return this.disable('Updates are checked in installed builds only.')
    if (this.options.env['ROAR_DISABLE_UPDATES'] === '1') return this.disable('Updates are managed outside Roar on this machine (ROAR_DISABLE_UPDATES).')
    const updater = this.options.updater
    updater.autoDownload = true
    updater.autoInstallOnAppQuit = true
    updater.logger = {
      info: (message: unknown) => this.options.log.info(`[updates] ${String(message)}`),
      warn: (message: unknown) => this.options.log.warn(`[updates] ${String(message)}`),
      error: (message: unknown) => this.options.log.error(`[updates] ${String(message)}`),
      debug: (message: unknown) => this.options.log.debug(`[updates] ${String(message)}`)
    }
    updater.on('checking-for-update', () => this.set({ state: 'checking', error: null }))
    updater.on('update-available', (info) => this.set({ state: 'downloading', version: info.version, progress: 0, error: null }))
    updater.on('update-not-available', () => this.set({ state: 'current', version: null, progress: null, error: null }))
    updater.on('download-progress', (progress) => this.set({ state: 'downloading', progress: Math.max(0, Math.min(100, Math.round(progress.percent))) }))
    updater.on('update-downloaded', (info) => this.set({ state: 'ready', version: info.version, progress: 100, error: null }))
    updater.on('error', (error) => this.set({ state: 'error', progress: null, error: error.message }))
    void this.check()
    this.timer = setInterval(() => void this.check(), this.options.intervalMs ?? DEFAULT_INTERVAL_MS)
    this.timer.unref?.()
  }

  state(): AppUpdateState {
    return { ...this.current }
  }

  /** Looks for an update now. One check runs at a time. */
  async check(): Promise<AppUpdateState> {
    if (this.current.state === 'disabled' || this.current.state === 'ready') return this.state()
    if (this.checking) return this.checking
    this.checking = (async () => {
      try {
        await this.options.updater.checkForUpdates()
      } catch (error) {
        this.set({ state: 'error', progress: null, error: error instanceof Error ? error.message : String(error) })
      } finally {
        this.checking = null
      }
      return this.state()
    })()
    return this.checking
  }

  /** Quits and installs a downloaded update. */
  install(): void {
    if (this.current.state !== 'ready') throw new Error('No update has been downloaded yet.')
    this.options.updater.quitAndInstall(false, true)
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private disable(reason: string): void {
    this.set({ state: 'disabled', error: reason })
  }

  private set(patch: Partial<AppUpdateState>): void {
    this.current = { ...this.current, ...patch }
    this.options.emit(this.state())
  }
}
