import { Download, Ellipsis, FileText, PanelLeftClose, Pencil, Pin, PinOff, Search, Settings, SquarePen, Trash, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationMeta, SearchHit } from '@shared/schemas'
import { api, cn, errorMessage, groupByRecency, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { ProjectsSection } from './ProjectsSection'
import { IconButton, Kbd, Logo, MenuItem, Popover } from './ui'

async function exportConversation(id: string, format: 'markdown' | 'json'): Promise<void> {
  try {
    if (await api.conversations.exportToFile(id, format)) useApp.getState().toast('success', 'Chat exported.')
  } catch (error) {
    logError('conversations.export', error)
    useApp.getState().toast('error', `Export failed: ${errorMessage(error)}`)
  }
}

export function ConversationMenu({ meta, onRename, trigger }: { meta: Pick<ConversationMeta, 'id' | 'title' | 'pinned'>; onRename: () => void; trigger: 'dots' | 'button' }) {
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
            aria-label="Chat options"
            {...props}
            onClick={(event) => {
              event.stopPropagation()
              props.onClick()
            }}
            className={cn(
              'flex size-6 shrink-0 items-center justify-center rounded-md text-muted hover:bg-active hover:text-fg',
              open ? 'opacity-100' : 'opacity-0 group-hover/item:opacity-100 focus-visible:opacity-100'
            )}
          >
            <Ellipsis className="size-4" />
          </button>
        ) : (
          <IconButton label="Chat options" {...props} active={open}>
            <Ellipsis className="size-4" />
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
                title: 'Delete chat?',
                message: `"${meta.title || 'Untitled chat'}" and all of its branches and attachments will be permanently deleted.`,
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
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => onDone(value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onDone(value)
        else if (event.key === 'Escape') onDone(null)
      }}
      className="selectable h-8 w-full rounded-md border border-accent/60 bg-bg px-2 text-[13px]"
    />
  )
}

function ConversationRow({ meta, active, streaming }: { meta: ConversationMeta; active: boolean; streaming: boolean }) {
  const open = useChat((state) => state.open)
  const rename = useChat((state) => state.rename)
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

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => void open(meta.id)}
      onDoubleClick={() => setRenaming(true)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') void open(meta.id)
        else if (event.key === 'F2') setRenaming(true)
      }}
      data-testid="conversation-row"
      className={cn(
        'group/item flex h-8.5 cursor-pointer items-center gap-2 rounded-lg pr-1 pl-2.5 text-[13px] transition-colors',
        active ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
      )}
    >
      {streaming ? <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-accent" aria-label="Generating" /> : null}
      <span className="min-w-0 flex-1 truncate" dir="auto">
        {meta.title || 'Untitled chat'}
      </span>
      <ConversationMenu meta={meta} onRename={() => setRenaming(true)} trigger="dots" />
    </div>
  )
}

function SearchResults({ hits, query }: { hits: SearchHit[] | null; query: string }) {
  const open = useChat((state) => state.open)
  const activeId = useChat((state) => state.activeId)
  if (hits === null) return <p className="px-3 py-4 text-[12.5px] text-subtle">Searching…</p>
  if (hits.length === 0) return <p className="px-3 py-4 text-[12.5px] text-subtle">No chats match “{query}”.</p>
  return (
    <div className="flex flex-col gap-0.5">
      {hits.map((hit) => (
        <button
          key={hit.id}
          type="button"
          onClick={() => void open(hit.id)}
          className={cn('rounded-lg px-2.5 py-2 text-left transition-colors', hit.id === activeId ? 'bg-active' : 'hover:bg-hover')}
        >
          <span className="block truncate text-[13px] text-fg" dir="auto">
            {hit.title || 'Untitled chat'}
          </span>
          {hit.snippet ? (
            <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-snug text-subtle" dir="auto">
              {hit.snippet}
            </span>
          ) : null}
        </button>
      ))}
    </div>
  )
}

export function Sidebar() {
  const metas = useChat((state) => state.metas)
  const activeId = useChat((state) => state.activeId)
  const streaming = useChat((state) => state.streaming)
  const newChat = useChat((state) => state.newChat)
  const openSettings = useApp((state) => state.openSettings)
  const updateSettings = useApp((state) => state.updateSettings)
  const platform = useApp((state) => state.info?.platform)
  const activeProjectId = useApp((state) => state.activeProjectId)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)

  useEffect(() => {
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      setHits(null)
      return
    }
    setHits(null)
    let alive = true
    const timer = window.setTimeout(() => {
      api.conversations
        .search(trimmed)
        .then((result) => alive && setHits(result))
        .catch((error) => {
          logError('conversations.search', error)
          if (alive) setHits([])
        })
    }, 160)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query])

  const visibleMetas = useMemo(
    () => (activeProjectId ? metas.filter((meta) => meta.projectId === activeProjectId) : metas),
    [metas, activeProjectId]
  )
  const groups = useMemo(() => groupByRecency(visibleMetas), [visibleMetas])
  const searching = query.trim().length > 0

  return (
    <aside className="flex h-full w-[268px] shrink-0 flex-col border-r border-line bg-surface">
      <div className={cn('drag flex h-12 shrink-0 items-center gap-2 pr-2', platform === 'darwin' ? 'pl-20' : 'pl-4')}>
        <Logo className="size-6 shrink-0" />
        <span className="flex-1 text-[14px] font-semibold tracking-tight">Roar</span>
        <IconButton label="Hide sidebar (Ctrl+B)" onClick={() => void updateSettings({ sidebarOpen: false })}>
          <PanelLeftClose className="size-4" />
        </IconButton>
      </div>

      <div className="flex flex-col gap-1.5 px-2.5 pb-2">
        <button
          type="button"
          onClick={newChat}
          data-testid="new-chat"
          className="flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium text-fg transition-colors hover:bg-hover"
        >
          <SquarePen className="size-4 text-accent" />
          <span className="flex-1 text-left">New chat</span>
          <Kbd>Ctrl N</Kbd>
        </button>
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setQuery('')
            }}
            placeholder="Search chats"
            spellCheck={false}
            data-testid="sidebar-search"
            className="selectable h-8.5 w-full rounded-lg border border-transparent bg-hover pr-8 pl-8 text-[13px] placeholder:text-subtle focus:border-line-strong"
          />
          {searching ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 flex size-5.5 -translate-y-1/2 items-center justify-center rounded text-subtle hover:text-fg"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3" aria-label="Chats">
        {searching ? null : <ProjectsSection />}
        {searching ? (
          <SearchResults hits={hits} query={query.trim()} />
        ) : groups.length === 0 ? (
          <p className="px-3 py-6 text-center text-[12.5px] leading-relaxed text-subtle">
            {activeProjectId ? 'No chats in this project yet.' : 'Your chats will appear here.'}
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.label} className="mb-3">
              <h3 className="sticky top-0 z-[1] bg-surface px-2.5 pt-2 pb-1 text-[11px] font-medium tracking-wide text-subtle">
                {group.label}
              </h3>
              <div className="flex flex-col gap-px">
                {group.items.map((meta) => (
                  <ConversationRow key={meta.id} meta={meta} active={meta.id === activeId} streaming={streaming[meta.id] !== undefined} />
                ))}
              </div>
            </section>
          ))
        )}
      </nav>

      <div className="border-t border-line p-2.5">
        <button
          type="button"
          onClick={() => openSettings('general')}
          data-testid="open-settings"
          className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <Settings className="size-4" />
          <span className="flex-1 text-left">Settings</span>
          <Kbd>Ctrl ,</Kbd>
        </button>
      </div>
    </aside>
  )
}
