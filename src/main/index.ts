import { join } from 'node:path'
import { BrowserWindow, Menu, app, nativeTheme, net, protocol, safeStorage, screen, session } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { IPC } from '@shared/ipc'
import { AgentRuntime, type AgentPaths } from './agent'
import { BrowserManager } from './browser/manager'
import { removeConversationFiles } from './agent/output'
import { ElectronHttpClient } from './agent/web/electron'
import { ElectronPageInspector } from './agent/verify/page'
import { runNetworkSelfCheck } from './agent/web/selfcheck'
import { ChatManager } from './chat'
import { CodebaseService, embeddingBundleRoot } from './codebase/service'
import { openExternalSafely, registerIpc } from './ipc'
import { log } from './logger'
import { PREVIEW_SCHEME, PreviewRegistry } from './preview'
import { holdQuitForCleanup } from './shutdown'
import { SearchController, SearchService, resolveBundleRoot, searchPaths } from './search'
import { AttachmentStore } from './store/attachments'
import { ConfigStore, type Vault, type WindowState } from './store/config'
import { ConversationStore } from './store/conversations'
import { WorkspaceManager } from './workspace'

const isDev = !app.isPackaged && process.env['ELECTRON_RENDERER_URL'] !== undefined
/** Test-only entry point: exercise the network stack, print a report, exit. */
const NETWORK_SELFCHECK = process.env['ROAR_NETWORK_SELFCHECK'] === '1'
const TITLE_BAR_HEIGHT = 40
// Native chrome mirrors the renderer's semantic theme tokens before CSS loads.
const BACKGROUND = { dark: '#141414', light: '#fcfcfc' }
const SYMBOL = { dark: '#a1a1a1', light: '#666666' }

// Lets the data directory be relocated (portable installs, isolated test runs).
const customDataDir = process.env['ROAR_USER_DATA']
if (customDataDir) app.setPath('userData', customDataDir)

protocol.registerSchemesAsPrivileged([
  { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } }
])

let mainWindow: BrowserWindow | null = null
let config: ConfigStore | null = null
let chat: ChatManager | null = null
let agent: AgentRuntime | null = null
let search: SearchController | null = null
let codebase: CodebaseService | null = null
let browser: BrowserManager | null = null

const vault: Vault = {
  get available() {
    return safeStorage.isEncryptionAvailable()
  },
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64'))
}

/** Drops a saved position that no longer lands on any connected display. */
function restoredBounds(state: WindowState | null): { width: number; height: number; x?: number; y?: number } {
  const fallback = { width: 1280, height: 840 }
  if (!state) return fallback
  const size = { width: state.width, height: state.height }
  if (state.x === undefined || state.y === undefined) return size
  const visible = screen.getAllDisplays().some(({ workArea }) => {
    return (
      state.x! + 80 < workArea.x + workArea.width &&
      state.x! + state.width - 80 > workArea.x &&
      state.y! >= workArea.y - 10 &&
      state.y! + 40 < workArea.y + workArea.height
    )
  })
  return visible ? { ...size, x: state.x, y: state.y } : size
}

function applyTheme(theme: 'light' | 'dark'): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  window.setBackgroundColor(BACKGROUND[theme])
  if (process.platform !== 'darwin') {
    window.setTitleBarOverlay({ color: '#00000000', symbolColor: SYMBOL[theme], height: TITLE_BAR_HEIGHT })
  }
}

