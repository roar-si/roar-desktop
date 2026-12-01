import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  EXTENSION_ID,
  EXTENSION_ORIGIN,
  EXTENSION_PROTOCOL_VERSION,
  NATIVE_HOST_NAME,
  bridgeHostHelloSchema,
  extensionToAppSchema,
  type AppToExtension,
  type ExtensionBridgeStatus,
  type ExtensionSetupReport,
  type ExtensionTabInfo
} from '@shared/extension'
import type { Logger } from '../logger'
import { findOnPath } from '../agent/shells'
import { readJson, writeJsonAtomic } from '../store/atomic'
import type { CdpListener } from './cdp'

/**
 * The extension bridge: Roar's end of the native-messaging arrangement that
 * lets the Roar extension drive the user's own browser.
 *
 * Chrome starts the `roar-bridge` host when the extension opens its port; the
 * host connects here over a local pipe (Windows) or socket, handshakes with
 * the token Roar published in its discovery file, and from then on relays
 * JSON frames between the extension and Roar. This class owns that end: it
 * authenticates hosts, tracks the extension's tabs and site grants, and gives
 * the browser manager per-tab DevTools handles that behave like any other
 * `CdpSession`.
 */

/** The largest frame Roar accepts (the host enforces the same bound). */
const MAX_FRAME = 256 << 20
/** One DevTools command or attach, end to end. */
const COMMAND_TIMEOUT_MS = 30_000
/** How long a host may sit connected without the extension saying hello. */
const HELLO_TIMEOUT_MS = 15_000

export interface BridgeTabHandle {
  readonly tabId: number
  /** One DevTools command for the tab. */
  command(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  on(listener: CdpListener): () => void
  /** Fires once when the tab's DevTools session ends. */
  onEnded(listener: (reason: string) => void): () => void
  readonly ended: boolean
  /** Ends the session from Roar's side (the tab itself stays open). */
  detach(): void
}

export interface ExtensionBridgeOptions {
  /** Roar's user data folder: `bridge.json` lives here, staging in `bridge/`. */
  dataDir: string
  log: Logger
  appVersion: string
  /** Where the packaged host binary and extension sources are, if built in. */
  locate: () => { host: string | null; extension: string | null }
  /** Overrides the pipe or socket the bridge listens on (tests). */
  endpoint?: string
  home?: string
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
}

/* ───────────── Framing ───────────── */

function frame(message: object): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  return Buffer.concat([head, body])
}

/** Splits a byte stream into length-prefixed JSON frames. */
class FrameReader {
  private buffer = Buffer.alloc(0)

  push(chunk: Buffer): object[] {
    this.buffer = Buffer.concat([this.buffer, chunk])
    const messages: object[] = []
    for (;;) {
      if (this.buffer.length < 4) return messages
      const size = this.buffer.readUInt32LE(0)
      if (size > MAX_FRAME) throw new Error(`a bridge frame of ${size} bytes exceeds the limit`)
      if (this.buffer.length < 4 + size) return messages
      const body = this.buffer.subarray(4, 4 + size)
      this.buffer = this.buffer.subarray(4 + size)
      try {
        messages.push(JSON.parse(body.toString('utf8')) as object)
      } catch {
        throw new Error('a bridge frame was not valid JSON')
      }
    }
  }
}

/* ───────────── The browsers Roar can register with ───────────── */

export interface ChromiumInstall {
  name: string
  /** The browser executable, when it can be found (absent on the web store page). */
  executable: string | null
}

