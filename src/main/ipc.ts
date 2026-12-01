import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { BrowserWindow, app, clipboard, dialog, ipcMain, nativeTheme, safeStorage, shell } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import { IPC, type AppInfo, type SearchServiceStatus, type SearchTestResult } from '@shared/ipc'
import {
  chatRequestSchema,
  conversationSchema,
  exportFormatSchema,
  idSchema,
  onboardingOutcomeSchema,
  personaListSchema,
  projectSchema,
  providerInputSchema,
  settingsPatchSchema,
  type AppSettings,
  type Attachment,
  type ChatEvent
} from '@shared/schemas'
import { leavesBase } from './agent/verify/paths'
import { AnalysisError, analyzeBinary, digestProject } from './analysis'
import type { ChatManager } from './chat'
import { newInstructionFile, type InstructionSet } from './codebase/instructions'
import type { CodebaseService } from './codebase/service'
import {
  conversationsFromImport,
  safeFileName,
  toBundleExport,
  toJsonExport,
  toMarkdown
} from './export'
import { log } from './logger'
import type { Updater } from './updater'
import type { PreviewRegistry } from './preview'
import { SearchServiceError } from './search/service'
import { AttachmentError, type AttachmentStore } from './store/attachments'
import type { ConversationBackups } from './store/conversation-backups'
import type { ConfigStore } from './store/config'
import type { ConversationStore } from './store/conversations'
import { WorkspaceError, type WorkspaceManager } from './workspace'
import { browserInputSchema } from '@shared/browser'
import type { BrowserManager } from './browser/manager'
import type { ExtensionBridge } from './browser/extension-bridge'
import { maskBody, maskHeaders, maskUrl, userUrl } from './browser/policy'
import { findSource } from './browser/source'
import { TabError } from './browser/tab'
import {
  breakpointResumeSchema,
  networkBodyRequestSchema,
  networkCaptureQuerySchema,
  networkFlowQuerySchema,
  networkRuleDraftSchema,
  networkSendApprovalDecisionSchema,
  networkSendRequestSchema
} from '@shared/network'
import { NetworkServiceError, type NetworkService } from './network/service'

/** A verification log or screenshot that cannot be opened (gone, or not one the agent saved). */
class EvidenceError extends Error {}

/** A codebase or instructions request that cannot be served, with a message for the user. */
class CodebaseRequestError extends Error {}

/** Errors whose message is meant for the user and should not be logged as a fault. */
function isExpected(error: unknown): boolean {
  return (
    error instanceof EvidenceError ||
    error instanceof CodebaseRequestError ||
    error instanceof AttachmentError ||
    error instanceof WorkspaceError ||
    error instanceof AnalysisError ||
    error instanceof SearchServiceError ||
    error instanceof TabError ||
    error instanceof NetworkServiceError
  )
}

/** The built-in search service, as the settings screen sees it. */
export interface SearchDependency {
  status(): SearchServiceStatus
  restart(): Promise<SearchServiceStatus>
  test(): Promise<SearchTestResult>
}

export interface IpcDependencies {
  config: ConfigStore
  conversations: ConversationStore
  /** The automatic session backups, for the settings screen's status line. */
  backups?: ConversationBackups
  attachments: AttachmentStore
  chat: ChatManager
  workspace: WorkspaceManager
  previews: PreviewRegistry
  search: SearchDependency
  codebase: CodebaseService
  /** The integrated browser. */
  browser?: BrowserManager
  /** Roar in Chrome: the extension bridge (its state and one-time setup). */
  extension?: ExtensionBridge
  /** Roar's local network environment: proxy, flows, rules, breakpoints and packet captures. */
  network?: NetworkService
  /** Application updates; absent in tests that do not exercise them. */
  updater?: Updater
  /** The agent's output folder: verification logs and screenshots can be opened from there. */
  agentOutputs?: string
  /** Called after settings are saved so dependent services can react. */
  onSettingsChanged?: (settings: AppSettings, patch: Partial<AppSettings>) => void
  getWindow: () => BrowserWindow | null
  applyTheme: (theme: 'light' | 'dark', source: 'system' | 'light' | 'dark') => void
  /** Resolves once the app window is on screen (it stays hidden while the startup splash is up). */
  whenShown: () => Promise<void>
}

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

export function openExternalSafely(target: string): void {
  try {
    const url = new URL(target)
    if (EXTERNAL_PROTOCOLS.has(url.protocol)) void shell.openExternal(url.toString())
    else log.warn(`Blocked opening a link with protocol ${url.protocol}`)
  } catch {
    log.warn('Blocked opening a malformed link')
  }
}

