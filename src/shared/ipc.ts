import type {
  AnalysisReport,
  AppSettings,
  Attachment,
  CodebaseSearchResponse,
  CodebaseStatus,
  ChatEvent,
  ChatRequest,
  Conversation,
  ConversationMeta,
  DirListing,
  ExportFormat,
  FileContent,
  InstructionExplanation,
  InstructionReport,
  ModelInfo,
  OnboardingOutcome,
  Persona,
  Project,
  ProjectDigest,
  ProviderConfig,
  ProviderInput,
  RecoveryReason,
  SearchHit,
  WorkspaceRoot,
  WorkspaceSearchHit
} from './schemas'
import type { BrowserCapture, BrowserEvent, BrowserInput, BrowserState, ConsoleEntry, ElementInfo, NetworkDetail, NetworkEntry, SourceLocation } from './browser'
import type { ExtensionBridgeStatus, ExtensionSetupReport } from './extension'
import type {
  BreakpointResume,
  NetworkBodyRequest,
  NetworkBodyResult,
  NetworkBreakpoint,
  NetworkCertificateInfo,
  NetworkCompareResult,
  NetworkDiagnostic,
  NetworkEvent,
  NetworkFlowDetail,
  NetworkFlowPage,
  NetworkFlowQuery,
  NetworkCapturePage,
  NetworkCaptureQuery,
  NetworkLiveCapture,
  NetworkLiveCaptureStart,
  NetworkPacketCapture,
  NetworkPacketSummary,
  NetworkRule,
  NetworkRuleDraft,
  NetworkRuleState,
  NetworkRuleValidation,
  NetworkSendApprovalDecision,
  NetworkSendApprovalRequest,
  NetworkSendRequest,
  NetworkSendResult,
  NetworkSession,
  NetworkStatus
} from './network'

