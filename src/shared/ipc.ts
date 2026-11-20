import type {
  AnalysisReport,
  AppSettings,
  Attachment,
  ChatEvent,
  ChatRequest,
  Conversation,
  ConversationMeta,
  DirListing,
  ExportFormat,
  FileContent,
  ModelInfo,
  Persona,
  Project,
  ProjectDigest,
  ProviderConfig,
  ProviderInput,
  SearchHit,
  WorkspaceRoot,
  WorkspaceSearchHit
} from './schemas'

export const IPC = {
  appInfo: 'app:info',
  appOpenExternal: 'app:open-external',
  appOpenLogs: 'app:open-logs',
  appOpenEvidence: 'app:open-evidence',
  appCopyText: 'app:copy-text',
  appSetTheme: 'app:set-theme',
  appLog: 'app:log',
  stateLoad: 'state:load',
  settingsUpdate: 'settings:update',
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
  analysisPick: 'analysis:pick',
  analysisPath: 'analysis:path',
  analysisDigest: 'analysis:digest',
  conversationsList: 'conversations:list',
  conversationsGet: 'conversations:get',
  conversationsSave: 'conversations:save',
  conversationsRemove: 'conversations:remove',
  conversationsRemoveAll: 'conversations:remove-all',
  conversationsSearch: 'conversations:search',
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
  chatEvent: 'chat:event',
  previewCreate: 'preview:create',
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

/** The surface exposed to the renderer as `window.roar`. */
export interface RoarApi {
  app: {
    info(): Promise<AppInfo>
    openExternal(url: string): Promise<void>
    openLogs(): Promise<void>
    /** Opens a verification log or screenshot the agent saved (only files in its own output folder). */
    openEvidence(path: string): Promise<void>
    copyText(text: string): Promise<void>
    setTheme(theme: 'light' | 'dark', source: AppSettings['theme']): Promise<void>
    log(level: LogLevel, message: string): void
  }
  state: {
    load(): Promise<AppState>
  }
  settings: {
    update(patch: Partial<AppSettings>): Promise<AppSettings>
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
    /** Writes text to a file inside the root. The UI confirms before calling this. */
    writeFile(rootId: string, path: string, content: string): Promise<FileContent>
    search(rootId: string, query: string): Promise<WorkspaceSearchHit[]>
    reveal(rootId: string, path: string): Promise<void>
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
    onEvent(listener: (event: ChatEvent) => void): () => void
  }
  preview: {
    create(html: string): Promise<string>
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
}

export type UndoAction = 'restored' | 'removed'
