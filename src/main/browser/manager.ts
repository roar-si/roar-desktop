import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { WebContentsView, session as electronSession, type BrowserWindow, type Rectangle, type WebContents } from 'electron'
import type { AppSettings } from '@shared/schemas'
import type { BrowserCapture, BrowserConnection, BrowserEvent, BrowserInput, BrowserProfile, BrowserState, BrowserTabInfo, ElementInfo, Viewport } from '@shared/browser'
import { VIEWPORT_PRESETS } from '@shared/browser'
import type { Logger } from '../logger'
import { privateDir } from '../agent/output'
import { findOnPath } from '../agent/shells'
import { leavesBase } from '../agent/verify/paths'
import { readJson, writeJsonAtomic } from '../store/atomic'
import { CdpConnection, ElectronCdpSession, knownUserDataDirs, readActivePort, resolveEndpoint } from './cdp'
import { BrowserTab, TabError, imageSize, type TabObserver } from './tab'
import { secretPage, userUrl } from './policy'

/**
 * The integrated browser: its tabs, the profile they run in, and how they are
 * shown. Roar's own profiles run as embedded Chromium views placed over the
 * browser pane; the user's Chrome is attached over the DevTools protocol and
 * its tabs are mirrored into the pane as a stream of frames, with the user's
 * input sent back. Both are driven through the same `BrowserTab`.
 */

const PARTITIONS: Record<'roar' | 'private', string> = { roar: 'persist:roar-browser', private: 'roar-browser-private' }
const MAX_TABS = 20
const MAX_HISTORY = 1_000
const ATTACH_TIMEOUT_MS = 90_000
/** Keys the app itself handles even while a page has the keyboard. */
const APP_KEYS = new Set(['k', 'b', 'e', 'n', ',', '\\', '1', '2', '3', '4', 'j'])

export interface BrowserManagerOptions {
  /** Roar's browser folder in the app data folder: history, the open tabs, captures, the launched Chrome's profile. */
  dataDir: string
  log: Logger
  fetch: typeof fetch
  settings: () => AppSettings
  getWindow: () => BrowserWindow | null
  emit: (event: BrowserEvent) => void
  /**
   * The SPKI pin every Roar leaf shares, for the Chrome Roar starts: with it
   * Chrome accepts Roar's leaves over TLS and QUIC (HTTP/3) and nothing else.
   * Null when the network environment has no authority yet.
   */
  quicPin?: () => Promise<string | null>
  /** Told when the Chrome Roar started is running (its process) or gone (null), so its QUIC can be terminated. */
  onManagedChrome?: (process: { pid: number; path: string } | null) => void
}

interface TabEntry {
  tab: BrowserTab
  /** The embedded view showing it (Roar's own profiles). */
  view?: WebContentsView
  /** The attached browser's target (the user's Chrome). */
  targetId?: string
  /** Roar opened it, so closing it in Roar closes it in the browser too. */
  owned: boolean
  /** A queue that keeps actions on one tab from interleaving. */
  queue: Promise<unknown>
}

export interface HistoryEntry {
  url: string
  title: string
  visitedAt: number
}

export interface ExternalTab {
  targetId: string
  title: string
  url: string
}

let tabSequence = 0
function newTabId(): string {
  return `tab-${Date.now().toString(36)}-${(++tabSequence).toString(36)}`
}

/** Electron's user agent without the Electron and app tokens, so sites treat the pane as the Chrome it is. */
function chromeUserAgent(agent: string): string {
  return agent.replace(/\s(Electron|roar|Roar)\/\S+/g, '')
}

/** Installed Chromium browsers Roar can start with a profile of its own. */
export function chromeCandidates(platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const roots = [env['PROGRAMFILES'] ?? 'C:\\Program Files', env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', env['LOCALAPPDATA'] ?? '']
    const relative = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'Chromium\\Application\\chrome.exe']
    return relative.flatMap((path) => roots.filter(Boolean).map((root) => join(root, path)))
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ]
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'].map((name) => findOnPath(name, env['PATH']) ?? '').filter(Boolean)
}

export class BrowserManager {
  /** The daemon terminates QUIC for trusted browsers (see setQuicTermination). */
  private quicTermination = false
  /** The running Chrome was launched with QUIC forced. */
  private chromeForcedQuic = false