/** Installed Chromium browsers on this machine (Chrome, Edge, Brave, Chromium). */
export function chromiumInstalls(platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = (path) => existsSync(path)): ChromiumInstall[] {
  const has = (path: string): string | null => (path && exists(path) ? path : null)
  if (platform === 'win32') {
    const roots = [env['PROGRAMFILES'] ?? 'C:\\Program Files', env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', env['LOCALAPPDATA'] ?? ''].filter(Boolean)
    const pick = (relative: string): string | null => roots.map((root) => join(root, relative)).map((path) => has(path)).find(Boolean) ?? null
    return [
      { name: 'Google Chrome', executable: pick('Google\\Chrome\\Application\\chrome.exe') },
      { name: 'Microsoft Edge', executable: pick('Microsoft\\Edge\\Application\\msedge.exe') },
      { name: 'Brave', executable: pick('BraveSoftware\\Brave-Browser\\Application\\brave.exe') },
      { name: 'Chromium', executable: pick('Chromium\\Application\\chrome.exe') }
    ]
  }
  if (platform === 'darwin') {
    return [
      { name: 'Google Chrome', executable: has('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') },
      { name: 'Microsoft Edge', executable: has('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge') },
      { name: 'Brave', executable: has('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser') },
      { name: 'Chromium', executable: has('/Applications/Chromium.app/Contents/MacOS/Chromium') }
    ]
  }
  const onPath = (name: string): string | null => findOnPath(name, env['PATH']) ?? null
  return [
    { name: 'Google Chrome', executable: onPath('google-chrome') ?? onPath('google-chrome-stable') },
    { name: 'Microsoft Edge', executable: onPath('microsoft-edge') ?? onPath('microsoft-edge-stable') },
    { name: 'Brave', executable: onPath('brave-browser') },
    { name: 'Chromium', executable: onPath('chromium') ?? onPath('chromium-browser') }
  ]
}

/** Where a browser looks for native-messaging manifests, per platform. */
export function nativeHostDirs(name: string, platform = process.platform, home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const key =
      name === 'Microsoft Edge'
        ? 'Software\\Microsoft\\Edge'
        : name === 'Brave'
          ? 'Software\\BraveSoftware\\Brave-Browser'
          : name === 'Chromium'
            ? 'Software\\Chromium'
            : 'Software\\Google\\Chrome'
    return [`${key}\\NativeMessagingHosts`]
  }
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    const parent =
      name === 'Microsoft Edge'
        ? join(support, 'Microsoft Edge')
        : name === 'Brave'
          ? join(support, 'BraveSoftware', 'Brave-Browser')
          : name === 'Chromium'
            ? join(support, 'Chromium')
            : join(support, 'Google', 'Chrome')
    return [join(parent, 'NativeMessagingHosts')]
  }
  const config = env['XDG_CONFIG_HOME'] ?? join(home, '.config')
  const parent =
    name === 'Microsoft Edge'
      ? join(config, 'microsoft-edge')
      : name === 'Brave'
        ? join(config, 'BraveSoftware', 'Brave-Browser')
        : name === 'Chromium'
          ? join(config, 'chromium')
          : join(config, 'google-chrome')
  return [join(parent, 'NativeMessagingHosts')]
}

/** The folder whose existence says a browser has been installed and run. */
function browserDataDir(name: string, platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string | null {
  const dirs = nativeHostDirs(name, platform, home, env)
  return dirs[0] ? join(dirs[0], '..') : null
}

/** The browser version from the user agent the extension reported. */
export function browserLabel(userAgent: string): string {
  const edge = /Edg\/(\d+)/.exec(userAgent)
  if (edge) return `Edge ${edge[1]}`
  const chrome = /Chrome\/(\d+)/.exec(userAgent)
  if (chrome) return `Chrome ${chrome[1]}`
  return 'your browser'
}

/* ───────────── One host connection ───────────── */

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }

class TabHandleImpl implements BridgeTabHandle {
  ended = false
  private readonly events = new Set<CdpListener>()
  private readonly ends = new Set<(reason: string) => void>()

  constructor(
    readonly tabId: number,
    private readonly connection: BridgeConnection
  ) {}

