import { BookOpenCheck, Boxes, ChevronRight, Columns2, FileCode, FileX, MessageSquarePlus, PanelRight, RotateCcw, Save, ScanSearch, SquarePen, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react'
import { cn, formatBytes } from '@/lib/utils'
import { useChat } from '@/store/chat'
import { isDirty, tabId, useWorkspace, type EditorDoc, type TabRef } from '@/store/workspace'
import { useLayout, useWorkbenchUi, workbench } from '@/store/workbench'
import { SessionView } from '../SessionView'
import { Button, IconButton, Resizer, Tooltip, useDragSize } from '../ui'
import { AnalysisView } from '../workspace/AnalysisView'
import { InstructionsView } from '../workspace/InstructionsView'
import { CodeEditor, pruneEditorStates } from './CodeEditor'

const TAB_MIME = 'application/x-roar-tab'

function TabLabel({ tab }: { tab: TabRef }) {
  const doc = useWorkspace((state) => (tab.kind === 'file' ? state.docs[tab.key] : undefined))
  const root = useWorkspace((state) => (tab.kind === 'instructions' ? state.roots[tab.rootId] : undefined))
  const analysis = useWorkspace((state) => (tab.kind === 'analysis' ? state.analysis : null))
  if (tab.kind === 'file') return <>{doc?.name ?? 'File'}</>
  if (tab.kind === 'instructions') return <>Instructions{root ? ` · ${root.name}` : ''}</>
  return <>{analysis ? `Analysis · ${analysis.name}` : 'Analysis'}</>
}

function TabIcon({ tab }: { tab: TabRef }) {
  if (tab.kind === 'instructions') return <BookOpenCheck className="size-3.5 shrink-0 text-subtle" />
  if (tab.kind === 'analysis') return <Boxes className="size-3.5 shrink-0 text-subtle" />
  return <FileCode className="size-3.5 shrink-0 text-subtle" />
}

function Tab({ group, index, tab, active }: { group: number; index: number; tab: TabRef; active: boolean }) {
  const activateTab = useWorkspace((state) => state.activateTab)
  const closeTab = useWorkspace((state) => state.closeTab)
  const moveTab = useWorkspace((state) => state.moveTab)
  const dirty = useWorkspace((state) => (tab.kind === 'file' ? isDirty(state.docs[tab.key]) : false))
  const path = useWorkspace((state) => (tab.kind === 'file' ? state.docs[tab.key]?.path : undefined))
  const [over, setOver] = useState(false)

  // Closing removes the focused tab; the next one takes focus so keyboard work continues.
  const close = (): void => {
    const tablist = document.querySelector<HTMLElement>(`[data-tablist="${group}"]`)
    closeTab(group, index)
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return
      const tabs = tablist?.querySelectorAll<HTMLElement>('[role="tab"]')
      tabs?.[Math.min(index, (tabs?.length ?? 0) - 1)]?.focus()
    })
  }

  return (
    <Tooltip label={path ? `${path}\nDelete or middle-click to close` : 'Delete or middle-click to close'}>
      <div
        role="tab"
        tabIndex={active ? 0 : -1}
        aria-selected={active}
        aria-keyshortcuts="Delete"
        draggable
        data-testid="editor-tab"
        data-tab={tabId(tab)}
      onDragStart={(event) => {
        event.dataTransfer.setData(TAB_MIME, `${group}:${index}`)
        event.dataTransfer.effectAllowed = 'move'
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(TAB_MIME)) return
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false)
        const raw = event.dataTransfer.getData(TAB_MIME)
        if (!raw) return
        event.preventDefault()
        event.stopPropagation()
        const [fromGroup, fromIndex] = raw.split(':').map(Number) as [number, number]
        moveTab(fromGroup, fromIndex, group, index)
      }}
      onClick={() => activateTab(group, index)}
      onAuxClick={(event) => event.button === 1 && close()}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') activateTab(group, index)
        else if (event.key === 'Delete') close()
      }}
      className={cn(
        'group/tab relative flex h-full max-w-56 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 border-r border-line pr-1 pl-3 text-ui transition-colors duration-150 ease-ui focus-visible:outline-offset-[-2px]',
        active ? 'bg-bg text-fg' : 'text-muted hover:bg-hover hover:text-fg',
        over && 'shadow-diff'
      )}
    >
      <TabIcon tab={tab} />
      <span className="min-w-0 truncate">
        <TabLabel tab={tab} />
      </span>
      {/* Pointer users get a visible close control; keyboard users close with Delete. */}
      <button
        type="button"
        tabIndex={-1}
        aria-label={dirty ? 'Close (unsaved changes)' : 'Close'}
        onClick={(event) => {
          event.stopPropagation()
          close()
        }}
        className={cn(
          'relative flex size-6 shrink-0 items-center justify-center rounded-control text-subtle transition-opacity duration-150 ease-ui hover:bg-active hover:text-fg',
          active ? 'pointer-events-auto' : 'pointer-events-none group-hover/tab:pointer-events-auto'
        )}
      >
        {dirty ? <span className="size-2 rounded-full bg-fg group-hover/tab:hidden" /> : null}
        <X className={cn('size-3.5', dirty ? 'hidden group-hover/tab:block' : active ? '' : 'opacity-0 group-hover/tab:opacity-100')} />
      </button>
      </div>
    </Tooltip>
  )
}