  private readonly entries = new Map<string, TabEntry>()
  private order: string[] = []
  private active: string | null = null
  private profile: BrowserProfile
  private connection: BrowserConnection = { state: 'idle' }
  private connecting: Promise<void> | null = null
  private cdp: CdpConnection | null = null
  private chrome: ChildProcess | null = null
  /** The reset generation the running Chrome was started in. */
  private chromeGeneration = -1
  private bounds: Rectangle | null = null
  private visible = false
  private viewport: Viewport
  private history: HistoryEntry[] = []
  private historyLoaded = false
  private stateTimer: NodeJS.Timeout | null = null
  private saveTimer: NodeJS.Timeout | null = null
  private readonly configured = new Set<string>()
  private disposed = false
  /** The network proxy Roar's own profiles use, when the network environment is running. */
  private networkProxy: { host: string; port: number } | null = null
  /** Whether a certificate is one Roar's network proxy issued for that host. */
  private acceptsCertificate: ((host: string, pem: string) => boolean) | null = null
  /** Bumped by every reset: a connection begun before it is abandoned. */
  private generation = 0
  /** Closing tabs while disconnecting must not overwrite the saved tabs. */
  private holdSaves = false

  constructor(private readonly options: BrowserManagerOptions) {
    const settings = options.settings()
    this.profile = settings.browserProfile
    this.viewport = settings.browserViewport
  }

  /* ───────────── State ───────────── */

  private get mirrored(): boolean {
    return this.profile === 'chrome' || this.profile === 'chrome-roar'
  }

  state(): BrowserState {
    const active = this.active ? this.entries.get(this.active) : undefined
    return {
      profile: this.profile,
      connection: this.connection,
      tabs: this.order.map((id) => this.entries.get(id)).filter((entry): entry is TabEntry => entry !== undefined).map((entry) => this.info(entry)),
      activeTab: this.active,
      viewport: this.viewport,
      mirrored: this.mirrored,
      picking: active?.tab.isPicking ?? false,
      cssExperiments: active?.tab.cssExperiments ?? 0
    }
  }

  private info(entry: TabEntry): BrowserTabInfo {
    const tab = entry.tab
    return { id: tab.id, url: tab.url, title: tab.title, loading: tab.loading, canGoBack: tab.canGoBack, canGoForward: tab.canGoForward, errors: tab.unreadErrors, failedRequests: tab.failedRequests, agent: tab.agent }
  }

