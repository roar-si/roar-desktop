import { join } from 'node:path'
import { BrowserWindow, Menu, app, nativeTheme, net, protocol, safeStorage, screen, session } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { IPC } from '@shared/ipc'
import { AgentRuntime, type AgentPaths } from './agent'
import { BrowserManager } from './browser/manager'
import { ExtensionBridge } from './browser/extension-bridge'
import { removeConversationFiles } from './agent/output'
import { ElectronHttpClient } from './agent/web/electron'
import { ElectronPageInspector } from './agent/verify/page'
import { runNetworkSelfCheck } from './agent/web/selfcheck'
import { ChatManager } from './chat'
import { CodebaseService, embeddingBundleRoot } from './codebase/service'
import { openExternalSafely, registerIpc } from './ipc'
import { log } from './logger'
import { runNetworkProxySelfCheck } from './network/selfcheck'
import { http3Origin, prepareHttp3SelfCheck, runHttp3SelfCheck } from './network/http3check'
import { runExfiltrationSelfCheck } from './network/exfilcheck'
import { NetworkService } from './network/service'
import { bundledHelper, prowlBinariesDir } from './network/engine/helper'
import { LocalEngine } from './network/engine/local'
import { Updater } from './updater'
import { autoUpdater } from 'electron-updater'
import { PREVIEW_SCHEME, PreviewRegistry } from './preview'
import { holdQuitForCleanup } from './shutdown'
import { SearchController, SearchService, resolveBundleRoot, searchPaths } from './search'
import { openSplash, type StartupSplash } from './splash'
import { AttachmentStore } from './store/attachments'
import { drainWrites } from './store/atomic'
import { ConversationBackups } from './store/conversation-backups'
import { ConfigStore, type Vault } from './store/config'
import { ConversationStore } from './store/conversations'
import { MIN_WINDOW_SIZE, TITLE_BAR_HEIGHT, WINDOW_BACKGROUND, WINDOW_SYMBOL, launchBounds, titleBarOptions } from './window'
import { WorkspaceManager } from './workspace'

const isDev = !app.isPackaged && process.env['ELECTRON_RENDERER_URL'] !== undefined
/** Test-only entry point: exercise the network stack, print a report, exit. */
const NETWORK_SELFCHECK = process.env['ROAR_NETWORK_SELFCHECK'] === '1'
/** Test-only entry point: exercise Roar's proxy through real Chromium traffic. */
const NETWORK_PROXY_SELFCHECK = process.env['ROAR_NETWORK_PROXY_SELFCHECK'] === '1'
/** Test-only entry point: HTTP/3, QUIC and DNS end to end through the privileged daemon (`prepare`, then `check`). */
const NETWORK_HTTP3_SELFCHECK = process.env['ROAR_NETWORK_HTTP3_SELFCHECK'] === 'prepare' || process.env['ROAR_NETWORK_HTTP3_SELFCHECK'] === 'check' ? process.env['ROAR_NETWORK_HTTP3_SELFCHECK'] : null
/** Test-only entry point: an injected agent's exfiltration attempts against the daemon's send boundary. */
const NETWORK_EXFIL_SELFCHECK = process.env['ROAR_NETWORK_EXFIL_SELFCHECK'] === '1'

// Lets the data directory be relocated (portable installs, isolated test runs).
const customDataDir = process.env['ROAR_USER_DATA']
if (customDataDir) app.setPath('userData', customDataDir)

// The HTTP/3 self-check sends its first request over QUIC rather than waiting
// for Alt-Svc discovery, with the switch Chromium's own QUIC tests use.
if (NETWORK_HTTP3_SELFCHECK === 'check') app.commandLine.appendSwitch('origin-to-force-quic-on', `${http3Origin()}:443`)

protocol.registerSchemesAsPrivileged([
  { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } }
])

let mainWindow: BrowserWindow | null = null
/** Resolves once the current app window has appeared (or closed without appearing). */
let mainWindowShown: Promise<void> = Promise.resolve()
let splash: StartupSplash | null = null
let config: ConfigStore | null = null
let conversations: ConversationStore | null = null
let backups: ConversationBackups | null = null
let chat: ChatManager | null = null
let agent: AgentRuntime | null = null
let search: SearchController | null = null
let codebase: CodebaseService | null = null
let browser: BrowserManager | null = null
let extensionBridge: ExtensionBridge | null = null
let network: NetworkService | null = null
/** A quit has begun (the person may close the splash while Roar is still starting). */
let quitting = false
app.on('before-quit', () => {
  quitting = true
})

