import {
  Boxes,
  CornerDownLeft,
  FolderOpen,
  FolderPlus,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  Plug,
  ScanSearch,
  Search,
  Settings,
  SquarePen,
  Sun,
  UserRound
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SearchHit } from '@shared/schemas'
import { api, cn, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { useWorkspace } from '@/store/workspace'
import { Kbd, Modal } from './ui'

interface Command {
  id: string
  label: string
  hint?: string
  icon: ReactNode
  section: 'Actions' | 'Chats'
  run: () => void
}

function matches(label: string, query: string): boolean {
  const haystack = label.toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term))
}

function Palette() {
  const close = (): void => useApp.getState().setPalette(false)
  const metas = useChat((state) => state.metas)
  const personas = useApp((state) => state.personas)
  const theme = useApp((state) => state.settings.theme)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [cursor, setCursor] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const trimmed = query.trim()
    if (trimmed.length < 2) {
      setHits([])
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      api.conversations
        .search(trimmed)
        .then((result) => alive && setHits(result.slice(0, 12)))
        .catch((error) => logError('palette.search', error))
    }, 120)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query])

  const commands = useMemo<Command[]>(() => {
    const app = useApp.getState()
    const chat = useChat.getState()
    const workspace = useWorkspace.getState()
    const resolvedDark = document.documentElement.dataset.theme === 'dark'
    const actions: Command[] = [
      { id: 'new', label: 'New chat', hint: 'Ctrl N', icon: <SquarePen className="size-4" />, section: 'Actions', run: chat.newChat },
      { id: 'new-project', label: 'New project', icon: <FolderPlus className="size-4" />, section: 'Actions', run: () => app.openProjectDialog(null) },
      { id: 'open-folder', label: 'Open a folder', icon: <FolderOpen className="size-4" />, section: 'Actions', run: () => void workspace.pickRoot() },
      { id: 'analyze-file', label: 'Analyze a file (static)', icon: <ScanSearch className="size-4" />, section: 'Actions', run: () => void workspace.pickAndAnalyze() },
      { id: 'analyze-folder', label: 'Analyze a project folder', icon: <Boxes className="size-4" />, section: 'Actions', run: () => void workspace.pickFolderAndAnalyze() },
      {
        id: 'files-panel',
        label: workspace.panelOpen ? 'Hide files panel' : 'Show files panel',
        icon: <PanelRight className="size-4" />,
        section: 'Actions',
        run: () => (workspace.panelOpen ? workspace.closePanel() : workspace.openPanel())
      },
      { id: 'settings', label: 'Open settings', hint: 'Ctrl ,', icon: <Settings className="size-4" />, section: 'Actions', run: () => app.openSettings('general') },
      { id: 'providers', label: 'Manage providers and models', icon: <Plug className="size-4" />, section: 'Actions', run: () => app.openSettings('providers') },
      {
        id: 'theme',
        label: resolvedDark ? 'Switch to light theme' : 'Switch to dark theme',
        icon: resolvedDark ? <Sun className="size-4" /> : <Moon className="size-4" />,
        section: 'Actions',
        run: () => void app.updateSettings({ theme: resolvedDark ? 'light' : 'dark' })
      },
      {
        id: 'sidebar',
        label: app.settings.sidebarOpen ? 'Hide sidebar' : 'Show sidebar',
        hint: 'Ctrl B',
        icon: <PanelLeft className="size-4" />,
        section: 'Actions',
        run: () => void app.updateSettings({ sidebarOpen: !app.settings.sidebarOpen })
      },
      ...personas.map<Command>((persona) => ({
        id: `persona-${persona.id}`,
        label: `Use persona: ${persona.name}`,
        icon: <UserRound className="size-4" />,
        section: 'Actions',
        run: () => chat.updateConfig({ personaId: persona.id, systemPrompt: persona.systemPrompt })
      }))
    ]
    const filtered = query.trim() ? actions.filter((action) => matches(action.label, query)) : actions.slice(0, 5)
    const chats: Command[] =
      query.trim().length >= 2
        ? hits.map((hit) => ({
            id: `chat-${hit.id}`,
            label: hit.title || 'Untitled chat',
            hint: hit.snippet || undefined,
            icon: <MessageSquare className="size-4" />,
            section: 'Chats',
            run: () => void chat.open(hit.id)
          }))
        : metas.slice(0, 8).map((meta) => ({
            id: `chat-${meta.id}`,
            label: meta.title || 'Untitled chat',
            icon: <MessageSquare className="size-4" />,
            section: 'Chats',
            run: () => void chat.open(meta.id)
          }))
    return [...filtered, ...chats]
    // `theme` keeps the theme label current.
  }, [query, hits, metas, personas, theme])

  useEffect(() => setCursor(0), [query, hits])
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  const run = (command: Command | undefined): void => {
    if (!command) return
    close()
    command.run()
  }

  let lastSection = ''
  return (
    <Modal onClose={close} className="mt-[-18vh] w-full max-w-xl" labelledBy="palette-input">
      <div className="flex items-center gap-3 border-b border-line px-4">
        <Search className="size-4 shrink-0 text-subtle" />
        <input
          id="palette-input"
          data-autofocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setCursor((current) => Math.min(current + 1, commands.length - 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setCursor((current) => Math.max(current - 1, 0))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              run(commands[cursor])
            }
          }}
          placeholder="Search chats and commands…"
          spellCheck={false}
          className="h-13 min-w-0 flex-1 bg-transparent text-[14px] placeholder:text-subtle"
        />
        <Kbd>Esc</Kbd>
      </div>
      <div ref={listRef} className="max-h-[50vh] overflow-y-auto p-2">
        {commands.length === 0 ? <p className="px-3 py-8 text-center text-[13px] text-muted">Nothing found.</p> : null}
        {commands.map((command, index) => {
          const header = command.section !== lastSection
          lastSection = command.section
          return (
            <div key={command.id}>
              {header ? <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium tracking-wide text-subtle uppercase">{command.section}</div> : null}
              <button
                type="button"
                data-active={index === cursor}
                onMouseMove={() => setCursor(index)}
                onClick={() => run(command)}
                className={cn('flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left', index === cursor && 'bg-hover')}
              >
                <span className="shrink-0 text-muted">{command.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px]" dir="auto">
                    {command.label}
                  </span>
                  {command.hint && command.section === 'Chats' ? (
                    <span className="block truncate text-[11.5px] text-subtle" dir="auto">
                      {command.hint}
                    </span>
                  ) : null}
                </span>
                {command.hint && command.section === 'Actions' ? <Kbd>{command.hint}</Kbd> : null}
                {index === cursor ? <CornerDownLeft className="size-3.5 shrink-0 text-subtle" /> : null}
              </button>
            </div>
          )
        })}
      </div>
    </Modal>
  )
}

export function CommandPalette() {
  const open = useApp((state) => state.paletteOpen)
  return open ? <Palette /> : null
}