function Breadcrumbs({ doc }: { doc: EditorDoc }) {
  const root = useWorkspace((state) => state.roots[doc.rootId])
  const parts = doc.path.split('/')
  return (
    <div className="flex h-7 min-w-0 shrink-0 items-center gap-0.5 overflow-hidden border-b border-line px-3 text-meta text-subtle" dir="ltr">
      {root ? <span className="shrink-0">{root.name}</span> : null}
      {parts.map((part, index) => (
        <span key={index} className={cn('flex min-w-0 items-center gap-0.5', index === parts.length - 1 ? 'shrink-0 text-muted' : 'truncate')}>
          <ChevronRight className="size-3 shrink-0" />
          <span className="truncate">{part}</span>
        </span>
      ))}
    </div>
  )
}

function FileActions({ doc }: { doc: EditorDoc }) {
  const save = useWorkspace((state) => state.save)
  const revert = useWorkspace((state) => state.revert)
  const saving = useWorkspace((state) => state.saving[doc.key] === true)
  const addFileToChat = useWorkspace((state) => state.addFileToChat)
  const analyzeFile = useWorkspace((state) => state.analyzeFile)
  const dirty = isDirty(doc)
  return (
    <>
      <IconButton label="Add file to the agent's message" onClick={() => void addFileToChat(doc.rootId, doc.path)}>
        <MessageSquarePlus className="size-3.5" />
      </IconButton>
      <IconButton label="Analyze (static)" onClick={() => void analyzeFile(doc.rootId, doc.path)}>
        <ScanSearch className="size-3.5" />
      </IconButton>
      <IconButton label="Revert changes" disabled={!dirty} onClick={() => revert(doc.key)}>
        <RotateCcw className="size-3.5" />
      </IconButton>
      <Button size="sm" variant={dirty ? 'primary' : 'ghost'} icon={<Save className="size-3.5" />} disabled={!dirty || saving} loading={saving} onClick={() => void save(doc.key)} title="Save (Ctrl+S)" className="h-6.5">
        Save
      </Button>
    </>
  )
}

function Unreadable({ doc }: { doc: EditorDoc }) {
  const analyzeFile = useWorkspace((state) => state.analyzeFile)
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
      <FileX className="size-5 text-subtle" />
      <p className="text-ui font-normal">{doc.truncated ? 'This file is too large to edit here' : 'This is a binary file'}</p>
      <p className="max-w-72 text-secondary leading-relaxed text-muted">
        {formatBytes(doc.size)}
        {doc.truncated ? ' · open it in an external editor to change it' : ' · it cannot be edited as text'}
      </p>
      <Button size="sm" className="mt-1" icon={<ScanSearch className="size-3.5" />} onClick={() => void analyzeFile(doc.rootId, doc.path)}>
        Analyze statically
      </Button>
    </div>
  )
}

