import { create } from 'zustand'
import type { BrowserEvent, BrowserState, ConsoleEntry, ElementInfo, NetworkEntry, SourceLocation } from '@shared/browser'
import type { Layout } from '@shared/schemas'
import { api, errorMessage, logError, uid } from '@/lib/utils'
import { useApp } from './app'

/** Kept per tab in the UI; the main process keeps its own, larger buffers. */
const MAX_CONSOLE = 1_000
const MAX_NETWORK = 1_500

export interface Selection {
  key: string
  element: ElementInfo
  /** Source locations found in the workspace (null while looking, absent before). */
  sources?: SourceLocation[] | null
}

export interface Frame {
  tabId: string
  src: string
  width: number
  height: number
}

interface BrowserStore {
  state: BrowserState | null
  console: Record<string, ConsoleEntry[]>
  network: Record<string, NetworkEntry[]>
  /** Elements chosen in Design Mode, in the order they were picked. */
  selection: Selection[]
  /** The latest frame of a mirrored page. */
  frame: Frame | null
  /** Asks the address bar to take focus; the tick makes a repeat count. */
  focusAddress: number
  /** The screenshot being annotated, as a data URL. */
  annotating: { src: string; url: string; width: number; height: number } | null
  started: boolean

  start(): void
  refresh(): Promise<void>
  loadTab(tabId: string): Promise<void>
  addSelection(element: ElementInfo): void
  removeSelection(key: string): void
  clearSelection(): void
  setSources(key: string, sources: SourceLocation[] | null): void
  annotate(): Promise<void>
  closeAnnotation(): void
}

function upsert(list: NetworkEntry[], updates: NetworkEntry[]): NetworkEntry[] {
  const byId = new Map(list.map((entry) => [entry.id, entry]))
  for (const entry of updates) byId.set(entry.id, entry)
  return [...byId.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_NETWORK)
}

/** Handlers for keys pressed while a page has the keyboard (set by the app's shortcut layer). */
let keyHandler: ((key: string) => void) | null = null
export function onBrowserKey(handler: (key: string) => void): void {
  keyHandler = handler
}

export const useBrowser = create<BrowserStore>((set, get) => ({
  state: null,
  console: {},
  network: {},
  selection: [],
  frame: null,
  focusAddress: 0,
  annotating: null,
  started: false,

  start() {
    if (get().started) return
    set({ started: true })
    api.browser.onEvent((event: BrowserEvent) => {
      switch (event.type) {
        case 'state': {
          const known = new Set(event.state.tabs.map((tab) => tab.id))
          set((current) => ({
            state: event.state,
            // Buffers of closed tabs are dropped with them.
            console: Object.fromEntries(Object.entries(current.console).filter(([id]) => known.has(id))),
            network: Object.fromEntries(Object.entries(current.network).filter(([id]) => known.has(id))),
            frame: current.frame && known.has(current.frame.tabId) ? current.frame : null
          }))
          return
        }
        case 'console':
          set((current) => ({ console: { ...current.console, [event.tabId]: [...(current.console[event.tabId] ?? []), ...event.entries].slice(-MAX_CONSOLE) } }))
          return
        case 'network':
          set((current) => ({ network: { ...current.network, [event.tabId]: upsert(current.network[event.tabId] ?? [], event.entries) } }))
          return
        case 'frame':
          set({ frame: { tabId: event.tabId, src: `data:image/jpeg;base64,${event.data}`, width: event.width, height: event.height } })
          return
        case 'picked':
          get().addSelection(event.element)
          return
        case 'key':
          if (event.key === 'focus-address') set((current) => ({ focusAddress: current.focusAddress + 1 }))
          else keyHandler?.(event.key)
          return
        case 'reveal': {
          const app = useApp.getState()
          if (!app.settings.layout.browser.open) app.updateLayout((layout) => ({ ...layout, browser: { ...layout.browser, open: true } }))
          return
        }
      }
    })
    void get().refresh()
  },

  async refresh() {
    try {
      let state = await api.browser.state()
      // Roar's own profiles start with the pane, reopening the tabs of the last launch. The user's
      // Chrome asks them to allow each connection, so it connects only when they ask.
      if (state.connection.state === 'idle' && (state.profile === 'roar' || state.profile === 'private')) state = await api.browser.connect()
      set({ state })
      if (state.activeTab) await get().loadTab(state.activeTab)
    } catch (error) {
      logError('browser.state', error)
    }
  },

  async loadTab(tabId) {
    try {
      const [consoleEntries, networkEntries] = await Promise.all([api.browser.console(tabId), api.browser.network(tabId)])
      set((current) => ({ console: { ...current.console, [tabId]: consoleEntries.slice(-MAX_CONSOLE) }, network: { ...current.network, [tabId]: networkEntries.slice(-MAX_NETWORK) } }))
    } catch (error) {
      logError('browser.loadTab', error)
    }
  },

  addSelection(element) {
    set((current) => {
      if (current.selection.some((item) => item.element.selector === element.selector)) return current
      return { selection: [...current.selection, { key: uid(), element }] }
    })
  },
  removeSelection(key) {
    set((current) => ({ selection: current.selection.filter((item) => item.key !== key) }))
  },
  clearSelection() {
    set({ selection: [] })
  },
  setSources(key, sources) {
    set((current) => ({ selection: current.selection.map((item) => (item.key === key ? { ...item, sources } : item)) }))
  },

  async annotate() {
    const state = get().state
    if (!state?.activeTab) return
    try {
      const capture = await api.browser.capture(state.activeTab, false)
      const src = await api.browser.readCapture(capture.path)
      set({ annotating: { src, url: capture.url, width: capture.width, height: capture.height } })
    } catch (error) {
      useApp.getState().toast('error', `Could not capture the page: ${errorMessage(error)}`)
    }
  },
  closeAnnotation() {
    set({ annotating: null })
  }
}))

/** The active tab's info, or null. */
export function activeTab(state: BrowserState | null) {
  if (!state?.activeTab) return null
  return state.tabs.find((tab) => tab.id === state.activeTab) ?? null
}

function setBrowserLayout(change: (layout: Layout['browser']) => Partial<Layout['browser']>): void {
  useApp.getState().updateLayout((layout) => ({ ...layout, browser: { ...layout.browser, ...change(layout.browser) } }))
}

/** Opens, docks and sizes the browser pane and its inspector (saved with the layout). */
export const browserPane = {
  toggle(open?: boolean): void {
    setBrowserLayout((browser) => ({ open: open ?? !browser.open }))
  },
  setDock(dock: 'right' | 'bottom'): void {
    setBrowserLayout(() => ({ dock }))
  },
  setSize(size: number): void {
    setBrowserLayout(() => ({ size: Math.round(size) }))
  },
  toggleInspector(open?: boolean, tab?: 'console' | 'network' | 'design'): void {
    setBrowserLayout((browser) => ({ inspectorOpen: open ?? !browser.inspectorOpen, ...(tab ? { inspectorTab: tab } : {}) }))
  },
  setInspectorHeight(height: number): void {
    setBrowserLayout(() => ({ inspectorHeight: Math.round(height) }))
  }
}

