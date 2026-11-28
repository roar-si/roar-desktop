import { create } from 'zustand'
import type { Layout, Workbench } from '@shared/schemas'
import { closeTile, forgetSession, promoteDraft, restoreTiles, showSession, splitWith, swapTiles, type TileLayout, type TileSession } from '@/lib/tiles'
import { useApp } from './app'
import { useChat } from './chat'
import { composerKey, useComposer } from './composer'

/** What is being dragged across the workbench, so drop targets can light up. */
export type DragItem = { kind: 'session'; session: string } | { kind: 'tile'; index: number } | null

interface WorkbenchUi {
  drag: DragItem
  /** Asks a tile to scroll to a tool call of its session (from the activity list). */
  scrollRequest: { session: string; callId: string; tick: number } | null
  /**
   * The review is open but not on screen: the workbench is too narrow to dock
   * it, so it collapses to the rail instead of covering the tiles. The rail's
   * Show review button, Ctrl+Shift+R and the title bar force it back open.
   */
  reviewSuppressed: boolean
  /** The user explicitly asked for the floating review in a narrow workbench. */
  reviewForced: boolean
  /**
   * The agent pane is open but not on screen: the editor is too narrow to dock
   * it, so it collapses to the rail instead of covering the editor groups.
   */
  agentSuppressed: boolean
  /** The user explicitly asked for the floating agent in a narrow editor. */
  agentForced: boolean
  setDrag(drag: DragItem): void
  scrollToCall(session: string, callId: string): void
  setReviewSuppressed(suppressed: boolean): void
  setReviewForced(forced: boolean): void
  setAgentSuppressed(suppressed: boolean): void
  setAgentForced(forced: boolean): void
}

/** Short-lived interaction state; nothing here is saved. */
export const useWorkbenchUi = create<WorkbenchUi>((set) => ({
  drag: null,
  scrollRequest: null,
  reviewSuppressed: false,
  reviewForced: false,
  agentSuppressed: false,
  agentForced: false,
  setDrag(drag) {
    set({ drag })
  },
  scrollToCall(session, callId) {
    set((state) => ({ scrollRequest: { session, callId, tick: (state.scrollRequest?.tick ?? 0) + 1 } }))
  },
  setReviewSuppressed(reviewSuppressed) {
    set({ reviewSuppressed })
  },
  setReviewForced(reviewForced) {
    set({ reviewForced })
  },
  setAgentSuppressed(agentSuppressed) {
    set({ agentSuppressed })
  },
  setAgentForced(agentForced) {
    set({ agentForced })
  }
}))

export function useLayout<T>(select: (layout: Layout) => T): T {
  return useApp((state) => select(state.settings.layout))
}

/** Whether the review is actually on screen, including the narrow workbench. */
export function useReviewVisible(): boolean {
  const reviewOpen = useLayout((layout) => layout.agents.reviewOpen)
  const suppressed = useWorkbenchUi((state) => state.reviewSuppressed)
  return reviewOpen && !suppressed
}

/** Whether the editor's agent pane is actually on screen. */
export function useAgentVisible(): boolean {
  const agentOpen = useLayout((layout) => layout.editor.agentOpen)
  const suppressed = useWorkbenchUi((state) => state.agentSuppressed)
  return agentOpen && !suppressed
}

function changeTiles(change: (tiles: TileLayout) => TileLayout): void {
  useApp.getState().updateLayout((layout) => {
    const agents = change(layout.agents)
    return agents === layout.agents ? layout : { ...layout, agents }
  })
}

/**
 * Brings a session's composer on screen: the inline approvals live there, so a
 * held command must be visible to be answered. In the agents workbench the
 * tile showing the session is focused (a tile is opened for it when none is);
 * in the editor the agent pane shows the focused session.
 */
function surfaceSession(session: string): void {
  if (useApp.getState().settings.layout.workbench === 'editor') workbench.showAgent()
  else workbench.split(session)
  if (useChat.getState().activeId !== session) void useChat.getState().open(session)
}

/** Makes a session the focused one; the tile showing it takes focus through the sync below. */
function activate(session: TileSession): void {
  const chat = useChat.getState()
  if (session === null) chat.focusDraft()
  else if (chat.activeId !== session) void chat.open(session)
}

