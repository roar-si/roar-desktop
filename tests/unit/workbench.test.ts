import { describe, expect, it, vi } from 'vitest'
import { buildHunks, revertHunks } from '@/lib/hunks'
import { closeTile, forgetSession, promoteDraft, restoreTiles, showSession, splitWith, swapTiles, tileAreas, type TileLayout } from '@/lib/tiles'
import type { EditorDoc, EditorGroup, TabRef } from '@/store/workspace'
import { isPending, pendingReviewCount, threadReviews, withDecision } from '@shared/review'
import { DEFAULT_LAYOUT, DEFAULT_SETTINGS, layoutSchema, settingsSchema, type Conversation, type Message } from '@shared/schemas'

const layout = (tiles: TileLayout['tiles'], focused = 0): TileLayout => ({ ...DEFAULT_LAYOUT.agents, tiles, focused })

describe('hunks', () => {
  const before = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n'
  const after = 'one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n'

  it('splits a diff into separate hunks with context and positions', () => {
    const diff = buildHunks(before, after)
    expect(diff.hunks).toHaveLength(2)
    expect(diff.added).toBe(2)
    expect(diff.removed).toBe(1)
    const [first, second] = diff.hunks
    expect(first!.changes.map((line) => `${line.type}:${line.text}`)).toEqual(['del:two', 'add:TWO'])
    expect(first!.before.map((line) => line.text)).toEqual(['one'])
    expect(first!.after.map((line) => line.text)).toEqual(['three', 'four', 'five'])
    expect(first!.newStart).toBe(2)
    expect(second!.changes.map((line) => `${line.type}:${line.text}`)).toEqual(['add:eleven'])
    expect(second!.newStart).toBe(11)
  })

  it('takes back exactly the chosen hunks and keeps trailing newlines', () => {
    expect(revertHunks(before, after, new Set([0]))).toBe('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n')
    expect(revertHunks(before, after, new Set([1]))).toBe('one\nTWO\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n')
    expect(revertHunks(before, after, new Set([0, 1]))).toBe(before)
    expect(revertHunks(before, after, new Set())).toBe(after)
  })

  it('handles a created file and a file without a final newline', () => {
    expect(buildHunks('', 'a\nb').hunks).toHaveLength(1)
    expect(revertHunks('', 'a\nb', new Set([0]))).toBe('')
    expect(revertHunks('x', 'y', new Set([0]))).toBe('x')
    expect(buildHunks('same\n', 'same\n').hunks).toHaveLength(0)
  })
})

describe('tile layout', () => {
  it('shows a session in the focused tile, or focuses the tile already showing it', () => {
    const start = layout(['a', 'b'], 0)
    expect(showSession(start, 'b')).toMatchObject({ tiles: ['a', 'b'], focused: 1 })
    expect(showSession(start, 'c')).toMatchObject({ tiles: ['c', 'b'], focused: 0 })
    expect(showSession(layout(['a', null], 0), null)).toMatchObject({ tiles: ['a', null], focused: 1 })
  })

  it('splits up to four tiles, never duplicating a session', () => {
    let current = layout(['a'])
    current = splitWith(current, 'b')
    expect(current).toMatchObject({ tiles: ['a', 'b'], focused: 1 })
    current = splitWith(current, null, 0)
    expect(current).toMatchObject({ tiles: ['a', null, 'b'], focused: 1 })
    current = splitWith(current, 'a')
    expect(current).toMatchObject({ tiles: ['a', null, 'b'], focused: 0 })
    current = splitWith(current, 'd')
    expect(current.tiles).toHaveLength(4)
    // Full: the session replaces the focused tile instead.
    expect(splitWith(current, 'e').tiles).toHaveLength(4)
    expect(splitWith(current, 'e').tiles).toContain('e')
  })

  it('closes tiles, keeping focus on a neighbour and never leaving zero tiles', () => {
    expect(closeTile(layout(['a', 'b', 'c'], 2), 2)).toMatchObject({ tiles: ['a', 'b'], focused: 1 })
    expect(closeTile(layout(['a', 'b', 'c'], 2), 0)).toMatchObject({ tiles: ['b', 'c'], focused: 1 })
    expect(closeTile(layout(['a']), 0)).toMatchObject({ tiles: [null], focused: 0 })
    expect(closeTile({ ...layout(['a', 'b']), maximized: true }, 0).maximized).toBe(false)
  })

  it('swaps tiles with focus following the moved tile', () => {
    expect(swapTiles(layout(['a', 'b', 'c'], 0), 0, 2)).toMatchObject({ tiles: ['c', 'b', 'a'], focused: 2 })
    expect(swapTiles(layout(['a', 'b']), 0, 5)).toMatchObject({ tiles: ['a', 'b'] })
  })

  it('promotes the draft tile to the new session and forgets deleted sessions', () => {
    expect(promoteDraft(layout(['a', null], 0), 'n')).toMatchObject({ tiles: ['a', 'n'], focused: 0 })
    expect(promoteDraft(layout(['a']), 'n')).toMatchObject({ tiles: ['a'] })
    expect(forgetSession(layout(['a', 'b'], 1), 'b')).toMatchObject({ tiles: ['a'], focused: 0 })
    expect(forgetSession(layout(['a']), 'a')).toMatchObject({ tiles: [null] })
  })

  it('restores a stored arrangement against the sessions that still exist', () => {
    const restored = restoreTiles(layout(['gone', 'a', 'a', null, null], 4), (id) => id === 'a')
    expect(restored).toMatchObject({ tiles: ['a', null], focused: 1 })
    expect(restoreTiles(layout(['gone']), () => false)).toMatchObject({ tiles: [null], focused: 0 })
    // A deleted session before the focused one moves it left; focus follows the session, not the index.
    expect(restoreTiles(layout(['gone', 'b', 'c'], 1), (id) => id !== 'gone')).toMatchObject({ tiles: ['b', 'c'], focused: 0 })
    // The focused session itself was deleted: focus stays near where it was.
    expect(restoreTiles(layout(['a', 'gone', 'c'], 1), (id) => id !== 'gone')).toMatchObject({ tiles: ['a', 'c'], focused: 1 })
  })

  it('places tiles in reading order', () => {
    expect(tileAreas(3)).toEqual([
      { column: 1, row: 1, rowSpan: 2 },
      { column: 2, row: 1, rowSpan: 1 },
      { column: 2, row: 2, rowSpan: 1 }
    ])
    expect(tileAreas(4).map((area) => `${area.column},${area.row}`)).toEqual(['1,1', '2,1', '1,2', '2,2'])
  })
})

