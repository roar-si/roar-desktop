import { BookOpenCheck, Boxes, ChevronDown, FolderMinus, FolderOpen, FolderPlus, FolderTree, RefreshCw, Search, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { CodebaseSearchHit } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/store/workspace'
import { Button, IconButton, MenuItem, Popover, Spinner, Tooltip } from '../ui'
import { FileTree } from '../workspace/FileTree'
import { IndexStatusButton } from '../workspace/IndexStatus'

const SIGNAL_LABELS: Record<keyof CodebaseSearchHit['signals'], string> = { semantic: 'meaning', keyword: 'words', symbol: 'symbol', path: 'path' }

/** One codebase result: where it is, what it holds, and which signals found it. */
function CodeHit({ hit, onOpen }: { hit: CodebaseSearchHit; onOpen: () => void }) {
  const signals = (Object.entries(hit.signals) as Array<[keyof CodebaseSearchHit['signals'], number]>).map(([signal, rank]) => `${SIGNAL_LABELS[signal]} #${rank}`)
  return (
    <button type="button" onClick={onOpen} className="block w-full px-3 py-2 text-left transition-colors duration-150 ease-ui hover:bg-hover" data-testid="code-hit">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="min-w-0 truncate font-mono text-code text-fg">
          {hit.path}:{hit.startLine}-{hit.endLine}
        </span>
        {hit.symbol ? <span className="min-w-0 shrink truncate font-mono text-meta text-muted">{hit.symbol}</span> : null}
      </span>
      <Tooltip label="Which signals found this result, and its rank in each">
        <span className="mt-0.5 block text-micro text-subtle">
          {signals.join(' · ')}
          {hit.similarity !== undefined ? ` · similarity ${hit.similarity.toFixed(2)}` : ''}
        </span>
      </Tooltip>
      <pre className="mt-1 max-h-24 overflow-hidden font-mono text-meta leading-snug whitespace-pre text-muted">{hit.snippet}</pre>
    </button>
  )
}

function RootSwitcher() {
  const roots = useWorkspace((state) => state.roots)
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const setActiveRoot = useWorkspace((state) => state.setActiveRoot)
  const pickRoot = useWorkspace((state) => state.pickRoot)
  const closeRoot = useWorkspace((state) => state.closeRoot)
  const active = activeRootId ? roots[activeRootId] : null
  const list = Object.values(roots)

  return (
    <Popover
      trigger={(props) => {
        const button = (
          <button
            type="button"
            {...props}
            className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-control px-2 text-ui transition-colors duration-150 ease-ui hover:bg-hover"
            data-testid="root-switcher"
          >
            <FolderTree className="size-4 shrink-0 text-icon" />
            <span className="min-w-0 flex-1 truncate text-left font-normal">{active?.name ?? 'No folder open'}</span>
            <ChevronDown className="size-3.5 shrink-0 text-subtle" />
          </button>
        )
        return active ? (
          <Tooltip label={active.path}>
            {button}
          </Tooltip>
        ) : (
          button
        )
      }}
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
              <Tooltip label={root.path}>
                <span className="block truncate">{root.name}</span>
              </Tooltip>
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
          {active ? (
            <MenuItem
              icon={<FolderMinus className="size-3.5" />}
              onClick={() => {
                close()
                closeRoot(active.id)
              }}
            >
              Close {active.name}
            </MenuItem>
          ) : null}
        </div>
      )}
    </Popover>
  )
}

