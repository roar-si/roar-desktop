import { ChevronRight, Download, Ellipsis, FileText, FolderOpen, FolderPlus, Keyboard, Moon, Pencil, Pin, PinOff, Plus, Search, Settings, SquarePen, Sun, Trash, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Accent, ConversationMeta, Project, SearchHit } from '@shared/schemas'
import { api, cn, errorMessage, groupByRecency, logError, relativeTime } from '@/lib/utils'
import { MIN_SIDEBAR, sidebarMax, visibleSidebarWidth } from '@/lib/responsive'
import { activeProject, useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { useWorkspace } from '@/store/workspace'
import { useLayout, useWorkbenchUi, workbench } from '@/store/workbench'
import { SESSION_MIME } from './agents/AgentsWorkbench'
import { Explorer } from './editor/Explorer'
import { SessionStatusMark, describeState, needsReader, sessionStateOf, useSessionState } from './SessionStatus'
import { IconButton, MenuItem, Popover, Resizer, Tooltip, useDragSize, useMediaQuery, useWindowWidth } from './ui'

const PROJECT_COLOR: Record<Accent, string> = {
  amber: 'var(--project-amber)',
  coral: 'var(--project-coral)',
  violet: 'var(--project-violet)',
  blue: 'var(--project-blue)',
  green: 'var(--project-green)'
}

async function exportConversation(id: string, format: 'markdown' | 'json'): Promise<void> {
  try {
    if (await api.conversations.exportToFile(id, format)) useApp.getState().toast('success', 'Session exported.')
  } catch (error) {
    logError('conversations.export', error)
    useApp.getState().toast('error', `Export failed: ${errorMessage(error)}`)
  }
}

export function ConversationMenu({
  meta,
  onRename,
  trigger,
  small
}: {
  meta: Pick<ConversationMeta, 'id' | 'title' | 'pinned'>
  onRename: () => void
  trigger: 'dots' | 'button'
  small?: boolean
}) {
  const togglePin = useChat((state) => state.togglePin)
  const remove = useChat((state) => state.remove)
  const ask = useApp((state) => state.ask)
  return (
    <Popover
      align="end"
      trigger={(props, open) =>
        trigger === 'dots' ? (
          <button
            type="button"
            aria-label="Session options"
            {...props}
            onClick={(event) => {
              event.stopPropagation()
              props.onClick()
            }}
            className={cn(
              'hover-reveal flex size-6 shrink-0 items-center justify-center rounded-control text-muted transition-opacity duration-150 hover:bg-active hover:text-fg',
              open ? 'opacity-100' : 'opacity-0 group-hover/item:opacity-100 group-focus-within/item:opacity-100 focus-visible:opacity-100'
            )}
          >
            <Ellipsis className="size-4" />
          </button>
        ) : (
          <IconButton label="Session options" {...props} active={open}>
            <Ellipsis className={small ? 'size-3.5' : 'size-4'} />
          </IconButton>
        )
      }
    >
      {(close) => (
        <div className="w-52 p-1.5">
          <MenuItem
            icon={<Pencil className="size-3.5" />}
            onClick={() => {
              close()
              onRename()
            }}
          >
            Rename
          </MenuItem>
          <MenuItem
            icon={meta.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
            onClick={() => {
              close()
              togglePin(meta.id)
            }}
          >
            {meta.pinned ? 'Unpin' : 'Pin to top'}
          </MenuItem>
          <MenuItem
            icon={<FileText className="size-3.5" />}
            onClick={() => {
              close()
              void exportConversation(meta.id, 'markdown')
            }}
          >
            Export as Markdown
          </MenuItem>
          <MenuItem
            icon={<Download className="size-3.5" />}
            onClick={() => {
              close()
              void exportConversation(meta.id, 'json')
            }}
          >
            Export as JSON
          </MenuItem>
          <div className="my-1 h-px bg-line" />
          <MenuItem
            danger
            icon={<Trash className="size-3.5" />}
            onClick={() => {
              close()
              ask({
                title: 'Delete session?',
                message: `"${meta.title || 'Untitled session'}" and all of its branches and attachments will be permanently deleted. Files the agent changed stay as they are.`,
                confirmLabel: 'Delete',
                danger: true,
                onConfirm: () => remove(meta.id)
              })
            }}
          >
            Delete
          </MenuItem>
        </div>
      )}
    </Popover>
  )
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (value: string | null) => void }) {
  const [value, setValue] = useState(initial)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  return (
    <input
      ref={ref}
      value={value}
      dir="auto"
      aria-label="Session title"
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => onDone(value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onDone(value)
        else if (event.key === 'Escape') onDone(null)
      }}
      className="selectable h-7 w-full rounded-control border border-focus bg-control px-2 text-ui"
    />
  )
}