describe('layout settings', () => {
  it('falls back field by field, so one bad value never resets the rest', () => {
    const parsed = layoutSchema.parse({
      workbench: 'editor',
      sidebarWidth: 9999,
      agents: { tiles: ['a', 'b'], focused: 1, columnRatio: 3 },
      editor: { roots: ['/x'], groups: 'nonsense' }
    })
    expect(parsed.workbench).toBe('editor')
    expect(parsed.sidebarWidth).toBe(DEFAULT_LAYOUT.sidebarWidth)
    expect(parsed.agents.tiles).toEqual(['a', 'b'])
    expect(parsed.agents.focused).toBe(1)
    expect(parsed.agents.columnRatio).toBe(0.5)
    expect(parsed.editor.roots).toEqual(['/x'])
    expect(parsed.editor.groups).toEqual([{ tabs: [], active: 0 }])
  })

  it('trims too many saved folders and tabs instead of forgetting them all', () => {
    const roots = Array.from({ length: 20 }, (_, i) => `/folder-${i}`)
    const tabs = Array.from({ length: 45 }, (_, i) => ({ root: '/folder-19', path: `file-${i}.ts` }))
    const parsed = layoutSchema.parse({ editor: { roots, groups: [{ tabs, active: 0 }] } })
    expect(parsed.editor.roots).toEqual(roots.slice(-16))
    expect(parsed.editor.groups[0]!.tabs).toHaveLength(40)
    expect(parsed.editor.groups[0]!.tabs[0]!.path).toBe('file-0.ts')
  })

  it('keeps the other settings when the stored layout is invalid or missing', () => {
    const { layout: _omit, ...older } = DEFAULT_SETTINGS
    const fromOlderVersion = settingsSchema.safeParse({ ...older, theme: 'dark' })
    expect(fromOlderVersion.success && fromOlderVersion.data.layout).toEqual(DEFAULT_LAYOUT)
    const broken = settingsSchema.safeParse({ ...DEFAULT_SETTINGS, theme: 'light', layout: 42 })
    expect(broken.success).toBe(true)
    expect(broken.success && broken.data.theme).toBe('light')
  })
})