function Group({ index, count }: { index: number; count: number }) {
  const group = useWorkspace((state) => state.groups[index])
  const focused = useWorkspace((state) => state.focusedGroup === index)
  const focusGroup = useWorkspace((state) => state.focusGroup)
  const moveTab = useWorkspace((state) => state.moveTab)
  const splitEditor = useWorkspace((state) => state.splitEditor)
  const tab = group?.tabs[group.active]
  const doc = useWorkspace((state) => (tab?.kind === 'file' ? state.docs[tab.key] : undefined))
  const [splitTarget, setSplitTarget] = useState(false)
  if (!group) return null

  const dropOnBar = (event: DragEvent): void => {
    const raw = event.dataTransfer.getData(TAB_MIME)
    if (!raw) return
    event.preventDefault()
    const [fromGroup, fromIndex] = raw.split(':').map(Number) as [number, number]
    moveTab(fromGroup, fromIndex, index, group.tabs.length)
  }

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-col"
      aria-label={`Editor group ${index + 1}`}
      data-testid="editor-group"
      data-focused={focused}
      onPointerDownCapture={() => focusGroup(index)}
      onFocusCapture={() => focusGroup(index)}
    >
      <div className="flex h-9 shrink-0 items-stretch border-b border-line bg-surface">
        <div
          role="tablist"
          aria-label="Open files"
          data-tablist={index}
          className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none]"
          onDragOver={(event) => event.dataTransfer.types.includes(TAB_MIME) && event.preventDefault()}
          onDrop={dropOnBar}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
            const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
            const current = items.indexOf(event.target as HTMLElement)
            if (current === -1) return
            event.preventDefault()
            const next = event.key === 'ArrowLeft' ? Math.max(0, current - 1) : event.key === 'ArrowRight' ? Math.min(items.length - 1, current + 1) : event.key === 'Home' ? 0 : items.length - 1
            items[next]?.focus()
            items[next]?.click()
          }}
        >
          {group.tabs.map((item, at) => (
            <Tab key={tabId(item)} group={index} index={at} tab={item} active={at === group.active} />
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 px-1.5">
          {doc && doc.text && !doc.truncated ? <FileActions doc={doc} /> : null}
          <IconButton label={count > 1 ? 'Focus the other group (Ctrl+\\)' : 'Split editor (Ctrl+\\)'} onClick={splitEditor} data-testid="split-editor">
            <Columns2 className="size-3.5" />
          </IconButton>
        </div>
      </div>
      {doc ? <Breadcrumbs doc={doc} /> : null}
      <div
        className="relative flex min-h-0 flex-1 flex-col"
        onDragOver={(event) => {
          if (count > 1 || !event.dataTransfer.types.includes(TAB_MIME)) return
          event.preventDefault()
          setSplitTarget(true)
        }}
        onDragLeave={() => setSplitTarget(false)}
        onDrop={(event) => {
          setSplitTarget(false)
          const raw = event.dataTransfer.getData(TAB_MIME)
          if (!raw || count > 1) return
          event.preventDefault()
          const [fromGroup, fromIndex] = raw.split(':').map(Number) as [number, number]
          moveTab(fromGroup, fromIndex, 1, 0)
        }}
      >
        {!tab ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <FileCode className="size-5 text-subtle" />
            <p className="text-ui font-normal">{count > 1 ? 'Drag a tab here, or open a file while this group is focused.' : 'Open a file from the Explorer.'}</p>
            <p className="text-secondary text-muted">Ctrl+S saves · Ctrl+F finds · Ctrl+L sends a selection to the agent</p>
          </div>
        ) : tab.kind === 'analysis' ? (
          <AnalysisView />
        ) : tab.kind === 'instructions' ? (
          <InstructionsView rootId={tab.rootId} />
        ) : !doc ? null : doc.text && !doc.truncated ? (
          <CodeEditor doc={doc} autoFocus={focused} />
        ) : (
          <Unreadable doc={doc} />
        )}
        {splitTarget ? (
          <div className="pointer-events-none absolute inset-y-2 right-2 left-1/2 z-30 flex animate-fade-in items-center justify-center rounded-card border-2 border-dashed border-accent bg-accent-soft text-secondary font-normal text-fg">
            Split right
          </div>
        ) : null}
      </div>
    </section>
  )
}

const clampRatio = (value: number): number => Math.min(0.85, Math.max(0.15, value))
/** The usable width of each editor group and the dividers between them. */
const MIN_EDITOR_GROUP = 360
const GROUP_DIVIDER = 7
/** The smallest agent beside the editor groups; below this the agent floats. */
const MIN_AGENT = 300

/** The width every open editor group needs before the agent takes any room. */
const groupNeed = (groups: number): number => MIN_EDITOR_GROUP * groups + GROUP_DIVIDER * Math.max(0, groups - 1)

const clampAgent = (value: number, available: number, groups: number): number =>
  Math.min(Math.min(960, Math.max(MIN_AGENT, available - (groupNeed(groups) + GROUP_DIVIDER))), Math.max(MIN_AGENT, value))

function AgentPane() {
  const session = useChat((state) => state.activeId)
  const title = useChat((state) => (state.activeId ? state.conversations[state.activeId]?.title : undefined))
  const newChat = useChat((state) => state.newChat)
  return (
    <aside className="@container flex h-full min-w-0 flex-col bg-bg" aria-label="Agent" data-testid="agent-pane">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-bg pr-1 pl-3">
        <span className="text-secondary font-normal">Agent</span>
        <Tooltip label={title}>
          <span className="min-w-0 flex-1 truncate text-secondary text-subtle" dir="auto">
            {session ? `· ${title || 'Untitled session'}` : '· new session'}
          </span>
        </Tooltip>
        <IconButton label="New session (Ctrl+N)" onClick={newChat}>
          <SquarePen className="size-3.5" />
        </IconButton>
        <IconButton label="Hide agent (Ctrl+L)" onClick={() => workbench.toggleAgentPane(false)}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <SessionView session={session} />
      </div>
    </aside>
  )
}

