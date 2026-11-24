import { Activity, Download, Eraser, Search, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { NetworkFlowSummary } from '@shared/network'
import { api, cn, errorMessage, formatDuration, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork, type NetworkFilters } from '@/store/network'
import { Button, IconButton, Select, Spinner, TextInput } from '../ui'
import { clockTime, flowHost, flowPath, methodTone, statusText, statusTone } from './format'
import { FlowDetail } from './FlowDetail'

const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']

const STATUS_OPTIONS: Array<{ value: NetworkFilters['status']; label: string }> = [
  { value: 'all', label: 'All statuses' },
  { value: 'success', label: '2xx success' },
  { value: 'redirect', label: '3xx redirect' },
  { value: 'client-error', label: '4xx client error' },
  { value: 'server-error', label: '5xx server error' },
  { value: 'failed', label: 'Failed' },
  { value: 'pending', label: 'Pending' }
]

const NO_FILTERS: NetworkFilters = { search: '', method: '', status: 'all', changed: false, sessionId: null }

function FlowRow({ flow, onSelect }: { flow: NetworkFlowSummary; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      data-testid="network-flow-row"
      className="flex w-full flex-col gap-0.5 border-b border-line/60 px-2.5 py-1.5 text-left transition-colors duration-100 hover:bg-hover active:bg-active"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className={cn('w-12 shrink-0 font-mono text-meta font-medium', methodTone(flow.method))}>{flow.method}</span>
        <span className="min-w-0 flex-1 truncate text-ui text-fg">{flowPath(flow.url)}</span>
        <span className={cn('shrink-0 font-mono text-meta tabular-nums', statusTone(flow))}>{statusText(flow)}</span>
      </span>
      <span className="flex min-w-0 items-center gap-2 pl-[56px] text-meta text-subtle">
        <span className="min-w-0 truncate">{flowHost(flow.url)}</span>
        {flow.mocked ? <span className="shrink-0 text-info-accent">mock</span> : null}
        {!flow.mocked && flow.rules.length > 0 ? <span className="shrink-0 text-info-accent">rule</span> : null}
        {flow.websocket ? <span className="shrink-0">ws</span> : null}
        {flow.sse ? <span className="shrink-0">sse</span> : null}
        {flow.tabId ? <span className="shrink-0">tab</span> : null}
        <span className="ml-auto shrink-0 tabular-nums">{flow.durationMs === undefined ? '···' : formatDuration(flow.durationMs)}</span>
        <span className="shrink-0 tabular-nums">{clockTime(flow.startedAt).slice(0, 8)}</span>
      </span>
    </button>
  )
}

/** The flow list and its filters; an opened flow replaces the list with its detail. */
export function FlowsPanel({ onOpenBreakpoints }: { onOpenBreakpoints: () => void }) {
  const flows = useNetwork((state) => state.flows)
  const total = useNetwork((state) => state.total)
  const loading = useNetwork((state) => state.loading)
  const status = useNetwork((state) => state.status)
  const filters = useNetwork((state) => state.filters)
  const sessions = useNetwork((state) => state.sessions)
  const selectedFlow = useNetwork((state) => state.selectedFlow)
  const setFilters = useNetwork((state) => state.setFilters)
  const selectFlow = useNetwork((state) => state.selectFlow)
  const [exporting, setExporting] = useState(false)

  const methods = useMemo(() => {
    const present = new Set(flows.map((flow) => flow.method))
    const extra = [...present].filter((method) => !METHOD_ORDER.includes(method)).sort()
    return [...METHOD_ORDER.filter((method) => present.has(method)), ...extra]
  }, [flows])

  if (selectedFlow) return <FlowDetail onOpenBreakpoints={onOpenBreakpoints} />

  const filtered = filters.search.trim() !== '' || filters.method !== '' || filters.status !== 'all' || filters.changed || filters.sessionId !== null
  const running = status?.state === 'running'

  const exportHar = async (): Promise<void> => {
    setExporting(true)
    try {
      const result = await api.network.exportHar(filters.sessionId ?? undefined)
      if (result) useApp.getState().toast('success', `Wrote ${result.flows} flows to ${result.path}.`)
    } catch (error) {
      logError('network.exportHar', error)
      useApp.getState().toast('error', errorMessage(error))
    } finally {
      setExporting(false)
    }
  }

  const clear = (): void => {
    const session = filters.sessionId ? sessions.find((entry) => entry.id === filters.sessionId) : undefined
    useApp.getState().ask({
      title: 'Clear captured flows?',
      message: `Deletes ${session ? `the flows of "${session.name}"` : 'every captured flow'} from local history, including stored bodies. This cannot be undone.`,
      confirmLabel: 'Clear flows',
      danger: true,
      onConfirm: () => useNetwork.getState().clearFlows(session?.id)
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-line px-2 py-1.5">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-subtle" />
            <TextInput
              value={filters.search}
              onChange={(event) => setFilters({ search: event.target.value })}
              placeholder="Filter by address"
              aria-label="Filter flows by address"
              className="h-7 pr-7 pl-7 text-secondary"
            />
            {filters.search ? (
              <button
                type="button"
                aria-label="Clear the address filter"
                onClick={() => setFilters({ search: '' })}
                className="absolute top-1/2 right-1 flex size-5 -translate-y-1/2 items-center justify-center rounded-control text-subtle hover:bg-hover hover:text-fg"
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>
          <IconButton
            label="Only flows a rule changed"
            active={filters.changed}
            pressed={filters.changed}
            onClick={() => setFilters({ changed: !filters.changed })}
          >
            <span className="text-[10px] font-semibold">R</span>
          </IconButton>
          <IconButton label="Export as HAR" onClick={() => void exportHar()} disabled={exporting || flows.length === 0}>
            {exporting ? <Spinner className="size-3.5" /> : <Download className="size-4" />}
          </IconButton>
          <IconButton label="Clear flows" onClick={clear} disabled={total === 0}>
            <Eraser className="size-4" />
          </IconButton>
        </div>
        <div className="flex items-center gap-1.5">
          <Select
            value={filters.method}
            onChange={(event) => setFilters({ method: event.target.value })}
            aria-label="Filter by method"
            className="min-w-0 flex-1"
          >
            <option value="">Any method</option>
            {methods.map((method) => (
              <option key={method} value={method}>
                {method}
              </option>
            ))}
          </Select>
          <Select
            value={filters.status}
            onChange={(event) => setFilters({ status: event.target.value as NetworkFilters['status'] })}
            aria-label="Filter by status"
            className="min-w-0 flex-1"
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
          {sessions.length > 1 ? (
            <Select
              value={filters.sessionId ?? ''}
              onChange={(event) => setFilters({ sessionId: event.target.value || null })}
              aria-label="Filter by capture session"
              className="min-w-0 flex-1"
            >
              <option value="">All sessions</option>
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.name}
                </option>
              ))}
            </Select>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {flows.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
            <Activity className={cn('size-6', running ? 'text-ok' : 'text-subtle')} />
            <p className="text-ui text-fg">{filtered ? 'No flows match these filters' : running ? 'Waiting for traffic' : 'Capture is stopped'}</p>
            <p className="max-w-[280px] text-secondary leading-relaxed text-muted">
              {filtered ? (
                'Widen the filters to see the flows already captured.'
              ) : running ? (
                <>
                  Requests are recorded when they pass through <span className="font-mono text-fg">{status?.proxy?.host}:{status?.proxy?.port}</span>. Roar&rsquo;s browser uses it
                  automatically while the browser proxy is on.
                </>
              ) : (
                'Start capture to record requests from Roar’s browser or from an application pointed at the local proxy.'
              )}
            </p>
            {filtered ? (
              <Button size="sm" onClick={() => setFilters(NO_FILTERS)}>
                Clear filters
              </Button>
            ) : running ? null : (
              <Button size="sm" variant="primary" onClick={() => void useNetwork.getState().startCapture()}>
                Start capture
              </Button>
            )}
          </div>
        ) : (
          flows.map((flow) => <FlowRow key={flow.id} flow={flow} onSelect={() => void selectFlow(flow.id)} />)
        )}
      </div>

      <div className="flex h-6 shrink-0 items-center gap-2 border-t border-line px-2.5 text-meta text-subtle">
        <span className="tabular-nums">
          {flows.length === total ? `${total} ${total === 1 ? 'flow' : 'flows'}` : `${flows.length} of ${total} flows`}
        </span>
        {loading ? <Spinner className="size-3" /> : null}
        <span className="ml-auto tabular-nums">{status?.capture.dropped ? `${status.capture.dropped} dropped` : null}</span>
      </div>
    </div>
  )
}