export function registerIpc(deps: IpcDependencies): void {
  const { config, conversations, attachments, chat, workspace, previews, codebase } = deps

  /** Only the app's own top-level page may talk to the main process. */
  const assertTrusted = (event: IpcMainInvokeEvent): void => {
    const window = deps.getWindow()
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('Untrusted IPC sender')
    }
  }

  /** Registers a handler whose arguments are validated before it runs. */
  function handle<Schema extends z.ZodTuple>(
    channel: string,
    schema: Schema,
    handler: (args: z.infer<Schema>, event: IpcMainInvokeEvent) => unknown
  ): void {
    ipcMain.handle(channel, async (event, ...raw: unknown[]) => {
      assertTrusted(event)
      const parsed = schema.safeParse(raw)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        log.warn(`Rejected invalid arguments on ${channel}`, parsed.error.message)
        throw new Error(issue ? issue.message : 'Invalid request')
      }
      try {
        return await handler(parsed.data, event)
      } catch (error) {
        if (!isExpected(error)) log.error(`IPC ${channel} failed`, error)
        throw error instanceof Error ? new Error(error.message) : new Error(String(error))
      }
    })
  }

  const none = z.tuple([])
  const oneId = z.tuple([idSchema])

  const updater = deps.updater
  if (updater) {
    handle(IPC.updatesStatus, none, () => updater.state())
    handle(IPC.updatesCheck, none, () => updater.check())
    handle(IPC.updatesInstall, none, () => updater.install())
  }

  handle(IPC.appInfo, none, (): AppInfo => ({
    version: app.getVersion(),
    platform: process.platform,
    userDataPath: app.getPath('userData'),
    electron: process.versions.electron ?? '',
    secureStorage: safeStorage.isEncryptionAvailable()
  }))
  handle(IPC.appOpenExternal, z.tuple([z.string().max(4096)]), ([url]) => openExternalSafely(url))
  handle(IPC.appOpenLogs, none, async () => {
    if (log.directory) await shell.openPath(log.directory)
  })
  handle(IPC.appOpenEvidence, z.tuple([z.string().min(1).max(4096)]), async ([path]) => {
    // Only files the agent saved itself: the real path (links resolved) must be inside its output folder.
    if (!deps.agentOutputs || !isAbsolute(path)) throw new EvidenceError('This file cannot be opened from here.')
    const [base, target] = await Promise.all([realpath(deps.agentOutputs).catch(() => null), realpath(path).catch(() => null)])
    if (!base || !target) throw new EvidenceError('The file no longer exists.')
    const rel = relative(base, target)
    if (rel === '' || leavesBase(rel) || !(await stat(target)).isFile()) throw new EvidenceError('This file cannot be opened from here.')
    const failure = await shell.openPath(target)
    if (failure) throw new EvidenceError(failure)
  })
  handle(IPC.appCopyText, z.tuple([z.string().max(10_000_000)]), ([text]) => clipboard.writeText(text))
  handle(IPC.appSetTheme, z.tuple([z.enum(['light', 'dark']), z.enum(['system', 'light', 'dark'])]), ([theme, source]) => {
    nativeTheme.themeSource = source
    deps.applyTheme(theme, source)
  })
  handle(IPC.appWhenShown, none, () => deps.whenShown())
  ipcMain.on(IPC.appLog, (event, level: unknown, message: unknown) => {
    const window = deps.getWindow()
    if (!window || event.sender !== window.webContents) return
    const text = `[renderer] ${String(message).slice(0, 4000)}`
    if (level === 'error') log.error(text)
    else if (level === 'warn') log.warn(text)
    else if (level === 'debug') log.debug(text)
    else log.info(text)
  })

  handle(IPC.stateLoad, none, () => config.getState())
  handle(IPC.settingsUpdate, z.tuple([settingsPatchSchema]), async ([patch]) => {
    const settings = await config.updateSettings(patch)
    deps.onSettingsChanged?.(settings, patch)
    return settings
  })
  handle(IPC.onboardingFinish, z.tuple([onboardingOutcomeSchema]), ([outcome]) => config.finishOnboarding(outcome))
  handle(IPC.searchStatus, none, () => deps.search.status())
  handle(IPC.searchRestart, none, () => deps.search.restart())
  handle(IPC.searchTest, none, () => deps.search.test())

  handle(IPC.providersSave, z.tuple([providerInputSchema]), ([input]) => config.saveProvider(input))
  handle(IPC.providersRemove, oneId, ([id]) => config.removeProvider(id))
  handle(IPC.providersFetchModels, oneId, async ([id]) => config.setDiscoveredModels(id, await chat.listModels(id)))
  handle(IPC.providersTest, oneId, async ([id]) => {
    const { result, provider } = await chat.test(id)
    return provider ? { ...result, provider } : result
  })

  handle(IPC.personasSave, z.tuple([personaListSchema]), ([personas]) => config.savePersonas(personas))

  handle(IPC.projectsSave, z.tuple([projectSchema]), async ([project]) => {
    const saved = await config.saveProject(project)
    if (saved.rootPath) await workspace.grant(saved.rootPath)
    return saved
  })
  handle(IPC.projectsRemove, oneId, async ([id]) => {
    await config.removeProject(id)
    await conversations.detachProject(id)
  })

  const relPath = z.string().max(4096)
  const rootAnd = <T extends z.ZodTypeAny>(extra: T): z.ZodTuple<[typeof idSchema, T]> => z.tuple([idSchema, extra])

  handle(IPC.workspacePickRoot, none, async () => {
    // Headless test seam: never set in normal use, lets e2e skip the OS dialog.
    const forced = process.env['ROAR_E2E_PICK_DIR']
    if (forced) return workspace.grant(forced)
    const window = deps.getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] })
    const picked = result.filePaths[0]
    if (result.canceled || !picked) return null
    return workspace.grant(picked)
  })
  handle(IPC.workspaceGrant, z.tuple([z.string().max(4096)]), ([path]) => workspace.grant(path))
  handle(IPC.workspaceReadDir, rootAnd(relPath), ([rootId, dir]) => workspace.readDir(rootId, dir))
  handle(IPC.workspaceReadFile, rootAnd(relPath), ([rootId, path]) => workspace.readFile(rootId, path))
  const contentHash = z.string().regex(/^[0-9a-f]{64}$/)
  handle(IPC.workspaceWriteFile, z.tuple([idSchema, relPath, z.string().max(8_000_000), contentHash.nullable().optional()]), ([rootId, path, content, expected]) =>
    workspace.writeFile(rootId, path, content, expected)
  )
  handle(IPC.workspaceSearch, rootAnd(z.string().max(500)), ([rootId, query]) => workspace.search(rootId, query))
  handle(IPC.workspaceReveal, rootAnd(relPath), async ([rootId, path]) => {
    if (path === '') await shell.openPath(workspace.root(rootId).path)
    else shell.showItemInFolder(await workspace.absolutePath(rootId, path))
  })

  // Codebase index and project instructions. Folders are named by the id of a
  // granted workspace root, so only folders the user opened can be indexed.
  const rootPath = (rootId: string): string => workspace.root(rootId).path
  handle(IPC.codebaseOpen, oneId, ([rootId]) => codebase.open(rootPath(rootId)))
  handle(IPC.codebaseStatus, oneId, ([rootId]) => codebase.status(rootPath(rootId)))
  handle(IPC.codebaseSync, oneId, ([rootId]) => codebase.sync(rootPath(rootId)))
  handle(IPC.codebaseStop, oneId, ([rootId]) => codebase.stop(rootPath(rootId)))
  handle(IPC.codebaseRebuild, oneId, ([rootId]) => codebase.rebuild(rootPath(rootId)))
  handle(IPC.codebaseRemove, oneId, ([rootId]) => codebase.remove(rootPath(rootId)))
  handle(IPC.codebaseStored, none, () => codebase.stored())
  handle(IPC.codebaseRemoveStored, z.tuple([z.string().min(1).max(4096)]), async ([root]) => {
    // Only an index the app itself lists can be removed this way.
    const stored = await codebase.stored()
    if (!stored.some((entry) => entry.root === root)) throw new CodebaseRequestError('That index no longer exists.')
    await codebase.remove(root)
  })
  handle(
    IPC.codebaseSearch,
    z.tuple([idSchema, z.string().trim().min(1).max(1000), z.object({ limit: z.number().int().min(1).max(100).optional(), glob: z.string().min(1).max(500).optional() })]),
    async ([rootId, query, options]) => {
      const found = await codebase.indexFor(rootPath(rootId))
      if (!found.index) throw new CodebaseRequestError(`Search is not available: ${found.reason}.`)
      return found.index.search(query, { limit: options.limit ?? 20, ...(options.glob ? { glob: options.glob } : {}) })
    }
  )
  handle(IPC.codebaseTestEmbeddings, none, () => codebase.testEmbeddings())
  const instructionsOf = async (rootId: string): Promise<InstructionSet> => {
    const set = await codebase.instructionsFor(rootPath(rootId))
    if (!set) throw new CodebaseRequestError('Instructions are read from project folders, not from the home folder or a drive root.')
    return set
  }
  handle(IPC.instructionsList, oneId, async ([rootId]) => {
    const set = await instructionsOf(rootId)
    return set.report(await set.load())
  })
  handle(IPC.instructionsReload, oneId, async ([rootId]) => {
    const set = await instructionsOf(rootId)
    return set.report(await set.load(true))
  })
  handle(IPC.instructionsExplain, rootAnd(z.string().min(1).max(4096)), async ([rootId, path]) => {
    const set = await instructionsOf(rootId)
    return set.explain(await set.load(), path)
  })
  handle(
    IPC.instructionsCreate,
    rootAnd(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('agents'), dir: relPath }),
        z.object({
          kind: z.literal('rule'),
          dir: relPath,
          name: z.string().trim().min(1).max(100),
          activation: z.enum(['always', 'glob', 'requested', 'manual']),
          globs: z.string().max(2000).optional(),
          description: z.string().max(1000).optional()
        })
      ])
    ),
    async ([rootId, request]) => {
      const set = await instructionsOf(rootId)
      let file
      try {
        file = newInstructionFile(request, workspace.root(rootId).name)
      } catch (error) {
        throw new CodebaseRequestError(error instanceof Error ? error.message : String(error))
      }
      await workspace.createFile(rootId, file.path, file.content)
      set.invalidate()
      return file.path
    }
  )

  handle(IPC.analysisPick, none, async () => {
    const forced = process.env['ROAR_E2E_PICK_FILE']
    if (forced) return analyzeBinary(forced)
    const window = deps.getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, { properties: ['openFile'], title: 'Choose a file to analyze' })
    const picked = result.filePaths[0]
    if (result.canceled || !picked) return null
    return analyzeBinary(picked)
  })
  handle(IPC.analysisPath, rootAnd(relPath), async ([rootId, path]) => analyzeBinary(await workspace.absolutePath(rootId, path)))
  handle(IPC.analysisDigest, oneId, ([rootId]) => digestProject(workspace.root(rootId).path))

  handle(IPC.conversationsList, none, () => conversations.list())
  handle(IPC.conversationsGet, oneId, ([id]) => conversations.get(id))
  handle(IPC.conversationsSave, z.tuple([conversationSchema]), ([conversation]) => conversations.save(conversation))
  handle(IPC.conversationsRemove, oneId, ([id]) => conversations.remove(id))
  handle(IPC.conversationsRemoveAll, none, () => conversations.removeAll())
  handle(IPC.conversationsSearch, z.tuple([z.string().max(500)]), ([query]) => conversations.search(query))
  handle(IPC.conversationsRecoveryEvents, none, () => conversations.drainEvents())
  handle(IPC.conversationsBackupStatus, none, () =>
    deps.backups ? deps.backups.status() : { sessions: 0, files: 0, bytes: 0, lastBackupAt: null }
  )

  const saveWithDialog = async (defaultName: string, extension: string, label: string, content: string): Promise<boolean> => {
    const window = deps.getWindow()
    if (!window) return false
    const result = await dialog.showSaveDialog(window, {
      defaultPath: `${defaultName}.${extension}`,
      filters: [{ name: label, extensions: [extension] }]
    })
    if (result.canceled || !result.filePath) return false
    await writeFile(result.filePath, content, 'utf8')
    return true
  }

  handle(IPC.conversationsExport, z.tuple([idSchema, exportFormatSchema]), ([id, format]) => {
    const conversation = conversations.get(id)
    if (!conversation) throw new Error('Conversation not found')
    const name = safeFileName(conversation.title)
    return format === 'markdown'
      ? saveWithDialog(name, 'md', 'Markdown', toMarkdown(conversation))
      : saveWithDialog(name, 'json', 'JSON', toJsonExport(conversation))
  })
  handle(IPC.conversationsExportAll, none, () =>
    saveWithDialog(`roar-export-${new Date().toISOString().slice(0, 10)}`, 'json', 'JSON', toBundleExport(conversations.all()))
  )
  handle(IPC.conversationsImport, none, async () => {
    const window = deps.getWindow()
    if (!window) return 0
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: 'Roar export', extensions: ['json'] }]
    })
    const path = result.filePaths[0]
    if (result.canceled || !path) return 0
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(path, 'utf8'))
    } catch {
      throw new Error('That file is not valid JSON.')
    }
    const candidates = conversationsFromImport(parsed)
    if (candidates.length === 0) throw new Error('No conversations were found in that file.')
    const imported = await conversations.importMany(candidates)
    if (imported === 0) throw new Error('The conversations in that file could not be read.')
    return imported
  })

  handle(IPC.attachmentsPick, none, async () => {
    const window = deps.getWindow()
    if (!window) return []
    const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'] })
    if (result.canceled) return []
    const imported: Attachment[] = []
    for (const path of result.filePaths.slice(0, 16)) imported.push(await attachments.importFile(path))
    return imported
  })
  handle(
    IPC.attachmentsImportData,
    z.tuple([z.string().max(512), z.string().max(128), z.union([z.instanceof(ArrayBuffer), z.instanceof(Uint8Array)])]),
    ([name, mimeType, data]) =>
      attachments.importData(name, mimeType, data instanceof Uint8Array ? data : new Uint8Array(data))
  )
  handle(IPC.attachmentsRead, oneId, ([id]) => attachments.dataUrl(id))

  handle(IPC.chatStart, z.tuple([chatRequestSchema]), ([request], event) => {
    const send = (payload: ChatEvent): void => {
      if (!event.sender.isDestroyed()) event.sender.send(IPC.chatEvent, payload)
    }
    // Deliberately not awaited: progress and failure are both reported as events.
    void chat.run(request, send).catch((error) => {
      log.error(`chat ${request.requestId} could not start`, error)
      send({ requestId: request.requestId, type: 'error', message: error instanceof Error ? error.message : String(error) })
    })
  })
  handle(IPC.chatStop, oneId, ([requestId]) => chat.stop(requestId))
  handle(IPC.chatComplete, z.tuple([chatRequestSchema]), ([request]) => chat.complete(request))
  handle(IPC.chatApprove, z.tuple([idSchema, idSchema, z.boolean()]), ([requestId, approvalId, approved]) => chat.approve(requestId, approvalId, approved))
  handle(IPC.chatChangeDiff, z.tuple([idSchema, z.string().min(1).max(4096)]), ([reviewId, path]) => chat.changeDiff(reviewId, path))
  handle(IPC.chatUndoChange, z.tuple([idSchema, z.string().min(1).max(4096)]), ([reviewId, path]) => chat.undoChange(reviewId, path))
  handle(IPC.chatRevertPart, z.tuple([idSchema, z.string().min(1).max(4096), z.string().max(4_000_000), z.string().max(4_000_000)]), ([reviewId, path, expected, next]) =>
    chat.revertPart(reviewId, path, expected, next)
  )

  handle(IPC.previewCreate, z.tuple([z.string().max(5_000_000)]), ([html]) => previews.create(html))

  registerBrowser(handle, deps)
  registerExtension(handle, deps)
  registerNetwork(handle, deps)
}