/** Opens a session: in the focused tile, or (Ctrl/Cmd or middle click) in a new tile beside it. */
function openSession(id: string, split: boolean): void {
  if (split) workbench.split(id)
  else void useChat.getState().open(id)
  workbench.set('agents')
}

const SessionRow = memo(function SessionRow({ meta, depth = 0 }: { meta: ConversationMeta; depth?: number }) {
  const active = useChat((state) => state.activeId === meta.id)
  const shown = useLayout((layout) => layout.agents.tiles.includes(meta.id))
  const rename = useChat((state) => state.rename)
  const setDrag = useWorkbenchUi((state) => state.setDrag)
  const status = useSessionState(meta.id, meta)
  const [renaming, setRenaming] = useState(false)

  if (renaming) {
    return (
      <div className="px-1 py-0.5">
        <RenameInput
          initial={meta.title}
          onDone={(value) => {
            setRenaming(false)
            if (value !== null && value.trim() !== meta.title) rename(meta.id, value)
          }}
        />
      </div>
    )
  }

  const label = describeState(status)
  return (
    <Tooltip label={`${meta.title || 'Untitled session'}${label ? ` — ${label}` : ''}\nCtrl+click or drag onto a tile to open it beside the others`}>
      <div
        role="button"
        tabIndex={0}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData(SESSION_MIME, meta.id)
          event.dataTransfer.effectAllowed = 'move'
          setDrag({ kind: 'session', session: meta.id })
        }}
        onDragEnd={() => setDrag(null)}
        onClick={(event) => openSession(meta.id, event.ctrlKey || event.metaKey)}
        onAuxClick={(event) => {
          if (event.button === 1) openSession(meta.id, true)
        }}
        onDoubleClick={() => setRenaming(true)}
        onKeyDown={(event) => {
          // Keys pressed on the row's menu button belong to that button.
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openSession(meta.id, event.ctrlKey || event.metaKey)
          } else if (event.key === 'F2') setRenaming(true)
        }}
        data-testid="conversation-row"
        data-session-id={meta.id}
        aria-current={active ? 'true' : undefined}
        className={cn(
          'group/item relative flex h-7 cursor-pointer items-center gap-2 rounded-control pr-1 text-ui transition-colors duration-150 ease-ui',
          active ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
        )}
        style={{ paddingLeft: `${8 + depth * 12}px` }}
      >
        {shown ? <span className="absolute top-1.5 bottom-1.5 left-0.5 w-0.5 rounded-full bg-accent/70" aria-hidden="true" /> : null}
        <span className="min-w-0 flex-1 truncate" dir="auto">
          {meta.title || 'Untitled session'}
        </span>
        <SessionStatusMark state={status} />
        <span className="shrink-0 text-meta text-subtle tabular-nums group-focus-within/item:hidden group-hover/item:hidden">{relativeTime(meta.updatedAt)}</span>
        <span className="menu-slot hidden group-focus-within/item:flex group-hover/item:flex">
          <ConversationMenu meta={meta} onRename={() => setRenaming(true)} trigger="dots" />
        </span>
      </div>
    </Tooltip>
  )
})

function SectionHeader({ children, actions, open, onToggle, count }: { children: ReactNode; actions?: ReactNode; open?: boolean; onToggle?: () => void; count?: number }) {
  return (
    <div className="group/section flex h-7 items-center gap-1 pr-1 pl-1.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={onToggle ? open : undefined}
        disabled={!onToggle}
        className="section-label flex min-w-0 flex-1 items-center gap-1 text-left disabled:cursor-default"
      >
        {onToggle ? <ChevronRight className={cn('size-3 shrink-0 transition-transform', open && 'rotate-90')} /> : null}
        <span className="min-w-0 truncate">{children}</span>
        {count !== undefined ? <span className="ml-0.5 font-normal tabular-nums normal-case">{count}</span> : null}
      </button>
      {actions ? <span className="flex items-center opacity-0 group-focus-within/section:opacity-100 group-hover/section:opacity-100">{actions}</span> : null}
    </div>
  )
}

