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
  Layout,
  Project,
  WorkspaceRoot,
  WorkspaceSearchHit
} from '@shared/schemas'
import { sameContent } from '@/lib/diff'
import { flushPendingEditors } from '@/lib/pendingEditors'
import { api, errorMessage, logError } from '@/lib/utils'
import { useApp } from './app'
import { useChat } from './chat'
import { composerKey, useComposer } from './composer'
import { workbench } from './workbench'

/** `text`: an exact substring search of the files; `codebase`: hybrid search of the workspace index. */
export type SearchMode = 'text' | 'codebase'

/** A write refused because the file changed on disk; the main process prefixes its message with this. */
const CONFLICT = 'Conflict: '
/** The most tabs one editor group keeps; the oldest inactive tab closes beyond it. */
const MAX_TABS = 40
/** The most folders the saved arrangement keeps (the layout schema's limit). */
const MAX_SAVED_ROOTS = 16

/** A file open in the editor: what is on disk, and the buffer being edited. */
export interface EditorDoc {
  key: string
  rootId: string
  path: string
  name: string
  size: number
  text: boolean
  truncated: boolean
  /** Content as read from disk. */
  saved: string
  /** Hash of the version on disk the buffer is based on; a save fails if the file changed since. */
  hash: string
  buffer: string
}

/** What a tab shows: a file, the static analysis report, or a folder's instruction files. */
export type TabRef = { kind: 'file'; key: string } | { kind: 'analysis' } | { kind: 'instructions'; rootId: string }

export interface EditorGroup {
  tabs: TabRef[]
  active: number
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
  /** The session whose message proposed it; its composer hosts the inline review. */
  conversationId: string | null
}

export function docKey(rootId: string, path: string): string {
  return `${rootId}:${path}`
}

export function tabId(tab: TabRef): string {
  return tab.kind === 'file' ? `file:${tab.key}` : tab.kind === 'instructions' ? `instructions:${tab.rootId}` : 'analysis'
}

export function isDirty(doc: EditorDoc | undefined): boolean {
  return doc !== undefined && doc.text && !doc.truncated && !sameContent(doc.saved, doc.buffer)
}

function listingKey(rootId: string, dir: string): string {
  return `${rootId}::${dir}`
}

function baseName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

export function parentDir(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}

function toDoc(rootId: string, path: string, file: FileContent): EditorDoc {
  return {
    key: docKey(rootId, path),
    rootId,
    path,
    name: baseName(path),
    size: file.size,
    text: file.text,
    truncated: file.truncated,
    saved: file.content,
    hash: file.hash,
    buffer: file.content
  }
}

function sameTab(a: TabRef, b: TabRef): boolean {
  return tabId(a) === tabId(b)
}

/** Puts the editor in front: opening a file is a request to work on it. */
function showEditor(): void {
  useApp.getState().updateLayout((layout) => (layout.workbench === 'editor' ? layout : { ...layout, workbench: 'editor' }))
}

interface WorkspaceStore {
  roots: Record<string, WorkspaceRoot>
  activeRootId: string | null
  listings: Record<string, FileEntry[]>
  expanded: Record<string, boolean>
  loading: Record<string, boolean>
  docs: Record<string, EditorDoc>
  groups: EditorGroup[]
  focusedGroup: number
  /** The line a file should scroll to and select once, then cleared by the editor. */
  revealLine: { key: string; line: number; tick: number } | null
  saving: Record<string, boolean>
  analysis: AnalysisReport | null
  analysisLoading: boolean
  search: { query: string; hits: WorkspaceSearchHit[]; loading: boolean; error: string | null }
  searchMode: SearchMode
  codeSearch: { query: string; response: CodebaseSearchResponse | null; loading: boolean; error: string | null }
  /** Index status by workspace folder (absolute path). */
  indexStatus: Record<string, CodebaseStatus>
  /** Instruction files by workspace id. */
  instructions: Record<string, { report: InstructionReport | null; loading: boolean; error: string | null }>
  explanation: InstructionExplanation | null
  pendingEdit: PendingEdit | null
  applyingEdit: boolean