/** Roar in Chrome: the extension bridge's status and one-time setup. */
function registerExtension(on: Handle, deps: IpcDependencies): void {
  const extension = deps.extension
  if (!extension) return
  const none = z.tuple([])
  on(IPC.extensionStatus, none, () => extension.status())
  on(IPC.extensionSetup, none, () => extension.setup())
}

/** The browser pane's calls. Every one names a tab Roar opened, or the active tab with null. */
type Handle = <Schema extends z.ZodTuple>(channel: string, schema: Schema, handler: (args: z.infer<Schema>, event: IpcMainInvokeEvent) => unknown) => void

function registerBrowser(on: Handle, deps: IpcDependencies): void {
  const browser = deps.browser
  if (!browser) return
  const tabId = z.string().min(1).max(64).nullable()
  const none = z.tuple([])
  const rect = z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().finite().min(0).max(20_000), height: z.number().finite().min(0).max(20_000) })
  const elementSchema = z.object({
    selector: z.string().max(4000),
    tag: z.string().max(100),
    id: z.string().max(500).optional(),
    classes: z.array(z.string().max(500)).max(50),
    attributes: z.record(z.string().max(200), z.string().max(1000)),
    role: z.string().max(100).optional(),
    name: z.string().max(500).optional(),
    text: z.string().max(1000),
    box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
    styles: z.record(z.string().max(100), z.string().max(1000)),
    components: z.array(z.string().max(200)).max(20),
    source: z.array(z.object({ file: z.string().max(4096), line: z.number().int().optional(), column: z.number().int().optional(), via: z.enum(['react', 'vue', 'svelte', 'workspace']), match: z.string().max(500).optional() })).max(20).optional()
  })

  on(IPC.browserState, none, () => browser.state())
  on(IPC.browserConnect, none, async () => {
    if (browser.state().connection.state === 'failed') await browser.reset()
    await browser.ready().catch(() => undefined)
    return browser.state()
  })
  on(IPC.browserNewTab, z.tuple([z.string().max(8192).nullable()]), async ([url]) => {
    // A new tab the user opens starts at the new tab page from Settings → Browser.
    const home = deps.config.getSettings().browserHome.trim()
    const target = url ? userUrl(url) : home && home !== 'about:blank' ? userUrl(home) : null
    if (target && /^javascript:/i.test(target)) throw new TabError('Scripts cannot be run from an address.')
    return (await browser.newTab(target)).id
  })
  on(IPC.browserCloseTab, z.tuple([z.string().min(1).max(64)]), ([id]) => browser.closeTab(id))
  on(IPC.browserActivate, z.tuple([z.string().min(1).max(64)]), ([id]) => browser.activate(id))
  on(IPC.browserNavigate, z.tuple([tabId, z.string().max(8192)]), async ([id, input]) => {
    const url = userUrl(input)
    // The user's own typing may open any address the browser can; scripts are not run from the address bar.
    if (/^javascript:/i.test(url)) throw new TabError('Scripts cannot be run from the address bar.')
    if (!browser.hasTabs()) await browser.newTab(null)
    void browser.withTab(id, (tab) => tab.navigate(url)).catch((error) => log.debug('Navigation failed', error))
  })
  on(IPC.browserHistoryStep, z.tuple([tabId, z.union([z.literal(-1), z.literal(1)])]), ([id, step]) => void browser.withTab(id, (tab) => (step < 0 ? tab.goBack() : tab.goForward())).catch(() => undefined))
  on(IPC.browserReload, z.tuple([tabId, z.boolean()]), ([id, ignoreCache]) => void browser.withTab(id, (tab) => tab.reload(ignoreCache)).catch(() => undefined))
  on(IPC.browserStop, z.tuple([tabId]), ([id]) => browser.tab(id).stop())
  on(IPC.browserSetBounds, z.tuple([rect.nullable(), z.boolean()]), ([bounds, visible]) => browser.setBounds(bounds, visible))
  on(IPC.browserCapture, z.tuple([tabId, z.boolean()]), ([id, fullPage]) => browser.capture(id, fullPage))
  on(IPC.browserReadCapture, z.tuple([z.string().min(1).max(4096)]), ([path]) => browser.readCapture(path, deps.agentOutputs))
  on(IPC.browserConsole, z.tuple([tabId]), ([id]) => (browser.hasTabs() ? browser.tab(id).consoleSince(0) : []))
  on(IPC.browserClearConsole, z.tuple([tabId]), ([id]) => browser.tab(id).clearConsole())
  on(IPC.browserNetwork, z.tuple([tabId]), ([id]) => (browser.hasTabs() ? browser.tab(id).networkEntries() : []))
  on(IPC.browserNetworkDetail, z.tuple([tabId, z.string().min(1).max(200)]), ([id, requestId]) => {
    const detail = browser.tab(id).networkDetail(requestId)
    // Credentials stay hidden in the pane too: the values never leave the main process.
    return detail
      ? {
          ...detail,
          requestHeaders: maskHeaders(detail.requestHeaders),
          responseHeaders: maskHeaders(detail.responseHeaders),
          ...(detail.requestBody ? { requestBody: maskBody(detail.requestBody) } : {}),
          ...(detail.initiator ? { initiator: maskUrl(detail.initiator) } : {})
        }
      : null
  })
  on(IPC.browserResponseBody, z.tuple([tabId, z.string().min(1).max(200)]), ([id, requestId]) => browser.tab(id).responseBody(requestId))
  on(IPC.browserClearNetwork, z.tuple([tabId]), ([id]) => browser.tab(id).clearNetwork())
  on(IPC.browserPick, z.tuple([z.boolean()]), ([enabled]) => browser.setPicking(enabled))
  on(IPC.browserHighlight, z.tuple([z.string().max(4000).nullable()]), async ([selector]) => {
    if (!browser.hasTabs()) return
    const tab = browser.tab()
    await tab.highlight(selector ? await tab.nodeForSelector(selector) : null)
  })
  on(IPC.browserInspect, z.tuple([z.string().min(1).max(4000)]), ([selector]) =>
    browser.withTab(null, async (tab) => {
      const { resolved, info } = await tab.facts({ selector })
      const { facts: _facts, ...element } = info
      return { element, rules: await tab.matchedRules(resolved.backendNodeId).catch(() => []) }
    })
  )
  on(IPC.browserSource, z.tuple([elementSchema, z.string().min(1).max(128)]), ([element, rootId]) => findSource(element, deps.workspace.root(rootId).path))
  on(IPC.browserCss, z.tuple([z.string().max(100_000).nullable()]), ([css]) =>
    browser.withTab(null, async (tab) => {
      if (css === null) {
        await tab.resetCss()
        return 0
      }
      return tab.applyCss(css)
    })
  )
  on(IPC.browserInput, z.tuple([browserInputSchema]), ([event]) => browser.input(event))
  on(IPC.browserExternalTabs, none, () => browser.externalTabs())
  on(IPC.browserAdopt, z.tuple([z.string().min(1).max(128)]), ([targetId]) => browser.adopt(targetId))
  on(IPC.browserSuggestions, z.tuple([z.string().max(500)]), ([query]) => browser.suggestions(query))
  on(IPC.browserClearData, none, () => browser.clearBrowsingData())
  on(IPC.browserDevTools, z.tuple([tabId]), ([id]) => browser.openDevTools(id))
}

