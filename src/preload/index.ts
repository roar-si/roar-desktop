import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { IPC, type AppUpdateState, type RoarApi, type SearchServiceStatus } from '@shared/ipc'
import type { ChatEvent, CodebaseStatus } from '@shared/schemas'
import type { BrowserEvent } from '@shared/browser'
import type { ExtensionBridgeStatus } from '@shared/extension'
import type { NetworkEvent } from '@shared/network'

/**
 * The only bridge between the sandboxed UI and the main process. It exposes a
 * fixed set of functions — never `ipcRenderer` itself — so the page can only
 * make the calls listed here.
 */
const api: RoarApi = {
  updates: {
    status: () => ipcRenderer.invoke(IPC.updatesStatus),
    check: () => ipcRenderer.invoke(IPC.updatesCheck),
    install: () => ipcRenderer.invoke(IPC.updatesInstall),
    onEvent: (listener) => {
      const handler = (_event: IpcRendererEvent, payload: AppUpdateState): void => listener(payload)
      ipcRenderer.on(IPC.updatesEvent, handler)
      return () => ipcRenderer.removeListener(IPC.updatesEvent, handler)
    }
  },
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo),
    openExternal: (url) => ipcRenderer.invoke(IPC.appOpenExternal, url),
    openLogs: () => ipcRenderer.invoke(IPC.appOpenLogs),
    openEvidence: (path) => ipcRenderer.invoke(IPC.appOpenEvidence, path),
    copyText: (text) => ipcRenderer.invoke(IPC.appCopyText, text),
    setTheme: (theme, source) => ipcRenderer.invoke(IPC.appSetTheme, theme, source),
    log: (level, message) => ipcRenderer.send(IPC.appLog, level, message),
    whenShown: () => ipcRenderer.invoke(IPC.appWhenShown)
  },
  state: {
    load: () => ipcRenderer.invoke(IPC.stateLoad)
  },
  settings: {
    update: (patch) => ipcRenderer.invoke(IPC.settingsUpdate, patch)
  },
  onboarding: {
    finish: (outcome) => ipcRenderer.invoke(IPC.onboardingFinish, outcome)
  },
  search: {
    status: () => ipcRenderer.invoke(IPC.searchStatus),
    restart: () => ipcRenderer.invoke(IPC.searchRestart),
    test: () => ipcRenderer.invoke(IPC.searchTest),
    onStatus: (listener) => {
      const handler = (_event: IpcRendererEvent, status: SearchServiceStatus): void => listener(status)
      ipcRenderer.on(IPC.searchEvent, handler)
      return () => ipcRenderer.removeListener(IPC.searchEvent, handler)
    }
  },
  providers: {
    save: (input) => ipcRenderer.invoke(IPC.providersSave, input),
    remove: (id) => ipcRenderer.invoke(IPC.providersRemove, id),
    fetchModels: (id) => ipcRenderer.invoke(IPC.providersFetchModels, id),
    test: (id) => ipcRenderer.invoke(IPC.providersTest, id)
  },
  personas: {
    save: (personas) => ipcRenderer.invoke(IPC.personasSave, personas)
  },
  projects: {
    save: (project) => ipcRenderer.invoke(IPC.projectsSave, project),
    remove: (id) => ipcRenderer.invoke(IPC.projectsRemove, id)
  },
  workspace: {
    pickRoot: () => ipcRenderer.invoke(IPC.workspacePickRoot),
    grant: (path) => ipcRenderer.invoke(IPC.workspaceGrant, path),
    readDir: (rootId, dir) => ipcRenderer.invoke(IPC.workspaceReadDir, rootId, dir),
    readFile: (rootId, path) => ipcRenderer.invoke(IPC.workspaceReadFile, rootId, path),
    writeFile: (rootId, path, content, expectedHash) =>
      expectedHash === undefined
        ? ipcRenderer.invoke(IPC.workspaceWriteFile, rootId, path, content)
        : ipcRenderer.invoke(IPC.workspaceWriteFile, rootId, path, content, expectedHash),
    search: (rootId, query) => ipcRenderer.invoke(IPC.workspaceSearch, rootId, query),
    reveal: (rootId, path) => ipcRenderer.invoke(IPC.workspaceReveal, rootId, path)
  },
  codebase: {
    open: (rootId) => ipcRenderer.invoke(IPC.codebaseOpen, rootId),
    status: (rootId) => ipcRenderer.invoke(IPC.codebaseStatus, rootId),
    sync: (rootId) => ipcRenderer.invoke(IPC.codebaseSync, rootId),
    stop: (rootId) => ipcRenderer.invoke(IPC.codebaseStop, rootId),
    rebuild: (rootId) => ipcRenderer.invoke(IPC.codebaseRebuild, rootId),
    remove: (rootId) => ipcRenderer.invoke(IPC.codebaseRemove, rootId),
    stored: () => ipcRenderer.invoke(IPC.codebaseStored),
    removeStored: (root) => ipcRenderer.invoke(IPC.codebaseRemoveStored, root),
    search: (rootId, query, options) => ipcRenderer.invoke(IPC.codebaseSearch, rootId, query, options ?? {}),
    testEmbeddings: () => ipcRenderer.invoke(IPC.codebaseTestEmbeddings),
    onStatus: (listener) => {
      const handler = (_event: IpcRendererEvent, status: CodebaseStatus): void => listener(status)
      ipcRenderer.on(IPC.codebaseEvent, handler)
      return () => ipcRenderer.removeListener(IPC.codebaseEvent, handler)
    }
  },
  instructions: {
    list: (rootId) => ipcRenderer.invoke(IPC.instructionsList, rootId),
    reload: (rootId) => ipcRenderer.invoke(IPC.instructionsReload, rootId),
    explain: (rootId, path) => ipcRenderer.invoke(IPC.instructionsExplain, rootId, path),
    create: (rootId, request) => ipcRenderer.invoke(IPC.instructionsCreate, rootId, request)
  },
  analysis: {
    pick: () => ipcRenderer.invoke(IPC.analysisPick),
    analyzePath: (rootId, path) => ipcRenderer.invoke(IPC.analysisPath, rootId, path),
    digest: (rootId) => ipcRenderer.invoke(IPC.analysisDigest, rootId)
  },
  conversations: {
    list: () => ipcRenderer.invoke(IPC.conversationsList),
    get: (id) => ipcRenderer.invoke(IPC.conversationsGet, id),
    save: (conversation) => ipcRenderer.invoke(IPC.conversationsSave, conversation),
    remove: (id) => ipcRenderer.invoke(IPC.conversationsRemove, id),
    removeAll: () => ipcRenderer.invoke(IPC.conversationsRemoveAll),
    search: (query) => ipcRenderer.invoke(IPC.conversationsSearch, query),
    recoveryEvents: () => ipcRenderer.invoke(IPC.conversationsRecoveryEvents),
    backupStatus: () => ipcRenderer.invoke(IPC.conversationsBackupStatus),
    exportToFile: (id, format) => ipcRenderer.invoke(IPC.conversationsExport, id, format),
    exportAll: () => ipcRenderer.invoke(IPC.conversationsExportAll),
    importFromFile: () => ipcRenderer.invoke(IPC.conversationsImport)
  },
  attachments: {
    pick: () => ipcRenderer.invoke(IPC.attachmentsPick),
    importData: (name, mimeType, data) => ipcRenderer.invoke(IPC.attachmentsImportData, name, mimeType, data),
    read: (id) => ipcRenderer.invoke(IPC.attachmentsRead, id)
  },
  chat: {
    start: (request) => ipcRenderer.invoke(IPC.chatStart, request),
    stop: (requestId) => ipcRenderer.invoke(IPC.chatStop, requestId),
    complete: (request) => ipcRenderer.invoke(IPC.chatComplete, request),
    approve: (requestId, approvalId, approved) => ipcRenderer.invoke(IPC.chatApprove, requestId, approvalId, approved),
    changeDiff: (reviewId, path) => ipcRenderer.invoke(IPC.chatChangeDiff, reviewId, path),
    undoChange: (reviewId, path) => ipcRenderer.invoke(IPC.chatUndoChange, reviewId, path),
    revertPart: (reviewId, path, expected, next) => ipcRenderer.invoke(IPC.chatRevertPart, reviewId, path, expected, next),
    onEvent: (listener) => {
      const handler = (_event: IpcRendererEvent, payload: ChatEvent): void => listener(payload)
      ipcRenderer.on(IPC.chatEvent, handler)
      return () => ipcRenderer.removeListener(IPC.chatEvent, handler)
    }
  },
  preview: {
    create: (html) => ipcRenderer.invoke(IPC.previewCreate, html)
  },
  browser: {
    state: () => ipcRenderer.invoke(IPC.browserState),
    connect: () => ipcRenderer.invoke(IPC.browserConnect),
    newTab: (url) => ipcRenderer.invoke(IPC.browserNewTab, url ?? null),
    closeTab: (tabId) => ipcRenderer.invoke(IPC.browserCloseTab, tabId),
    activate: (tabId) => ipcRenderer.invoke(IPC.browserActivate, tabId),
    navigate: (tabId, input) => ipcRenderer.invoke(IPC.browserNavigate, tabId, input),
    historyStep: (tabId, step) => ipcRenderer.invoke(IPC.browserHistoryStep, tabId, step),
    reload: (tabId, ignoreCache) => ipcRenderer.invoke(IPC.browserReload, tabId, ignoreCache === true),
    stop: (tabId) => ipcRenderer.invoke(IPC.browserStop, tabId),
    setBounds: (bounds, visible) => ipcRenderer.invoke(IPC.browserSetBounds, bounds, visible),
    capture: (tabId, fullPage) => ipcRenderer.invoke(IPC.browserCapture, tabId, fullPage),
    readCapture: (path) => ipcRenderer.invoke(IPC.browserReadCapture, path),
    console: (tabId) => ipcRenderer.invoke(IPC.browserConsole, tabId),
    clearConsole: (tabId) => ipcRenderer.invoke(IPC.browserClearConsole, tabId),
    network: (tabId) => ipcRenderer.invoke(IPC.browserNetwork, tabId),
    networkDetail: (tabId, requestId) => ipcRenderer.invoke(IPC.browserNetworkDetail, tabId, requestId),
    responseBody: (tabId, requestId) => ipcRenderer.invoke(IPC.browserResponseBody, tabId, requestId),
    clearNetwork: (tabId) => ipcRenderer.invoke(IPC.browserClearNetwork, tabId),
    pick: (on) => ipcRenderer.invoke(IPC.browserPick, on),
    highlight: (selector) => ipcRenderer.invoke(IPC.browserHighlight, selector),
    inspect: (selector) => ipcRenderer.invoke(IPC.browserInspect, selector),
    source: (element, rootId) => ipcRenderer.invoke(IPC.browserSource, element, rootId),
    css: (css) => ipcRenderer.invoke(IPC.browserCss, css),
    input: (event) => ipcRenderer.invoke(IPC.browserInput, event),
    externalTabs: () => ipcRenderer.invoke(IPC.browserExternalTabs),
    adopt: (targetId) => ipcRenderer.invoke(IPC.browserAdopt, targetId),
    suggestions: (query) => ipcRenderer.invoke(IPC.browserSuggestions, query),
    clearData: () => ipcRenderer.invoke(IPC.browserClearData),
    devTools: (tabId) => ipcRenderer.invoke(IPC.browserDevTools, tabId),
    onEvent: (listener) => {
      const handler = (_event: IpcRendererEvent, payload: BrowserEvent): void => listener(payload)
      ipcRenderer.on(IPC.browserEvent, handler)
      return () => ipcRenderer.removeListener(IPC.browserEvent, handler)
    }
  },
  extension: {
    status: () => ipcRenderer.invoke(IPC.extensionStatus),
    setup: () => ipcRenderer.invoke(IPC.extensionSetup),
    onEvent: (listener) => {
      const handler = (_event: IpcRendererEvent, payload: ExtensionBridgeStatus): void => listener(payload)
      ipcRenderer.on(IPC.extensionEvent, handler)
      return () => ipcRenderer.removeListener(IPC.extensionEvent, handler)
    }
  },
  network: {
    status: () => ipcRenderer.invoke(IPC.networkStatus),
    start: () => ipcRenderer.invoke(IPC.networkStart),
    stop: () => ipcRenderer.invoke(IPC.networkStop),
    diagnostics: () => ipcRenderer.invoke(IPC.networkDiagnostics),
    flows: (query) => ipcRenderer.invoke(IPC.networkFlows, query),
    flow: (id) => ipcRenderer.invoke(IPC.networkFlow, id),
    body: (request) => ipcRenderer.invoke(IPC.networkBody, request),
    compare: (a, b) => ipcRenderer.invoke(IPC.networkCompare, a, b),
    send: (request) => ipcRenderer.invoke(IPC.networkSend, request),
    sendApprovals: () => ipcRenderer.invoke(IPC.networkSendApprovals),
    resolveSendApproval: (id, decision) => ipcRenderer.invoke(IPC.networkSendApproval, id, decision),
    clearFlows: (sessionId) => ipcRenderer.invoke(IPC.networkClearFlows, sessionId),
    exportHar: (sessionId) => ipcRenderer.invoke(IPC.networkExportHar, sessionId),
    sessions: () => ipcRenderer.invoke(IPC.networkSessions),
    startSession: (name) => ipcRenderer.invoke(IPC.networkStartSession, name),
    deleteSession: (id) => ipcRenderer.invoke(IPC.networkDeleteSession, id),
    rules: () => ipcRenderer.invoke(IPC.networkRules),
    validateRule: (draft) => ipcRenderer.invoke(IPC.networkRuleValidate, draft),
    createRule: (draft, note) => ipcRenderer.invoke(IPC.networkRuleCreate, draft, note),
    updateRule: (id, draft, note) => ipcRenderer.invoke(IPC.networkRuleUpdate, id, draft, note),
    setRuleEnabled: (id, enabled) => ipcRenderer.invoke(IPC.networkRuleEnable, id, enabled),
    removeRule: (id, note) => ipcRenderer.invoke(IPC.networkRuleRemove, id, note),
    restoreRules: (version) => ipcRenderer.invoke(IPC.networkRuleRestore, version),
    breakpoints: () => ipcRenderer.invoke(IPC.networkBreakpoints),
    resumeBreakpoint: (id, decision) => ipcRenderer.invoke(IPC.networkResumeBreakpoint, id, decision),
    clearBreakpoints: () => ipcRenderer.invoke(IPC.networkClearBreakpoints),
    certificate: () => ipcRenderer.invoke(IPC.networkCertificate),
    saveCertificate: () => ipcRenderer.invoke(IPC.networkSaveCertificate),
    installCertificateTrust: () => ipcRenderer.invoke(IPC.networkInstallCertificate),
    uninstallCertificateTrust: () => ipcRenderer.invoke(IPC.networkUninstallCertificate),
    setSystemTrust: (trusted: boolean) => ipcRenderer.invoke(IPC.networkSystemTrust, trusted),
    setupHelper: () => ipcRenderer.invoke(IPC.networkSetupHelper),
    resetCertificateAuthority: () => ipcRenderer.invoke(IPC.networkResetCertificate),
    packets: () => ipcRenderer.invoke(IPC.networkPackets),
    packet: (id) => ipcRenderer.invoke(IPC.networkPacket, id),
    importPackets: (path) => ipcRenderer.invoke(IPC.networkImportPackets, path),
    removePackets: (id) => ipcRenderer.invoke(IPC.networkRemovePackets, id),
    clearPackets: () => ipcRenderer.invoke(IPC.networkClearPackets),
    exportPackets: (id) => ipcRenderer.invoke(IPC.networkExportPackets, id),
    liveCaptures: () => ipcRenderer.invoke(IPC.networkLiveCaptures),
    startLiveCapture: (options) => ipcRenderer.invoke(IPC.networkStartLiveCapture, options),
    stopLiveCapture: () => ipcRenderer.invoke(IPC.networkStopLiveCapture),
    capturePackets: (id, query) => ipcRenderer.invoke(IPC.networkCapturePackets, id, query),
    removeLiveCapture: (id) => ipcRenderer.invoke(IPC.networkRemoveLiveCapture, id),
    exportLiveCapture: (id) => ipcRenderer.invoke(IPC.networkExportLiveCapture, id),
    onEvent: (listener) => {
      const handler = (_event: IpcRendererEvent, payload: NetworkEvent): void => listener(payload)
      ipcRenderer.on(IPC.networkEvent, handler)
      return () => ipcRenderer.removeListener(IPC.networkEvent, handler)
    }
  },
  onMenuCommand: (listener) => {
    const handler = (_event: IpcRendererEvent, command: string): void => listener(command)
    ipcRenderer.on(IPC.menuCommand, handler)
    return () => ipcRenderer.removeListener(IPC.menuCommand, handler)
  }
}

contextBridge.exposeInMainWorld('roar', api)
