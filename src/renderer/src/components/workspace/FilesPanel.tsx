import {
  Boxes,
  ChevronDown,
  FolderOpen,
  FolderPlus,
  FolderTree,
  PanelRightClose,
  RefreshCw,
  Search,
  X
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { CodebaseSearchHit } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useWorkspace } from '@/store/workspace'
import { FileEditor } from './FileEditor'
import { FileTree } from './FileTree'
import { AnalysisView } from './AnalysisView'
import { IndexStatusButton } from './IndexStatus'
import { InstructionsView } from './InstructionsView'
import { IconButton, MenuItem, Popover, Spinner } from '../ui'

const SIGNAL_LABELS: Record<keyof CodebaseSearchHit['signals'], string> = { semantic: 'meaning', keyword: 'words', symbol: 'symbol', path: 'path' }

/** One codebase result: where it is, what it holds, and which signals found it. */
function CodeHit({ hit, onOpen }: { hit: CodebaseSearchHit; onOpen: () => void }) {
  const signals = (Object.entries(hit.signals) as Array<[keyof CodebaseSearchHit['signals'], number]>).map(([signal, rank]) => `${SIGNAL_LABELS[signal]} #${rank}`)
  return (
    <button type="button" onClick={onOpen} className="block w-full px-3 py-2 text-left hover:bg-hover" data-testid="code-hit">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="min-w-0 truncate font-mono text-[11.5px] text-accent">
          {hit.path}:{hit.startLine}-{hit.endLine}
        </span>
        {hit.symbol ? <span className="min-w-0 shrink truncate font-mono text-[11px] text-fg">{hit.symbol}</span> : null}
      </span>
      <span className="mt-0.5 block text-[10.5px] text-subtle" title="Which signals found this result, and its rank in each">
        {signals.join(' · ')}
        {hit.similarity !== undefined ? ` · similarity ${hit.similarity.toFixed(2)}` : ''}
      </span>
      <pre className="mt-1 max-h-24 overflow-hidden font-mono text-[11px] leading-snug whitespace-pre text-muted">{hit.snippet}</pre>
    </button>
  )
}

const MIN_WIDTH = 300

function RootSwitcher() {
  const roots = useWorkspace((state) => state.roots)
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const setActiveRoot = useWorkspace((state) => state.setActiveRoot)
  const pickRoot = useWorkspace((state) => state.pickRoot)
  const active = activeRootId ? roots[activeRootId] : null
  const list = Object.values(roots)

  return (
    <Popover
      trigger={(props) => (
        <button
          type="button"
          {...props}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-[13px] hover:bg-hover"
          title={active?.path}
        >
          <FolderTree className="size-4 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate text-left font-medium">{active?.name ?? 'No folder open'}</span>
          <ChevronDown className="size-3.5 shrink-0 text-subtle" />
        </button>
      )}
    >
      {(close) => (
        <div className="w-64 p-1.5">
          {list.map((root) => (
            <MenuItem
              key={root.id}
              icon={<FolderOpen className="size-3.5" />}
              onClick={() => {
                close()
                setActiveRoot(root.id)
              }}
            >
              <span className="block truncate" title={root.path}>
                {root.name}
              </span>
            </MenuItem>
          ))}
          {list.length > 0 ? <div className="my-1 h-px bg-line" /> : null}
          <MenuItem
            icon={<FolderPlus className="size-3.5" />}
            onClick={() => {
              close()
              void pickRoot()
            }}
          >
            Open a folder…
          </MenuItem>
        </div>
      )}
    </Popover>
  )
}

