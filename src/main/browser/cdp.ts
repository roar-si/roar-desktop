import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'

/**
 * The Chrome DevTools Protocol, as Roar's browser speaks it. A page is driven
 * through one `CdpSession`, whether it is an embedded Electron view (through
 * `webContents.debugger`) or a tab of the user's own Chrome (through the
 * browser's DevTools WebSocket, one flattened session per tab). Everything the
 * browser does — inspection, input, screenshots — is written once against it.
 */

export type CdpListener = (method: string, params: Record<string, unknown>) => void

export interface CdpSession {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>
  /** Every event of the session; returns a function that unsubscribes. */
  on(listener: CdpListener): () => void
  /** Called once when the session ends (page closed, browser gone, detached). */
  onClose(listener: (reason: string) => void): () => void
  readonly closed: boolean
  close(): void
}

/** A protocol error the browser returned for one command. */
export class CdpError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly code?: number
  ) {
    super(`${method}: ${message}`)
    this.name = 'CdpError'
  }
}

const COMMAND_TIMEOUT_MS = 30_000

class Listeners {
  private readonly events = new Set<CdpListener>()
  private readonly closes = new Set<(reason: string) => void>()
  closed = false

  on(listener: CdpListener): () => void {
    this.events.add(listener)
    return () => this.events.delete(listener)
  }

  onClose(listener: (reason: string) => void): () => void {
    if (this.closed) {
      queueMicrotask(() => listener('closed'))
      return () => undefined
    }
    this.closes.add(listener)
    return () => this.closes.delete(listener)
  }

  emit(method: string, params: Record<string, unknown>): void {
    for (const listener of [...this.events]) {
      try {
        listener(method, params)
      } catch {
        // A failing listener must not stop the others or the connection.
      }
    }
  }

  close(reason: string): void {
    if (this.closed) return
    this.closed = true
    for (const listener of [...this.closes]) {
      try {
        listener(reason)
      } catch {
        // Ignored for the same reason.
      }
    }
    this.closes.clear()
    this.events.clear()
  }
}

function withTimeout<T>(promise: Promise<T>, method: string, ms = COMMAND_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new CdpError(method, `no answer within ${Math.round(ms / 1000)} s`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/* ───────────── Embedded pages ───────────── */

/** A session over an Electron page's built-in debugger. */
export class ElectronCdpSession implements CdpSession {
  private readonly listeners = new Listeners()

  constructor(private readonly contents: WebContents) {
    const debug = contents.debugger
    if (!debug.isAttached()) debug.attach('1.3')
    debug.on('message', (_event, method, params, sessionId) => {
      // Child sessions (iframes, workers) are not attached, so only the page's own events arrive.
      if (sessionId) return
      this.listeners.emit(method, (params ?? {}) as Record<string, unknown>)
    })
    debug.on('detach', (_event, reason) => this.listeners.close(reason || 'detached'))
    contents.once('destroyed', () => this.listeners.close('the page was closed'))
  }

  get closed(): boolean {
    return this.listeners.closed
  }

  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed || this.contents.isDestroyed()) throw new CdpError(method, 'the page is closed')
    try {
      return (await withTimeout(this.contents.debugger.sendCommand(method, params), method)) as T
    } catch (error) {
      if (error instanceof CdpError) throw error
      throw new CdpError(method, error instanceof Error ? error.message : String(error))
    }
  }

  on(listener: CdpListener): () => void {
    return this.listeners.on(listener)
  }

  onClose(listener: (reason: string) => void): () => void {
    return this.listeners.onClose(listener)
  }

  close(): void {
    try {
      if (!this.contents.isDestroyed() && this.contents.debugger.isAttached()) this.contents.debugger.detach()
    } catch {
      // Already detached.
    }
    this.listeners.close('closed by Roar')
  }
}

/* ───────────── Attached browsers ───────────── */

/** What a WebSocket must offer; Node's global WebSocket does. Injectable for tests. */
export interface SocketLike {
  send(data: string): void
  close(): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown; message?: string }) => void): void
}
export type SocketFactory = (url: string) => SocketLike

interface Pending {
  method: string
  resolve: (value: Record<string, unknown>) => void
  reject: (error: Error) => void
}

/**
 * One WebSocket to a browser's DevTools endpoint. Tabs are attached as
 * flattened sessions over the same socket, and commands are routed by id.
 */