  /** Opens the folders and tabs of the last launch. */
  restore(): Promise<void>
  pickRoot(): Promise<void>
  /** Opens a folder by path (a project's folder, or the folder of a file under review). */
  openFolder(path: string): Promise<WorkspaceRoot | null>
  openProject(project: Project): Promise<WorkspaceRoot | null>
  setActiveRoot(rootId: string): void
  closeRoot(rootId: string): void
  loadDir(rootId: string, dir: string): Promise<void>
  toggleDir(rootId: string, dir: string): void
  refresh(rootId: string, dir: string): Promise<void>
  /** Opens a file in the focused editor group, at `line` when given. */
  openFilePath(rootId: string, path: string, line?: number): Promise<void>
  activateTab(group: number, index: number): void
  /** Closes a tab; a file with unsaved changes asks first. */
  closeTab(group: number, index: number): void
  /** Moves a tab within or between groups (drag and drop). */
  moveTab(fromGroup: number, fromIndex: number, toGroup: number, toIndex: number): void
  focusGroup(group: number): void
  /** Moves the active tab into a second group beside the first. */
  splitEditor(): void
  setBuffer(key: string, text: string): void
  /** Writes the buffer to disk unless the file changed there since it was read. */
  save(key: string): Promise<void>
  revert(key: string): void
  addFileToChat(rootId: string, path: string): Promise<void>
  /** Quotes lines of an open file into the focused session's composer. */
  addSelectionToChat(key: string, fromLine: number, toLine: number, text: string): void
  openInstructions(rootId: string): void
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
  proposeEdit(path: string, next: string, rootId?: string, conversationId?: string | null): Promise<void>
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

  /** Writes the open folders and file tabs to the layout, by path, for the next launch. */
  /**
   * Folders (and their tabs) stored by an earlier launch that could not be
   * opened this time — an unplugged drive, an unmounted share. They stay in the
   * saved arrangement until they open again, so one launch without them does
   * not forget them.
   */
  let offline: { roots: string[]; tabs: Array<{ group: number; tab: { root: string; path: string } }> } = { roots: [], tabs: [] }

  /** Writes the open folders and file tabs to the layout, by path, for the next launch. */
  const persist = (): void => {
    const { roots, activeRootId, groups, focusedGroup, docs } = get()
    const open = Object.values(roots).map((root) => root.path)
    const activeRoot = activeRootId ? (roots[activeRootId]?.path ?? null) : null
    // The stored list has a limit; the most recent folders are kept, and always the active one.
    let kept = [...open, ...offline.roots.filter((path) => !open.includes(path))].slice(-MAX_SAVED_ROOTS)
    if (activeRoot && !kept.includes(activeRoot)) kept = [activeRoot, ...kept.slice(1)]
    const editor: Partial<Layout['editor']> = {
      roots: kept,
      activeRoot,
      groups: groups.map((group, groupIndex) => {
        const tabs: Array<{ root: string; path: string }> = []
        let active = 0
        group.tabs.forEach((tab, index) => {
          if (tab.kind !== 'file') return
          const doc = docs[tab.key]
          const root = doc ? roots[doc.rootId] : undefined
          if (!doc || !root) return
          if (index === group.active) active = tabs.length
          tabs.push({ root: root.path, path: doc.path })
        })
        for (const item of offline.tabs) if (item.group === groupIndex && kept.includes(item.tab.root)) tabs.push(item.tab)
        const saved = tabs.slice(0, MAX_TABS)
        return { tabs: saved, active: Math.min(active, Math.max(0, saved.length - 1)) }
      }),
      focusedGroup
    }
    useApp.getState().updateLayout((layout) => ({ ...layout, editor: { ...layout.editor, ...editor } }))
  }

  const addRoot = (root: WorkspaceRoot, activate = true): void => {
    // A folder that was offline at launch and is opened again is an ordinary open folder now.
    offline = { roots: offline.roots.filter((path) => path !== root.path), tabs: offline.tabs.filter((item) => item.tab.root !== root.path) }
    set((state) => ({
      roots: { ...state.roots, [root.id]: root },
      activeRootId: activate || state.activeRootId === null ? root.id : state.activeRootId,
      expanded: { ...state.expanded, [listingKey(root.id, '')]: true }
    }))
    void get().loadDir(root.id, '')
    openIndex(root)
    persist()
  }

