import { Activity, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { networkPane, useNetwork } from '@/store/network'
import { Button, IconButton } from '../ui'
import { BreakpointsPanel } from './BreakpointsPanel'
import { CapturePanel } from './CapturePanel'
import { FlowsPanel } from './FlowsPanel'
import { PacketsPanel } from './PacketsPanel'
import { RulesPanel } from './RulesPanel'
import { SetupPanel } from './SetupPanel'

type NetworkTab = 'flows' | 'rules' | 'breakpoints' | 'capture' | 'packets' | 'setup'

const TABS: Array<{ id: NetworkTab; label: string }> = [
  { id: 'flows', label: 'Flows' },
  { id: 'rules', label: 'Rules' },
  { id: 'breakpoints', label: 'Paused' },
  { id: 'capture', label: 'Capture' },
  { id: 'packets', label: 'Packets' },
  { id: 'setup', label: 'Setup' }
]

function stateLabel(state: string | undefined): { text: string; dot: string } {
  switch (state) {
    case 'running':
      return { text: 'Capturing', dot: 'bg-ok' }
    case 'starting':
      return { text: 'Starting…', dot: 'bg-warning animate-pulse' }
    case 'failed':
      return { text: 'Failed', dot: 'bg-danger' }
    default:
      return { text: 'Stopped', dot: 'bg-line-strong' }
  }
}

/** The panel's header, view tabs and current view. */
export function NetworkPane() {
  const status = useNetwork((state) => state.status)
  const error = useNetwork((state) => state.error)
  const breakpoints = useNetwork((state) => state.breakpoints)
  const total = useNetwork((state) => state.total)
  const rules = useNetwork((state) => state.rules)
  const packets = useNetwork((state) => state.packets)
  const liveCaptures = useNetwork((state) => state.liveCaptures)
  const [tab, setTab] = useState<NetworkTab>('flows')
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)

  useEffect(() => {
    useNetwork.getState().start()
  }, [])

  // A new failure is shown even when an earlier one was dismissed.
  useEffect(() => {
    if (!error) setDismissed(null)
  }, [error])

  const state = stateLabel(status?.state)
  const running = status?.state === 'running'
  const starting = status?.state === 'starting'
  const enabledRules = rules?.rules.filter((rule) => rule.enabled).length ?? status?.rules ?? 0

  const toggleCapture = async (): Promise<void> => {
    setBusy(running ? 'stop' : 'start')
    try {
      if (running) await useNetwork.getState().stopCapture()
      else await useNetwork.getState().startCapture()
    } finally {
      setBusy(null)
    }
  }

  const openFlow = (id: string): void => {
    void useNetwork.getState().selectFlow(id)
    setTab('flows')
  }

  const counts: Record<NetworkTab, string | null> = {
    flows: total > 0 ? String(total) : null,
    rules: enabledRules > 0 ? String(enabledRules) : null,
    breakpoints: breakpoints.length > 0 ? String(breakpoints.length) : null,
    capture: liveCaptures.length > 0 ? String(liveCaptures.length) : null,
    packets: packets.length > 0 ? String(packets.length) : null,
    setup: null
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Network" data-testid="network-pane">
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-2.5">
        <Activity className="size-4 shrink-0 text-muted" />
        <h2 className="text-ui font-medium text-fg">Network</h2>
        <span className={cn('size-1.5 shrink-0 rounded-full', state.dot)} aria-hidden="true" />
        <span className="text-meta text-muted" data-testid="network-state">
          {state.text}
        </span>
        <div className="min-w-0 flex-1" />
        {status?.proxy ? (
          <span className="hidden shrink-0 font-mono text-meta text-subtle min-[460px]:inline">
            {status.proxy.host}:{status.proxy.port}
          </span>
        ) : null}
        <Button
          size="sm"
          variant={running ? 'secondary' : 'primary'}
          loading={busy !== null}
          disabled={busy !== null || starting}
          onClick={() => void toggleCapture()}
          data-testid="network-toggle-capture"
        >
          {running ? 'Stop' : 'Start'}
        </Button>
        <IconButton label="Close network panel" onClick={() => networkPane.close()} data-testid="network-close">
          <X className="size-4" />
        </IconButton>
      </header>

      {error && dismissed !== error ? (
        <div role="alert" className="flex shrink-0 items-start gap-2 border-b border-danger/20 bg-danger-soft px-2.5 py-2 text-secondary text-danger">
          <span className="min-w-0 flex-1 selectable break-words">{error}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => setDismissed(error)}
            className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-control hover:bg-hover"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      <nav role="tablist" aria-label="Network views" className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-1.5 py-1">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)}
            data-testid={`network-tab-${item.id}`}
            className={cn(
              'flex h-6 shrink-0 items-center gap-1 rounded-control px-2 text-secondary transition-colors duration-150 ease-ui',
              tab === item.id ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
            )}
          >
            {item.label}
            {counts[item.id] ? (
              <span
                className={cn(
                  'rounded-full px-1 text-micro tabular-nums',
                  item.id === 'breakpoints' ? 'bg-danger/15 text-danger' : 'bg-control text-subtle'
                )}
              >
                {counts[item.id]}
              </span>
            ) : null}
          </button>
        ))}
      </nav>

      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'flows' ? <FlowsPanel onOpenBreakpoints={() => setTab('breakpoints')} /> : null}
        {tab === 'rules' ? <RulesPanel /> : null}
        {tab === 'breakpoints' ? <BreakpointsPanel /> : null}
        {tab === 'capture' ? <CapturePanel onOpenFlow={openFlow} /> : null}
        {tab === 'packets' ? <PacketsPanel onOpenFlow={openFlow} /> : null}
        {tab === 'setup' ? <SetupPanel /> : null}
      </div>
    </section>
  )
}