function buildMenu(): void {
  const send = (command: string) => (): void => {
    mainWindow?.webContents.send(IPC.menuCommand, command)
  }
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Session', accelerator: 'CmdOrCtrl+N', click: send('new-chat') },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: send('settings') },
        { type: 'separator' },
        // Cmd/Ctrl+W closes the focused tile or tab inside the workbench, not the window.
        process.platform === 'darwin' ? { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' } : { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(isDev ? [{ role: 'reload' } as MenuItemConstructorOptions, { role: 'toggleDevTools' } as MenuItemConstructorOptions] : [])
      ]
    },
    {
      // Not the stock window menu: its Close takes Ctrl+W, which closes the
      // focused tile or tab inside the workbench.
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        ...(process.platform === 'darwin' ? [{ role: 'zoom' } as MenuItemConstructorOptions] : []),
        { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function createWindow(store: ConfigStore): BrowserWindow {
  const saved = store.getWindowState()
  const theme = store.getSettings().theme
  const initial: 'light' | 'dark' = theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : theme

  const window = new BrowserWindow({
    ...restoredBounds(saved),
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: 'Roar',
    backgroundColor: BACKGROUND[initial],
    titleBarStyle: 'hidden',
    ...(process.platform === 'darwin'
      ? { trafficLightPosition: { x: 14, y: 12 } }
      : { titleBarOverlay: { color: '#00000000', symbolColor: SYMBOL[initial], height: TITLE_BAR_HEIGHT } }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true
    }
  })
  mainWindow = window
  if (saved?.maximized) window.maximize()

  window.once('ready-to-show', () => window.show())

  // The app is a single page: it never navigates, and links open in the browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) {
      event.preventDefault()
      openExternalSafely(url)
    }
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    log.error(`Renderer process gone: ${details.reason} (exit code ${details.exitCode})`)
  })

  let saveTimer: NodeJS.Timeout | null = null
  const rememberBounds = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return
      const bounds = window.getNormalBounds()
      void store.setWindowState({ ...bounds, maximized: window.isMaximized() }).catch((error) => {
        log.warn('Could not save window state', error)
      })
    }, 400)
  }
  window.on('resize', rememberBounds)
  window.on('move', rememberBounds)
  window.on('maximize', rememberBounds)
  window.on('unmaximize', rememberBounds)
  window.on('closed', () => {
    if (saveTimer) clearTimeout(saveTimer)
    if (mainWindow === window) mainWindow = null
    // Embedded browser views belong to the window; a new window starts the browser again.
    void browser?.reset().catch((error) => log.warn('Browser reset after the window closed failed', error))
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (isDev && devUrl) void window.loadURL(devUrl)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
  return window
}

async function bootstrap(): Promise<void> {
  const dataDir = app.getPath('userData')
  log.configure(join(dataDir, 'logs'), { minLevel: isDev ? 'debug' : 'info', mirrorToConsole: isDev })
  log.info(`Roar ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform})`)

  if (NETWORK_SELFCHECK) {
    // `npm run test:network`: run the real transport checks, print the report,
    // exit. No window, no user data beyond the log folder.
    const report = await runNetworkSelfCheck(log)
    const line = `ROAR-NETWORK-REPORT ${JSON.stringify(report)}\n`
    // A GUI-subsystem Electron process has no console attached on Windows, so
    // wait for the pipe to accept the whole report before exiting.
    await new Promise<void>((resolve) => process.stdout.write(line, () => resolve()))
    await log.flush()
    app.exit(report.ok ? 0 : 1)
    return
  }

  const store = new ConfigStore(dataDir, vault, log)
  await store.load()
  config = store
  const attachments = new AttachmentStore(join(dataDir, 'attachments'))
  // The agent's own files: complete tool results and previous file versions per
  // conversation (removed with it), and memory per project (kept).
  const agentPaths: AgentPaths = {
    outputs: join(dataDir, 'agent', 'outputs'),
    memory: join(dataDir, 'agent', 'memory'),
    // The last check results of each project, so a later reply starting from the same state has a baseline.
    verification: join(dataDir, 'agent', 'verification')
  }
  const conversations = new ConversationStore(join(dataDir, 'conversations'), attachments, log, (id) =>
    removeConversationFiles(agentPaths.outputs, id)
  )
  await conversations.load()

  // Chromium's network stack honours the system proxy and certificate store.
  const fetchImpl: typeof fetch = (input, init) => net.fetch(input as Request, init as RequestInit)
  // The web tools use `net.request` rather than `net.fetch`: it shares the same
  // Chromium stack and, unlike `net.fetch` with redirect "manual" (which throws
  // in Electron), reports every redirect hop and the final URL.
  const webClient = new ElectronHttpClient(log)

  // The bundled SearXNG service. It starts in the background for the default
  // backend; if it is still starting (or fails) the agent falls back to the
  // built-in sources and says so.
  const service = new SearchService({
    log,
    fetchImpl,
    paths: searchPaths(
      resolveBundleRoot({
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
        isPackaged: app.isPackaged,
        env: process.env
      }),
      dataDir
    ),
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.searchEvent, status)
    }
  })
  const searchController = new SearchController({
    service,
    log,
    fetchImpl,
    settings: () => {
      const current = store.getSettings()
      return { searchBackend: current.searchBackend, searxngUrl: current.searxngUrl }
    }
  })
  search = searchController

  // Folders the user opened: project folders now (re-granted so the file panel
  // works after a restart), and folders opened in the Explorer later.
  const workspace = new WorkspaceManager(log)
  for (const project of store.getProjects()) {
    if (project.rootPath) await workspace.grant(project.rootPath)
  }

  // Codebase index and project instructions, private to this computer.
  const codebaseService = new CodebaseService({
    dataDir: join(dataDir, 'index'),
    bundleDir: embeddingBundleRoot({ appPath: app.getAppPath(), resourcesPath: process.resourcesPath, isPackaged: app.isPackaged, env: process.env }),
    log,
    fetch: fetchImpl,
    settings: () => store.getSettings(),
    provider: (id) => store.resolveProvider(id),
    workspaceRoots: () => workspace.list().map((root) => root.path),
    onStatus: (status) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.codebaseEvent, status)
    }
  })
  codebase = codebaseService

  // The integrated browser. It connects on first use, in the profile chosen in Settings → Browser.
  const browserManager = new BrowserManager({
    dataDir: join(dataDir, 'browser'),
    log,
    fetch: fetchImpl,
    settings: () => store.getSettings(),
    getWindow: () => mainWindow,
    emit: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.browserEvent, event)
    }
  })
  browser = browserManager

  const runtime = new AgentRuntime(
    log,
    fetchImpl,
    undefined,
    {
      client: webClient,
      settings: () => ({
        searxngUrl: searchController.url(),
        searxngHint: searchController.hint(),
        githubToken: process.env['GITHUB_TOKEN'] || process.env['GH_TOKEN'] || undefined
      })
    },
    agentPaths,
    // Browser probes load pages in hidden, isolated windows.
    new ElectronPageInspector(),
    codebaseService,
    {
      browser: browserManager,
      settings: () => {
        const current = store.getSettings()
        return { enabled: current.browserAgent, approvals: current.browserApprovals }
      }
    }
  )
  agent = runtime
  // Shell discovery (vswhere, PATH lookups) runs ahead of the first agent request.
  void runtime.shells.shells().catch((error) => log.warn('Shell discovery failed', error))
  const manager = new ChatManager(store, attachments, fetchImpl, log, runtime)
  chat = manager

  const previews = new PreviewRegistry()
  protocol.handle(PREVIEW_SCHEME, (request) => previews.respond(request.url))

  // Nothing in the app needs camera, microphone, location, notifications…
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  registerIpc({
    config: store,
    conversations,
    attachments,
    chat: manager,
    workspace,
    previews,
    codebase: codebaseService,
    browser: browserManager,
    agentOutputs: agentPaths.outputs,
    search: {
      status: () => searchController.status(),
      restart: () => searchController.restart(),
      test: () => searchController.test()
    },
    onSettingsChanged: (_settings, patch) => {
      if ('searchBackend' in patch || 'searxngUrl' in patch) void searchController.sync()
      void codebaseService.settingsChanged(patch).catch((error) => log.warn('Codebase settings could not be applied', error))
      browserManager.settingsChanged(patch)
    },
    getWindow: () => mainWindow,
    applyTheme: (theme) => applyTheme(theme)
  })

  buildMenu()
  createWindow(store)
  void searchController.sync()
}

process.on('uncaughtException', (error) => log.error('Uncaught exception in main process', error))
process.on('unhandledRejection', (reason) => log.error('Unhandled rejection in main process', reason))

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // Quitting waits (at most a few seconds) for running work to stop and the
  // codebase indexes to close: watchers end, jobs stop, databases close.
  holdQuitForCleanup(
    app,
    async () => {
      chat?.stopAll()
      agent?.dispose()
      search?.dispose()
      await browser?.dispose()
      await codebase?.dispose()
    },
    5000,
    (error) => log.warn('Cleanup before quitting did not finish cleanly', error)
  )

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && config) createWindow(config)
  })

  app
    .whenReady()
    .then(bootstrap)
    .catch((error) => {
      log.error('Startup failed', error)
      void log.flush().finally(() => app.exit(1))
    })
}
