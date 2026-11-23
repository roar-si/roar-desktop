import {
  Bot,
  Boxes,
  Code2,
  Columns2,
  FileCode,
  FileDiff,
  Maximize2,
  CornerDownLeft,
  FolderOpen,
  Globe,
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
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SearchHit } from '@shared/schemas'
import { api, cn, errorMessage, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { useWorkspace } from '@/store/workspace'
import { navigateSettings } from './settings/unsaved'
import { useAgentVisible, useReviewVisible, workbench } from '@/store/workbench'
import { browserPane } from '@/store/browser'
import { Kbd, Modal } from './ui'

interface Command {
  id: string
  label: string
  hint?: string
  icon: ReactNode
  section: 'Actions' | 'Files' | 'Chats'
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
  // Labels such as "Hide the review pane" follow the arrangement.
  const layoutKey = useApp((state) => state.settings.layout)
  const reviewVisible = useReviewVisible()
  const agentVisible = useAgentVisible()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [searchError, setSearchError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [cursor, setCursor] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  useEffect(() => {
    setSearchError(null)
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
        .catch((error) => {
          logError('palette.search', error)
          if (alive) {
            setSearchError(errorMessage(error))
            setHits([])
          }
        })
    }, 120)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query, attempt])

  const commands = useMemo<Command[]>(() => {
    const app = useApp.getState()
    const chat = useChat.getState()
    const workspace = useWorkspace.getState()
    const resolvedDark = document.documentElement.dataset.theme === 'dark'
    const layout = app.settings.layout
    const actions: Command[] = [
      { id: 'new', label: 'New session', hint: 'Ctrl N', icon: <SquarePen className="size-4" />, section: 'Actions', run: () => {
        // As Ctrl+N: the new session must be visible wherever it starts.
        chat.newChat()
        if (layout.workbench === 'editor') workbench.showAgent()
      } },
      { id: 'split', label: 'New session beside the focused one', hint: 'Ctrl \\', icon: <Columns2 className="size-4" />, section: 'Actions', run: () => {
        workbench.set('agents')
        workbench.split()
      } },
      {
        id: 'workbench',
        label: layout.workbench === 'agents' ? 'Switch to the Editor' : 'Switch to Agents',
        hint: 'Ctrl E',
        icon: layout.workbench === 'agents' ? <Code2 className="size-4" /> : <Bot className="size-4" />,
        section: 'Actions',
        run: workbench.toggle
      },
      { id: 'review', label: reviewVisible ? 'Hide the review pane' : 'Show the review pane', hint: 'Ctrl Shift R', icon: <FileDiff className="size-4" />, section: 'Actions', run: () => {
        workbench.set('agents')
        workbench.toggleReviewVisible()
      } },
      { id: 'agent-pane', label: agentVisible ? 'Hide the agent beside the editor' : 'Show the agent beside the editor', icon: <PanelRight className="size-4" />, section: 'Actions', run: () => {
        workbench.set('editor')
        workbench.toggleAgentVisible()
      } },
      { id: 'maximize', label: layout.agents.maximized ? 'Restore all tiles' : 'Maximize the focused tile', hint: 'Ctrl Shift Enter', icon: <Maximize2 className="size-4" />, section: 'Actions', run: workbench.toggleMaximize },
      { id: 'split-editor', label: 'Split the editor', icon: <Columns2 className="size-4" />, section: 'Actions', run: () => {
        workbench.set('editor')
        workspace.splitEditor()
      } },
      { id: 'new-project', label: 'New project', icon: <FolderPlus className="size-4" />, section: 'Actions', run: () => app.openProjectDialog(null) },
      { id: 'open-folder', label: 'Open a folder', icon: <FolderOpen className="size-4" />, section: 'Actions', run: () => {
        workbench.set('editor')
        void workspace.pickRoot()
      } },
      { id: 'analyze-file', label: 'Analyze a file (static)', icon: <ScanSearch className="size-4" />, section: 'Actions', run: () => void workspace.pickAndAnalyze() },
      { id: 'analyze-folder', label: 'Analyze a project folder', icon: <Boxes className="size-4" />, section: 'Actions', run: () => void workspace.pickFolderAndAnalyze() },
      {
        id: 'settings',
        label: 'Open settings',
        hint: 'Ctrl ,',
        icon: <Settings className="size-4" />,
        section: 'Actions',
        run: () => navigateSettings(useApp.getState().settingsTab, 'general', () => useApp.getState().openSettings('general'))
      },
      { id: 'browser', label: layout.browser.open ? 'Hide the browser' : 'Show the browser', hint: 'Ctrl Shift B', icon: <Globe className="size-4" />, section: 'Actions', run: () => browserPane.toggle() },
      { id: 'browser-tab', label: 'Browser: new tab', icon: <Globe className="size-4" />, section: 'Actions', run: () => {
        browserPane.toggle(true)
        void api.browser.newTab().catch((error) => logError('browser.newTab', error))
      } },
      { id: 'browser-dock', label: layout.browser.dock === 'right' ? 'Browser: dock below' : 'Browser: dock to the right', icon: <Globe className="size-4" />, section: 'Actions', run: () => {
        browserPane.toggle(true)
        browserPane.setDock(layout.browser.dock === 'right' ? 'bottom' : 'right')
      } },
      {
        id: 'browser-settings',
        label: 'Browser settings',
        icon: <Globe className="size-4" />,
        section: 'Actions',
        run: () => navigateSettings(useApp.getState().settingsTab, 'browser', () => useApp.getState().openSettings('browser'))
      },
      {
        id: 'providers',
        label: 'Manage providers and models',
        icon: <Plug className="size-4" />,
        section: 'Actions',
        run: () => navigateSettings(useApp.getState().settingsTab, 'providers', () => useApp.getState().openSettings('providers'))
      },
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
      ...Object.values(workspace.docs).map<Command>((doc) => ({
        id: `doc-${doc.key}`,
        label: `Go to ${doc.path}`,
        hint: workspace.roots[doc.rootId]?.name,
        icon: <FileCode className="size-4" />,
        section: 'Files',
        run: () => void workspace.openFilePath(doc.rootId, doc.path)
      })),
      ...personas.map<Command>((persona) => ({
        id: `persona-${persona.id}`,
        label: `Use persona: ${persona.name}`,
        icon: <UserRound className="size-4" />,
        section: 'Actions',
        run: () => chat.updateConfig({ personaId: persona.id, systemPrompt: persona.systemPrompt })
      }))
    ]
    const filtered = query.trim() ? actions.filter((action) => matches(action.label, query)) : actions.filter((action) => action.section === 'Actions').slice(0, 6)
    const chats: Command[] =
      query.trim().length >= 2
        ? hits.map((hit) => ({
            id: `chat-${hit.id}`,
            label: hit.title || 'Untitled chat',
            hint: hit.snippet || undefined,
            icon: <MessageSquare className="size-4" />,
            section: 'Chats',
            run: () => {
              workbench.set('agents')
              void chat.open(hit.id)
            }
          }))
        : metas.slice(0, 8).map((meta) => ({
            id: `chat-${meta.id}`,
            label: meta.title || 'Untitled chat',
            icon: <MessageSquare className="size-4" />,
            section: 'Chats',
            run: () => {
              workbench.set('agents')
              void chat.open(meta.id)
            }
          }))
    return [...filtered, ...chats]
    // `theme` keeps the theme label current.
  }, [query, hits, metas, personas, theme, layoutKey, reviewVisible, agentVisible])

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
    <Modal onClose={close} className="mt-[-18vh] w-full max-w-xl" labelledBy="palette-title">
      <h2 id="palette-title" className="sr-only">
        Command palette
      </h2>
      <div className="flex items-center gap-3 border-b border-line px-4">
        <Search className="size-4 shrink-0 text-subtle" />
        <input
          id="palette-input"
          data-autofocus
          role="combobox"
          aria-label="Search sessions, files and commands"
          aria-autocomplete="list"
          aria-expanded={commands.length > 0}
          aria-controls={listId}
          aria-activedescendant={commands[cursor] ? `${listId}-${cursor}` : undefined}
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
          placeholder="Search sessions, open files and commands…"
          spellCheck={false}
          className="h-13 min-w-0 flex-1 bg-transparent text-heading outline-none placeholder:text-subtle"
        />
        <Kbd>Esc</Kbd>
      </div>
      {searchError ? (
        <div role="alert" className="border-b border-line bg-danger-soft px-4 py-2.5 text-ui leading-relaxed text-danger">
          <p>Session search failed. {searchError} Commands still work.</p>
          <button
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
            className="mt-1.5 rounded-control bg-hover px-2.5 py-1 text-secondary text-fg transition-colors hover:bg-active"
          >
            Try again
          </button>
        </div>
      ) : null}
      <div ref={listRef} id={listId} role="listbox" aria-label="Commands and sessions" className="max-h-[50vh] overflow-y-auto p-2">
        {commands.length === 0 ? (
          <p role="presentation" className="px-3 py-8 text-center text-ui text-muted">
            Nothing matches. Try a session title, a file name, or a command.
          </p>
        ) : null}
        {commands.map((command, index) => {
          const header = command.section !== lastSection
          lastSection = command.section
          return (
            <div key={command.id} role="presentation">
              {header ? <div role="presentation" className="section-label px-2 pt-2 pb-1">{command.section === 'Chats' ? 'Sessions' : command.section}</div> : null}
              <button
                type="button"
                role="option"
                id={`${listId}-${index}`}
                aria-selected={index === cursor}
                tabIndex={-1}
                data-active={index === cursor}
                onMouseMove={() => setCursor(index)}
                onClick={() => run(command)}
                className={cn('flex min-h-7 w-full items-center gap-2 rounded-control px-2 py-1 text-left', index === cursor && 'bg-hover')}
              >
                <span className="shrink-0 text-muted">{command.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui" dir="auto">
                    {command.label}
                  </span>
                  {command.hint && command.section !== 'Actions' ? (
                    <span className="block truncate text-secondary text-subtle" dir="auto">
                      {command.hint}
                    </span>
                  ) : null}
                </span>
                {command.hint && command.section === 'Actions' ? <Kbd>{command.hint}</Kbd> : null}
                {index === cursor ? <CornerDownLeft className="size-3.5 shrink-0 animate-icon-in text-subtle" /> : null}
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