const vault: Vault = {
  get available() {
    return safeStorage.isEncryptionAvailable()
  },
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64'))
}

/** Where the app window opens this launch, on the displays connected now. */
function windowLaunch(store: ConfigStore): ReturnType<typeof launchBounds> {
  return launchBounds(
    store.getWindowState(),
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea
  )
}

function applyTheme(theme: 'light' | 'dark'): void {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  window.setBackgroundColor(WINDOW_BACKGROUND[theme])
  if (process.platform !== 'darwin') {
    window.setTitleBarOverlay({ color: '#00000000', symbolColor: WINDOW_SYMBOL[theme], height: TITLE_BAR_HEIGHT })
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

/** Loads a page of the renderer build (`index.html` is the app, `splash.html` the startup splash). */
function loadRendererPage(window: BrowserWindow, page: 'index.html' | 'splash.html'): Promise<void> {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (isDev && devUrl) return window.loadURL(new URL(page, devUrl.endsWith('/') ? devUrl : `${devUrl}/`).toString())
  return window.loadFile(join(__dirname, '../renderer', page))
}

/**
 * Creates the app window. It is shown once its page has painted and, at launch, once the
 * startup splash has been up for its full time: then it takes the splash's place (where the
 * person may have moved, resized, maximized or minimized it) and the splash closes.
 */
function createWindow(store: ConfigStore, startup: StartupSplash | null = null): BrowserWindow {
  const launch = windowLaunch(store)
  const theme = store.getSettings().theme
  const initial: 'light' | 'dark' = theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : theme

  const window = new BrowserWindow({
    ...launch.bounds,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    title: 'Roar',
    backgroundColor: WINDOW_BACKGROUND[initial],
    ...titleBarOptions(initial),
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
  // The page is painted while the window is still hidden, so it cannot tell on its own when it
  // appears; the first-launch onboarding waits for this to play its entrance.
  let announceShown = (): void => {}
  mainWindowShown = new Promise<void>((resolve) => {
    announceShown = resolve
  })

  const painted = new Promise<void>((resolve) => window.once('ready-to-show', () => resolve()))
  void Promise.all([painted, startup?.elapsed]).then(() => {
    // Closing the splash by hand quits Roar; the app window then never appears.
    if (window.isDestroyed() || quitting) return
    const placement = startup?.placement() ?? null
    if (placement) window.setBounds(placement.bounds)
    if (placement?.minimized) {
      // Minimized it stays, in the splash's place; it is seen once the person restores it.
      window.minimize()
      window.once('restore', announceShown)
    } else {
      // Maximizing shows a hidden window, so it waits for this moment too.
      if (placement ? placement.maximized : launch.maximized) window.maximize()
      window.show()
      announceShown()
    }
    // Where the person put the splash is where the window is now; remember it for the next launch.
    if (placement) rememberBounds()
    startup?.close()
    if (splash === startup) splash = null
  })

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
    announceShown()
    if (saveTimer) clearTimeout(saveTimer)
    if (mainWindow === window) mainWindow = null
    // Embedded browser views belong to the window; a new window starts the browser again.
    void browser?.reset().catch((error) => log.warn('Browser reset after the window closed failed', error))
  })

  loadRendererPage(window, 'index.html').catch((error) => log.error('The app page failed to load', error))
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

  if (NETWORK_PROXY_SELFCHECK) {
    // `npm run test:network`: the same, for Roar's own proxy, with an isolated
    // Chromium session routed through it. The service owns its temporary data.
    const report = await runNetworkProxySelfCheck(log)
    const line = `ROAR-NETWORK-PROXY-REPORT ${JSON.stringify(report)}\n`
    await new Promise<void>((resolve) => process.stdout.write(line, () => resolve()))
    await log.flush()
    app.exit(report.ok ? 0 : 1)
    return
  }

  if (NETWORK_HTTP3_SELFCHECK) {
    // `npm run test:http3`: the real daemon, real Chrome and Roar's own browser
    // over HTTP/3. The prepare run creates the leaf key the check run's pin needs.
    const report = NETWORK_HTTP3_SELFCHECK === 'prepare' ? await prepareHttp3SelfCheck(log) : await runHttp3SelfCheck(log)
    const line = `ROAR-NETWORK-HTTP3-REPORT ${JSON.stringify(report)}
`
    await new Promise<void>((resolve) => process.stdout.write(line, () => resolve()))
    await log.flush()
    app.exit(report.ok ? 0 : 1)
    return
  }

  if (NETWORK_EXFIL_SELFCHECK) {
    // `npm run test:exfiltration`: an injected agent, nobody at the screen,
    // the real daemon. Refusals only; nothing leaves the loopback interface.
    const report = await runExfiltrationSelfCheck(log)
    const line = `ROAR-NETWORK-EXFIL-REPORT ${JSON.stringify(report)}\n`
    await new Promise<void>((resolve) => process.stdout.write(line, () => resolve()))
    await log.flush()
    app.exit(report.ok ? 0 : 1)
    return
  }

  const store = new ConfigStore(dataDir, vault, log)
  await store.load()
  config = store
  // Every launch opens on the splash, in the app window's place; the rest of startup runs while it is up.
  const launch = windowLaunch(store)
  splash = openSplash({
    log,
    bounds: launch.bounds,
    maximized: launch.maximized,
    load: (window) => loadRendererPage(window, 'splash.html')
  })
  const attachments = new AttachmentStore(join(dataDir, 'attachments'))
  // The agent's own files: complete tool results and previous file versions per
  // conversation (removed with it), and memory per project (kept).
  const agentPaths: AgentPaths = {
    outputs: join(dataDir, 'agent', 'outputs'),
    memory: join(dataDir, 'agent', 'memory'),
    // The last check results of each project, so a later reply starting from the same state has a baseline.
    verification: join(dataDir, 'agent', 'verification')
  }
  // Automatic backups of the conversation files, restored from when a file is
  // found damaged or missing on the next launch.
  const sessionBackups = new ConversationBackups(join(dataDir, 'backups', 'conversations'), log)
  backups = sessionBackups
  const conversationsStore = new ConversationStore(
    join(dataDir, 'conversations'),
    attachments,
    log,
    sessionBackups,
    (id) => removeConversationFiles(agentPaths.outputs, id)
  )
  conversations = conversationsStore
  await conversationsStore.load()
  // Closing the splash quits Roar, and cleanup runs at once: nothing may start after it.
  if (quitting) return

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
  // The last wait in startup: from here on everything starts in one go, before a quit can begin.
  if (quitting) return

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

  // The Roar-in-Chrome bridge: listens for the native-messaging host Chrome
  // starts for the Roar extension, so the browser pane and the agent can
  // drive the user's own browser. Setup (staging + registration) happens on
  // demand from Settings → Browser.
  const bridge = new ExtensionBridge({
    dataDir,
    log,
    appVersion: app.getVersion(),
    locate: () => ({
      host: join(app.isPackaged ? process.resourcesPath : app.getAppPath(), app.isPackaged ? join('bridge', 'bin', process.platform === 'win32' ? 'roar-bridge.exe' : 'roar-bridge') : join('resources', 'bridge', 'bin', process.platform === 'win32' ? 'roar-bridge.exe' : 'roar-bridge')),
      extension: join(app.isPackaged ? process.resourcesPath : app.getAppPath(), app.isPackaged ? 'extension' : join('extension'))
    })
  })
  await bridge.start().catch((error) => log.warn('The extension bridge could not listen; Roar in Chrome is unavailable until Roar restarts', error))
  extensionBridge = bridge
  bridge.onStatus((status) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.extensionEvent, status)
  })

  // The integrated browser. It connects on first use, in the profile chosen in Settings → Browser.
  const browserManager = new BrowserManager({
    dataDir: join(dataDir, 'browser'),
    log,
    fetch: fetchImpl,
    settings: () => store.getSettings(),
    getWindow: () => mainWindow,
    emit: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.browserEvent, event)
    },
    extension: bridge
  })
  browser = browserManager

  // Roar's own network environment: the network engine (the installed helper,
  // or the per-account engine the app starts), the TLS authority, flows, rules,
  // breakpoints and packet captures, kept in the user-data folder. Its browser
  // integration is the manager above; the agent reaches it through the same
  // service the window does.
  const helper = bundledHelper(prowlBinariesDir(app), app.getVersion())
  const networkService = await NetworkService.open({
    dataDir,
    log,
    settings: () => store.getSettings(),
    emit: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.networkEvent, event)
    },
    browser: browserManager,
    // The main process's own session — provider requests, the web tools, the
    // updater — accepts exactly the leaves Roar's authority issued while its
    // engine decrypts, like the browser profiles do, so the app's connections
    // survive its own capture without touching the system trust store.
    mainSession: {
      setCertificateTrust: (accepts) => {
        if (!accepts) {
          session.defaultSession.setCertificateVerifyProc(null)
          return
        }
        session.defaultSession.setCertificateVerifyProc((request, callback) => {
          // 0 accepts; -3 keeps Chromium's own result, so a certificate Roar
          // did not issue is judged as it normally would be.
          callback(request.certificate && accepts(request.hostname, request.certificate.data) ? 0 : -3)
        })
      }
    },
    // Roar's own AI providers and service endpoints, which the engine always
    // relays without decryption.
    protectedHosts: () =>
      store
        .getState()
        .providers.map((provider) => {
          try {
            return new URL(provider.baseUrl).hostname.toLowerCase()
          } catch {
            return ''
          }
        })
        .filter((host) => host.length > 0),
    persistSettings: async (patch) => {
      await store.updateSettings(patch)
    },
    hasUi: () => mainWindow !== null && !mainWindow.isDestroyed(),
    // The E2E suite cannot click a dialog; this is never on in a packaged build.
    autoApproveSend: !app.isPackaged && process.env['ROAR_E2E_AUTO_APPROVE_SEND'] === '1',
    // The privileged daemon, when its service is installed; the endpoint and
    // token resolve to the platform's install paths unless overridden.
    engine: {
      clientVersion: app.getVersion(),
      // The helper ships inside the app at the app's version; a packaged build
      // runs transparent interception only with that version installed. A
      // development build stamps the same version but is not held to it.
      expectedHelperVersion: app.isPackaged ? app.getVersion() : undefined,
      helper,
      // An AppImage's files live on a FUSE mount root cannot read.
      stageHelper: process.platform === 'linux' && typeof process.env['APPIMAGE'] === 'string'
    },
    // The same binary, run under this account whenever the helper cannot
    // serve: proxy mode, sends and rules always run in an engine. It cannot
    // outlive the app — its standard input is the app's lifeline.
    account: {
      clientVersion: app.getVersion(),
      engine: new LocalEngine({ binary: helper.binary, stateDir: join(dataDir, 'network', 'engine'), log })
    }
  })
  network = networkService
  // Show the installed helper's version in Setup before capture ever starts.
  void networkService.probeHelper()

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
    },
    {
      service: networkService,
      settings: () => ({ enabled: store.getSettings().network.agent })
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

  const updater = new Updater({
    updater: autoUpdater,
    packaged: app.isPackaged,
    env: process.env,
    log,
    currentVersion: app.getVersion(),
    emit: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.updatesEvent, state)
    }
  })

  registerIpc({
    updater,
    config: store,
    conversations: conversationsStore,
    backups: sessionBackups,
    attachments,
    chat: manager,
    workspace,
    previews,
    codebase: codebaseService,
    browser: browserManager,
    extension: bridge,
    network: networkService,
    agentOutputs: agentPaths.outputs,
    search: {
      status: () => searchController.status(),
      restart: () => searchController.restart(),
      test: () => searchController.test()
    },
    onSettingsChanged: (settings, patch) => {
      if ('searchBackend' in patch || 'searxngUrl' in patch) void searchController.sync()
      void codebaseService.settingsChanged(patch).catch((error) => log.warn('Codebase settings could not be applied', error))
      browserManager.settingsChanged(patch)
      networkService.settingsChanged(settings.network)
    },
    getWindow: () => mainWindow,
    applyTheme: (theme) => applyTheme(theme),
    whenShown: () => mainWindowShown
  })

  buildMenu()
  createWindow(store, splash)
  // Capture resumes after the window exists, so the first events reach the UI.
  void networkService.startIfEnabled()
  void searchController.sync()
  // Look for an update once the window is up, so its state reaches the UI.
  void mainWindowShown.then(() => updater.start())
}

process.on('uncaughtException', (error) => log.error('Uncaught exception in main process', error))
process.on('unhandledRejection', (reason) => log.error('Unhandled rejection in main process', reason))

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // While the splash is up the app window is still hidden; focusing it would show it early.
    if (splash?.isOpen()) {
      splash.focus()
      return
    }
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // Quitting waits (at most a few seconds) for running work to stop and the
  // codebase indexes to close: watchers end, jobs stop, databases close. Any
  // save already queued then finishes its rename instead of being torn down
  // with the process, which is what leaves a zero-filled file behind.
  holdQuitForCleanup(
    app,
    async () => {
      chat?.stopAll()
      agent?.dispose()
      search?.dispose()
      // Capture stops first: it puts the system proxy back and releases held flows.
      await network?.dispose()
      await browser?.dispose()
      await extensionBridge?.dispose()
      await codebase?.dispose()
      // One last backup of everything changed this run; a failure only means an
      // older backup, never a broken quit.
      await conversations?.flushDirty().catch((error) => log.warn('Final session backup failed', error))
      backups?.dispose()
      await drainWrites()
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
