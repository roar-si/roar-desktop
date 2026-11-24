import { Ban, CirclePause, Play } from 'lucide-react'
import { useState } from 'react'
import type { NetworkBreakpoint } from '@shared/network'
import { api, errorMessage, logError, relativeTime } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button } from '../ui'
import { flowHost, flowPath, methodTone, statusText, statusTone } from './format'

function BreakpointRow({ breakpoint }: { breakpoint: NetworkBreakpoint }) {
  const [busy, setBusy] = useState<'continue' | 'drop' | null>(null)

  const resume = async (drop: boolean): Promise<void> => {
    setBusy(drop ? 'drop' : 'continue')
    try {
      await api.network.resumeBreakpoint(breakpoint.id, drop ? { drop: true } : {})
      useApp.getState().toast('success', drop ? 'The exchange was dropped.' : 'The exchange continued.')
    } catch (error) {
      logError('network.resumeBreakpoint', error)
      useApp.getState().toast('error', errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  const secondsLeft = Math.max(0, Math.round((breakpoint.expiresAt - Date.now()) / 1000))

  return (
    <div className="border-b border-line px-2.5 py-2" data-testid="network-breakpoint-row">
      <div className="flex items-center gap-2">
        <span className="shrink-0 rounded-control bg-warning-soft px-1.5 py-0.5 text-meta text-warning">{breakpoint.stage}</span>
        <span className={`shrink-0 font-mono text-meta font-medium ${methodTone(breakpoint.method)}`}>{breakpoint.method}</span>
        <span className={statusTone({ status: breakpoint.status })}>
          <span className="font-mono text-meta tabular-nums">{statusText({ status: breakpoint.status })}</span>
        </span>
        <span className="min-w-0 flex-1 truncate text-ui text-fg" title={breakpoint.url}>
          {flowPath(breakpoint.url)}
        </span>
      </div>
      <div className="mt-0.5 flex items-center gap-2 pl-1 text-meta text-subtle">
        <span className="min-w-0 truncate">{flowHost(breakpoint.url)}</span>
        <span className="ml-auto shrink-0">{secondsLeft}s left</span>
        <span className="shrink-0">{relativeTime(breakpoint.createdAt)}</span>
      </div>
      <p className="mt-1 text-meta leading-relaxed text-muted">{breakpoint.reason}</p>
      <details className="mt-1">
        <summary className="cursor-pointer text-meta text-subtle hover:text-fg">Headers and body</summary>
        <dl className="mt-1 max-h-40 overflow-y-auto rounded-control border border-line px-2 py-1 font-mono text-meta">
          {breakpoint.headers.map((header, index) => (
            <div key={`${header.name}-${index}`} className="flex gap-2 py-0.5">
              <dt className="shrink-0 text-subtle">{header.name}:</dt>
              <dd className="min-w-0 break-all text-fg">{header.value}</dd>
            </div>
          ))}
        </dl>
        {breakpoint.body !== null ? (
          <>
            <pre className="selectable mt-1 max-h-40 overflow-auto rounded-control border border-line bg-control p-2 font-mono text-meta leading-relaxed whitespace-pre-wrap break-all text-fg">
              {breakpoint.body || '(empty)'}
            </pre>
            {breakpoint.bodyTruncated ? <p className="mt-0.5 text-meta text-warning">The body preview was cut at the display limit.</p> : null}
          </>
        ) : (
          <p className="mt-1 text-meta text-subtle">No text body.</p>
        )}
      </details>
      <div className="mt-1.5 flex items-center gap-1.5">
        <Button size="sm" variant="primary" icon={<Play className="size-3" />} loading={busy === 'continue'} disabled={busy !== null} onClick={() => void resume(false)}>
          Continue
        </Button>
        <Button size="sm" variant="danger" icon={<Ban className="size-3" />} loading={busy === 'drop'} disabled={busy !== null} onClick={() => void resume(true)}>
          Drop
        </Button>
      </div>
    </div>
  )
}

/** Exchanges a rule is holding at a breakpoint, each with its captured state. */
export function BreakpointsPanel() {
  const breakpoints = useNetwork((state) => state.breakpoints)
  const [dropping, setDropping] = useState(false)

  const dropAll = (): void => {
    useApp.getState().ask({
      title: 'Drop every paused exchange?',
      message: `${breakpoints.length} ${breakpoints.length === 1 ? 'exchange fails' : 'exchanges fail'} with a connection error instead of reaching its server.`,
      confirmLabel: 'Drop all',
      danger: true,
      onConfirm: async () => {
        setDropping(true)
        try {
          await api.network.clearBreakpoints()
          useApp.getState().toast('success', 'Every paused exchange was dropped.')
        } catch (error) {
          logError('network.clearBreakpoints', error)
          useApp.getState().toast('error', errorMessage(error))
        } finally {
          setDropping(false)
        }
      }
    })
  }

  if (breakpoints.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center">
        <CirclePause className="size-6 text-subtle" />
        <p className="text-ui text-fg">Nothing is paused</p>
        <p className="max-w-[280px] text-secondary leading-relaxed text-muted">
          A rule whose action is <span className="font-mono text-fg">breakpoint</span> holds matching exchanges here so they can be inspected and
          changed before they continue. Each one expires on its own if it is left too long.
        </p>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-2 py-1.5">
        <span className="text-secondary text-muted">
          {breakpoints.length} {breakpoints.length === 1 ? 'exchange paused' : 'exchanges paused'}
        </span>
        <div className="ml-auto">
          <Button size="sm" variant="danger" loading={dropping} onClick={dropAll}>
            Drop all
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {breakpoints.map((breakpoint) => (
          <BreakpointRow key={breakpoint.id} breakpoint={breakpoint} />
        ))}
      </div>
    </div>
  )
}
