import { CircleAlert, CirclePause, Database, RefreshCw, Settings2, Square, Trash, Wrench } from 'lucide-react'
import type { CodebaseStatus } from '@shared/schemas'
import { cn, formatBytes } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useWorkspace } from '@/store/workspace'
import { Button, Disclosure, Popover, Spinner, Tooltip } from '../ui'

const BUSY = new Set<CodebaseStatus['state']>(['scanning', 'indexing', 'embedding'])

function percent(status: CodebaseStatus): number | null {
  if (!status.progress || status.progress.total === 0) return null
  return Math.min(100, Math.round((status.progress.done / status.progress.total) * 100))
}

/** A short label for the chip: what the index is doing or how complete it is. */
function chipLabel(status: CodebaseStatus | undefined): { text: string; tone: string } {
  if (!status) return { text: 'Index', tone: 'text-subtle' }
  const done = percent(status)
  switch (status.state) {
    case 'scanning':
      return { text: 'Scanning…', tone: 'text-muted' }
    case 'indexing':
      return { text: done === null ? 'Indexing…' : `Indexing ${done}%`, tone: 'text-muted' }
    case 'embedding':
      return { text: done === null ? 'Embedding…' : `Embedding ${done}%`, tone: 'text-muted' }
    case 'paused':
      return { text: 'Paused', tone: 'text-muted' }
    case 'error':
      return { text: 'Not indexed', tone: 'text-danger' }
    case 'disabled':
      return { text: 'Not indexed', tone: 'text-subtle' }
    case 'idle':
      if (status.files.indexed === 0) return { text: 'Not indexed', tone: 'text-subtle' }
      return { text: 'Indexed', tone: 'text-muted' }
    default:
      return status.semantic.available ? { text: 'Indexed', tone: 'text-ok' } : { text: 'Indexed · keywords', tone: 'text-muted' }
  }
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-secondary">
      <span className="text-subtle">{label}</span>
      <span className="truncate text-right font-mono text-code text-fg tabular-nums">{value}</span>
    </div>
  )
}

const count = (value: number): string => value.toLocaleString()

