import { create } from 'zustand'
import type { InstructionCreateRequest } from '@shared/ipc'
import type {
  AnalysisReport,
  CodebaseSearchResponse,
  CodebaseStatus,
  FileContent,
  FileEntry,
  InstructionExplanation,
  InstructionReport,
  Project,
  WorkspaceRoot,
  WorkspaceSearchHit
} from '@shared/schemas'
import { sameContent } from '@/lib/diff'
import { api, errorMessage, logError } from '@/lib/utils'
import { useApp } from './app'
import { useChat } from './chat'
import { NEW_CHAT_KEY, useComposer } from './composer'

export type WorkspaceView = 'tree' | 'file' | 'analysis' | 'instructions'

/** `text`: an exact substring search of the files; `codebase`: hybrid search of the workspace index. */
export type SearchMode = 'text' | 'codebase'

/** A write refused because the file changed on disk; the main process prefixes its message with this. */
const CONFLICT = 'Conflict: '

export interface OpenFile {
  rootId: string
  path: string
  name: string
  size: number
  text: boolean
  truncated: boolean
  /** Content as read from disk; the editor buffer is tracked separately. */
  saved: string
  /** Hash of the version on disk the buffer is based on; a save fails if the file changed since. */
  hash: string
}

/** An edit the model proposed, held for the user to review before it is written. */
export interface PendingEdit {
  rootId: string
  rootName: string
  path: string
  original: string
  next: string
  isNew: boolean
  /** Hash of `original` on disk (null for a new file), so the edit is not written over a later change. */
  hash: string | null
}

function key(rootId: string, dir: string): string {
  return `${rootId}::${dir}`
}

function baseName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}

interface WorkspaceStore {
  roots: Record<string, WorkspaceRoot>
  activeRootId: string | null
  listings: Record<string, FileEntry[]>
  expanded: Record<string, boolean>
  loading: Record<string, boolean>
  panelOpen: boolean
  view: WorkspaceView
  openFile: OpenFile | null
  /** The line the editor should scroll to and select once, then cleared. */
  revealLine: number | null
  buffer: string
  saving: boolean
  analysis: AnalysisReport | null
  analysisLoading: boolean
  search: { query: string; hits: WorkspaceSearchHit[]; loading: boolean }
  searchMode: SearchMode
  codeSearch: { query: string; response: CodebaseSearchResponse | null; loading: boolean; error: string | null }
  /** Index status by workspace folder (absolute path). */
  indexStatus: Record<string, CodebaseStatus>
  /** Instruction files by workspace id. */
  instructions: Record<string, { report: InstructionReport | null; loading: boolean; error: string | null }>
  explanation: InstructionExplanation | null
  pendingEdit: PendingEdit | null
  applyingEdit: boolean

  openPanel(): void
  closePanel(): void
  setView(view: WorkspaceView): void
  pickRoot(): Promise<void>
  openProject(project: Project): Promise<WorkspaceRoot | null>
  setActiveRoot(rootId: string): void
  loadDir(rootId: string, dir: string): Promise<void>
  toggleDir(rootId: string, dir: string): void
  refresh(rootId: string, dir: string): Promise<void>
  /** Opens a file in the editor, at `line` when given (a search result's first line). */
  openFilePath(rootId: string, path: string, line?: number): Promise<void>
  setBuffer(text: string): void
  save(): void
  revert(): void
  closeFile(): void
  addFileToChat(rootId: string, path: string): Promise<void>
  analyzeFile(rootId: string, path: string): Promise<void>
  analyzeRoot(rootId: string): Promise<void>
  pickFolderAndAnalyze(): Promise<void>
  pickAndAnalyze(): Promise<void>
  explainAnalysis(): void
  runSearch(query: string): Promise<void>
  clearSearch(): void
  setSearchMode(mode: SearchMode): void
  setIndexStatus(status: CodebaseStatus): void
  indexAction(rootId: string, action: 'sync' | 'stop' | 'rebuild' | 'remove'): Promise<void>
  loadInstructions(rootId: string, reload?: boolean): Promise<void>
  explainInstructions(rootId: string, path: string): Promise<void>
  createInstruction(rootId: string, request: InstructionCreateRequest): Promise<boolean>
  proposeEdit(path: string, next: string, rootId?: string): Promise<void>
  confirmEdit(): Promise<void>
  cancelEdit(): void
  reveal(rootId: string, path: string): void
}