/** The network environment's calls: capture, flows, rules, breakpoints, trust and packets. */
function registerNetwork(on: Handle, deps: IpcDependencies): void {
  const network = deps.network
  if (!network) return
  const none = z.tuple([])
  const id = z.string().min(1).max(64)
  const note = z.string().max(2_000).optional()
  const fileStamp = (): string => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

  /** Asks where to save, or writes into a known folder in a headless test run. */
  const pickSavePath = async (defaultName: string, extension: string, label: string): Promise<string | null> => {
    const forced = process.env['ROAR_E2E_SAVE_DIR']
    if (forced) return join(forced, `${defaultName}.${extension}`)
    const window = deps.getWindow()
    if (!window) return null
    const result = await dialog.showSaveDialog(window, {
      defaultPath: `${defaultName}.${extension}`,
      filters: [{ name: label, extensions: [extension] }]
    })
    return result.canceled || !result.filePath ? null : result.filePath
  }

  on(IPC.networkStatus, none, () => network.status())
  on(IPC.networkStart, none, () => network.start())
  on(IPC.networkStop, none, () => network.stop())
  on(IPC.networkDiagnostics, none, () => network.diagnostics())
  on(IPC.networkFlows, z.tuple([networkFlowQuerySchema]), ([query]) => network.listFlows(query))
  on(IPC.networkFlow, z.tuple([id]), ([flowId]) => network.detail(flowId))
  on(IPC.networkBody, z.tuple([networkBodyRequestSchema]), ([request]) => network.body(request))
  on(IPC.networkCompare, z.tuple([id, id]), ([a, b]) => network.compare(a, b))
  on(IPC.networkSend, z.tuple([networkSendRequestSchema]), ([request]) => network.send(request))
  on(IPC.networkSendApprovals, none, () => network.pendingSendApprovals())
  on(IPC.networkSendApproval, z.tuple([id, networkSendApprovalDecisionSchema]), ([approvalId, decision]) => network.resolveSendApproval(approvalId, decision))
  on(IPC.networkClearFlows, z.tuple([id.optional()]), ([sessionId]) => network.clearFlows(sessionId))
  on(IPC.networkExportHar, z.tuple([id.optional()]), async ([sessionId]) => {
    const path = await pickSavePath(`roar-${fileStamp()}`, 'har', 'HAR file')
    if (!path) return null
    return network.exportHar({ ...(sessionId ? { sessionId } : {}), path })
  })

  on(IPC.networkSessions, none, () => network.sessions())
  on(IPC.networkStartSession, z.tuple([z.string().trim().min(1).max(100).optional()]), ([name]) => network.startSession(name))
  on(IPC.networkDeleteSession, z.tuple([id]), ([sessionId]) => network.deleteSession(sessionId))

  on(IPC.networkRules, none, () => network.ruleState())
  on(IPC.networkRuleValidate, z.tuple([networkRuleDraftSchema]), ([draft]) => network.validateRule(draft))
  on(IPC.networkRuleCreate, z.tuple([networkRuleDraftSchema, note]), ([draft, memo]) => network.createRule(draft, memo))
  on(IPC.networkRuleUpdate, z.tuple([id, networkRuleDraftSchema, note]), ([ruleId, draft, memo]) => network.updateRule(ruleId, draft, memo))
  on(IPC.networkRuleEnable, z.tuple([id, z.boolean()]), ([ruleId, enabled]) => network.setRuleEnabled(ruleId, enabled))
  on(IPC.networkRuleRemove, z.tuple([id, note]), ([ruleId, memo]) => network.removeRule(ruleId, memo))
  on(IPC.networkRuleRestore, z.tuple([z.number().int().min(0)]), ([version]) => network.restoreRules(version))

  on(IPC.networkBreakpoints, none, () => network.breakpoints())
  on(IPC.networkResumeBreakpoint, z.tuple([id, breakpointResumeSchema]), ([breakpointId, decision]) => network.resumeBreakpoint(breakpointId, decision))
  on(IPC.networkClearBreakpoints, none, () => network.clearBreakpoints())

  on(IPC.networkCertificate, none, () => network.certificateInfo())
  on(IPC.networkSaveCertificate, none, async () => {
    const path = await pickSavePath('roar-network-ca', 'pem', 'Certificate')
    if (!path) return null
    await writeFile(path, await network.certificatePem(), { encoding: 'utf8' })
    return path
  })
  on(IPC.networkInstallCertificate, none, () => network.installCertificateTrust())
  on(IPC.networkUninstallCertificate, none, () => network.uninstallCertificateTrust())
  on(IPC.networkSystemTrust, z.tuple([z.boolean()]), ([trusted]) => network.setSystemTrust(trusted))
  on(IPC.networkSetupHelper, none, () => network.setupHelper())
  on(IPC.networkResetCertificate, none, () => network.resetCertificateAuthority())

  on(IPC.networkPackets, none, () => network.packets())
  on(IPC.networkPacket, z.tuple([id]), ([packetId]) => network.packet(packetId))
  on(IPC.networkImportPackets, z.tuple([z.string().min(1).max(4096).optional()]), async ([chosen]) => {
    // A path is only passed by tests; the person always picks through the dialog.
    const path = chosen ?? process.env['ROAR_E2E_PICK_PCAP']
    if (path) return network.importPackets({ path })
    const window = deps.getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      title: 'Choose a packet capture',
      filters: [{ name: 'Packet capture', extensions: ['pcap', 'pcapng', 'cap'] }]
    })
    const picked = result.filePaths[0]
    if (result.canceled || !picked) return null
    return network.importPackets({ path: picked })
  })
  on(IPC.networkRemovePackets, z.tuple([id]), ([packetId]) => network.removePackets(packetId))
  on(IPC.networkClearPackets, none, () => network.clearPackets())
  on(IPC.networkExportPackets, z.tuple([id]), async ([packetId]) => {
    const path = await pickSavePath(`roar-packets-${fileStamp()}`, 'json', 'Packet capture data')
    if (!path) return null
    return network.exportPackets(packetId, path)
  })

  const liveCaptureStart = z
    .object({
      lan: z.boolean().optional(),
      rotateMb: z.number().int().min(0).max(1_048_576).optional(),
      rotateMinutes: z.number().int().min(0).max(10_080).optional()
    })
    .optional()
  on(IPC.networkLiveCaptures, none, () => network.liveCaptures())
  on(IPC.networkStartLiveCapture, z.tuple([liveCaptureStart]), ([options]) => network.startLiveCapture(options))
  on(IPC.networkStopLiveCapture, none, () => network.stopLiveCapture())
  on(IPC.networkCapturePackets, z.tuple([id, networkCaptureQuerySchema]), ([captureId, query]) => network.capturePackets(captureId, query))
  on(IPC.networkRemoveLiveCapture, z.tuple([id]), ([captureId]) => network.removeLiveCapture(captureId))
  on(IPC.networkExportLiveCapture, z.tuple([id]), async ([captureId]) => {
    const path = await pickSavePath(`roar-live-${fileStamp()}`, 'pcapng', 'Packet capture')
    if (!path) return null
    return network.exportLiveCapture(captureId, path)
  })
}