/** The index chip in the Explorer header, with details and controls in a popover. */
export function IndexStatusButton({ rootId }: { rootId: string }) {
  const root = useWorkspace((state) => state.roots[rootId])
  const status = useWorkspace((state) => (root ? state.indexStatus[root.path] : undefined))
  const indexAction = useWorkspace((state) => state.indexAction)
  const openSettings = useApp((state) => state.openSettings)
  const ask = useApp((state) => state.ask)
  const label = chipLabel(status)
  const busy = status ? BUSY.has(status.state) : false
  const done = status ? percent(status) : null

  return (
    <Popover
      align="end"
      trigger={(props) => (
        <button
          type="button"
          {...props}
          data-testid="index-status"
          data-state={status?.state ?? 'unknown'}
          className="flex h-7 shrink-0 items-center gap-1.5 rounded-control px-2 text-secondary transition-colors duration-150 ease-ui hover:bg-hover"
          title="Codebase index"
        >
          {busy ? <Spinner className="size-3.5" /> : status?.state === 'error' ? <CircleAlert className="size-3.5 text-danger" /> : status?.state === 'paused' ? <CirclePause className="size-3.5 text-muted" /> : <Database className={cn('size-3.5', label.tone)} />}
          <span className={label.tone}>{label.text}</span>
        </button>
      )}
    >
      {(close) => (
        <div className="w-80 p-3.5" data-testid="index-details">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-heading font-semibold">Codebase index</p>
            <button
              type="button"
              className="flex items-center gap-1 text-meta text-subtle transition-colors duration-150 ease-ui hover:text-fg"
              onClick={() => {
                close()
                openSettings('codebase')
              }}
            >
              <Settings2 className="size-3" /> Settings
            </button>
          </div>
          {!status ? (
            <p className="text-secondary text-subtle">Checking…</p>
          ) : (
            <>
              {status.phase ? (
                <Tooltip label={status.phase}>
                  <p className="mb-1.5 truncate text-secondary text-muted">{status.phase}</p>
                </Tooltip>
              ) : null}
              {done !== null && busy ? (
                <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-hover" role="progressbar" aria-valuenow={done} aria-valuemin={0} aria-valuemax={100}>
                  <div className="h-full origin-left rounded-full bg-fg transition-transform duration-150 ease-ui" style={{ transform: `scaleX(${done / 100})` }} />
                </div>
              ) : null}
              {status.error ? <p className="selectable mb-2 text-secondary leading-relaxed text-danger">{status.error}</p> : null}
              {status.state === 'disabled' ? (
                <p className="mb-2 text-secondary leading-relaxed text-muted">Indexing is off. Turn it on in Settings → Codebase to search this folder by meaning, symbols and paths.</p>
              ) : (
                <div className="space-y-1">
                  <Stat label="Files" value={`${count(status.files.indexed)}${status.files.pending > 0 ? ` (+${count(status.files.pending)} to go)` : ''}${status.files.failed > 0 ? `, ${count(status.files.failed)} unreadable` : ''}`} />
                  <Stat label="Chunks · symbols" value={`${count(status.chunks)} · ${count(status.symbols)}`} />
                  <Stat label="Embedded" value={status.semantic.model ? `${count(status.embedded)} of ${count(status.chunks)}` : '—'} />
                  <Stat label="On disk" value={formatBytes(status.bytes)} />
                  <Stat label="Snapshot" value={status.snapshot ? status.snapshot.slice(0, 12) : '—'} />
                  <Stat label="Last sync" value={status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString() : '—'} />
                  <Stat label="Live updates" value={status.watching ? (status.stale > 0 ? `${count(status.stale)} change${status.stale === 1 ? '' : 's'} queued` : 'on') : 'off'} />
                </div>
              )}
              <div className="mt-3 rounded-card bg-hover px-2.5 py-2 text-secondary leading-relaxed">
                <p className="font-normal">{status.semantic.available ? 'Semantic search on' : 'Keyword, symbol and path search'}</p>
                <p className="text-muted">{status.semantic.available ? (status.semantic.model ?? '') : (status.semantic.reason ?? 'Semantic search is not available.')}</p>
              </div>
              {status.limited ? <p className="mt-2 text-secondary leading-relaxed text-muted">The file limit was reached, so part of this folder is not indexed. Add exclusions (.roarignore or Settings) for folders you do not need.</p> : null}
              {Object.keys(status.excluded).length > 0 ? (
                <Disclosure
                  label={`Left out: ${count(Object.values(status.excluded).reduce((sum, value) => sum + value, 0))}`}
                  className="mt-2 text-secondary"
                  contentClassName="mt-1 space-y-0.5 pl-2"
                >
                  {Object.entries(status.excluded).map(([reason, value]) => (
                    <Stat key={reason} label={reason} value={count(value)} />
                  ))}
                </Disclosure>
              ) : null}
              <div className="mt-3 flex flex-wrap gap-1.5">
                {busy ? (
                  <Button size="sm" icon={<Square className="size-3" />} onClick={() => void indexAction(rootId, 'stop')}>
                    Stop
                  </Button>
                ) : status.state !== 'disabled' && status.state !== 'error' ? (
                  <Button size="sm" icon={<RefreshCw className="size-3" />} onClick={() => void indexAction(rootId, 'sync')}>
                    {status.state === 'paused' ? 'Resume' : 'Sync now'}
                  </Button>
                ) : null}
                {status.state !== 'disabled' && status.state !== 'error' ? (
                  <Button size="sm" icon={<Wrench className="size-3" />} onClick={() => void indexAction(rootId, 'rebuild')}>
                    Rebuild
                  </Button>
                ) : null}
                {status.bytes > 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger hover:bg-danger-soft hover:text-danger"
                    icon={<Trash className="size-3" />}
                    onClick={() => {
                      close()
                      ask({
                        title: 'Delete this index?',
                        message: `The index of ${root?.name ?? 'this folder'} is deleted from this computer. The folder itself is not touched; sync to build the index again.`,
                        confirmLabel: 'Delete index',
                        danger: true,
                        onConfirm: () => indexAction(rootId, 'remove')
                      })
                    }}
                  >
                    Delete index
                  </Button>
                ) : null}
              </div>
            </>
          )}
        </div>
      )}
    </Popover>
  )
}