function SmallAction({ label, onClick, children, testId }: { label: string; onClick: () => void; children: ReactNode; testId?: string }) {
  return (
    <Tooltip label={label}>
      <button type="button" aria-label={label} onClick={onClick} data-testid={testId} className="flex size-6 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui hover:bg-active hover:text-fg">
        {children}
      </button>
    </Tooltip>
  )
}

function ProjectGroup({ project, metas, expanded, onToggle }: { project: Project; metas: ConversationMeta[]; expanded: boolean; onToggle: () => void }) {
  const openProjectDialog = useApp((state) => state.openProjectDialog)
  const setActiveProject = useApp((state) => state.setActiveProject)
  const openProject = useWorkspace((state) => state.openProject)
  const target = useApp((state) => state.activeProjectId === project.id)

  return (
    <section className="mb-1" data-testid="project-row" aria-label={`Project ${project.name}`}>
      <div className={cn('group/section flex h-7 items-center gap-1 rounded-control pr-1 pl-1.5 text-ui', target && 'bg-hover')}>
        <button type="button" onClick={onToggle} aria-expanded={expanded} className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-fg">
          <ChevronRight className={cn('size-3 shrink-0 text-subtle transition-transform', expanded && 'rotate-90')} />
          <span className="size-2.5 shrink-0 rounded-swatch" style={{ background: PROJECT_COLOR[project.color] }} />
          <span className="min-w-0 truncate">{project.name}</span>
          <span className="shrink-0 text-meta text-subtle tabular-nums">{metas.length}</span>
        </button>
        <span className="flex items-center opacity-0 group-focus-within/section:opacity-100 group-hover/section:opacity-100">
          <SmallAction
            label={`New session in ${project.name}`}
            onClick={() => {
              setActiveProject(project.id)
              useChat.getState().newChat()
              workbench.set('agents')
            }}
          >
            <Plus className="size-3.5" />
          </SmallAction>
          {project.rootPath ? (
            <SmallAction
              label={`Open ${project.name}'s folder in the editor`}
              onClick={() => {
                void openProject(project)
                workbench.set('editor')
              }}
            >
              <FolderOpen className="size-3.5" />
            </SmallAction>
          ) : null}
          <SmallAction label={`Edit ${project.name}`} onClick={() => openProjectDialog(project)}>
            <Pencil className="size-3" />
          </SmallAction>
        </span>
      </div>
      {expanded ? (
        metas.length > 0 ? (
          <div className="flex animate-fade-in flex-col gap-1">
            {metas.map((meta) => (
              <SessionRow key={meta.id} meta={meta} depth={1} />
            ))}
          </div>
        ) : (
          <p className="animate-fade-in py-1 pl-8 text-secondary text-subtle">No sessions yet.</p>
        )
      ) : null}
    </section>
  )
}

/** Sessions that need the reader now: an approval, changes to review, or a failure. */
function NeedsYou({ metas }: { metas: ConversationMeta[] }) {
  // A joined string keeps the selector stable while streaming text changes nothing here.
  const ids = useChat((state) => metas.filter((meta) => needsReader(sessionStateOf(state, meta.id, meta))).map((meta) => meta.id).join(','))
  const waiting = useMemo(() => {
    const wanted = new Set(ids.split(',').filter(Boolean))
    return metas.filter((meta) => wanted.has(meta.id))
  }, [ids, metas])
  if (waiting.length === 0) return null
  return (
    <section className="mb-2 animate-fade-in" aria-label="Needs you" data-testid="needs-you">
      <SectionHeader count={waiting.length}>Needs you</SectionHeader>
      <div className="flex flex-col gap-1">
        {waiting.map((meta) => (
          <SessionRow key={meta.id} meta={meta} />
        ))}
      </div>
    </section>
  )
}