export const IPC = {
  appInfo: 'app:info',
  appOpenExternal: 'app:open-external',
  appOpenLogs: 'app:open-logs',
  appOpenEvidence: 'app:open-evidence',
  appCopyText: 'app:copy-text',
  appSetTheme: 'app:set-theme',
  appLog: 'app:log',
  appWhenShown: 'app:when-shown',
  stateLoad: 'state:load',
  settingsUpdate: 'settings:update',
  onboardingFinish: 'onboarding:finish',
  searchStatus: 'search:status',
  searchRestart: 'search:restart',
  searchTest: 'search:test',
  searchEvent: 'search:event',
  providersSave: 'providers:save',
  providersRemove: 'providers:remove',
  providersFetchModels: 'providers:fetch-models',
  providersTest: 'providers:test',
  personasSave: 'personas:save',
  projectsSave: 'projects:save',
  projectsRemove: 'projects:remove',
  workspacePickRoot: 'workspace:pick-root',
  workspaceGrant: 'workspace:grant',
  workspaceReadDir: 'workspace:read-dir',
  workspaceReadFile: 'workspace:read-file',
  workspaceWriteFile: 'workspace:write-file',
  workspaceSearch: 'workspace:search',
  workspaceReveal: 'workspace:reveal',
  codebaseOpen: 'codebase:open',
  codebaseStatus: 'codebase:status',
  codebaseSync: 'codebase:sync',
  codebaseStop: 'codebase:stop',
  codebaseRebuild: 'codebase:rebuild',
  codebaseRemove: 'codebase:remove',
  codebaseStored: 'codebase:stored',
  codebaseRemoveStored: 'codebase:remove-stored',
  codebaseSearch: 'codebase:search',
  codebaseTestEmbeddings: 'codebase:test-embeddings',
  codebaseEvent: 'codebase:event',
  instructionsList: 'instructions:list',
  instructionsReload: 'instructions:reload',
  instructionsExplain: 'instructions:explain',
  instructionsCreate: 'instructions:create',
  analysisPick: 'analysis:pick',
  analysisPath: 'analysis:path',
  analysisDigest: 'analysis:digest',
  conversationsList: 'conversations:list',
  conversationsGet: 'conversations:get',
  conversationsSave: 'conversations:save',
  conversationsRemove: 'conversations:remove',
  conversationsRemoveAll: 'conversations:remove-all',
  conversationsSearch: 'conversations:search',
  conversationsRecoveryEvents: 'conversations:recovery-events',
  conversationsBackupStatus: 'conversations:backup-status',
  conversationsExport: 'conversations:export',
  conversationsExportAll: 'conversations:export-all',
  conversationsImport: 'conversations:import',
  attachmentsPick: 'attachments:pick',
  attachmentsImportData: 'attachments:import-data',
  attachmentsRead: 'attachments:read',
  chatStart: 'chat:start',
  chatStop: 'chat:stop',
  chatComplete: 'chat:complete',
  chatApprove: 'chat:approve',
  chatChangeDiff: 'chat:change-diff',
  chatUndoChange: 'chat:undo-change',
  chatRevertPart: 'chat:revert-part',
  chatEvent: 'chat:event',
  previewCreate: 'preview:create',
  browserState: 'browser:state',
  browserConnect: 'browser:connect',
  browserNewTab: 'browser:new-tab',
  browserCloseTab: 'browser:close-tab',
  browserActivate: 'browser:activate',
  browserNavigate: 'browser:navigate',
  browserHistoryStep: 'browser:history-step',
  browserReload: 'browser:reload',
  browserStop: 'browser:stop',
  browserSetBounds: 'browser:set-bounds',
  browserCapture: 'browser:capture',
  browserReadCapture: 'browser:read-capture',
  browserConsole: 'browser:console',
  browserClearConsole: 'browser:clear-console',
  browserNetwork: 'browser:network',
  browserNetworkDetail: 'browser:network-detail',
  browserResponseBody: 'browser:response-body',
  browserClearNetwork: 'browser:clear-network',
  browserPick: 'browser:pick',
  browserHighlight: 'browser:highlight',
  browserInspect: 'browser:inspect',
  browserSource: 'browser:source',
  browserCss: 'browser:css',
  browserInput: 'browser:input',
  browserExternalTabs: 'browser:external-tabs',
  browserAdopt: 'browser:adopt',
  browserSuggestions: 'browser:suggestions',
  browserClearData: 'browser:clear-data',
  browserDevTools: 'browser:devtools',
  browserEvent: 'browser:event',
  networkStatus: 'network:status',
  networkStart: 'network:start',
  networkStop: 'network:stop',
  networkDiagnostics: 'network:diagnostics',
  networkFlows: 'network:flows',
  networkFlow: 'network:flow',
  networkBody: 'network:body',
  networkCompare: 'network:compare',
  networkSend: 'network:send',
  networkSendApprovals: 'network:send-approvals',
  networkSendApproval: 'network:send-approval',
  networkClearFlows: 'network:clear-flows',
  networkExportHar: 'network:export-har',
  networkSessions: 'network:sessions',
  networkStartSession: 'network:start-session',
  networkDeleteSession: 'network:delete-session',
  networkRules: 'network:rules',
  networkRuleValidate: 'network:rule-validate',
  networkRuleCreate: 'network:rule-create',
  networkRuleUpdate: 'network:rule-update',
  networkRuleEnable: 'network:rule-enable',
  networkRuleRemove: 'network:rule-remove',
  networkRuleRestore: 'network:rule-restore',
  networkBreakpoints: 'network:breakpoints',
  networkResumeBreakpoint: 'network:resume-breakpoint',
  networkClearBreakpoints: 'network:clear-breakpoints',
  networkCertificate: 'network:certificate',
  networkSaveCertificate: 'network:save-certificate',
  networkInstallCertificate: 'network:install-certificate',
  networkUninstallCertificate: 'network:uninstall-certificate',
  networkSystemTrust: 'network:system-trust',
  networkSetupHelper: 'network:setup-helper',
  networkResetCertificate: 'network:reset-certificate',
  networkPackets: 'network:packets',
  networkPacket: 'network:packet',
  networkImportPackets: 'network:import-packets',
  networkRemovePackets: 'network:remove-packets',
  networkClearPackets: 'network:clear-packets',
  networkExportPackets: 'network:export-packets',
  networkLiveCaptures: 'network:live-captures',
  networkStartLiveCapture: 'network:start-live-capture',
  networkStopLiveCapture: 'network:stop-live-capture',
  networkCapturePackets: 'network:capture-packets',
  networkRemoveLiveCapture: 'network:remove-live-capture',
  networkExportLiveCapture: 'network:export-live-capture',
  networkEvent: 'network:event',
  extensionStatus: 'extension:status',
  extensionSetup: 'extension:setup',
  extensionEvent: 'extension:event',
  updatesStatus: 'updates:status',
  updatesCheck: 'updates:check',
  updatesInstall: 'updates:install',
  updatesEvent: 'updates:event',
  menuCommand: 'menu:command'
} as const