/** Files of the open folders: the tree, exact-text and codebase search, the index, instructions. */
export function Explorer() {
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const pickRoot = useWorkspace((state) => state.pickRoot)
  const search = useWorkspace((state) => state.search)
  const codeSearch = useWorkspace((state) => state.codeSearch)
  const searchMode = useWorkspace((state) => state.searchMode)
  const setSearchMode = useWorkspace((state) => state.setSearchMode)
  const runSearch = useWorkspace((state) => state.runSearch)
  const clearSearch = useWorkspace((state) => state.clearSearch)
  const openFilePath = useWorkspace((state) => state.openFilePath)
  const analyzeRoot = useWorkspace((state) => state.analyzeRoot)
  const refresh = useWorkspace((state) => state.refresh)
  const openInstructions = useWorkspace((state) => state.openInstructions)
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (query.trim().length < 2) {
      clearSearch()
      return
    }
    // Codebase queries embed the text, so they wait a little longer for typing to settle.
    const timer = window.setTimeout(() => void runSearch(query), searchMode === 'codebase' ? 400 : 220)
    return () => window.clearTimeout(timer)
  }, [query, searchMode, runSearch, clearSearch, activeRootId])

  if (!activeRootId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center" data-testid="files-panel">
        <FolderTree className="size-5 text-subtle" />
        <p className="text-ui font-normal">No folder open</p>
        <p className="max-w-64 text-secondary leading-relaxed text-muted">Open a folder to browse, edit, search and analyze its files.</p>
        <Button variant="secondary" size="sm" className="mt-1" icon={<FolderPlus className="size-4" />} onClick={() => void pickRoot()} data-testid="open-folder">
          Open a folder
        </Button>
      </div>
    )
  }

  const searching = query.trim().length >= 2

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="files-panel">
      <div className="flex h-9 shrink-0 items-center gap-0.5 px-2">
        <div className="flex min-w-0 flex-1 [&>span]:min-w-0 [&>span]:flex-1">
          <RootSwitcher />
        </div>
        <div className="flex shrink-0">
          <IndexStatusButton rootId={activeRootId} />
        </div>
        <IconButton label="Project instructions" onClick={() => openInstructions(activeRootId)} data-testid="files-tab-instructions">
          <BookOpenCheck className="size-3.5" />
        </IconButton>
        <IconButton label="Analyze project architecture" onClick={() => void analyzeRoot(activeRootId)}>
          <Boxes className="size-3.5" />
        </IconButton>
        <IconButton label="Refresh" onClick={() => void refresh(activeRootId, '')}>
          <RefreshCw className="size-3.5" />
        </IconButton>
      </div>
      <div className="relative px-2 pb-1.5">
        <Search className="pointer-events-none absolute top-1/2 left-4.5 size-3.5 -translate-y-1/2 text-subtle" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.key === 'Escape' && setQuery('')}
          placeholder={searchMode === 'codebase' ? 'Search by meaning, symbol, path…' : 'Search in folder…'}
          aria-label="Search in folder"
          spellCheck={false}
          data-testid="folder-search"
          className="selectable h-7 w-full rounded-control border border-transparent bg-transparent pr-[7.5rem] pl-8 text-ui placeholder:text-subtle transition-colors duration-150 ease-ui hover:bg-hover focus:border-focus"
        />
        <div className="absolute top-1/2 right-3.5 flex -translate-y-1/2 items-center gap-0.5">
          {searching ? (
            <button type="button" aria-label="Clear search" onClick={() => setQuery('')} className="relative flex size-5 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui after:absolute after:-inset-0.5 after:content-[''] hover:text-fg">
              <X className="size-3.5" />
            </button>
          ) : null}
          {(['text', 'codebase'] as const).map((mode) => (
            <Tooltip key={mode} label={mode === 'text' ? 'Exact text in the files' : 'Hybrid search of the codebase index: meaning, words, symbols and paths'}>
              <button
                type="button"
                aria-pressed={searchMode === mode}
                data-testid={`search-mode-${mode}`}
                onClick={() => setSearchMode(mode)}
                className={cn('h-6 rounded-control px-1.5 text-meta font-normal transition-colors duration-150 ease-ui', searchMode === mode ? 'bg-active text-fg' : 'text-subtle hover:text-fg')}
              >
                {mode === 'text' ? 'Text' : 'Code'}
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto border-t border-line py-1" dir="ltr" data-testid="files-tab-tree">
        {searching && searchMode === 'codebase' ? (
          codeSearch.loading && !codeSearch.response ? (
            <div className="flex items-center gap-2 px-3 py-2 text-secondary text-subtle">
              <Spinner className="size-3.5" /> Searching the index…
            </div>
          ) : codeSearch.error ? (
            <p className="px-3 py-3 text-ui leading-relaxed text-muted" data-testid="code-search-error">
              {codeSearch.error}
            </p>
          ) : codeSearch.response ? (
            <div data-testid="code-results">
              <p className="px-3 pt-1.5 pb-1 text-meta leading-relaxed text-subtle" data-testid="code-search-mode">
                {codeSearch.response.mode === 'hybrid' ? 'Hybrid: meaning, words, symbols and paths' : 'Lexical: words, symbols and paths'} · {codeSearch.response.hits.length} result
                {codeSearch.response.hits.length === 1 ? '' : 's'} · {codeSearch.response.elapsedMs} ms
                {codeSearch.response.refreshed > 0 ? ` · ${codeSearch.response.refreshed} changed file${codeSearch.response.refreshed === 1 ? '' : 's'} re-read` : ''}
                {codeSearch.response.note ? <span className="block">{codeSearch.response.note}</span> : null}
              </p>
              {codeSearch.response.hits.length === 0 ? <p className="px-3 py-2 text-ui text-subtle">No matches.</p> : null}
              {codeSearch.response.hits.map((hit) => (
                <CodeHit key={`${hit.path}:${hit.startLine}`} hit={hit} onOpen={() => void openFilePath(activeRootId, hit.path, hit.startLine)} />
              ))}
            </div>
          ) : null
        ) : searching ? (
          search.loading ? (
            <div className="flex items-center gap-2 px-3 py-2 text-secondary text-subtle">
              <Spinner className="size-3.5" /> Searching…
            </div>
          ) : search.error ? (
            <div role="alert" className="px-3 py-3 text-ui leading-relaxed">
              <p className="font-normal text-danger">Folder search failed.</p>
              <p className="selectable mt-0.5 text-muted">{search.error}</p>
              <button
                type="button"
                onClick={() => void runSearch(query)}
                className="mt-2 rounded-control bg-hover px-2.5 py-1 text-secondary text-fg transition-colors duration-150 ease-ui hover:bg-active"
              >
                Try again
              </button>
            </div>
          ) : search.hits.length === 0 ? (
            <p className="px-3 py-3 text-ui text-subtle">No matches.</p>
          ) : (
            search.hits.map((hit, index) => (
              <button
                key={`${hit.path}-${hit.line}-${index}`}
                type="button"
                onClick={() => void openFilePath(activeRootId, hit.path, hit.line)}
                className="block w-full px-3 py-1.5 text-left transition-colors duration-150 ease-ui hover:bg-hover"
              >
                <span className="block truncate font-mono text-code text-fg">
                  {hit.path}:{hit.line}
                </span>
                <span className="mt-0.5 block truncate font-mono text-meta text-muted">{hit.preview}</span>
              </button>
            ))
          )
        ) : (
          <div className="px-1">
            <FileTree rootId={activeRootId} dir="" depth={0} />
          </div>
        )}
      </div>
    </div>
  )
}