  command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.ended) return Promise.reject(new Error(`the tab is no longer connected (${this.reason ?? 'ended'})`))
    return this.connection.command(this.tabId, method, params)
  }

  private reason: string | null = null

  on(listener: CdpListener): () => void {
    this.events.add(listener)
    return () => this.events.delete(listener)
  }

  onEnded(listener: (reason: string) => void): () => void {
    if (this.ended) {
      queueMicrotask(() => listener(this.reason ?? 'ended'))
      return () => undefined
    }
    this.ends.add(listener)
    return () => this.ends.delete(listener)
  }

  detach(): void {
    if (this.ended) return
    this.connection.send({ type: 'cdp.detach', tabId: this.tabId })
    this.end('closed by Roar')
  }

  emit(method: string, params: Record<string, unknown>): void {
    for (const listener of [...this.events]) {
      try {
        listener(method, params)
      } catch {
        // A failing listener must not stop the others.
      }
    }
  }

  end(reason: string): void {
    if (this.ended) return
    this.ended = true
    this.reason = reason
    this.events.clear()
    for (const listener of [...this.ends]) {
      try {
        listener(reason)
      } catch {
        // Ignored: the session is over either way.
      }
    }
    this.ends.clear()
  }
}

/** Chrome's onDetach reasons, in words a person can act on. */
function detachReason(reason: string): string {
  if (reason === 'canceled_by_user') return 'you ended control from the browser'
  if (reason === 'target_closed') return 'the tab was closed'
  return reason || 'the tab was detached'
}

export class BridgeConnection {
  /** The extension's report of the browser's tabs, by tab id. */
  readonly tabs = new Map<number, ExtensionTabInfo>()
  extensionVersion: string | null = null
  browser: string | null = null
  grantedOrigins: string[] = []

  private nextId = 0
  private readonly pending = new Map<string, Pending>()
  private readonly sessions = new Map<number, TabHandleImpl>()
  private helloTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly socket: net.Socket,
    private readonly appVersion: string,
    private readonly log: Logger,
    private readonly onChange: (connection: BridgeConnection) => void,
    private readonly onLastError: (error: string) => void,
    private readonly onGone: (connection: BridgeConnection) => void
  ) {
    socket.on('error', () => this.fail('the connection failed'))
    socket.on('close', () => this.fail('the connection ended'))
    this.helloTimer = setTimeout(() => this.fail('the extension did not introduce itself'), HELLO_TIMEOUT_MS)
  }

  get helloed(): boolean {
    return this.extensionVersion !== null
  }

  /** One message from the extension, already off the wire. */
  receive(raw: object): void {
    const parsed = extensionToAppSchema.safeParse(raw)
    if (!parsed.success) {
      this.log.warn('The extension sent a message Roar does not understand')
      return
    }
    const message = parsed.data
    switch (message.type) {
      case 'hello': {
        if (this.helloTimer) {
          clearTimeout(this.helloTimer)
          this.helloTimer = null
        }
        if (message.protocol !== EXTENSION_PROTOCOL_VERSION) {
          this.onLastError(`The Roar extension (v${message.extensionVersion}) and Roar (v${this.appVersion}) speak different protocol versions. Update Roar, then reinstall the extension from Settings → Browser.`)
          this.dispose()
          return
        }
        this.extensionVersion = message.extensionVersion
        this.browser = browserLabel(message.userAgent)
        this.grantedOrigins = message.grantedOrigins
        this.onChange(this)
        break
      }
      case 'tabs': {
        this.tabs.clear()
        for (const tab of message.tabs) this.tabs.set(tab.id, tab)
        this.onChange(this)
        break
      }
      case 'granted': {
        this.grantedOrigins = message.origins
        this.onChange(this)
        break
      }
      case 'tabs.created':
      case 'tabs.create.err':
      case 'cdp.attached':
      case 'cdp.attach.err':
      case 'cdp.result':
      case 'cdp.error': {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        const error = 'error' in message ? message.error : undefined
        if (error !== undefined) pending.reject(new Error(error))
        else if ('result' in message) pending.resolve({ result: message.result })
        else if ('tabId' in message) pending.resolve({ tabId: message.tabId })
        else pending.resolve({})
        break
      }
      case 'cdp.event': {
        this.sessions.get(message.tabId)?.emit(message.method, message.params)
        break
      }
      case 'cdp.detached': {
        this.sessions.get(message.tabId)?.end(detachReason(message.reason))
        this.sessions.delete(message.tabId)
        break
      }
      case 'bridge.error': {
        this.onLastError(message.error)
        break
      }
    }
  }

  send(message: AppToExtension): void {
    if (this.socket.destroyed) return
    try {
      this.socket.write(frame(message))
    } catch (error) {
      this.log.debug('A bridge message could not be sent', error)
    }
  }

  /** One request/response round trip, addressed by id. */
  private request<T>(message: Record<string, unknown> & { id: string }, timeout = COMMAND_TIMEOUT_MS): Promise<T> {
    const id = message.id
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('the browser did not answer in time'))
      }, timeout)
      this.pending.set(id, { resolve: resolve as unknown as (value: unknown) => void, reject, timer })
      this.send(message as AppToExtension)
    })
  }

  /** One DevTools command for a tab; used by the tab handles. */
  command(tabId: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<{ result: Record<string, unknown> }>({ type: 'cdp.command', id: `c${++this.nextId}`, tabId, method, params }).then(
      (reply) => reply.result,
      (error: Error) => {
        throw new Error(`${method}: ${error.message}`)
      }
    )
  }

  attach(tabId: number): Promise<TabHandleImpl> {
    const existing = this.sessions.get(tabId)
    if (existing && !existing.ended) return Promise.resolve(existing)
    return this.request<{ tabId: number }>({ type: 'cdp.attach', id: `a${++this.nextId}`, tabId }).then(() => {
      const handle = new TabHandleImpl(tabId, this)
      this.sessions.set(tabId, handle)
      return handle
    })
  }

  createTab(url: string, background: boolean): Promise<number> {
    return this.request<{ tabId: number }>({ type: 'tabs.create', id: `t${++this.nextId}`, url, background }).then((reply) => reply.tabId)
  }

  closeTab(tabId: number): void {
    this.send({ type: 'tabs.close', tabId })
  }

  refreshTabs(): void {
    this.send({ type: 'tabs.refresh' })
  }

  private fail(reason: string): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    this.dispose()
    this.log.info(`A bridge connection ended (${reason})`)
  }

  dispose(): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('the bridge connection ended'))
    }
    this.pending.clear()
    for (const session of this.sessions.values()) session.end('the browser connection ended')
    this.sessions.clear()
    if (!this.socket.destroyed) this.socket.destroy()
    this.onGone(this)
  }
}