  /** Puts a tab in the focused group (or activates it where it already is). */
  const showTab = (tab: TabRef): void => {
    set((state) => {
      const existingGroup = state.groups.findIndex((group) => group.tabs.some((item) => sameTab(item, tab)))
      if (existingGroup !== -1) {
        const groups = state.groups.slice()
        const group = groups[existingGroup]!
        groups[existingGroup] = { ...group, active: group.tabs.findIndex((item) => sameTab(item, tab)) }
        return { groups, focusedGroup: existingGroup }
      }
      const groups = state.groups.slice()
      const target = Math.min(state.focusedGroup, groups.length - 1)
      const group = groups[target]!
      let tabs = [...group.tabs.slice(0, group.active + 1), tab, ...group.tabs.slice(group.active + 1)]
      let active = Math.min(group.active + 1, tabs.length - 1)
      if (group.tabs.length === 0) {
        tabs = [tab]
        active = 0
      }
      // Beyond the cap the oldest clean tab closes; a tab with unsaved work is kept.
      while (tabs.length > MAX_TABS) {
        const drop = tabs.findIndex((item, index) => index !== active && !(item.kind === 'file' && isDirty(state.docs[item.key])))
        if (drop === -1) break
        tabs.splice(drop, 1)
        if (drop < active) active--
      }
      groups[target] = { tabs, active }
      return { groups, focusedGroup: target }
    })
  }

  /** Forgets docs no tab shows any more. */
  const pruneDocs = (): void => {
    set((state) => {
      const shown = new Set<string>()
      for (const group of state.groups) for (const tab of group.tabs) if (tab.kind === 'file') shown.add(tab.key)
      const docs = Object.fromEntries(Object.entries(state.docs).filter(([key]) => shown.has(key)))
      return Object.keys(docs).length === Object.keys(state.docs).length ? state : { docs }
    })
  }