export const workbench = {
  set(next: Workbench): void {
    useApp.getState().updateLayout((layout) => (layout.workbench === next ? layout : { ...layout, workbench: next }))
  },
  toggle(): void {
    workbench.set(useApp.getState().settings.layout.workbench === 'agents' ? 'editor' : 'agents')
  },
  setSidebarWidth(width: number): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, sidebarWidth: Math.round(width) }))
  },

  /** Focuses a tile: its session becomes the one the workbench acts on. */
  focusTile(index: number): void {
    const tiles = useApp.getState().settings.layout.agents.tiles
    if (index < 0 || index >= tiles.length) return
    changeTiles((layout) => (layout.focused === index ? layout : { ...layout, focused: index }))
    activate(tiles[index]!)
  },
  /** Opens a session (or the draft) in a new tile beside the focused one. */
  split(session: TileSession = null, after?: number): void {
    const hadDraft = useApp.getState().settings.layout.agents.tiles.includes(null)
    changeTiles((layout) => splitWith(layout, session, after))
    const { tiles, focused } = useApp.getState().settings.layout.agents
    const shown = tiles[focused] ?? null
    // A new draft tile starts from a fresh draft; an existing one keeps what was typed.
    if (shown === null && !hadDraft) useChat.getState().newChat()
    else activate(shown)
    if (shown === null) useComposer.getState().focus(composerKey(null))
  },
  /** Shows a session in a specific tile (a session dropped onto it). */
  openInTile(session: string, index: number): void {
    changeTiles((layout) => {
      const existing = layout.tiles.indexOf(session)
      if (existing !== -1) return { ...layout, focused: existing }
      const tiles = layout.tiles.slice()
      if (index < 0 || index >= tiles.length) return layout
      tiles[index] = session
      return { ...layout, tiles, focused: index }
    })
    activate(session)
  },
  closeTile(index: number): void {
    changeTiles((layout) => closeTile(layout, index))
    const { tiles, focused } = useApp.getState().settings.layout.agents
    activate(tiles[focused] ?? null)
  },
  swapTiles(from: number, to: number): void {
    changeTiles((layout) => swapTiles(layout, from, to))
  },
  toggleMaximize(): void {
    changeTiles((layout) => ({ ...layout, maximized: layout.tiles.length > 1 && !layout.maximized }))
  },
  setRatios(ratios: { columnRatio?: number; rowRatio?: number }): void {
    changeTiles((layout) => ({ ...layout, ...ratios }))
  },
  toggleReview(open?: boolean): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, agents: { ...layout.agents, reviewOpen: open ?? !layout.agents.reviewOpen } }))
  },
  /** Opens the review, including an empty floating one the narrow workbench would keep collapsed. */
  showReview(): void {
    const ui = useWorkbenchUi.getState()
    if (ui.reviewSuppressed) ui.setReviewForced(true)
    workbench.toggleReview(true)
  },
  /** Toggles the review as the user sees it, not just the saved open flag. */
  toggleReviewVisible(): void {
    const ui = useWorkbenchUi.getState()
    if (useApp.getState().settings.layout.agents.reviewOpen && !ui.reviewSuppressed) {
      workbench.toggleReview(false)
      return
    }
    if (ui.reviewSuppressed) ui.setReviewForced(true)
    workbench.toggleReview(true)
  },
  setReviewWidth(width: number): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, agents: { ...layout.agents, reviewWidth: Math.round(width) } }))
  },
  toggleAgentPane(open?: boolean): void {
    const next = open ?? !useApp.getState().settings.layout.editor.agentOpen
    useApp.getState().updateLayout((layout) => (layout.editor.agentOpen === next ? layout : { ...layout, editor: { ...layout.editor, agentOpen: next } }))
  },
  /** Opens the agent pane, including a floating one the narrow editor would keep collapsed. */
  showAgent(): void {
    const ui = useWorkbenchUi.getState()
    if (ui.agentSuppressed) ui.setAgentForced(true)
    workbench.toggleAgentPane(true)
  },
  /** Toggles the agent pane as the user sees it, not just the saved open flag. */
  toggleAgentVisible(): void {
    const ui = useWorkbenchUi.getState()
    if (useApp.getState().settings.layout.editor.agentOpen && !ui.agentSuppressed) {
      workbench.toggleAgentPane(false)
      return
    }
    if (ui.agentSuppressed) ui.setAgentForced(true)
    workbench.toggleAgentPane(true)
  },
  setAgentWidth(width: number): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, editor: { ...layout.editor, agentWidth: Math.round(width) } }))
  },
  setGroupRatio(ratio: number): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, editor: { ...layout.editor, groupRatio: ratio } }))
  }
}

let started = false

/**
 * Restores the stored tiles against the sessions that exist and keeps the
 * tiles and the chat store agreeing from then on: the focused tile shows the
 * focused session, a started draft stays in its tile, and a deleted session
 * leaves the workbench. Runs once, after both stores have loaded.
 */
export async function startWorkbench(): Promise<void> {
  if (started) return
  started = true
  const chat = useChat.getState()
  const known = new Set(chat.metas.map((meta) => meta.id))
  changeTiles((layout) => restoreTiles(layout, (id) => known.has(id)))
  const { tiles, focused } = useApp.getState().settings.layout.agents
  // Every restored session is loaded so its tile can render; the focused one becomes active.
  await Promise.all(tiles.map((session) => (session ? chat.load(session) : Promise.resolve(true))))
  const session = tiles[focused] ?? null
  if (session) await chat.open(session)

  useChat.subscribe((state, previous) => {
    if (state.promotedDraft !== previous.promotedDraft && state.promotedDraft) {
      const promoted = state.promotedDraft
      changeTiles((layout) => promoteDraft(layout, promoted))
    }
    if (state.approvals !== previous.approvals) {
      // A newly held command must be answerable on screen; its composer hosts the prompt.
      for (const item of state.approvals) if (!previous.approvals.includes(item)) surfaceSession(item.conversationId)
    }
    if (state.activeId !== previous.activeId) {
      const active = state.activeId
      changeTiles((layout) => showSession(layout, active))
    }
    if (state.metas !== previous.metas) {
      // A session gone from the list and not in memory was deleted.
      const listed = new Set(state.metas.map((meta) => meta.id))
      for (const tile of useApp.getState().settings.layout.agents.tiles) {
        if (tile && !listed.has(tile) && !state.conversations[tile]) changeTiles((layout) => forgetSession(layout, tile))
      }
    }
  })
}