function TreePane() {
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const pickRoot = useWorkspace((state) => state.pickRoot)
  const search = useWorkspace((state) => state.search)
  const codeSearch = useWorkspace((state) => state.codeSearch)
  const searchMode = useWorkspace((state) => state.searchMode)
  const setSearchMode = useWorkspace((state) => state.setSearchMode)
  const runSearch = useWorkspace((state) => state.runSearch)
  const clearSearch = useWorkspace((state) => state.clearSearch)
  const openFilePath = useWorkspace((state) => state.openFilePath)
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (query.trim().length < 2) {
      clearSearch()
      return
    }
    // Codebase queries embed the text, so they wait a little longer for typing to settle.
    const timer = window.setTimeout(() => void runSearch(query), searchMode === 'codebase' ? 400 : 220)
    return () => window.clearTimeout(timer)
  }, [query, searchMode, runSearch, clearSearch])

  if (!activeRootId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <span className="flex size-12 items-center justify-center rounded-xl bg-accent-soft text-accent">
          <FolderTree className="size-6" />
        </span>
        <div>
          <p className="text-[13px] font-medium">No folder open</p>
          <p className="mt-1 text-[12px] text-muted">Open a folder to browse, edit, and analyze its files.</p>
        </div>
        <button
          type="button"
          onClick={() => void pickRoot()}
          className="flex h-8.5 items-center gap-2 rounded-lg bg-accent px-3.5 text-[13px] font-medium text-accent-fg"
        >
          <FolderPlus className="size-4" /> Open a folder
        </button>
      </div>
    )
  }

  const searching = query.trim().length >= 2

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative border-b border-line p-2">
        <Search className="pointer-events-none absolute top-1/2 left-4 size-3.5 -translate-y-1/2 text-subtle" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.key === 'Escape' && setQuery('')}
          placeholder={searchMode === 'codebase' ? 'Search code by meaning, symbols, paths…' : 'Search in folder…'}
          spellCheck={false}
          data-testid="folder-search"
          className="h-8 w-full rounded-lg border border-transparent bg-hover pr-30 pl-8 text-[12.5px] placeholder:text-subtle focus:border-line-strong"
        />
        <div className="absolute top-1/2 right-3 flex -translate-y-1/2 items-center gap-0.5">
          {searching ? (
            <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="flex size-5 items-center justify-center rounded text-subtle hover:text-fg">
              <X className="size-3.5" />
            </button>
          ) : null}
          {(['text', 'codebase'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={searchMode === mode}
              data-testid={`search-mode-${mode}`}
              onClick={() => setSearchMode(mode)}
              title={mode === 'text' ? 'Exact text in the files' : 'Hybrid search of the codebase index: meaning, words, symbols and paths'}
              className={cn('h-5 rounded px-1.5 text-[10.5px] font-medium', searchMode === mode ? 'bg-active text-fg' : 'text-subtle hover:text-fg')}
            >
              {mode === 'text' ? 'Text' : 'Codebase'}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto py-1" dir="ltr">
        {searching && searchMode === 'codebase' ? (
          codeSearch.loading && !codeSearch.response ? (
            <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-subtle">
              <Spinner className="size-3.5" /> Searching the index…
            </div>
          ) : codeSearch.error ? (
            <p className="px-3 py-3 text-[12.5px] leading-relaxed text-muted" data-testid="code-search-error">
              {codeSearch.error}
            </p>
          ) : codeSearch.response ? (
            <div data-testid="code-results">
              <p className="px-3 pt-1.5 pb-1 text-[11px] leading-relaxed text-subtle" data-testid="code-search-mode">
                {codeSearch.response.mode === 'hybrid' ? 'Hybrid: meaning, words, symbols and paths' : 'Lexical: words, symbols and paths'} · {codeSearch.response.hits.length} result
                {codeSearch.response.hits.length === 1 ? '' : 's'} · {codeSearch.response.elapsedMs} ms
                {codeSearch.response.refreshed > 0 ? ` · ${codeSearch.response.refreshed} changed file${codeSearch.response.refreshed === 1 ? '' : 's'} re-read` : ''}
                {codeSearch.response.note ? <span className="block">{codeSearch.response.note}</span> : null}
              </p>
              {codeSearch.response.hits.length === 0 ? <p className="px-3 py-2 text-[12.5px] text-subtle">No matches.</p> : null}
              {codeSearch.response.hits.map((hit) => (
                <CodeHit key={`${hit.path}:${hit.startLine}`} hit={hit} onOpen={() => void openFilePath(activeRootId, hit.path, hit.startLine)} />
              ))}
            </div>
          ) : null
        ) : searching ? (
          search.loading ? (
            <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-subtle">
              <Spinner className="size-3.5" /> Searching…
            </div>
          ) : search.hits.length === 0 ? (
            <p className="px-3 py-3 text-[12.5px] text-subtle">No matches.</p>
          ) : (
            search.hits.map((hit, index) => (
              <button
                key={`${hit.path}-${hit.line}-${index}`}
                type="button"
                onClick={() => void openFilePath(activeRootId, hit.path, hit.line)}
                className="block w-full px-3 py-1.5 text-left hover:bg-hover"
              >
                <span className="block truncate font-mono text-[11.5px] text-accent">
                  {hit.path}:{hit.line}
                </span>
                <span className="mt-0.5 block truncate font-mono text-[11px] text-muted">{hit.preview}</span>
              </button>
            ))
          )
        ) : (
          <FileTree rootId={activeRootId} dir="" depth={0} />
        )}
      </div>
    </div>
  )
}

export function FilesPanel() {
  const panelOpen = useWorkspace((state) => state.panelOpen)
  const view = useWorkspace((state) => state.view)
  const setView = useWorkspace((state) => state.setView)
  const closePanel = useWorkspace((state) => state.closePanel)
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const openFile = useWorkspace((state) => state.openFile)
  const analysis = useWorkspace((state) => state.analysis)
  const analyzeRoot = useWorkspace((state) => state.analyzeRoot)
  const refresh = useWorkspace((state) => state.refresh)
  const platform = useApp((state) => state.info?.platform)

  const [width, setWidth] = useState(() => Math.round(window.innerWidth * 0.34))
  const [resizing, setResizing] = useState(false)
  const startRef = useRef<{ x: number; width: number } | null>(null)

  useEffect(() => {
    if (!resizing) return
    const onMove = (event: PointerEvent): void => {
      const start = startRef.current
      if (!start) return
      const max = window.innerWidth - 460
      setWidth(Math.max(MIN_WIDTH, Math.min(max, start.width + (start.x - event.clientX))))
    }
    const onUp = (): void => setResizing(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [resizing])

  if (!panelOpen) return null

  const tabs: Array<{ id: typeof view; label: string }> = [{ id: 'tree', label: 'Files' }]
  if (activeRootId) tabs.push({ id: 'instructions', label: 'Instructions' })
  if (openFile) tabs.push({ id: 'file', label: 'Editor' })
  if (analysis) tabs.push({ id: 'analysis', label: 'Analysis' })

  return (
    <aside data-testid="files-panel" className="relative flex h-full shrink-0 animate-fade-in flex-col border-l border-line bg-surface" style={{ width }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize files panel"
        onPointerDown={(event) => {
          startRef.current = { x: event.clientX, width }
          setResizing(true)
        }}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-accent/30"
      />
      <div className={cn('drag flex h-12 shrink-0 items-center gap-1.5 pr-2 pl-3', platform === 'darwin' ? '' : '')}>
        <div className="no-drag flex min-w-0 flex-1">
          <RootSwitcher />
        </div>
        <div className="no-drag flex items-center">
          {activeRootId ? <IndexStatusButton rootId={activeRootId} /> : null}
          <IconButton
            label="Analyze project architecture"
            size="sm"
            disabled={!activeRootId}
            onClick={() => activeRootId && void analyzeRoot(activeRootId)}
          >
            <Boxes className="size-4" />
          </IconButton>
          <IconButton
            label="Refresh"
            size="sm"
            disabled={!activeRootId}
            onClick={() => activeRootId && void refresh(activeRootId, '')}
          >
            <RefreshCw className="size-4" />
          </IconButton>
          <IconButton label="Close files panel" size="sm" onClick={closePanel}>
            <PanelRightClose className="size-4" />
          </IconButton>
        </div>
      </div>

      {tabs.length > 1 ? (
        <div className="flex gap-0.5 border-b border-line px-2 pb-1.5">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setView(tab.id)}
              data-testid={`files-tab-${tab.id}`}
              className={cn(
                'h-6 rounded-md px-2.5 text-[12px] transition-colors',
                view === tab.id ? 'bg-active font-medium text-fg' : 'text-muted hover:text-fg'
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col" style={{ pointerEvents: resizing ? 'none' : 'auto' }}>
        {view === 'file' && openFile ? <FileEditor /> : view === 'analysis' ? <AnalysisView /> : view === 'instructions' && activeRootId ? <InstructionsView /> : <TreePane />}
      </div>
    </aside>
  )
}