export const useWorkspace = create<WorkspaceStore>((set, get) => {
  /** Starts watching and indexing a folder; its status then arrives as events. */
  const openIndex = (root: WorkspaceRoot): void => {
    void api.codebase
      .open(root.id)
      .then((status) => get().setIndexStatus(status))
      .catch((error) => logError('codebase.open', error))
  }

  const addRoot = (root: WorkspaceRoot): void => {
    set((state) => ({ roots: { ...state.roots, [root.id]: root }, activeRootId: root.id, panelOpen: true, view: 'tree' }))
    set((state) => ({ expanded: { ...state.expanded, [key(root.id, '')]: true } }))
    void get().loadDir(root.id, '')
    openIndex(root)
  }

  /** Writes a file only if it is still the version the user started from. */
  const conflictAware = async (rootId: string, path: string, content: string, hash: string | null): Promise<FileContent | 'conflict'> => {
    try {
      return await api.workspace.writeFile(rootId, path, content, hash)
    } catch (error) {
      if (errorMessage(error).startsWith(CONFLICT)) return 'conflict'
      throw error
    }
  }

  return {
    roots: {},
    activeRootId: null,
    listings: {},
    expanded: {},
    loading: {},
    panelOpen: false,
    view: 'tree',
    openFile: null,
    revealLine: null,
    buffer: '',
    saving: false,
    analysis: null,
    analysisLoading: false,
    search: { query: '', hits: [], loading: false },
    searchMode: 'text',
    codeSearch: { query: '', response: null, loading: false, error: null },
    indexStatus: {},
    instructions: {},
    explanation: null,
    pendingEdit: null,
    applyingEdit: false,

    openPanel() {
      set({ panelOpen: true })
    },
    closePanel() {
      set({ panelOpen: false })
    },
    setView(view) {
      set({ view })
    },

    async pickRoot() {
      try {
        const root = await api.workspace.pickRoot()
        if (root) addRoot(root)
      } catch (error) {
        logError('workspace.pickRoot', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    async openProject(project) {
      if (!project.rootPath) return null
      try {
        const root = await api.workspace.grant(project.rootPath)
        if (!root) {
          useApp.getState().toast('error', `The folder for "${project.name}" could not be opened. It may have moved.`)
          return null
        }
        addRoot(root)
        return root
      } catch (error) {
        logError('workspace.openProject', error)
        useApp.getState().toast('error', errorMessage(error))
        return null
      }
    },

    setActiveRoot(rootId) {
      set({ activeRootId: rootId, view: 'tree', explanation: null })
      if (!get().listings[key(rootId, '')]) void get().loadDir(rootId, '')
      set((state) => ({ expanded: { ...state.expanded, [key(rootId, '')]: true } }))
      const root = get().roots[rootId]
      if (root && !get().indexStatus[root.path]) openIndex(root)
    },

    async loadDir(rootId, dir) {
      const cacheKey = key(rootId, dir)
      if (get().loading[cacheKey]) return
      set((state) => ({ loading: { ...state.loading, [cacheKey]: true } }))
      try {
        const listing = await api.workspace.readDir(rootId, dir)
        set((state) => ({ listings: { ...state.listings, [cacheKey]: listing.entries } }))
      } catch (error) {
        logError('workspace.readDir', error)
        useApp.getState().toast('error', errorMessage(error))
      } finally {
        set((state) => ({ loading: { ...state.loading, [cacheKey]: false } }))
      }
    },

    toggleDir(rootId, dir) {
      const cacheKey = key(rootId, dir)
      const next = !get().expanded[cacheKey]
      set((state) => ({ expanded: { ...state.expanded, [cacheKey]: next } }))
      if (next && !get().listings[cacheKey]) void get().loadDir(rootId, dir)
    },

    async refresh(rootId, dir) {
      await get().loadDir(rootId, dir)
    },

    async openFilePath(rootId, path, line) {
      try {
        const file: FileContent = await api.workspace.readFile(rootId, path)
        set({
          revealLine: line ?? null,
          openFile: {
            rootId,
            path,
            name: baseName(path),
            size: file.size,
            text: file.text,
            truncated: file.truncated,
            saved: file.content,
            hash: file.hash
          },
          buffer: file.content,
          view: 'file',
          activeRootId: rootId
        })
      } catch (error) {
        logError('workspace.readFile', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    setBuffer(text) {
      set({ buffer: text })
    },

    save() {
      const { openFile, buffer } = get()
      if (!openFile || openFile.truncated || sameContent(openFile.saved, buffer)) return
      useApp.getState().ask({
        title: 'Save changes to disk?',
        message: `"${openFile.path}" will be overwritten with your changes.`,
        confirmLabel: 'Save',
        onConfirm: async () => {
          set({ saving: true })
          try {
            const written = await conflictAware(openFile.rootId, openFile.path, buffer, openFile.hash)
            if (written === 'conflict') {
              // The file changed on disk while it was open. Nothing was written; the
              // editor now knows the disk version, so saving again replaces it on purpose.
              const disk = await api.workspace.readFile(openFile.rootId, openFile.path).catch(() => null)
              set((state) => ({
                openFile: state.openFile && disk ? { ...state.openFile, saved: disk.content, size: disk.size, hash: disk.hash } : state.openFile
              }))
              useApp.getState().toast('error', `Not saved: ${openFile.name} changed on disk since you opened it. Save again to replace that version with yours, or Revert to load it.`)
              return
            }
            set((state) => ({
              openFile: state.openFile ? { ...state.openFile, saved: written.content, size: written.size, hash: written.hash } : null,
              buffer: written.content
            }))
            useApp.getState().toast('success', `Saved ${openFile.name}.`)
          } catch (error) {
            logError('workspace.writeFile', error)
            useApp.getState().toast('error', errorMessage(error))
          } finally {
            set({ saving: false })
          }
        }
      })
    },

    revert() {
      const { openFile } = get()
      if (openFile) set({ buffer: openFile.saved })
    },

    closeFile() {
      set({ openFile: null, buffer: '', view: 'tree' })
    },

    async addFileToChat(rootId, path) {
      try {
        const file = await api.workspace.readFile(rootId, path)
        if (!file.text) {
          useApp.getState().toast('error', 'That file is binary. Use Analyze to inspect it instead.')
          return
        }
        const bytes = new TextEncoder().encode(file.content)
        const attachment = await api.attachments.importData(baseName(path), 'text/plain', bytes.buffer as ArrayBuffer)
        const composer = useComposer.getState()
        const chatKey = useChat.getState().activeId ?? NEW_CHAT_KEY
        const current = composer.attachments[chatKey] ?? []
        if (current.length >= 16) {
          useApp.getState().toast('error', 'You can attach up to 16 files to one message.')
          return
        }
        composer.setAttachments(chatKey, [...current, attachment])
        composer.focus()
        useApp.getState().toast('success', `Added ${attachment.name} to the chat.`)
      } catch (error) {
        logError('workspace.addFileToChat', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    async analyzeFile(rootId, path) {
      set({ analysisLoading: true, view: 'analysis', panelOpen: true })
      try {
        const report = await api.analysis.analyzePath(rootId, path)
        set({ analysis: report })
      } catch (error) {
        logError('analysis.analyzePath', error)
        useApp.getState().toast('error', errorMessage(error))
        set({ view: 'tree' })
      } finally {
        set({ analysisLoading: false })
      }
    },

    async analyzeRoot(rootId) {
      set({ analysisLoading: true, view: 'analysis', panelOpen: true })
      try {
        const report = await api.analysis.digest(rootId)
        set({ analysis: report })
      } catch (error) {
        logError('analysis.digest', error)
        useApp.getState().toast('error', errorMessage(error))
        set({ view: 'tree' })
      } finally {
        set({ analysisLoading: false })
      }
    },

    async pickFolderAndAnalyze() {
      try {
        const root = await api.workspace.pickRoot()
        if (!root) return
        addRoot(root)
        await get().analyzeRoot(root.id)
      } catch (error) {
        logError('workspace.pickFolderAndAnalyze', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    async pickAndAnalyze() {
      set({ analysisLoading: true })
      try {
        const report = await api.analysis.pick()
        if (report) set({ analysis: report, view: 'analysis', panelOpen: true })
      } catch (error) {
        logError('analysis.pick', error)
        useApp.getState().toast('error', errorMessage(error))
      } finally {
        set({ analysisLoading: false })
      }
    },

    explainAnalysis() {
      const report = get().analysis
      if (report) void useChat.getState().startAnalysisChat(report)
    },

    async runSearch(query) {
      const rootId = get().activeRootId
      if (!rootId) return
      if (get().searchMode === 'codebase') {
        set((state) => ({ codeSearch: { ...state.codeSearch, query, loading: true, error: null } }))
        try {
          const response = await api.codebase.search(rootId, query, { limit: 30 })
          if (get().codeSearch.query === query) set({ codeSearch: { query, response, loading: false, error: null } })
        } catch (error) {
          logError('codebase.search', error)
          if (get().codeSearch.query === query) set({ codeSearch: { query, response: null, loading: false, error: errorMessage(error) } })
        }
        return
      }
      set((state) => ({ search: { ...state.search, query, loading: true } }))
      try {
        const hits = await api.workspace.search(rootId, query)
        set({ search: { query, hits, loading: false } })
      } catch (error) {
        logError('workspace.search', error)
        set({ search: { query, hits: [], loading: false } })
      }
    },

    clearSearch() {
      set({ search: { query: '', hits: [], loading: false }, codeSearch: { query: '', response: null, loading: false, error: null } })
    },

    setSearchMode(mode) {
      // The search box runs the query again in the new mode.
      set({ searchMode: mode })
    },

    setIndexStatus(status) {
      set((state) => ({ indexStatus: { ...state.indexStatus, [status.root]: status } }))
    },

    async indexAction(rootId, action) {
      try {
        if (action === 'remove') {
          // The service reports the folder as not indexed through a status event.
          await api.codebase.remove(rootId)
          useApp.getState().toast('success', 'The index was deleted. Sync to build it again.')
          return
        }
        const status = action === 'sync' ? await api.codebase.sync(rootId) : action === 'stop' ? await api.codebase.stop(rootId) : await api.codebase.rebuild(rootId)
        get().setIndexStatus(status)
      } catch (error) {
        logError(`codebase.${action}`, error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    async loadInstructions(rootId, reload = false) {
      set((state) => ({ instructions: { ...state.instructions, [rootId]: { report: state.instructions[rootId]?.report ?? null, loading: true, error: null } } }))
      try {
        const report = reload ? await api.instructions.reload(rootId) : await api.instructions.list(rootId)
        set((state) => ({ instructions: { ...state.instructions, [rootId]: { report, loading: false, error: null } } }))
      } catch (error) {
        logError('instructions.list', error)
        set((state) => ({ instructions: { ...state.instructions, [rootId]: { report: null, loading: false, error: errorMessage(error) } } }))
      }
    },

    async explainInstructions(rootId, path) {
      const clean = path.trim()
      if (clean.length === 0) {
        set({ explanation: null })
        return
      }
      try {
        set({ explanation: await api.instructions.explain(rootId, clean) })
      } catch (error) {
        logError('instructions.explain', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    async createInstruction(rootId, request) {
      try {
        const path = await api.instructions.create(rootId, request)
        useApp.getState().toast('success', `Created ${path}.`)
        await get().loadInstructions(rootId)
        await get().refresh(rootId, parentDir(path))
        await get().openFilePath(rootId, path)
        return true
      } catch (error) {
        logError('instructions.create', error)
        useApp.getState().toast('error', errorMessage(error))
        return false
      }
    },

    async proposeEdit(path, next, rootId) {
      const targetRoot = rootId ?? get().activeRootId
      if (!targetRoot) {
        useApp.getState().toast('error', 'Open a project folder first to apply edits to files.')
        return
      }
      const root = get().roots[targetRoot]
      let original = ''
      let isNew = false
      let hash: string | null = null
      try {
        const file = await api.workspace.readFile(targetRoot, path)
        if (!file.text) {
          useApp.getState().toast('error', 'That file is binary and cannot be edited as text.')
          return
        }
        original = file.content
        hash = file.hash
      } catch {
        isNew = true // The file does not exist yet; this edit would create it.
      }
      set({
        pendingEdit: { rootId: targetRoot, rootName: root?.name ?? 'workspace', path, original, next, isNew, hash }
      })
    },

    async confirmEdit() {
      const edit = get().pendingEdit
      if (!edit) return
      set({ applyingEdit: true })
      try {
        const written = await conflictAware(edit.rootId, edit.path, edit.next, edit.hash)
        if (written === 'conflict') {
          useApp.getState().toast('error', `Not applied: ${edit.path} changed on disk after the diff was shown. Apply the edit again to see the current diff.`)
          set({ pendingEdit: null })
          return
        }
        useApp.getState().toast('success', `${edit.isNew ? 'Created' : 'Updated'} ${edit.path}.`)
        await get().refresh(edit.rootId, parentDir(edit.path))
        if (get().openFile?.rootId === edit.rootId && get().openFile?.path === edit.path) {
          await get().openFilePath(edit.rootId, edit.path)
        }
        set({ pendingEdit: null })
      } catch (error) {
        logError('workspace.applyEdit', error)
        useApp.getState().toast('error', errorMessage(error))
      } finally {
        set({ applyingEdit: false })
      }
    },

    cancelEdit() {
      set({ pendingEdit: null })
    },

    reveal(rootId, path) {
      void api.workspace.reveal(rootId, path).catch((error) => logError('workspace.reveal', error))
    }
  }
})

/** The relative directory a path lives in, for refreshes. */
export { parentDir as dirnameOf }