function SearchResults({ hits, query, error, onRetry }: { hits: SearchHit[] | null; query: string; error: string | null; onRetry: () => void }) {
  const activeId = useChat((state) => state.activeId)
  if (error !== null) {
    return (
      <div role="alert" className="px-3 py-4 text-ui leading-relaxed text-danger">
        <p className="font-normal">Session search failed.</p>
        <p className="selectable mt-0.5 text-muted">{error}</p>
        <button type="button" onClick={onRetry} className="mt-2 rounded-control bg-hover px-2.5 py-1 text-secondary text-fg transition-colors hover:bg-active">
          Try again
        </button>
      </div>
    )
  }
  if (hits === null) return <p className="px-3 py-4 text-ui text-subtle">Searching…</p>
  if (hits.length === 0) {
    return (
      <div>
        <p role="status" className="sr-only">No sessions match.</p>
        <p className="px-3 py-4 text-ui text-subtle">No sessions match “{query}”.</p>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-0.5">
      <p role="status" className="sr-only">
        {hits.length} session{hits.length === 1 ? '' : 's'} found.
      </p>
      {hits.map((hit) => (
        <button
          key={hit.id}
          type="button"
          onClick={(event) => openSession(hit.id, event.ctrlKey || event.metaKey)}
          className={cn('rounded-control px-2.5 py-2 text-left transition-colors', hit.id === activeId ? 'bg-active' : 'hover:bg-hover')}
        >
          <span className="block truncate text-ui text-fg" dir="auto">
            {hit.title || 'Untitled session'}
          </span>
          {hit.snippet ? (
            <span className="mt-0.5 line-clamp-2 block text-secondary leading-snug text-subtle" dir="auto">
              {hit.snippet}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  )
}

function Sessions() {
  const metas = useChat((state) => state.metas)
  const projects = useApp((state) => state.projects)
  const openProjectDialog = useApp((state) => state.openProjectDialog)
  const target = useApp((state) => activeProject(state))
  const setActiveProject = useApp((state) => state.setActiveProject)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      setHits(null)
      setSearchError(null)
      return
    }
    setHits(null)
    setSearchError(null)
    let alive = true
    const timer = window.setTimeout(() => {
      api.conversations
        .search(trimmed)
        .then((result) => alive && setHits(result))
        .catch((error) => {
          logError('conversations.search', error)
          if (alive) {
            setSearchError(errorMessage(error))
            setHits([])
          }
        })
    }, 160)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query, attempt])

  const byProject = useMemo(() => {
    const groups = new Map<string, ConversationMeta[]>()
    const loose: ConversationMeta[] = []
    const known = new Set(projects.map((project) => project.id))
    for (const meta of metas) {
      if (meta.projectId && known.has(meta.projectId)) groups.set(meta.projectId, [...(groups.get(meta.projectId) ?? []), meta])
      else loose.push(meta)
    }
    return { groups, loose: groupByRecency(loose) }
  }, [metas, projects])
  const searching = query.trim().length > 0
  const toggle = (key: string): void => setCollapsed((state) => ({ ...state, [key]: !state[key] }))

  return (
    <>
      <div className="flex flex-col gap-1.5 px-2 pb-2">
        <button
          type="button"
          onClick={() => {
            useChat.getState().newChat()
            workbench.set('agents')
          }}
          data-testid="new-chat"
          className="group flex h-7 items-center gap-2.5 rounded-control px-2.5 text-ui font-normal text-fg transition-colors duration-150 ease-ui hover:bg-hover"
        >
          <SquarePen className="size-4 text-icon" />
          <span className="flex-1 text-left">New session</span>
          <span className="shrink-0 text-meta text-subtle tabular-nums opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">Ctrl N</span>
        </button>
        {target ? (
          <div className="flex items-center gap-1.5 rounded-control bg-hover px-2.5 py-1 text-secondary text-muted" data-testid="session-target">
            <span className="size-2 shrink-0 rounded-swatch" style={{ background: PROJECT_COLOR[target.color] }} />
            <span className="min-w-0 flex-1 truncate">New sessions start in {target.name}</span>
            <button type="button" aria-label="Start new sessions without a project" onClick={() => setActiveProject(null)} className="relative flex size-5 shrink-0 items-center justify-center text-subtle after:absolute after:-inset-0.5 after:content-[''] hover:text-fg">
              <X className="size-3" />
            </button>
          </div>
        ) : null}
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setQuery('')
            }}
            placeholder="Search sessions"
            aria-label="Search sessions"
            spellCheck={false}
            data-testid="sidebar-search"
            className="selectable h-7 w-full rounded-control border border-transparent bg-transparent pr-8 pl-8 text-ui placeholder:text-subtle transition-colors duration-150 ease-ui hover:bg-hover focus:border-focus"
          />
          {searching ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui hover:text-fg"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-label="Sessions">
        {searching ? (
          <SearchResults hits={hits} query={query.trim()} error={searchError} onRetry={() => setAttempt((value) => value + 1)} />
        ) : (
          <>
            <NeedsYou metas={metas} />
            <SectionHeader
              actions={
                <SmallAction label="New project" onClick={() => openProjectDialog(null)} testId="new-project">
                  <FolderPlus className="size-3.5" />
                </SmallAction>
              }
            >
              Projects
            </SectionHeader>
            {projects.length === 0 ? (
              <button
                type="button"
                onClick={() => openProjectDialog(null)}
                className="mb-2 flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-secondary text-subtle hover:bg-hover hover:text-fg"
              >
                <FolderPlus className="size-3.5" /> Group sessions by project and folder
              </button>
            ) : (
              <div className="mb-2">
                {projects.map((project) => (
                  <ProjectGroup
                    key={project.id}
                    project={project}
                    metas={byProject.groups.get(project.id) ?? []}
                    expanded={!collapsed[project.id]}
                    onToggle={() => toggle(project.id)}
                  />
                ))}
              </div>
            )}
            {metas.length === 0 ? (
              <p className="px-3 py-5 text-center text-ui leading-relaxed text-subtle">Sessions you start appear here, with their status.</p>
            ) : (
              byProject.loose.map((group) => (
                <section key={group.label} className="mb-2">
                  <SectionHeader open={!collapsed[`g:${group.label}`]} onToggle={() => toggle(`g:${group.label}`)} count={group.items.length}>
                    {group.label}
                  </SectionHeader>
                  {collapsed[`g:${group.label}`] ? null : (
                    <div className="flex animate-fade-in flex-col gap-1">
                      {group.items.map((meta) => (
                        <SessionRow key={meta.id} meta={meta} />
                      ))}
                    </div>
                  )}
                </section>
              ))
            )}
          </>
        )}
      </nav>
    </>
  )
}

/**
 * The command centre: sessions by project with their live status in the
 * agents workbench, the explorer in the editor. Settings and theme sit at the
 * foot in both.
 */
export function Sidebar() {
  const mode = useLayout((layout) => layout.workbench)
  const savedWidth = useLayout((layout) => layout.sidebarWidth)
  const openSettings = useApp((state) => state.openSettings)
  const updateSettings = useApp((state) => state.updateSettings)
  const viewport = useWindowWidth()
  // A wide saved sidebar yields to the workbench in a narrow window and comes
  // back when the window grows; dragging while narrow commits the smaller width.
  const maxWidth = sidebarMax(viewport)
  const clampSidebar = (value: number): number => Math.min(maxWidth, Math.max(MIN_SIDEBAR, value))
  const width = visibleSidebarWidth(viewport, savedWidth)
  const size = useDragSize(width, clampSidebar, (value) => workbench.setSidebarWidth(value))
  // Resolve the theme from reactive state: reading `dataset.theme` during
  // render lagged behind the store, so the toggle could latch on its last
  // value and stop switching.
  const theme = useApp((state) => state.settings.theme)
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)')
  const dark = theme === 'dark' || (theme === 'system' && systemDark)

  return (
    <>
      <aside className="flex h-full shrink-0 animate-sidebar-in flex-col bg-surface" style={{ width: size.value }} data-testid="sidebar" aria-label={mode === 'agents' ? 'Sessions' : 'Explorer'}>
        <div className="flex min-h-0 flex-1 flex-col pt-2">{mode === 'agents' ? <Sessions /> : <Explorer />}</div>
        <div className="border-t border-line p-2">
          <div className="flex h-8 items-center justify-end gap-1.5 px-1">
            <IconButton label="Settings (Ctrl ,)" onClick={() => openSettings('general')} data-testid="open-settings">
              <Settings className="size-4" />
            </IconButton>
            <IconButton label="Keyboard shortcuts" onClick={() => openSettings('about')} data-testid="open-shortcuts">
              <Keyboard className="size-4" />
            </IconButton>
            <IconButton label={dark ? 'Switch to light theme' : 'Switch to dark theme'} onClick={() => void updateSettings({ theme: dark ? 'light' : 'dark' })} data-testid="toggle-theme">
              <span key={dark ? 'sun' : 'moon'} className="flex animate-icon-in">
                {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
              </span>
            </IconButton>
          </div>
        </div>
      </aside>
      <Resizer
        orientation="vertical"
        label="Resize sidebar"
        value={size.value}
        min={MIN_SIDEBAR}
        max={maxWidth}
        className="border-l border-line"
        onDrag={(delta) => size.drag(delta)}
        onCommit={size.commit}
        onStep={(direction) => size.step(size.value + direction * 16)}
        onReset={() => size.step(260)}
      />
    </>
  )
}