/** Files first: editor groups with tabs, and the focused agent session beside them. */
export function EditorWorkbench() {
  const groups = useWorkspace((state) => state.groups.length)
  const docs = useWorkspace((state) => state.docs)
  const agentOpen = useLayout((layout) => layout.editor.agentOpen)
  const agentWidth = useLayout((layout) => layout.editor.agentWidth)
  const groupRatio = useLayout((layout) => layout.editor.groupRatio)
  const agentForced = useWorkbenchUi((state) => state.agentForced)
  const setAgentSuppressed = useWorkbenchUi((state) => state.setAgentSuppressed)
  const setAgentForced = useWorkbenchUi((state) => state.setAgentForced)
  const areaRef = useRef<HTMLDivElement>(null)
  const workbenchRef = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)
  const ratio = useDragSize(groupRatio, clampRatio, (value) => workbench.setGroupRatio(value))
  const agent = useDragSize(agentWidth, (value) => clampAgent(value, available || 1600, groups), (value) => workbench.setAgentWidth(value))

  // Editor states of closed files are dropped with their documents.
  useEffect(() => pruneEditorStates(new Set(Object.keys(docs))), [docs])

  useLayoutEffect(() => {
    const element = workbenchRef.current
    if (!element) return
    const update = (): void => setAvailable(element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // The agent narrows with the workbench so every open group keeps its width;
  // its saved width comes back when there is room. Below both the groups' need
  // and the agent minimum it floats instead of squeezing the editor.
  const width = available > 0 ? clampAgent(agent.value, available, groups) : agent.value
  const floating = available > 0 && available < groupNeed(groups) + GROUP_DIVIDER + MIN_AGENT
  const floatingWidth = Math.min(420, Math.max(MIN_AGENT, Math.floor(available / 2)))
  // A narrow editor collapses the agent to its rail rather than covering an
  // editor group. The rail, Ctrl+L and the title bar force it open when asked.
  const suppressed = floating && !agentForced
  useLayoutEffect(() => {
    setAgentSuppressed(suppressed)
  }, [suppressed, setAgentSuppressed])
  useEffect(() => {
    if (agentForced && !floating) setAgentForced(false)
  }, [agentForced, floating, setAgentForced])

  return (
    <div ref={workbenchRef} className="relative flex min-h-0 min-w-0 flex-1" data-testid="editor-workbench">
      <div ref={areaRef} className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 animate-fade-in flex-col" style={{ flex: groups > 1 ? `${ratio.value} 1 0` : '1 1 0' }}>
          <Group index={0} count={groups} />
        </div>
        {groups > 1 ? (
          <>
            <Resizer
              orientation="vertical"
              label="Resize editor groups"
              value={ratio.value * 100}
              min={15}
              max={85}
              className="border-l border-line"
              onDrag={(delta) => ratio.drag(delta / (areaRef.current?.clientWidth ?? 1))}
              onCommit={ratio.commit}
              onStep={(direction) => ratio.step(ratio.value + direction * 0.05)}
              onReset={() => ratio.step(0.5)}
            />
            <div className="flex min-h-0 min-w-0 animate-fade-in flex-col" style={{ flex: `${1 - ratio.value} 1 0` }}>
              <Group index={1} count={groups} />
            </div>
          </>
        ) : null}
      </div>
      {agentOpen && !suppressed ? (
        floating ? (
          // When the user asks for it in a narrow editor, the agent floats over the groups rather than squeezing them.
          <div
            className="absolute inset-y-0 right-0 z-30 flex animate-panel-in flex-col border-l border-line bg-bg shadow-pop"
            style={{ width: floatingWidth }}
          >
            <AgentPane />
          </div>
        ) : (
          <>
            <Resizer
              orientation="vertical"
              label="Resize agent"
              value={width}
              min={MIN_AGENT}
              max={available > 0 ? Math.max(MIN_AGENT, available - (groupNeed(groups) + GROUP_DIVIDER)) : 960}
              className="border-l border-line"
              onDrag={(delta) => agent.drag(delta, -1)}
              onCommit={agent.commit}
              onStep={(direction) => agent.step(width - direction * 24)}
              onReset={() => agent.step(420)}
            />
            <div className="flex min-h-0 shrink-0 animate-panel-in flex-col" style={{ width }}>
              <AgentPane />
            </div>
          </>
        )
      ) : (
        <div className="flex shrink-0 flex-col items-center border-l border-line bg-bg px-1 py-1.5">
          <IconButton label="Show agent (Ctrl+L)" onClick={() => workbench.showAgent()} data-testid="show-agent">
            <PanelRight className="size-3.5" />
          </IconButton>
        </div>
      )}
    </div>
  )
}
