import { Bot, Code2, Globe, PanelLeft, PanelLeftClose, PanelRight, PanelRightClose, Search } from 'lucide-react'
import type { Workbench } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { useWorkspace, isDirty } from '@/store/workspace'
import { browserPane, useBrowser } from '@/store/browser'
import { useLayout, workbench } from '@/store/workbench'
import { IconButton, Kbd, Logo } from './ui'

function SwitchButton({ id, label, icon, badge }: { id: Workbench; label: string; icon: React.ReactNode; badge?: React.ReactNode }) {
  const current = useLayout((layout) => layout.workbench)
  const active = current === id
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      onClick={() => workbench.set(id)}
      data-testid={`workbench-${id}`}
      title={`${label} (Ctrl+E switches)`}
      className={cn(
        'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12.5px] transition-colors',
        active ? 'bg-elevated font-medium text-fg shadow-[0_0_0_1px_var(--line)]' : 'text-muted hover:text-fg'
      )}
    >
      {icon}
      {label}
      {badge}
    </button>
  )
}

/**
 * The window's top edge: the sidebar toggle, the switch between the agents and
 * editor workbenches, and the command centre. The rest of the bar drags the window.
 */
export function TitleBar() {
  const platform = useApp((state) => state.info?.platform)
  const sidebarOpen = useApp((state) => state.settings.sidebarOpen)
  const updateSettings = useApp((state) => state.updateSettings)
  const setPalette = useApp((state) => state.setPalette)
  const mode = useLayout((layout) => layout.workbench)
  const reviewOpen = useLayout((layout) => layout.agents.reviewOpen)
  const agentOpen = useLayout((layout) => layout.editor.agentOpen)
  const running = useChat((state) => Object.keys(state.streaming).length)
  const unsaved = useWorkspace((state) => Object.values(state.docs).filter(isDirty).length)
  const mac = platform === 'darwin'
  const rightOpen = mode === 'agents' ? reviewOpen : agentOpen
  const browserOpen = useLayout((layout) => layout.browser.open)
  const browserErrors = useBrowser((state) => state.state?.tabs.reduce((sum, tab) => sum + tab.errors, 0) ?? 0)

  return (
    <header className={cn('drag flex h-10 shrink-0 items-center gap-2 border-b border-line bg-surface', mac ? 'pl-20' : 'pl-2.5', mac ? 'pr-2.5' : 'pr-[148px]')}>
      {mac ? null : <Logo className="size-5 shrink-0" />}
      <IconButton
        label={sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'}
        size="sm"
        onClick={() => void updateSettings({ sidebarOpen: !sidebarOpen })}
        data-testid="toggle-sidebar"
      >
        <span key={sidebarOpen ? 'open' : 'closed'} className="flex animate-icon-in">
          {sidebarOpen ? <PanelLeftClose className="size-4" /> : <PanelLeft className="size-4" />}
        </span>
      </IconButton>
      <div
        role="tablist"
        aria-label="Workbench"
        className="no-drag flex items-center gap-0.5 rounded-lg bg-hover p-0.5"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
          const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
          const current = tabs.indexOf(event.target as HTMLElement)
          if (current === -1) return
          event.preventDefault()
          const next = event.key === 'ArrowLeft' ? (current - 1 + tabs.length) % tabs.length : event.key === 'ArrowRight' ? (current + 1) % tabs.length : event.key === 'Home' ? 0 : tabs.length - 1
          tabs[next]?.focus()
          tabs[next]?.click()
        }}
      >
        <SwitchButton
          id="agents"
          label="Agents"
          icon={<Bot className="size-3.5" />}
          badge={running > 0 ? <span className="flex size-4 animate-status-in items-center justify-center rounded-full bg-accent text-[10px] font-semibold text-accent-fg tabular-nums" aria-label={`${running} running`}>{running}</span> : null}
        />
        <SwitchButton
          id="editor"
          label="Editor"
          icon={<Code2 className="size-3.5" />}
          badge={unsaved > 0 ? <span className="size-1.5 animate-status-in rounded-full bg-accent" aria-label={`${unsaved} unsaved`} /> : null}
        />
      </div>
      <div className="flex min-w-0 flex-1 justify-center">
        <button
          type="button"
          onClick={() => setPalette(true)}
          data-testid="command-centre"
          className="no-drag flex h-7 w-full max-w-md min-w-0 items-center gap-2 rounded-md border border-line bg-bg/60 px-2.5 text-[12.5px] text-subtle transition-colors hover:border-line-strong hover:text-muted"
        >
          <Search className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-left">Search sessions, files and commands</span>
          <Kbd>Ctrl K</Kbd>
        </button>
      </div>
      <IconButton
        label={browserOpen ? 'Hide browser (Ctrl+Shift+B)' : 'Show browser (Ctrl+Shift+B)'}
        size="sm"
        active={browserOpen}
        className="relative"
        onClick={() => browserPane.toggle()}
        data-testid="toggle-browser"
      >
        <Globe className="size-4" />
        {browserErrors > 0 && !browserOpen ? <span className="absolute top-1 right-1 size-1.5 animate-status-in rounded-full bg-danger" aria-label={`${browserErrors} console errors`} /> : null}
      </IconButton>
      <IconButton
        label={mode === 'agents' ? (reviewOpen ? 'Hide review (Ctrl+Shift+R)' : 'Show review (Ctrl+Shift+R)') : agentOpen ? 'Hide agent (Ctrl+L)' : 'Show agent (Ctrl+L)'}
        size="sm"
        active={rightOpen}
        onClick={() => (mode === 'agents' ? workbench.toggleReview() : workbench.toggleAgentPane())}
        data-testid="toggle-right-pane"
      >
        <span key={rightOpen ? 'open' : 'closed'} className="flex animate-icon-in">
          {rightOpen ? <PanelRightClose className="size-4" /> : <PanelRight className="size-4" />}
        </span>
      </IconButton>
    </header>
  )
}