  /** State changes go out together, at most every 50 ms. */
  private changed(): void {
    if (this.stateTimer || this.disposed) return
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null
      this.options.emit({ type: 'state', state: this.state() })
    }, 50)
  }

  private setConnection(connection: BrowserConnection): void {
    this.connection = connection
    this.changed()
  }

  /* ───────────── Connecting ───────────── */

  /** Makes the browser usable in the configured profile: the embedded one at once, an attached one after it accepts. */
  ready(): Promise<void> {
    if (this.connection.state === 'ready') return Promise.resolve()
    if (this.connecting) return this.connecting
    const attempt: Promise<void> = this.connect().finally(() => {
      // An attempt a reset abandoned must not clear the one that replaced it.
      if (this.connecting === attempt) this.connecting = null
    })
    this.connecting = attempt
    return attempt
  }

  private async connect(): Promise<void> {
    const settings = this.options.settings()
    const generation = this.generation
    this.profile = settings.browserProfile
    this.viewport = settings.browserViewport
    /** Whether a reset happened while this connection was being made. */
    const stale = (): boolean => generation !== this.generation || this.disposed
    try {
      if (this.profile === 'roar' || this.profile === 'private') {
        await this.configureSession(PARTITIONS[this.profile])
        this.setConnection({ state: 'ready', browser: `Chromium ${process.versions.chrome ?? ''} (embedded, ${this.profile === 'roar' ? "Roar's profile" : 'private profile'})`.replace('  ', ' ') })
        if (this.profile === 'roar') await this.restoreTabs()
        return
      }
      let url: string
      if (this.profile === 'chrome') {
        this.setConnection({ state: 'connecting', detail: 'Looking for your browser…' })
        url = await this.findRunningBrowser(settings.browserEndpoint)
        if (stale()) throw new StaleConnection()
        this.setConnection({ state: 'connecting', detail: 'Waiting for you to allow the connection in your browser…' })
      } else {
        this.setConnection({ state: 'connecting', detail: 'Starting the browser…' })
        url = await this.launchChrome(settings.browserExecutable)
        if (stale()) throw new StaleConnection()
        this.setConnection({ state: 'connecting', detail: 'Connecting…' })
      }
      if (stale()) throw new StaleConnection()
      const connection = await CdpConnection.open(url, undefined, ATTACH_TIMEOUT_MS)
      if (stale()) {
        connection.close()
        throw new StaleConnection()
      }
      this.cdp = connection
      const version = await connection.send<{ product: string }>('Browser.getVersion')
      if (stale()) {
        if (this.cdp === connection) this.cdp = null
        connection.close()
        throw new StaleConnection()
      }
      connection.onClose((reason) => {
        if (this.cdp !== connection) return
        this.cdp = null
        this.dropAllTabs()
        this.setConnection({ state: 'failed', error: `The browser connection ended: ${reason}.`, hint: 'Retry to connect again.' })
      })
      this.setConnection({ state: 'ready', browser: `${version.product}${this.profile === 'chrome' ? ' (your profile)' : " (Roar's Chrome profile)"}` })
      this.options.log.info(`Browser attached: ${version.product} (${this.profile})`)
    } catch (error) {
      // A reset abandoned this attempt: what it started is already closed, and the new profile owns the state.
      if (error instanceof StaleConnection || stale()) {
        if (this.chrome && generation !== this.generation && this.chromeGeneration === generation) {
          this.chrome.kill()
          this.chrome = null
        }
        throw new StaleConnection()
      }
      const message = error instanceof Error ? error.message : String(error)
      this.setConnection({ state: 'failed', error: message, ...(this.profile === 'chrome' ? { hint: 'In Chrome (144 or later), open chrome://inspect/#remote-debugging and turn on remote debugging, then retry. Chrome asks you to allow each connection. Or set an address in Settings → Browser.' } : {}) })
      this.options.log.warn(`Browser could not connect (${this.profile})`, message)
      throw error
    }
  }

  /**
   * The user's running browser: an address from settings, or a Chrome, Edge,
   * Brave or Chromium that publishes a DevTools endpoint in its user data
   * folder. Chrome only does that once the user allows it (remote debugging at
   * chrome://inspect, or a debugging port with a non-default profile folder),
   * and it asks the user again for each connection.
   */
  private async findRunningBrowser(endpoint: string): Promise<string> {
    if (endpoint.trim()) return resolveEndpoint(endpoint, this.options.fetch)
    const found: string[] = []
    for (const install of knownUserDataDirs()) {
      const url = await readActivePort(install.userData)
      if (url) found.push(url)
    }
    if (found.length === 0) {
      throw new Error('No running browser has remote debugging turned on. Roar never turns it on itself and never reads your profile folder; your browser has to allow it.')
    }
    return found[0]!
  }

  /** Starts an installed Chrome with a profile folder that belongs to Roar, and returns its DevTools endpoint. */
  private async launchChrome(executable: string): Promise<string> {
    const program = executable.trim() || chromeCandidates().find((candidate) => existsSync(candidate))
    if (!program || !existsSync(program)) throw new Error(executable ? `${executable} does not exist.` : 'No installed Chrome, Edge, Brave or Chromium was found. Choose the program in Settings → Browser.')
    const profileDir = await privateDir(join(this.options.dataDir, 'chrome-profile'))
    const portFile = join(profileDir, 'DevToolsActivePort')
    await rm(portFile, { force: true })
    // Test seam: the end-to-end tests run this Chrome headless. Never set in normal use.
    const extra = (process.env['ROAR_E2E_CHROME_ARGS'] ?? '').split(/\s+/).filter((arg) => arg.startsWith('--'))
    // Roar's leaf pin, so this Chrome — and only this one, in Roar's own
    // profile — accepts Roar's certificates over TLS and QUIC; QUIC stays on.
    let pin: string | null = null
    try {
      pin = (await this.options.quicPin?.()) ?? null
    } catch (error) {
      this.options.log.warn('The certificate pin for the managed Chrome is unavailable', error)
    }
    // Chromium accepts a certificate that is not from a public root over QUIC
    // only for origins forced onto QUIC; the pin alone is honoured for TLS
    // over TCP. While the daemon terminates QUIC, every QUIC connection this
    // Chrome makes lands on Roar's HTTP/3 server — which reaches the origin
    // over HTTP/3, HTTP/2 or HTTP/1.1 — so QUIC is forced for all origins
    // then, and this Chrome is the client the daemon may terminate. Otherwise
    // it runs QUIC like any browser and the daemon relays it untouched.
    const forced = Boolean(pin) && this.quicTermination
    const trust = [...(pin ? [`--ignore-certificate-errors-spki-list=${pin}`] : []), '--enable-quic', ...(forced ? ['--origin-to-force-quic-on=*'] : [])]
    const child = spawn(program, ['--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', ...trust, ...extra, 'about:blank'], { stdio: 'ignore', detached: false })
    this.chrome = child
    this.chromeGeneration = this.generation
    this.chromeForcedQuic = forced
    if (forced && child.pid) this.options.onManagedChrome?.({ pid: child.pid, path: program })
    child.once('exit', () => {
      if (this.chrome === child) this.chrome = null
      if (forced) this.options.onManagedChrome?.(null)
    })
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`${program} exited (code ${child.exitCode}) before it was ready. If it is already running with this profile, close it and retry.`)
      const url = await readActivePort(profileDir)
      if (url) return url
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    child.kill()
    throw new Error(`${program} did not open its DevTools endpoint within 20 seconds.`)
  }

  private async configureSession(partition: string): Promise<void> {
    if (this.configured.has(partition)) return
    this.configured.add(partition)
    try {
      await this.configurePartition(partition)
    } catch (error) {
      // The partition is not configured, so a retry configures it again rather
      // than connecting a browser whose proxy setting was never applied.
      this.configured.delete(partition)
      throw error
    }
  }

  private async configurePartition(partition: string): Promise<void> {
    const ses = electronSession.fromPartition(partition)
    // Pages ask; nothing beyond fullscreen and writing to the clipboard is granted.
    const allowed = new Set(['fullscreen', 'clipboard-sanitized-write'])
    ses.setPermissionRequestHandler((_contents, permission, callback) => callback(allowed.has(permission)))
    ses.setPermissionCheckHandler((_contents, permission) => allowed.has(permission))
    ses.setUserAgent(chromeUserAgent(ses.getUserAgent()))
    // Credential files are off limits in the browser too, however a page gets there (a link, a redirect, typing).
    ses.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (details, callback) => {
      const blocked = secretPage(details.url)
      if (blocked) this.options.log.info('Browser refused to load a credential file')
      callback({ cancel: blocked !== null })
    })
    ses.on('will-download', (_event, item) => {
      // Without a save path Electron asks the user where to save, so nothing is written unseen.
      this.options.log.info(`Browser download requested (${item.getMimeType() || 'unknown type'}, ${item.getTotalBytes()} bytes)`)
    })
    await this.applyProxy(partition)
    this.applyCertificateTrust(partition)
  }

  /**
   * Routes Roar's own browser profiles through the network proxy, or back to
   * the operating system's settings. A browser Roar attached to belongs to the
   * user and is never reconfigured: its traffic reaches the proxy through the
   * system proxy or an application setting, and its certificates through the
   * platform trust store.
   */
  async setNetworkProxy(proxy: { host: string; port: number } | null): Promise<void> {
    this.networkProxy = proxy
    await Promise.all([...this.configured].map((partition) => this.applyProxy(partition)))
    // Tabs that were open before the proxy started, or before decryption was
    // turned on, gain or lose the tag with the setting.
    for (const entry of this.entries.values()) this.applyNetworkTag(entry)
  }

  /**
   * The tab header is only added while Roar routes the tab through the proxy
   * and decrypts HTTPS. With decryption off, a CONNECT tunnel is opaque to the
   * proxy and the header would reach the site. A mirrored tab belongs to the
   * user's browser, whose routing Roar does not control, so it is never tagged.
   */
  private applyNetworkTag(entry: TabEntry): void {
    const enabled = entry.view !== undefined && this.networkProxy !== null && this.options.settings().network.captureHttps
    void entry.tab.setNetworkTag(enabled).catch((error) => this.options.log.debug('The network tab header could not be updated', error))
  }

  private async applyProxy(partition: string): Promise<void> {
    const ses = electronSession.fromPartition(partition)
    const proxy = this.networkProxy
    // A failure is reported to the caller: a browser that silently bypasses the
    // proxy would look captured while its traffic never reached Roar.
    await ses.setProxy(proxy ? { proxyRules: `${proxy.host}:${proxy.port}`, proxyBypassRules: '<-loopback>' } : { mode: 'system' })
  }

  /**
   * Trusts exactly the leaves the network proxy issued, for Roar's own
   * profiles. Every other certificate follows Chromium's normal verification,
   * so the profile behaves like a browser that has not installed the authority.
   */
  setCertificateTrust(accepts: ((host: string, pem: string) => boolean) | null): void {
    this.acceptsCertificate = accepts
    for (const partition of this.configured) this.applyCertificateTrust(partition)
  }

  private applyCertificateTrust(partition: string): void {
    const ses = electronSession.fromPartition(partition)
    const accepts = this.acceptsCertificate
    if (!accepts) {
      ses.setCertificateVerifyProc(null)
      return
    }
    ses.setCertificateVerifyProc((request, callback) => {
      // 0 accepts the certificate; -3 keeps Chromium's own result, so a
      // certificate Roar did not issue is judged as it normally would be.
      callback(request.certificate && accepts(request.hostname, request.certificate.data) ? 0 : -3)
    })
  }

  /**
   * Follows the daemon's QUIC termination. A running Chrome launched for the
   * other state is closed, so the next use relaunches it with the right
   * flags: forced QUIC without termination would send QUIC to origins that do
   * not speak it, and termination without forced QUIC would fail its handshakes.
   */
  setQuicTermination(active: boolean): void {
    if (this.quicTermination === active) return
    this.quicTermination = active
    if (this.chrome && this.chromeForcedQuic !== active) {
      void this.reset().catch((error) => this.options.log.warn('The managed Chrome could not be restarted for the QUIC change', error))
    }
  }

  /** Disconnects, so the next use connects in the profile now configured. */
  async reset(): Promise<void> {
    this.generation++
    this.connecting = null
    await this.saveTabsNow()
    this.holdSaves = true
    try {
      this.dropAllTabs()
    } finally {
      this.holdSaves = false
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    // The next connection in Roar's profile reopens the tabs just saved.
    this.restored = false
    const connection = this.cdp
    this.cdp = null
    connection?.close()
    if (this.chrome) {
      this.chrome.kill()
      this.chrome = null
    }
    const settings = this.options.settings()
    this.profile = settings.browserProfile
    this.viewport = settings.browserViewport
    this.setConnection({ state: 'idle' })
  }

  settingsChanged(patch: Partial<AppSettings>): void {
    if ('browserProfile' in patch || 'browserEndpoint' in patch || 'browserExecutable' in patch) {
      void this.reset().catch((error) => this.options.log.warn('Browser reset failed', error))
    } else if ('browserViewport' in patch && patch.browserViewport) {
      void this.setViewport(patch.browserViewport)
    }
  }

  /* ───────────── Tabs ───────────── */

  private observer(): TabObserver {
    return {
      changed: (tab) => {
        if (tab.url && this.profile === 'roar') this.remember(tab.url, tab.title)
        this.scheduleSave()
        this.changed()
      },
      console: (tab, entries) => this.options.emit({ type: 'console', tabId: tab.id, entries }),
      network: (tab, entries) => this.options.emit({ type: 'network', tabId: tab.id, entries }),
      frame: (tab, data, width, height) => {
        if (tab.id === this.active && this.visible) this.options.emit({ type: 'frame', tabId: tab.id, data, width, height })
      },
      picked: (tab, element) => this.options.emit({ type: 'picked', tabId: tab.id, element: stripFacts(element), additive: true }),
      closed: (tab) => this.forget(tab.id)
    }
  }

  /** Opens a tab (activated unless `background`), optionally at an address. */
  async newTab(url: string | null, options: { agent?: boolean; background?: boolean } = {}): Promise<BrowserTab> {
    await this.ready()
    if (this.entries.size >= MAX_TABS) throw new TabError(`At most ${MAX_TABS} tabs can be open; close one first.`)
    const id = newTabId()
    let entry: TabEntry
    if (this.mirrored) {
      const connection = this.cdp
      if (!connection) throw new TabError('The browser is not connected.')
      const { targetId } = await connection.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', background: true })
      const session = await connection.attach(targetId)
      entry = { tab: new BrowserTab(id, session, this.observer(), options.agent === true), targetId, owned: true, queue: Promise.resolve() }
    } else {
      const window = this.options.getWindow()
      if (!window || window.isDestroyed()) throw new TabError('The browser needs the Roar window.')
      const view = new WebContentsView({
        webPreferences: {
          partition: PARTITIONS[this.profile as 'roar' | 'private'],
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          backgroundThrottling: false,
          safeDialogs: true,
          navigateOnDragDrop: false,
          spellcheck: true
        }
      })
      view.setBackgroundColor('#ffffff')
      view.setVisible(false)
      window.contentView.addChildView(view)
      this.wireEmbedded(id, view.webContents, options.agent === true)
      // The page needs a renderer before its debugger can answer.
      await view.webContents.loadURL('about:blank').catch(() => undefined)
      entry = { tab: new BrowserTab(id, new ElectronCdpSession(view.webContents), this.observer(), options.agent === true), view, owned: true, queue: Promise.resolve() }
    }
    this.entries.set(id, entry)
    this.order.push(id)
    try {
      await entry.tab.init()
      await this.applyViewport(entry)
    } catch (error) {
      this.closeEntry(id)
      throw error
    }
    this.applyNetworkTag(entry)
    if (!options.background || this.active === null) this.activate(id)
    this.changed()
    if (url && url !== 'about:blank') void entry.tab.navigate(url).catch((error) => this.options.log.debug('Navigation failed', error))
    return entry.tab
  }

  /** Popups open as tabs; app shortcuts reach the app while a page has the keyboard. */
  private wireEmbedded(id: string, contents: WebContents, agent: boolean): void {
    contents.setWindowOpenHandler(({ url }) => {
      const target = userUrl(url)
      if (/^(https?|file):/i.test(target)) void this.newTab(target, { agent }).catch((error) => this.options.log.debug('Popup tab failed', error))
      return { action: 'deny' }
    })
    contents.on('render-process-gone', (_event, details) => {
      this.options.log.warn(`Browser page process ended: ${details.reason}`)
    })
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const mod = input.control || input.meta
      const key = input.key.toLowerCase()
      if ((mod && key === 'l') || (input.alt && (key === 'arrowleft' || key === 'arrowright')) || key === 'f5' || (mod && (key === 'r' || key === 't' || key === 'w' || key === 'f'))) {
        event.preventDefault()
        if (key === 'f5' || (mod && key === 'r')) void this.withTab(id, (tab) => tab.reload(input.shift)).catch(() => undefined)
        else if (input.alt && key === 'arrowleft') void this.withTab(id, (tab) => tab.goBack()).catch(() => undefined)
        else if (input.alt && key === 'arrowright') void this.withTab(id, (tab) => tab.goForward()).catch(() => undefined)
        else this.options.emit({ type: 'key', key: mod && key === 'l' ? 'focus-address' : mod && key === 't' ? 'new-tab' : mod && key === 'w' ? 'close-tab' : 'find', tabId: id })
        return
      }
      if (mod && !input.alt && (APP_KEYS.has(key) || (input.shift && (key === 'r' || key === 'b')))) {
        event.preventDefault()
        this.options.emit({ type: 'key', key: `app:${input.shift ? 'shift+' : ''}${key}`, tabId: id })
      }
    })
  }

  /** Lists the user's own tabs in the attached browser, which Roar does not see until one is brought in. */
  async externalTabs(): Promise<ExternalTab[]> {
    if (!this.mirrored) return []
    await this.ready()
    const known = new Set([...this.entries.values()].map((entry) => entry.targetId))
    const { targetInfos } = await this.cdp!.send<{ targetInfos: Array<{ targetId: string; type: string; title: string; url: string }> }>('Target.getTargets')
    return targetInfos.filter((target) => target.type === 'page' && !known.has(target.targetId) && !target.url.startsWith('devtools://')).map((target) => ({ targetId: target.targetId, title: target.title, url: target.url }))
  }

  /** Brings one of the user's own tabs into Roar (the user chose it); closing it in Roar only detaches. */
  async adopt(targetId: string): Promise<string> {
    await this.ready()
    if (!this.cdp) throw new TabError('The browser is not connected.')
    const session = await this.cdp.attach(targetId)
    const id = newTabId()
    const entry: TabEntry = { tab: new BrowserTab(id, session, this.observer(), false), targetId, owned: false, queue: Promise.resolve() }
    this.entries.set(id, entry)
    this.order.push(id)
    await entry.tab.init()
    await this.applyViewport(entry)
    this.activate(id)
    return id
  }

  activate(id: string): void {
    if (!this.entries.has(id)) throw new TabError('That tab is closed.')
    const previous = this.active ? this.entries.get(this.active) : undefined
    this.active = id
    if (previous && previous.tab.id !== id && this.mirrored) void previous.tab.setScreencast(false).catch(() => undefined)
    this.place()
    this.changed()
  }

  closeTab(id: string): void {
    if (!this.entries.has(id)) return
    this.closeEntry(id)
  }

  private closeEntry(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    this.order = this.order.filter((item) => item !== id)
    if (entry.view) {
      try {
        this.options.getWindow()?.contentView.removeChildView(entry.view)
      } catch {
        // The window is gone.
      }
      entry.tab.session.close()
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
    } else if (entry.targetId && this.cdp) {
      const targetId = entry.targetId
      entry.tab.session.close()
      if (entry.owned) void this.cdp.send('Target.closeTarget', { targetId }).catch(() => undefined)
    }
    entry.tab.dispose('closed')
    if (this.active === id) {
      this.active = this.order.at(-1) ?? null
      this.place()
    }
    this.scheduleSave()
    this.changed()
  }

  private forget(id: string): void {
    if (!this.entries.has(id)) return
    this.closeEntry(id)
  }

  private dropAllTabs(): void {
    for (const id of [...this.order]) this.closeEntry(id)
    this.active = null
  }

  tab(id?: string | null): BrowserTab {
    const key = id ?? this.active
    const entry = key ? this.entries.get(key) : undefined
    if (!entry) throw new TabError(id ? `There is no open tab ${id}. Open tabs: ${this.order.join(', ') || 'none'}.` : 'No tab is open.')
    return entry.tab
  }

  hasTabs(): boolean {
    return this.order.length > 0
  }

  get activeTabId(): string | null {
    return this.active
  }

  /** Runs `work` on a tab after any action already running on it. */
  withTab<T>(id: string | null | undefined, work: (tab: BrowserTab) => Promise<T>): Promise<T> {
    const tab = this.tab(id)
    const entry = this.entries.get(tab.id)!
    const run = entry.queue.then(
      () => work(tab),
      () => work(tab)
    )
    entry.queue = run.catch(() => undefined)
    return run
  }

  /* ───────────── Showing the page ───────────── */

  /**
   * Where the pane's page area is, in the window's CSS pixels, and whether it
   * is visible (the pane is open and nothing is drawn over it).
   */
  /** Asks the UI to show the browser pane (the agent is using the browser). */
  reveal(): void {
    this.options.emit({ type: 'reveal' })
  }

  setBounds(bounds: Rectangle | null, visible: boolean): void {
    this.bounds = bounds
    this.visible = visible && bounds !== null && bounds.width > 0 && bounds.height > 0
    this.place()
  }

  private place(): void {
    const window = this.options.getWindow()
    const zoom = window && !window.isDestroyed() ? window.webContents.getZoomFactor() : 1
    for (const [id, entry] of this.entries) {
      const shown = id === this.active && this.visible && this.bounds !== null
      if (entry.view) {
        if (shown && this.bounds) {
          const area = { x: Math.round(this.bounds.x * zoom), y: Math.round(this.bounds.y * zoom), width: Math.round(this.bounds.width * zoom), height: Math.round(this.bounds.height * zoom) }
          entry.view.setBounds(this.fitted(area))
        }
        entry.view.setVisible(shown)
      } else if (this.mirrored) {
        void entry.tab.setScreencast(shown, this.bounds ? { width: this.bounds.width * 2, height: this.bounds.height * 2 } : undefined).catch(() => undefined)
      }
    }
    void this.applyViewportToActive()
  }

  /** The view's rectangle: the whole area, or an emulated device's size fitted and centred in it. */
  private fitted(area: Rectangle): Rectangle {
    const size = this.emulatedSize()
    if (!size) return area
    const scale = Math.min(1, area.width / size.width, area.height / size.height)
    const width = Math.round(size.width * scale)
    const height = Math.round(size.height * scale)
    return { x: area.x + Math.round((area.width - width) / 2), y: area.y, width, height }
  }

  private emulatedSize(): { width: number; height: number } | null {
    if (this.viewport.preset === 'fill') return null
    if (this.viewport.preset === 'custom') return { width: this.viewport.width, height: this.viewport.height }
    return VIEWPORT_PRESETS[this.viewport.preset]
  }

  private scaleFor(): number {
    const size = this.emulatedSize()
    if (!size || !this.bounds || this.mirrored) return 1
    return Math.min(1, this.bounds.width / size.width, this.bounds.height / size.height)
  }

  private appliedScale = new Map<string, string>()

  private async applyViewport(entry: TabEntry): Promise<void> {
    const key = `${JSON.stringify(this.viewport)}@${this.scaleFor().toFixed(3)}`
    if (this.appliedScale.get(entry.tab.id) === key) return
    this.appliedScale.set(entry.tab.id, key)
    await entry.tab.setViewport(this.viewport, this.scaleFor()).catch((error) => this.options.log.debug('Viewport emulation failed', error))
  }

  private async applyViewportToActive(): Promise<void> {
    const entry = this.active ? this.entries.get(this.active) : undefined
    if (entry) await this.applyViewport(entry)
  }

  async setViewport(viewport: Viewport): Promise<void> {
    this.viewport = viewport
    this.appliedScale.clear()
    await Promise.all([...this.entries.values()].map((entry) => this.applyViewport(entry)))
    this.place()
    this.changed()
  }

  /** Input for a mirrored page (the user's Chrome); embedded views take input directly. */
  async input(event: BrowserInput): Promise<void> {
    if (!this.active || !this.mirrored) return
    await this.tab(this.active).input(event)
  }

  /** Chromium's DevTools for an embedded tab, in its own window. */
  openDevTools(id: string | null): void {
    const entry = this.entries.get(this.tab(id).id)
    if (!entry?.view) throw new TabError("DevTools for your own browser's tabs open in that browser (F12 there).")
    entry.view.webContents.openDevTools({ mode: 'detach' })
  }

  async setPicking(on: boolean, id?: string): Promise<void> {
    await this.withTab(id, (tab) => tab.setPicking(on))
    this.changed()
  }

  /* ───────────── Captures ───────────── */

  private capturesDir(): Promise<string> {
    return privateDir(join(this.options.dataDir, 'captures'))
  }

  /** A screenshot of the visible page (or the whole page), saved for the user. */
  async capture(id: string | null, fullPage: boolean): Promise<BrowserCapture> {
    return this.withTab(id, async (tab) => {
      const data = await tab.screenshot({ fullPage })
      const dir = await this.capturesDir()
      const path = join(dir, `capture-${Date.now().toString(36)}.png`)
      await writeFile(path, data, { mode: 0o600 })
      return { path, url: tab.url, ...imageSize(data), takenAt: Date.now() }
    })
  }

  /**
   * A capture as a data URL for the UI. Only images in Roar's browser captures
   * or the agent's output folder are read, with links resolved.
   */
  async readCapture(path: string, agentOutputs: string | undefined): Promise<string> {
    if (!/\.(png|jpe?g)$/i.test(path)) throw new TabError('Only screenshots can be shown here.')
    const target = await realpath(path).catch(() => null)
    if (!target) throw new TabError('The screenshot no longer exists.')
    const bases = [await this.capturesDir(), ...(agentOutputs ? [agentOutputs] : [])]
    let allowed = false
    for (const base of bases) {
      const real = await realpath(base).catch(() => null)
      if (!real) continue
      const rel = relative(real, target)
      if (rel !== '' && !leavesBase(rel)) allowed = true
    }
    if (!allowed) throw new TabError('This image cannot be opened from here.')
    const info = await stat(target)
    if (info.size > 25_000_000) throw new TabError('The screenshot is too large to show.')
    const data = await readFile(target)
    return `data:image/${/\.png$/i.test(target) ? 'png' : 'jpeg'};base64,${data.toString('base64')}`
  }

  /* ───────────── History and the open tabs ───────────── */

  private async loadHistory(): Promise<void> {
    if (this.historyLoaded) return
    this.historyLoaded = true
    const raw = await readJson(join(this.options.dataDir, 'history.json')).catch(() => null)
    if (Array.isArray(raw)) {
      this.history = raw
        .filter((item): item is HistoryEntry => typeof item === 'object' && item !== null && typeof (item as HistoryEntry).url === 'string')
        .slice(0, MAX_HISTORY)
    }
  }

  private remember(url: string, title: string): void {
    if (!/^https?:/i.test(url)) return
    void this.loadHistory().then(() => {
      const existing = this.history.find((item) => item.url === url)
      if (existing && existing.title === title && Date.now() - existing.visitedAt < 5_000) return
      this.history = [{ url, title: title || existing?.title || '', visitedAt: Date.now() }, ...this.history.filter((item) => item.url !== url)].slice(0, MAX_HISTORY)
      this.scheduleSave()
    })
  }

  /** Addresses visited in Roar's own profile that match what is typed, most recent first. */
  async suggestions(query: string): Promise<HistoryEntry[]> {
    if (this.profile !== 'roar') return []
    await this.loadHistory()
    const needle = query.trim().toLowerCase()
    return this.history.filter((item) => needle === '' || item.url.toLowerCase().includes(needle) || item.title.toLowerCase().includes(needle)).slice(0, 8)
  }

  async clearHistory(): Promise<void> {
    this.history = []
    this.historyLoaded = true
    await writeJsonAtomic(join(this.options.dataDir, 'history.json'), [])
  }

  /** Clears cookies, storage and cache of Roar's embedded profile. */
  async clearBrowsingData(): Promise<void> {
    const ses = electronSession.fromPartition(PARTITIONS.roar)
    await ses.clearStorageData()
    await ses.clearCache()
    await this.clearHistory()
  }

  private scheduleSave(): void {
    if (this.saveTimer || this.disposed || this.holdSaves) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.saveTabsNow()
    }, 1_000)
  }

  private async saveTabsNow(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    if (this.profile !== 'roar') return
    try {
      await privateDir(this.options.dataDir)
      const tabs = this.order.map((id) => this.entries.get(id)?.tab.url).filter((url): url is string => typeof url === 'string' && /^(https?|file):/i.test(url))
      await writeJsonAtomic(join(this.options.dataDir, 'session.json'), { tabs, active: this.active ? Math.max(0, this.order.indexOf(this.active)) : 0 })
      if (this.historyLoaded) await writeJsonAtomic(join(this.options.dataDir, 'history.json'), this.history)
    } catch (error) {
      this.options.log.warn('Could not save the browser tabs', error)
    }
  }

  private restored = false

  /** Reopens the tabs that were open when Roar last closed (Roar's own profile). */
  private async restoreTabs(): Promise<void> {
    if (this.restored) return
    this.restored = true
    const raw = (await readJson(join(this.options.dataDir, 'session.json')).catch(() => null)) as { tabs?: unknown; active?: unknown } | null
    const tabs = Array.isArray(raw?.tabs) ? raw.tabs.filter((url): url is string => typeof url === 'string' && /^(https?|file):/i.test(url)).slice(0, 10) : []
    const opened: string[] = []
    for (const url of tabs) {
      try {
        opened.push((await this.newTab(url, { background: true })).id)
      } catch (error) {
        this.options.log.debug('A saved tab could not be reopened', error)
      }
    }
    const index = typeof raw?.active === 'number' ? raw.active : 0
    const active = opened[index] ?? opened[0]
    if (active) this.activate(active)
  }

  /* ───────────── Lifecycle ───────────── */

  async dispose(): Promise<void> {
    if (this.disposed) return
    await this.saveTabsNow()
    this.disposed = true
    this.generation++
    this.holdSaves = true
    if (this.stateTimer) clearTimeout(this.stateTimer)
    for (const id of [...this.order]) {
      const entry = this.entries.get(id)
      // Roar's tabs in an attached browser are left to the browser; only the connection ends.
      if (entry?.targetId) entry.owned = false
      this.closeEntry(id)
    }
    this.cdp?.close()
    this.cdp = null
    if (this.chrome) {
      this.chrome.kill()
      this.chrome = null
    }
  }
}

/** A connection attempt a reset made obsolete; its caller is told nothing went wrong with the browser. */
class StaleConnection extends Error {
  constructor() {
    super('The browser settings changed while connecting; connect again.')
  }
}

function stripFacts(element: ElementInfo & { facts?: unknown }): ElementInfo {
  const { facts: _facts, ...rest } = element
  return rest
}