/* ───────────── The service ───────────── */

export class ExtensionBridge {
  private server: net.Server | null = null
  private endpoint: string | null = null
  private token: string | null = null
  private readonly connections = new Set<BridgeConnection>()
  private primary: BridgeConnection | null = null
  private staged: ExtensionSetupReport | null = null
  private lastError: string | null = null
  private statusTimer: NodeJS.Timeout | null = null
  private disposed = false
  private readonly statusListeners = new Set<(status: ExtensionBridgeStatus) => void>()

  constructor(private readonly options: ExtensionBridgeOptions) {}

  private get log(): Logger {
    return this.options.log
  }

  /* ───── Listening ───── */

  /** Listens for hosts and publishes the discovery file that names the endpoint and token. */
  async start(): Promise<void> {
    const home = this.options.home ?? homedir()
    const platform = this.options.platform ?? process.platform
    const env = this.options.env ?? process.env
    const dir = await this.ensureBridgeDir()
    const previous = (await readJson(join(this.options.dataDir, 'bridge.json')).catch(() => null)) as { token?: unknown } | null
    this.token = typeof previous?.['token'] === 'string' && previous['token'].length >= 32 ? previous['token'] : randomBytes(24).toString('hex')
    this.endpoint =
      this.options.endpoint ??
      (platform === 'win32'
        ? `\\\\.\\pipe\\roar-bridge-${createHash('sha256').update(env['USERNAME'] ?? env['USER'] ?? 'user').digest('hex').slice(0, 12)}`
        : join(dir, 'bridge.sock'))
    if (platform !== 'win32') await rm(this.endpoint, { force: true })
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket))
      server.on('error', (error) => {
        if (!server.listening) {
          reject(error)
          return
        }
        this.log.warn('The bridge listener failed', error)
      })
      this.server = server
      server.listen(this.endpoint, () => resolve())
    })
    if (platform !== 'win32' && this.endpoint) await chmod(this.endpoint, 0o600).catch(() => undefined)
    await writeJsonAtomic(join(this.options.dataDir, 'bridge.json'), {
      version: 1,
      endpoint: this.endpoint,
      token: this.token,
      pid: process.pid,
      appVersion: this.options.appVersion
    })
    this.log.info(`The extension bridge is listening on ${platform === 'win32' ? 'its named pipe' : this.endpoint}`)
    this.emitStatus()
  }

  private async ensureBridgeDir(): Promise<string> {
    const dir = join(this.options.dataDir, 'bridge')
    await mkdir(dir, { recursive: true })
    return dir
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const connection of [...this.connections]) connection.dispose()
    this.connections.clear()
    this.primary = null
    await new Promise<void>((resolve) => {
      const server = this.server
      this.server = null
      if (!server) return resolve()
      server.close(() => resolve())
      ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
    })
    this.emitStatus()
  }

  /* ───── Setup: stage the host and extension, register them with browsers ───── */

  /** Everything "Set up Roar in Chrome" writes, so the button can run again to repair. */
  async setup(): Promise<ExtensionSetupReport> {
    const platform = this.options.platform ?? process.platform
    const dir = await this.ensureBridgeDir()
    const sources = this.options.locate()
    if (!sources.host || !existsSync(sources.host)) throw new Error('The Roar bridge host is not part of this build. Build it with `npm run bridge:build`.')
    if (!sources.extension || !existsSync(sources.extension)) throw new Error('The Roar extension is not part of this build.')

    // Chrome may be running the host right now, and Windows locks a running
    // executable: overwriting one fixed name fails with EBUSY. Stage each build
    // under a content-addressed name and point the manifest at it, so a running
    // host is never overwritten and Repair Setup always succeeds.
    const hostBytes = await readFile(sources.host)
    const stamp = createHash('sha256').update(hostBytes).digest('hex').slice(0, 12)
    const hostName = platform === 'win32' ? `roar-bridge-${stamp}.exe` : `roar-bridge-${stamp}`
    const hostPath = join(dir, hostName)
    if (!existsSync(hostPath)) {
      await copyFile(sources.host, hostPath)
      if (platform !== 'win32') await chmod(hostPath, 0o755).catch(() => undefined)
    }
    await pruneStagedHosts(dir, hostName, platform)

    const extensionPath = join(dir, 'extension')
    await rm(extensionPath, { recursive: true, force: true })
    await mkdir(extensionPath, { recursive: true })
    await copyTree(sources.extension, extensionPath)

    const manifestPath = join(dir, 'app.roar.bridge.json')
    await writeFile(
      manifestPath,
      JSON.stringify(
        {
          name: NATIVE_HOST_NAME,
          description: "Roar's bridge into this browser",
          path: hostPath,
          type: 'stdio',
          allowed_origins: [EXTENSION_ORIGIN]
        },
        null,
        2
      ),
      { encoding: 'utf8' }
    )

    const installs = await this.register(manifestPath)
    // The discovery file may need refreshing even though start() wrote it: a
    // repaired install rewrites the endpoint and token that are current now.
    if (this.endpoint && this.token) {
      await writeJsonAtomic(join(this.options.dataDir, 'bridge.json'), {
        version: 1,
        endpoint: this.endpoint,
        token: this.token,
        pid: process.pid,
        appVersion: this.options.appVersion
      })
    }
    this.staged = { manifestPath, extensionPath, hostPath, installs }
    this.emitStatus()
    return this.staged
  }

  /** Writes the registry keys or manifest files each browser reads. */
  private async register(manifestPath: string): Promise<ExtensionSetupReport['installs']> {
    const home = this.options.home ?? homedir()
    const platform = this.options.platform ?? process.platform
    const env = this.options.env ?? process.env
    const exists = this.options.exists ?? ((path: string) => existsSync(path))
    const results: ExtensionSetupReport['installs'] = []
    for (const install of chromiumInstalls(platform, env, exists)) {
      if (!install.executable) {
        results.push({ browser: install.name, ok: false, detail: 'not installed' })
        continue
      }
      try {
        if (platform === 'win32') {
          const [key] = nativeHostDirs(install.name, platform, home, env)
          await new Promise<void>((resolve, reject) =>
            execFile('reg', ['add', `HKCU\\${key}\\${NATIVE_HOST_NAME}`, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], (error) => (error ? reject(error) : resolve()))
          )
          results.push({ browser: install.name, ok: true })
        } else {
          const dataDir = browserDataDir(install.name, platform, home, env)
          if (!dataDir || !exists(dataDir)) {
            results.push({ browser: install.name, ok: false, detail: 'not installed' })
            continue
          }
          for (const hostDir of nativeHostDirs(install.name, platform, home, env)) {
            await mkdir(hostDir, { recursive: true })
            await writeFile(join(hostDir, `${NATIVE_HOST_NAME}.json`), await readFile(manifestPath))
          }
          results.push({ browser: install.name, ok: true })
        }
      } catch (error) {
        results.push({ browser: install.name, ok: false, detail: error instanceof Error ? error.message : String(error) })
      }
    }
    return results
  }

  /* ───── What the manager and the UI need ───── */

  get listening(): boolean {
    return this.server !== null && this.server.listening
  }

  status(): ExtensionBridgeStatus {
    const install = this.staged
      ? { staged: true, manifest: this.staged.manifestPath, extension: this.staged.extensionPath }
      : this.quickStagedCheck()
    return {
      listening: this.listening,
      extension:
        this.primary && this.primary.helloed
          ? { version: this.primary.extensionVersion ?? '', browser: this.primary.browser ?? 'your browser', connectedAt: Date.now() }
          : null,
      install,
      lastError: this.lastError,
      grantedOrigins: this.primary ? [...this.primary.grantedOrigins] : [],
      tabs: this.primary ? [...this.primary.tabs.values()] : []
    }
  }

  /** A cheap disk check so Settings can show whether setup ran before this launch. */
  private quickStagedCheck(): { staged: boolean; manifest: string | null; extension: string | null } {
    const manifest = join(this.options.dataDir, 'bridge', 'app.roar.bridge.json')
    const extension = join(this.options.dataDir, 'bridge', 'extension')
    const staged = existsSync(manifest) && existsSync(join(extension, 'manifest.json'))
    return { staged, manifest: staged ? manifest : null, extension: staged ? extension : null }
  }

  onStatus(listener: (status: ExtensionBridgeStatus) => void): () => void {
    this.statusListeners.add(listener)
    listener(this.status())
    return () => this.statusListeners.delete(listener)
  }

  private emitStatus(): void {
    if (this.statusTimer || this.disposed) return
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null
      const status = this.status()
      for (const listener of [...this.statusListeners]) {
        try {
          listener(status)
        } catch {
          // A failing listener must not stop the others.
        }
      }
    }, 50)
  }

  /** Waits until an extension has said hello (or fails with a plain reason). */
  waitForExtension(timeoutMs: number, onWait?: (detail: string) => void): Promise<{ version: string; browser: string }> {
    return new Promise((resolve, reject) => {
      const started = Date.now()
      let timer: NodeJS.Timeout | null = null
      const stop = (): void => {
        if (timer) clearTimeout(timer)
        timer = null
      }
      const tick = (): void => {
        if (this.primary && this.primary.helloed) {
          stop()
          resolve({ version: this.primary.extensionVersion ?? '', browser: this.primary.browser ?? 'your browser' })
          return
        }
        const remaining = Math.max(0, timeoutMs - (Date.now() - started))
        if (remaining === 0) {
          stop()
          reject(new Error('No browser with the Roar extension connected. Set up Roar in Chrome (Settings → Browser), install and enable the extension, and make sure the browser is running.'))
          return
        }
        onWait?.(`Waiting for the Roar extension in your browser… ${Math.ceil(remaining / 1000)} s`)
        timer = setTimeout(tick, 250)
      }
      tick()
    })
  }

  listTabs(): ExtensionTabInfo[] {
    return this.primary ? [...this.primary.tabs.values()] : []
  }

  attach(tabId: number): Promise<BridgeTabHandle> {
    const primary = this.primary
    if (!primary || !primary.helloed) throw new Error('No browser with the Roar extension is connected.')
    return primary.attach(tabId)
  }

  createTab(url: string, background: boolean): Promise<number> {
    const primary = this.primary
    if (!primary || !primary.helloed) throw new Error('No browser with the Roar extension is connected.')
    return primary.createTab(url, background)
  }

  closeTab(tabId: number): void {
    this.primary?.closeTab(tabId)
  }

  refreshTabs(): void {
    this.primary?.refreshTabs()
  }

  /* ───── Host connections ───── */

  private accept(socket: net.Socket): void {
    const reader = new FrameReader()
    let connection: BridgeConnection | null = null
    const refuse = (error: string): void => {
      this.log.warn(`A bridge host was refused (${error})`)
      socket.write(frame({ type: 'host-bye', error }))
      socket.destroy()
    }
    socket.on('data', (chunk: Buffer) => {
      let messages: object[]
      try {
        messages = reader.push(chunk)
      } catch (error) {
        this.log.warn('A bridge host sent a malformed frame', error)
        socket.destroy()
        return
      }
      for (const message of messages) {
        if (connection) {
          connection.receive(message)
          continue
        }
        const parsed = bridgeHostHelloSchema.safeParse(message)
        if (!parsed.success) {
          refuse("this is Roar's bridge, and it did not recognise you")
          return
        }
        const hello = parsed.data
        if (hello.protocol !== EXTENSION_PROTOCOL_VERSION || hello.origin !== EXTENSION_ORIGIN || hello.token !== this.token) {
          refuse('the bridge token or extension did not match; set up Roar in Chrome again')
          return
        }
        connection = new BridgeConnection(
          socket,
          this.options.appVersion,
          this.options.log,
          (changed) => {
            if (changed.helloed) {
              this.primary = changed
              this.log.info(`The Roar extension connected: ${changed.browser ?? ''} (extension v${changed.extensionVersion ?? ''})`)
            }
            this.emitStatus()
          },
          (error) => {
            this.lastError = error
            this.emitStatus()
          },
          (gone) => {
            this.connections.delete(gone)
            if (this.primary === gone) {
              this.primary = [...this.connections].find((candidate) => candidate.helloed) ?? null
              this.emitStatus()
            }
          }
        )
        socket.write(frame({ type: 'host-welcome', protocol: EXTENSION_PROTOCOL_VERSION, appVersion: this.options.appVersion }))
        this.connections.add(connection)
        this.emitStatus()
      }
    })
    socket.on('close', () => {
      if (!connection) this.log.info('A bridge connection ended before its handshake')
    })
  }
}

/**
 * Removes host builds a previous setup left behind. A host Chrome is running is
 * locked on Windows, so that removal fails harmlessly and is retried on a later
 * repair; the manifest already points at the new copy.
 */
async function pruneStagedHosts(dir: string, keep: string, platform: NodeJS.Platform): Promise<void> {
  const name = platform === 'win32' ? /^roar-bridge(?:-[0-9a-f]{12})?\.exe$/ : /^roar-bridge(?:-[0-9a-f]{12})?$/
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name !== keep && name.test(entry.name)) {
      await rm(join(dir, entry.name), { force: true }).catch(() => undefined)
    }
  }
}

/** Copies a directory tree, without following symlinks out of the source. */
async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) await copyTree(source, target)
    else if (entry.isFile()) await copyFile(source, target)
  }
}