export interface AppInfo {
  version: string
  platform: string
  userDataPath: string
  electron: string
  secureStorage: boolean
}

export interface AppState {
  settings: AppSettings
  providers: ProviderConfig[]
  personas: Persona[]
  projects: Project[]
  /** This is a first install whose onboarding has been neither completed nor skipped. */
  onboardingPending: boolean
}

export interface TestResult {
  ok: boolean
  message: string
  latencyMs: number
  /** The provider with its refreshed model list, when the test discovered models. */
  provider?: ProviderConfig
}

/** Lifecycle of the SearXNG service that Roar supervises itself. */
export type SearchServiceState = 'stopped' | 'starting' | 'running' | 'failed'

export interface SearchServiceStatus {
  state: SearchServiceState
  /** Loopback base URL while running. */
  url: string | null
  pid: number | null
  startedAt: number | null
  /** How many times the service has been restarted automatically or on request. */
  restarts: number
  error: string | null
}

export interface SearchTestResult {
  ok: boolean
  message: string
  latencyMs: number
  results: number
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** One session restored from an automatic backup at startup. */
export interface RecoveredSession {
  id: string
  title: string
  /** When the backup that was restored was taken. */
  backupAt: number
  reason: RecoveryReason
  /** Where the damaged original file was kept. */
  damagedFile?: string
}

/** One session whose file was damaged and could not be restored from a backup. */
export interface DamagedSession {
  id: string
  reason: RecoveryReason
  /** Where the damaged original file was kept; never deleted. */
  damagedFile?: string
}

/** What startup recovery found, returned once when the UI asks for it. */
export type SessionEvent =
  | { type: 'recovered'; items: RecoveredSession[] }
  | { type: 'damaged'; items: DamagedSession[] }

/** What the automatic session backups hold on disk. */
export interface BackupStatus {
  /** Sessions with at least one backup. */
  sessions: number
  files: number
  bytes: number
  lastBackupAt: number | null
}

/**
 * Where application updates stand. `current`: the latest release is
 * installed. `ready`: an update is downloaded and installs on quit or at once.
 * `disabled` carries the reason in `error`.
 */
export interface AppUpdateState {
  state: 'idle' | 'disabled' | 'checking' | 'current' | 'downloading' | 'ready' | 'error'
  currentVersion: string
  /** The version being downloaded or ready to install. */
  version: string | null
  /** Download progress, 0–100. */
  progress: number | null
  error: string | null
}

/** The surface exposed to the renderer as `window.roar`. */
export interface RoarApi {
  updates: {
    status(): Promise<AppUpdateState>
    check(): Promise<AppUpdateState>
    /** Quits and installs a downloaded update. */
    install(): Promise<void>
    onEvent(listener: (state: AppUpdateState) => void): () => void
  }
  app: {
    info(): Promise<AppInfo>
    openExternal(url: string): Promise<void>
    openLogs(): Promise<void>
    /** Opens a verification log or screenshot the agent saved (only files in its own output folder). */
    openEvidence(path: string): Promise<void>
    copyText(text: string): Promise<void>
    setTheme(theme: 'light' | 'dark', source: AppSettings['theme']): Promise<void>
    log(level: LogLevel, message: string): void
    /**
     * Resolves once the app window is on screen. At launch the window is painted while hidden
     * behind the startup splash; this is when it actually appears.
     */
    whenShown(): Promise<void>
  }
  state: {
    load(): Promise<AppState>
  }
  settings: {
    update(patch: Partial<AppSettings>): Promise<AppSettings>
  }
  onboarding: {
    /** Records how first-launch onboarding ended; it is not shown again on this install. */
    finish(outcome: OnboardingOutcome): Promise<void>
  }
  search: {
    /** The current state of the built-in search service. */
    status(): Promise<SearchServiceStatus>
    /** Stops and starts the built-in service, resetting its restart backoff. */
    restart(): Promise<SearchServiceStatus>
    /** Runs a real query and reports whether results came back. */
    test(): Promise<SearchTestResult>
    /** Subscribes to service state changes. */
    onStatus(listener: (status: SearchServiceStatus) => void): () => void
  }
  providers: {
    save(input: ProviderInput): Promise<ProviderConfig>
    remove(id: string): Promise<void>
    fetchModels(id: string): Promise<ProviderConfig>
    test(id: string): Promise<TestResult>
  }
  personas: {
    save(personas: Persona[]): Promise<Persona[]>
  }
  projects: {
    save(project: Project): Promise<Project>
    remove(id: string): Promise<void>
  }
  workspace: {
    /** Opens a folder picker and grants access to the chosen folder. */
    pickRoot(): Promise<WorkspaceRoot | null>
    /** Re-grants access to a known folder (a project's saved root). Null if gone. */
    grant(path: string): Promise<WorkspaceRoot | null>
    readDir(rootId: string, dir: string): Promise<DirListing>
    readFile(rootId: string, path: string): Promise<FileContent>
    /**
     * Writes text to a file inside the root. The UI confirms before calling
     * this. With `expectedHash` (the `hash` of the version being edited, or
     * null for a file expected not to exist), a file that changed on disk is
     * not overwritten: the call fails with a message starting "Conflict: ".
     */
    writeFile(rootId: string, path: string, content: string, expectedHash?: string | null): Promise<FileContent>
    search(rootId: string, query: string): Promise<WorkspaceSearchHit[]>
    reveal(rootId: string, path: string): Promise<void>
  }
  codebase: {
    /** Starts watching and (when indexing is on) indexing a granted folder. */
    open(rootId: string): Promise<CodebaseStatus>
    status(rootId: string): Promise<CodebaseStatus>
    /** Brings the index up to date now; also resumes a stopped index. */
    sync(rootId: string): Promise<CodebaseStatus>
    /** Stops indexing; what is indexed stays searchable. */
    stop(rootId: string): Promise<CodebaseStatus>
    /** Deletes the index's content and indexes the folder again. */
    rebuild(rootId: string): Promise<CodebaseStatus>
    /** Deletes the folder's index from disk. */
    remove(rootId: string): Promise<void>
    /** Indexes kept on disk, including folders that are not open. */
    stored(): Promise<StoredIndex[]>
    /** Deletes a stored index by its folder (one listed by `stored`). */
    removeStored(root: string): Promise<void>
    search(rootId: string, query: string, options?: { limit?: number; glob?: string }): Promise<CodebaseSearchResponse>
    /** Embeds a test query with the configured embeddings. */
    testEmbeddings(): Promise<TestResult>
    /** Index status changes, for every workspace. */
    onStatus(listener: (status: CodebaseStatus) => void): () => void
  }
  instructions: {
    /** The workspace's instruction files, checked against disk now. */
    list(rootId: string): Promise<InstructionReport>
    /** Searches the workspace for instruction files again and re-reads every one. */
    reload(rootId: string): Promise<InstructionReport>
    /** Which instruction files apply to a workspace-relative path, and why. */
    explain(rootId: string, path: string): Promise<InstructionExplanation>
    /** Creates an instruction file; fails if it exists. Returns its workspace-relative path. */
    create(rootId: string, request: InstructionCreateRequest): Promise<string>
  }
  analysis: {
    /** Opens a picker (file or folder) and returns a static analysis report. */
    pick(): Promise<AnalysisReport | null>
    /** Statically analyzes one file inside a workspace root. */
    analyzePath(rootId: string, path: string): Promise<AnalysisReport>
    /** Builds an architecture digest of a whole workspace root. */
    digest(rootId: string): Promise<ProjectDigest>
  }
  conversations: {
    list(): Promise<ConversationMeta[]>
    get(id: string): Promise<Conversation | null>
    save(conversation: Conversation): Promise<ConversationMeta>
    remove(id: string): Promise<void>
    removeAll(): Promise<void>
    search(query: string): Promise<SearchHit[]>
    /** Startup recovery reports, returned once: sessions restored from a backup, and damaged ones that could not be. */
    recoveryEvents(): Promise<SessionEvent[]>
    /** What the automatic session backups hold on disk. */
    backupStatus(): Promise<BackupStatus>
    exportToFile(id: string, format: ExportFormat): Promise<boolean>
    exportAll(): Promise<boolean>
    importFromFile(): Promise<number>
  }
  attachments: {
    pick(): Promise<Attachment[]>
    importData(name: string, mimeType: string, data: ArrayBuffer): Promise<Attachment>
    read(id: string): Promise<string>
  }
  chat: {
    start(request: ChatRequest): Promise<void>
    stop(requestId: string): Promise<void>
    complete(request: ChatRequest): Promise<string>
    /** Answers a destructive command's approval request. */
    approve(requestId: string, approvalId: string, approved: boolean): Promise<boolean>
    /** The content before and after one of a reply's recorded file changes. */
    changeDiff(reviewId: string, path: string): Promise<ChangeDiff>
    /** Returns one of a reply's recorded files to its content before the reply. */
    undoChange(reviewId: string, path: string): Promise<UndoAction>
    /**
     * Writes `next` (the file with some of the reply's hunks taken back) only if
     * the file still holds `expected`; a write over a newer version is refused
     * with a message that starts with "Conflict: ".
     */
    revertPart(reviewId: string, path: string, expected: string, next: string): Promise<void>
    onEvent(listener: (event: ChatEvent) => void): () => void
  }
  preview: {
    create(html: string): Promise<string>
  }
  browser: {
    state(): Promise<BrowserState>
    /** Connects in the configured profile (or retries a failed connection). */
    connect(): Promise<BrowserState>
    newTab(url?: string): Promise<string>
    closeTab(tabId: string): Promise<void>
    activate(tabId: string): Promise<void>
    /** Opens what the user typed: an address, a bare host, or words to search for. */
    navigate(tabId: string | null, input: string): Promise<void>
    historyStep(tabId: string | null, step: -1 | 1): Promise<void>
    reload(tabId: string | null, ignoreCache?: boolean): Promise<void>
    stop(tabId: string | null): Promise<void>
    /** Where the page area is (window CSS pixels) and whether it can be seen. */
    setBounds(bounds: { x: number; y: number; width: number; height: number } | null, visible: boolean): Promise<void>
    capture(tabId: string | null, fullPage: boolean): Promise<BrowserCapture>
    /** A screenshot as a data URL (Roar's captures and the agent's screenshots only). */
    readCapture(path: string): Promise<string>
    console(tabId: string | null): Promise<ConsoleEntry[]>
    clearConsole(tabId: string | null): Promise<void>
    network(tabId: string | null): Promise<NetworkEntry[]>
    networkDetail(tabId: string | null, requestId: string): Promise<NetworkDetail | null>
    responseBody(tabId: string | null, requestId: string): Promise<{ text: string; base64: boolean; truncated: boolean; size: number } | null>
    clearNetwork(tabId: string | null): Promise<void>
    pick(on: boolean): Promise<void>
    highlight(selector: string | null): Promise<void>
    /** An element by selector, with the CSS rules that apply to it. */
    inspect(selector: string): Promise<{ element: ElementInfo; rules: Array<{ selector: string; source: string; declarations: string[] }> }>
    /** Where an element is defined in a workspace's source. */
    source(element: ElementInfo, rootId: string): Promise<SourceLocation[]>
    /** Adds CSS to the active page for an experiment, or with null removes every experiment. Returns the experiments active. */
    css(css: string | null): Promise<number>
    input(event: BrowserInput): Promise<void>
    /** The user's own tabs in an attached browser, which Roar does not see until one is brought in. */
    externalTabs(): Promise<Array<{ targetId: string; title: string; url: string }>>
    adopt(targetId: string): Promise<string>
    suggestions(query: string): Promise<Array<{ url: string; title: string; visitedAt: number }>>
    /** Clears cookies, storage, cache and history of Roar's browser profile. */
    clearData(): Promise<void>
    devTools(tabId: string | null): Promise<void>
    onEvent(listener: (event: BrowserEvent) => void): () => void
  }
  /** Roar in Chrome: the extension bridge's state and one-time setup. */
  extension: {
    /** The bridge's current state: listener, extension connection, staged install, granted sites, tabs. */
    status(): Promise<ExtensionBridgeStatus>
    /** Stages the host and extension, registers them with the installed browsers, and returns what was written. */
    setup(): Promise<ExtensionSetupReport>
    onEvent(listener: (status: ExtensionBridgeStatus) => void): () => void
  }
  /**
   * Roar's own network environment: the network engine, decrypted flows, the
   * ordered rules, breakpoints, live and imported packet captures. Everything is
   * local and masked before it reaches this side of the bridge.
   */
  network: {
    status(): Promise<NetworkStatus>
    start(): Promise<NetworkStatus>
    stop(): Promise<NetworkStatus>
    /** Trust, pinning, proxy and capture problems, newest first. */
    diagnostics(): Promise<NetworkDiagnostic[]>
    flows(query: NetworkFlowQuery): Promise<NetworkFlowPage>
    flow(id: string): Promise<NetworkFlowDetail>
    body(request: NetworkBodyRequest): Promise<NetworkBodyResult>
    compare(a: string, b: string): Promise<NetworkCompareResult>
    /** Sends a request through the proxy's upstream machinery, applying the request rules. */
    send(request: NetworkSendRequest): Promise<NetworkSendResult>
    /** The sends waiting for the person's decision, for a window that loaded after they were asked. */
    sendApprovals(): Promise<NetworkSendApprovalRequest[]>
    resolveSendApproval(id: string, decision: NetworkSendApprovalDecision): Promise<{ accepted: boolean; message?: string }>
    /** Deletes the session's flows, or every flow when no session is named. */
    clearFlows(sessionId?: string): Promise<{ removed: number }>
    /** Asks where to save, then writes a HAR of the session (or of every flow). Null when cancelled. */
    exportHar(sessionId?: string): Promise<{ path: string; flows: number } | null>
    sessions(): Promise<NetworkSession[]>
    startSession(name?: string): Promise<NetworkSession>
    deleteSession(id: string): Promise<{ removed: number }>
    rules(): Promise<NetworkRuleState>
    validateRule(draft: NetworkRuleDraft): Promise<NetworkRuleValidation>
    createRule(draft: NetworkRuleDraft, note?: string): Promise<NetworkRule>
    updateRule(id: string, draft: NetworkRuleDraft, note?: string): Promise<NetworkRule>
    setRuleEnabled(id: string, enabled: boolean): Promise<NetworkRule>
    removeRule(id: string, note?: string): Promise<boolean>
    restoreRules(version: number): Promise<NetworkRuleState>
    breakpoints(): Promise<NetworkBreakpoint[]>
    resumeBreakpoint(id: string, decision: BreakpointResume): Promise<NetworkBreakpoint>
    clearBreakpoints(): Promise<void>
    certificate(): Promise<NetworkCertificateInfo>
    /** Asks where to save the authority certificate, for a store Roar cannot change itself (Firefox). Null when cancelled. */
    saveCertificate(): Promise<string | null>
    installCertificateTrust(): Promise<NetworkCertificateInfo>
    uninstallCertificateTrust(): Promise<NetworkCertificateInfo>
    /** Makes every account on this machine trust the authority, or removes that, through the administrator prompt. */
    setSystemTrust(trusted: boolean): Promise<NetworkCertificateInfo>
    /** Installs or updates the network helper through the administrator prompt, then connects to it. */
    setupHelper(): Promise<NetworkStatus>
    resetCertificateAuthority(): Promise<NetworkCertificateInfo>
    packets(): Promise<NetworkPacketSummary[]>
    packet(id: string): Promise<NetworkPacketCapture>
    /** Imports a pcap or pcapng file; opens a picker when no path is given. Null when cancelled. */
    importPackets(path?: string): Promise<NetworkPacketCapture | null>
    removePackets(id: string): Promise<boolean>
    clearPackets(): Promise<void>
    /** Asks where to save, then writes the capture as JSON. Null when cancelled. */
    exportPackets(id: string): Promise<{ path: string; packets: number } | null>
    /** The daemon's live pcapng captures, newest first. */
    liveCaptures(): Promise<NetworkLiveCapture[]>
    /** Starts a live capture of the tunnel; needs the daemon intercepting. */
    startLiveCapture(options?: NetworkLiveCaptureStart): Promise<NetworkLiveCapture[]>
    stopLiveCapture(): Promise<NetworkLiveCapture[]>
    /** One filtered window of a live capture's decoded packets. */
    capturePackets(id: string, query: NetworkCaptureQuery): Promise<NetworkCapturePage>
    removeLiveCapture(id: string): Promise<boolean>
    /** Asks where to save, then writes the daemon's pcapng. Null when cancelled. */
    exportLiveCapture(id: string): Promise<{ path: string; bytes: number } | null>
    onEvent(listener: (event: NetworkEvent) => void): () => void
  }
  /** Commands from the native application menu ("new-chat", "settings"). */
  onMenuCommand(listener: (command: string) => void): () => void
}

export type { ModelInfo }

/** One side of a file change under review. */
export interface ChangeDiff {
  path: string
  /** The content before the reply changed it; null when the file did not exist. */
  before: string | null
  /** The content now; null when the file no longer exists. */
  after: string | null
  /** A side was larger than the review limit, so it was not loaded. */
  tooLarge: boolean
  /** The file existed before the reply but its saved copy cannot be read, so `before` is unknown, not empty. */
  beforeMissing: boolean
}

export type UndoAction = 'restored' | 'removed'

/** An index kept on disk. */
export interface StoredIndex {
  root: string
  /** The folder still exists. */
  exists: boolean
  /** It is open (being kept up to date) in this session. */
  open: boolean
}

/** A new instruction file: an AGENTS.md for a folder, or a rule in a folder's .roar/rules. */
export type InstructionCreateRequest =
  | { kind: 'agents'; dir: string }
  | { kind: 'rule'; dir: string; name: string; activation: 'always' | 'glob' | 'requested' | 'manual'; globs?: string; description?: string }