  const removeTab = (groupIndex: number, index: number): void => {
    set((state) => {
      const group = state.groups[groupIndex]
      if (!group || !group.tabs[index]) return state
      const tabs = group.tabs.filter((_, at) => at !== index)
      let groups = state.groups.slice()
      let focusedGroup = state.focusedGroup
      if (tabs.length === 0 && groups.length > 1) {
        // An emptied second group closes; the remaining one takes focus.
        groups = groups.filter((_, at) => at !== groupIndex)
        focusedGroup = 0
      } else {
        const active = index < group.active ? group.active - 1 : Math.min(group.active, Math.max(0, tabs.length - 1))
        groups[groupIndex] = { tabs, active }
      }
      return { groups, focusedGroup }
    })
    pruneDocs()
    persist()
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

  /** The composer the editor sends to: the session focused in the workbench. */
  const focusedComposer = (): string => composerKey(useChat.getState().activeId)

  const showAnalysis = (): void => {
    showTab({ kind: 'analysis' })
    showEditor()
  }

  return {
    roots: {},
    activeRootId: null,
    listings: {},
    expanded: {},
    loading: {},
    docs: {},
    groups: [{ tabs: [], active: 0 }],
    focusedGroup: 0,
    revealLine: null,
    saving: {},
    analysis: null,
    analysisLoading: false,
    search: { query: '', hits: [], loading: false, error: null },
    searchMode: 'text',
    codeSearch: { query: '', response: null, loading: false, error: null },
    indexStatus: {},
    instructions: {},
    explanation: null,
    pendingEdit: null,
    applyingEdit: false,

    async restore() {
      const stored = useApp.getState().settings.layout.editor
      const byPath = new Map<string, WorkspaceRoot>()
      for (const path of stored.roots) {
        const root = await api.workspace.grant(path).catch((error: unknown) => {
          logError('workspace.restore', error)
          return null
        })
        if (!root) {
          offline.roots.push(path)
          continue
        }
        byPath.set(path, root)
        set((state) => ({ roots: { ...state.roots, [root.id]: root }, expanded: { ...state.expanded, [listingKey(root.id, '')]: true } }))
        void get().loadDir(root.id, '')
        openIndex(root)
      }
      const active = stored.activeRoot ? byPath.get(stored.activeRoot) : undefined
      set({ activeRootId: active?.id ?? [...byPath.values()][0]?.id ?? null })

      const docs: Record<string, EditorDoc> = {}
      const groups: EditorGroup[] = []
      const offlineTabs: Array<{ stored: number; tab: { root: string; path: string } }> = []
      const restoredIndex: number[] = []
      for (const [storedIndex, group] of stored.groups.entries()) {
        const tabs: TabRef[] = []
        let activeTab = 0
        for (const [index, tab] of group.tabs.entries()) {
          const root = byPath.get(tab.root)
          if (!root) {
            // Kept for when its folder is reachable again.
            if (offline.roots.includes(tab.root)) offlineTabs.push({ stored: storedIndex, tab })
            continue
          }
          const key = docKey(root.id, tab.path)
          if (docs[key]) continue
          // A file deleted since the last launch simply does not come back.
          const file = await api.workspace.readFile(root.id, tab.path).catch(() => null)
          if (!file) continue
          docs[key] = toDoc(root.id, tab.path, file)
          if (index === group.active) activeTab = tabs.length
          tabs.push({ kind: 'file', key })
        }
        restoredIndex[storedIndex] = tabs.length > 0 || groups.length === 0 ? groups.length : 0
        if (tabs.length > 0 || groups.length === 0) groups.push({ tabs, active: activeTab })
      }
      offline = { roots: offline.roots, tabs: offlineTabs.map((item) => ({ group: restoredIndex[item.stored] ?? 0, tab: item.tab })) }
      set({
        docs,
        groups: groups.length > 0 ? groups : [{ tabs: [], active: 0 }],
        focusedGroup: Math.min(stored.focusedGroup, Math.max(0, groups.length - 1))
      })
      persist()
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

    async openFolder(path) {
      try {
        const root = await api.workspace.grant(path)
        if (!root) {
          useApp.getState().toast('error', `The folder ${path} could not be opened. It may have moved.`)
          return null
        }
        if (!get().roots[root.id]) addRoot(root)
        else set({ activeRootId: root.id })
        return root
      } catch (error) {
        logError('workspace.openFolder', error)
        useApp.getState().toast('error', errorMessage(error))
        return null
      }
    },

    async openProject(project) {
      if (!project.rootPath) return null
      const root = await get().openFolder(project.rootPath)
      if (root) persist()
      return root
    },

    setActiveRoot(rootId) {
      set((state) => ({ activeRootId: rootId, explanation: null, expanded: { ...state.expanded, [listingKey(rootId, '')]: true } }))
      if (!get().listings[listingKey(rootId, '')]) void get().loadDir(rootId, '')
      const root = get().roots[rootId]
      if (root && !get().indexStatus[root.path]) openIndex(root)
      persist()
    },

    closeRoot(rootId) {
      // Tabs of the folder close too; one with unsaved work keeps the folder open.
      flushPendingEditors()
      const { groups, docs } = get()
      const dirty = groups.some((group) => group.tabs.some((tab) => tab.kind === 'file' && docs[tab.key]?.rootId === rootId && isDirty(docs[tab.key])))
      if (dirty) {
        useApp.getState().toast('error', 'Save or revert the changed files of this folder before closing it.')
        return
      }
      set((state) => {
        const { [rootId]: _closed, ...roots } = state.roots
        let nextGroups = state.groups
          .map((group) => {
            const active = group.tabs[group.active]
            const tabs = group.tabs.filter((tab) => !((tab.kind === 'file' && state.docs[tab.key]?.rootId === rootId) || (tab.kind === 'instructions' && tab.rootId === rootId)))
            const kept = active ? tabs.findIndex((tab) => sameTab(tab, active)) : -1
            return { tabs, active: kept === -1 ? 0 : kept }
          })
          .filter((group, index) => group.tabs.length > 0 || index === 0)
        if (nextGroups.length === 0) nextGroups = [{ tabs: [], active: 0 }]
        return {
          roots,
          groups: nextGroups,
          focusedGroup: Math.min(state.focusedGroup, nextGroups.length - 1),
          activeRootId: state.activeRootId === rootId ? (Object.keys(roots)[0] ?? null) : state.activeRootId
        }
      })
      pruneDocs()
      persist()
    },

    async loadDir(rootId, dir) {
      const cacheKey = listingKey(rootId, dir)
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
      const cacheKey = listingKey(rootId, dir)
      const next = !get().expanded[cacheKey]
      set((state) => ({ expanded: { ...state.expanded, [cacheKey]: next } }))
      if (next && !get().listings[cacheKey]) void get().loadDir(rootId, dir)
    },

    async refresh(rootId, dir) {
      await get().loadDir(rootId, dir)
    },

    async openFilePath(rootId, path, line) {
      const key = docKey(rootId, path)
      try {
        if (!get().docs[key]) {
          const file = await api.workspace.readFile(rootId, path)
          // Opened twice before the first read finished: keep the first buffer.
          if (!get().docs[key]) set((state) => ({ docs: { ...state.docs, [key]: toDoc(rootId, path, file) } }))
        }
        showTab({ kind: 'file', key })
        set((state) => ({
          activeRootId: rootId,
          revealLine: line !== undefined ? { key, line, tick: (state.revealLine?.tick ?? 0) + 1 } : state.revealLine
        }))
        showEditor()
        persist()
      } catch (error) {
        logError('workspace.readFile', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    activateTab(group, index) {
      set((state) => {
        const target = state.groups[group]
        if (!target || !target.tabs[index]) return state
        const groups = state.groups.slice()
        groups[group] = { ...target, active: index }
        return { groups, focusedGroup: group }
      })
      persist()
    },

    closeTab(group, index) {
      // The editor reports typing after a debounce; read its live text before deciding.
      flushPendingEditors()
      const tab = get().groups[group]?.tabs[index]
      if (!tab) return
      const doc = tab.kind === 'file' ? get().docs[tab.key] : undefined
      if (doc && isDirty(doc)) {
        useApp.getState().ask({
          title: `Close ${doc.name}?`,
          message: 'It has changes that are not saved. Closing the tab discards them.',
          confirmLabel: 'Discard changes',
          danger: true,
          onConfirm: () => {
            // The tab may have moved while the question was open; find it again.
            const groups = get().groups
            for (const [at, current] of groups.entries()) {
              const position = current.tabs.findIndex((item) => sameTab(item, tab))
              if (position !== -1) {
                removeTab(at, position)
                return
              }
            }
          }
        })
        return
      }
      removeTab(group, index)
    },

    moveTab(fromGroup, fromIndex, toGroup, toIndex) {
      set((state) => {
        const source = state.groups[fromGroup]
        const tab = source?.tabs[fromIndex]
        if (!source || !tab) return state
        let groups = state.groups.map((group) => ({ ...group, tabs: group.tabs.slice() }))
        // Dropping on a group that does not exist yet creates the second group.
        if (toGroup >= groups.length) {
          if (groups.length >= 2) return state
          groups.push({ tabs: [], active: 0 })
          toGroup = groups.length - 1
        }
        groups[fromGroup]!.tabs.splice(fromIndex, 1)
        const target = groups[toGroup]!
        const at = Math.max(0, Math.min(fromGroup === toGroup && toIndex > fromIndex ? toIndex - 1 : toIndex, target.tabs.length))
        target.tabs.splice(at, 0, tab)
        target.active = at
        const sourceGroup = groups[fromGroup]!
        if (fromGroup !== toGroup) {
          // The tab left this group: the one after it (or the new last one) becomes active.
          const shifted = sourceGroup.active > fromIndex ? sourceGroup.active - 1 : sourceGroup.active
          sourceGroup.active = Math.min(shifted, Math.max(0, sourceGroup.tabs.length - 1))
        }
        let focusedGroup = toGroup
        if (sourceGroup.tabs.length === 0 && groups.length > 1) {
          groups = groups.filter((_, index) => index !== fromGroup)
          focusedGroup = groups.indexOf(target)
        }
        return { groups, focusedGroup }
      })
      persist()
    },

    focusGroup(group) {
      if (group !== get().focusedGroup && get().groups[group]) {
        set({ focusedGroup: group })
        persist()
      }
    },

    splitEditor() {
      const { groups, focusedGroup } = get()
      if (groups.length >= 2) {
        // Already split: move focus to the other group, which is what Split means here.
        get().focusGroup(focusedGroup === 0 ? 1 : 0)
        return
      }
      const group = groups[0]!
      if (group.tabs.length <= 1) {
        set({ groups: [group, { tabs: [], active: 0 }], focusedGroup: 1 })
      } else {
        get().moveTab(0, group.active, 1, 0)
      }
      persist()
    },

    setBuffer(key, text) {
      set((state) => {
        const doc = state.docs[key]
        if (!doc || doc.buffer === text) return state
        return { docs: { ...state.docs, [key]: { ...doc, buffer: text } } }
      })
    },

    async save(key) {
      const doc = get().docs[key]
      if (!doc || !isDirty(doc) || get().saving[key]) return
      const content = doc.buffer
      set((state) => ({ saving: { ...state.saving, [key]: true } }))
      try {
        const written = await conflictAware(doc.rootId, doc.path, content, doc.hash)
        if (written === 'conflict') {
          // The file changed on disk while it was open. Nothing was written; the
          // editor now knows the disk version, so saving again replaces it on purpose.
          const disk = await api.workspace.readFile(doc.rootId, doc.path).catch(() => null)
          set((state) => {
            const current = state.docs[key]
            return current && disk ? { docs: { ...state.docs, [key]: { ...current, saved: disk.content, size: disk.size, hash: disk.hash } } } : state
          })
          useApp.getState().toast('error', `Not saved: ${doc.name} changed on disk since you opened it. Save again to replace that version with yours, or Revert to load it.`)
          return
        }
        set((state) => {
          const current = state.docs[key]
          if (!current) return state
          // Typing that happened during the write stays in the buffer.
          return { docs: { ...state.docs, [key]: { ...current, saved: written.content, size: written.size, hash: written.hash } } }
        })
        useApp.getState().toast('success', `Saved ${doc.name}.`)
      } catch (error) {
        logError('workspace.writeFile', error)
        useApp.getState().toast('error', errorMessage(error))
      } finally {
        set((state) => {
          const { [key]: _done, ...saving } = state.saving
          return { saving }
        })
      }
    },

    revert(key) {
      set((state) => {
        const doc = state.docs[key]
        return doc ? { docs: { ...state.docs, [key]: { ...doc, buffer: doc.saved } } } : state
      })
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
        const target = focusedComposer()
        const current = composer.attachments[target] ?? []
        if (current.length >= 16) {
          useApp.getState().toast('error', 'You can attach up to 16 files to one message.')
          return
        }
        composer.setAttachments(target, [...current, attachment])
        composer.focus(target)
        // The agent pane must be visible for the attachment to be seen and sent.
        workbench.showAgent()
        useApp.getState().toast('success', `Added ${attachment.name} to the session.`)
      } catch (error) {
        logError('workspace.addFileToChat', error)
        useApp.getState().toast('error', errorMessage(error))
      }
    },

    addSelectionToChat(key, fromLine, toLine, text) {
      const doc = get().docs[key]
      if (!doc || text.trim().length === 0) return
      const root = get().roots[doc.rootId]
      const where = fromLine === toLine ? `line ${fromLine}` : `lines ${fromLine}-${toLine}`
      const fence = text.includes('```') ? '~~~~' : '```'
      const quote = `\`${root ? `${root.name}/` : ''}${doc.path}\` ${where}:\n${fence}${doc.name.includes('.') ? (doc.name.split('.').pop() ?? '') : ''}\n${text.replace(/\n$/, '')}\n${fence}`
      const target = focusedComposer()
      useComposer.getState().append(target, quote)
      useComposer.getState().focus(target)
      // The agent pane must be visible for the quote to be seen and sent.
      workbench.showAgent()
    },

    openInstructions(rootId) {
      showTab({ kind: 'instructions', rootId })
      showEditor()
    },

    async analyzeFile(rootId, path) {
      set({ analysisLoading: true })
      showAnalysis()
      try {
        set({ analysis: await api.analysis.analyzePath(rootId, path) })
      } catch (error) {
        logError('analysis.analyzePath', error)
        useApp.getState().toast('error', errorMessage(error))
      } finally {
        set({ analysisLoading: false })
      }
    },

    async analyzeRoot(rootId) {
      set({ analysisLoading: true })
      showAnalysis()
      try {
        set({ analysis: await api.analysis.digest(rootId) })
      } catch (error) {
        logError('analysis.digest', error)
        useApp.getState().toast('error', errorMessage(error))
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
        if (report) {
          set({ analysis: report })
          showAnalysis()
        }
      } catch (error) {
        logError('analysis.pick', error)
        useApp.getState().toast('error', errorMessage(error))
      } finally {
        set({ analysisLoading: false })
      }
    },

    explainAnalysis() {
      const report = get().analysis
      if (!report) return
      // The explanation is a session: the agents workbench is where it is read.
      useApp.getState().updateLayout((layout) => ({ ...layout, workbench: 'agents' }))
      void useChat.getState().startAnalysisChat(report)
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
      set((state) => ({ search: { ...state.search, query, loading: true, error: null } }))
      try {
        const hits = await api.workspace.search(rootId, query)
        if (get().search.query === query) set({ search: { query, hits, loading: false, error: null } })
      } catch (error) {
        logError('workspace.search', error)
        if (get().search.query === query) set({ search: { query, hits: [], loading: false, error: errorMessage(error) } })
      }
    },

    clearSearch() {
      set({ search: { query: '', hits: [], loading: false, error: null }, codeSearch: { query: '', response: null, loading: false, error: null } })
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

    async proposeEdit(path, next, rootId, conversationId) {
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
        pendingEdit: { rootId: targetRoot, rootName: root?.name ?? 'workspace', path, original, next, isNew, hash, conversationId: conversationId ?? null }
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
        // An open, unchanged tab of the file shows the new content; unsaved work is never replaced.
        const key = docKey(edit.rootId, edit.path)
        const open = get().docs[key]
        if (open && !isDirty(open)) set((state) => ({ docs: { ...state.docs, [key]: toDoc(edit.rootId, edit.path, written) } }))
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