export class CdpConnection {
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private readonly sessions = new Map<string, Listeners>()
  private readonly browser = new Listeners()
  private socket: SocketLike | null = null

  private constructor() {}

  static async open(url: string, factory: SocketFactory = (target) => new WebSocket(target) as unknown as SocketLike, timeoutMs = 15_000): Promise<CdpConnection> {
    const connection = new CdpConnection()
    await connection.connect(url, factory, timeoutMs)
    return connection
  }

  private connect(url: string, factory: SocketFactory, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false
      const socket = factory(url)
      this.socket = socket
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error(`the browser did not accept the connection within ${Math.round(timeoutMs / 1000)} s (it may be waiting for you to allow it)`))
        socket.close()
      }, timeoutMs)
      socket.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      })
      socket.addEventListener('error', (event) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`could not connect to ${url}: ${event.message ?? 'connection error'}`))
        }
      })
      socket.addEventListener('close', () => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(new Error(`the browser closed the connection to ${url} (it may have been refused)`))
        }
        this.shutdown('the browser connection closed')
      })
      socket.addEventListener('message', (event) => this.receive(event.data))
    })
  }

  private receive(raw: unknown): void {
    let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string; code?: number }; sessionId?: string }
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8'))
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new CdpError(pending.method, message.error.message ?? 'failed', message.error.code))
      else pending.resolve(message.result ?? {})
      return
    }
    if (!message.method) return
    const params = message.params ?? {}
    if (message.method === 'Target.detachedFromTarget' && typeof params['sessionId'] === 'string') {
      this.sessions.get(params['sessionId'])?.close('the tab was detached')
      this.sessions.delete(params['sessionId'])
    }
    if (message.sessionId) this.sessions.get(message.sessionId)?.emit(message.method, params)
    else this.browser.emit(message.method, params)
  }

  get closed(): boolean {
    return this.browser.closed
  }

  /** A browser-level command (Target.*, Browser.*), or one for a tab's session. */
  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const socket = this.socket
    if (!socket || this.closed) return Promise.reject(new CdpError(method, 'the browser connection is closed'))
    const id = ++this.nextId
    const result = new Promise<Record<string, unknown>>((resolve, reject) => this.pending.set(id, { method, resolve, reject }))
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return withTimeout(result, method).finally(() => this.pending.delete(id)) as Promise<T>
  }

  /** Browser-level events (targets created, changed, destroyed). */
  on(listener: CdpListener): () => void {
    return this.browser.on(listener)
  }

  onClose(listener: (reason: string) => void): () => void {
    return this.browser.onClose(listener)
  }

  /** Attaches to a tab and returns its session. */
  async attach(targetId: string): Promise<CdpSession> {
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const listeners = new Listeners()
    this.sessions.set(sessionId, listeners)
    const connection = this
    return {
      send: <T>(method: string, params?: Record<string, unknown>) => {
        if (listeners.closed) return Promise.reject(new CdpError(method, 'the tab is closed'))
        return connection.send<T>(method, params, sessionId)
      },
      on: (listener) => listeners.on(listener),
      onClose: (listener) => listeners.onClose(listener),
      get closed() {
        return listeners.closed
      },
      close: () => {
        if (listeners.closed) return
        void connection.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
        listeners.close('closed by Roar')
        connection.sessions.delete(sessionId)
      }
    }
  }

  private shutdown(reason: string): void {
    for (const pending of this.pending.values()) pending.reject(new CdpError(pending.method, reason))
    this.pending.clear()
    for (const session of this.sessions.values()) session.close(reason)
    this.sessions.clear()
    this.browser.close(reason)
  }

  close(): void {
    try {
      this.socket?.close()
    } catch {
      // Closing an already closed socket.
    }
    this.shutdown('closed by Roar')
  }
}

/* ───────────── Finding a browser to attach to ───────────── */

/**
 * The DevTools endpoint a browser publishes in its user data folder while
 * remote debugging is on: the port on the first line and the browser's
 * WebSocket path on the second (`/devtools/browser/<id>`). Chrome writes it
 * both for `--remote-debugging-port` and when remote debugging is allowed at
 * chrome://inspect/#remote-debugging (Chrome 144 and later).
 */
export function parseActivePort(text: string, host = '127.0.0.1'): string | null {
  const [portLine, pathLine] = text.split(/\r?\n/).map((line) => line.trim())
  const port = Number(portLine)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  if (!pathLine || !/^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(pathLine)) return null
  return `ws://${host}:${port}${pathLine}`
}