describe('session review', () => {
  const message = (id: string, parentId: string | null, role: 'user' | 'assistant', extra: Partial<Message> = {}): Message => ({
    id,
    parentId,
    role,
    content: role,
    createdAt: 0,
    status: 'complete',
    ...extra
  })
  const reviewed = (id: string, files: Array<{ path: string; decision?: 'kept' | 'restored' | 'removed' }>): Partial<Message> => ({
    verification: {
      status: 'unverified',
      headline: '',
      changedFiles: [],
      changedCount: 0,
      checks: [],
      review: { id, files: files.map((file) => ({ created: false, ...file })) }
    } as unknown as Message['verification']
  })
  const conversation: Conversation = {
    id: 'c',
    title: 't',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    model: null,
    systemPrompt: '',
    personaId: null,
    projectId: null,
    params: { temperature: null, topP: null, maxTokens: null, reasoningEffort: 'default' },
    agent: true,
    messages: {
      u1: message('u1', null, 'user'),
      a1: message('a1', 'u1', 'assistant', reviewed('r1', [{ path: '/w/a.ts' }, { path: '/w/b.ts', decision: 'kept' }])),
      u2: message('u2', 'a1', 'user'),
      a2: message('a2', 'u2', 'assistant'),
      u3: message('u3', 'a2', 'user'),
      a3: message('a3', 'u3', 'assistant', reviewed('r3', [{ path: '/w/c.ts' }]))
    },
    leafId: 'a3',
    folds: []
  }

  it('lists the replies that changed files on the shown branch, numbered by turn', () => {
    const turns = threadReviews(conversation)
    expect(turns.map((turn) => [turn.messageId, turn.reviewId, turn.turn, turn.files.length])).toEqual([
      ['a1', 'r1', 1, 2],
      ['a3', 'r3', 3, 1]
    ])
    expect(pendingReviewCount(conversation)).toBe(2)
    // Another branch only counts its own replies.
    expect(threadReviews(conversation, 'a1')).toHaveLength(1)
  })

  it('records a decision on one file and leaves the others pending', () => {
    const decided = withDecision(conversation.messages['a1']!, '/w/a.ts', 'restored')
    const files = decided.verification!.review!.files
    expect(files.map((file) => file.decision)).toEqual(['restored', 'kept'])
    expect(files.filter(isPending)).toHaveLength(0)
    expect(withDecision(conversation.messages['a2']!, '/w/a.ts', 'kept')).toBe(conversation.messages['a2'])
  })
})

describe('closing reads the editor text that has not reached the store yet', () => {
  /** The editor reports typing after a debounce; the store test stands in for its flush. */
  function stubWindow(): void {
    vi.stubGlobal('window', {
      roar: {},
      setTimeout: (handler: () => void, delay?: number) => setTimeout(handler, delay),
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
      requestAnimationFrame: (handler: () => void) => {
        handler()
        return 1
      },
      cancelAnimationFrame: () => {}
    })
  }

  async function freshStores(): Promise<{
    workspace: typeof import('@/store/workspace')
    app: typeof import('@/store/app')
    pending: typeof import('@/lib/pendingEditors')
  }> {
    vi.resetModules()
    const pending = await import('@/lib/pendingEditors')
    const workspace = await import('@/store/workspace')
    const app = await import('@/store/app')
    return { workspace, app, pending }
  }

  /** A file already saved on disk, with nothing unsaved in the store yet. */
  function openFile(key: string, tab: TabRef): { docs: Record<string, EditorDoc>; groups: EditorGroup[]; focusedGroup: number } {
    const doc: EditorDoc = { key, rootId: 'root-1', path: 'a.txt', name: 'a.txt', size: 2, text: true, truncated: false, saved: 'a\n', hash: 'h', buffer: 'a\n' }
    return { docs: { [key]: doc }, groups: [{ tabs: [tab], active: 0 }], focusedGroup: 0 }
  }

  it('asks before closing a tab whose live editor text is still debounced', async () => {
    stubWindow()
    try {
      const { workspace, app, pending } = await freshStores()
      const key = 'root-1:a.txt'
      workspace.useWorkspace.setState(openFile(key, { kind: 'file', key }))
      const asked: string[] = []
      app.useApp.setState({ ask: (request) => asked.push(request.title) })
      const unregister = pending.registerPendingEditor(() => workspace.useWorkspace.getState().setBuffer(key, 'a\nbc'))
      workspace.useWorkspace.getState().closeTab(0, 0)
      unregister()
      expect(asked).toEqual(['Close a.txt?'])
      expect(workspace.useWorkspace.getState().docs[key]?.buffer).toBe('a\nbc')
      expect(workspace.useWorkspace.getState().groups[0]?.tabs).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('closes a clean tab with nothing pending without asking', async () => {
    stubWindow()
    try {
      const { workspace, app } = await freshStores()
      const key = 'root-1:a.txt'
      workspace.useWorkspace.setState(openFile(key, { kind: 'file', key }))
      let asked = 0
      app.useApp.setState({ ask: () => { asked++ }, updateLayout: () => {} })
      workspace.useWorkspace.getState().closeTab(0, 0)
      expect(asked).toBe(0)
      expect(workspace.useWorkspace.getState().groups[0]?.tabs).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('asks before closing a folder whose live editor text is still debounced', async () => {
    stubWindow()
    try {
      const { workspace, app, pending } = await freshStores()
      const key = 'root-1:a.txt'
      workspace.useWorkspace.setState(openFile(key, { kind: 'file', key }))
      let toasted = ''
      app.useApp.setState({ toast: (_kind, message) => { toasted = message } })
      const unregister = pending.registerPendingEditor(() => workspace.useWorkspace.getState().setBuffer(key, 'a\nbc'))
      workspace.useWorkspace.getState().closeRoot('root-1')
      unregister()
      expect(toasted).toContain('Save or revert')
      expect(workspace.useWorkspace.getState().docs[key]?.buffer).toBe('a\nbc')
      expect(workspace.useWorkspace.getState().groups[0]?.tabs).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