export interface BrowserInstall {
  name: string
  /** The browser's user data folder (where DevToolsActivePort appears). */
  userData: string
}

/** The user data folders of the Chromium browsers people commonly use, on this platform. */
export function knownUserDataDirs(platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): BrowserInstall[] {
  if (platform === 'win32') {
    const local = env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local')
    return [
      { name: 'Google Chrome', userData: join(local, 'Google', 'Chrome', 'User Data') },
      { name: 'Google Chrome Beta', userData: join(local, 'Google', 'Chrome Beta', 'User Data') },
      { name: 'Google Chrome Canary', userData: join(local, 'Google', 'Chrome SxS', 'User Data') },
      { name: 'Microsoft Edge', userData: join(local, 'Microsoft', 'Edge', 'User Data') },
      { name: 'Brave', userData: join(local, 'BraveSoftware', 'Brave-Browser', 'User Data') },
      { name: 'Chromium', userData: join(local, 'Chromium', 'User Data') }
    ]
  }
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [
      { name: 'Google Chrome', userData: join(support, 'Google', 'Chrome') },
      { name: 'Google Chrome Beta', userData: join(support, 'Google', 'Chrome Beta') },
      { name: 'Google Chrome Canary', userData: join(support, 'Google', 'Chrome Canary') },
      { name: 'Microsoft Edge', userData: join(support, 'Microsoft Edge') },
      { name: 'Brave', userData: join(support, 'BraveSoftware', 'Brave-Browser') },
      { name: 'Chromium', userData: join(support, 'Chromium') }
    ]
  }
  const config = env['XDG_CONFIG_HOME'] ?? join(home, '.config')
  return [
    { name: 'Google Chrome', userData: join(config, 'google-chrome') },
    { name: 'Google Chrome Beta', userData: join(config, 'google-chrome-beta') },
    { name: 'Google Chrome Canary', userData: join(config, 'google-chrome-unstable') },
    { name: 'Microsoft Edge', userData: join(config, 'microsoft-edge') },
    { name: 'Brave', userData: join(config, 'BraveSoftware', 'Brave-Browser') },
    { name: 'Chromium', userData: join(config, 'chromium') }
  ]
}

/** Reads a user data folder's DevToolsActivePort, or null when the browser is not listening. */
export async function readActivePort(userData: string): Promise<string | null> {
  try {
    return parseActivePort(await readFile(join(userData, 'DevToolsActivePort'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * Turns the endpoint a user typed into the browser's WebSocket URL. A `ws://`
 * URL is used as it is; an `http://host:port` address is asked for its
 * `/json/version`. Only loopback addresses are accepted: a DevTools endpoint
 * controls the whole browser, so Roar never connects to one on another machine.
 */
export async function resolveEndpoint(input: string, fetchImpl: typeof fetch): Promise<string> {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error(`"${input}" is not an address. Use http://127.0.0.1:9222 or a ws:// DevTools URL.`)
  }
  if (!isLoopbackHost(url.hostname)) throw new Error(`Roar only attaches to a browser on this computer (localhost or 127.0.0.1), not ${url.hostname}.`)
  if (url.protocol === 'ws:' || url.protocol === 'wss:') return url.toString()
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported address ${url.protocol}; use http:// or ws://.`)
  const version = new URL('/json/version', url)
  let response: Response
  try {
    response = await fetchImpl(version, { signal: AbortSignal.timeout(5_000) })
  } catch (error) {
    throw new Error(`Nothing answered at ${url.origin}: ${error instanceof Error ? error.message : String(error)}. Start the browser with remote debugging on that port first.`)
  }
  if (!response.ok) throw new Error(`${version.toString()} answered HTTP ${response.status}; that is not a DevTools endpoint.`)
  const body = (await response.json().catch(() => null)) as { webSocketDebuggerUrl?: unknown } | null
  const ws = body?.webSocketDebuggerUrl
  if (typeof ws !== 'string') throw new Error(`${version.toString()} did not name a webSocketDebuggerUrl.`)
  return ws
}

export function isLoopbackHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase()
  return name === 'localhost' || name === '::1' || /^127(\.\d{1,3}){3}$/.test(name) || name.endsWith('.localhost')
}
