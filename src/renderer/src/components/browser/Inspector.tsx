import { Ban, Camera, ChevronRight, Crosshair, FileCode, LoaderCircle, Search, Send, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConsoleEntry, NetworkDetail, NetworkEntry } from '@shared/browser'
import { describeSource, sendToAgent, sourceRoot } from '@/lib/browserContext'
import { api, cn, errorMessage, formatBytes, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { activeTab, browserPane, useBrowser, type Selection } from '@/store/browser'
import { useWorkspace } from '@/store/workspace'
import { Button, IconButton, Segmented, TextArea, Tooltip } from '../ui'

type Tab = 'console' | 'network' | 'design'

const EMPTY_CONSOLE: ConsoleEntry[] = []
const EMPTY_NETWORK: NetworkEntry[] = []

/* ───────────── Console ───────────── */

const LEVEL_STYLE: Record<ConsoleEntry['level'], string> = {
  error: 'text-danger bg-danger-soft/40',
  warning: 'text-warning bg-warning-soft',
  info: 'text-fg',
  log: 'text-fg',
  debug: 'text-subtle'
}

function ConsoleView({ tabId }: { tabId: string }) {
  const entries = useBrowser((store) => store.console[tabId] ?? EMPTY_CONSOLE)
  const [level, setLevel] = useState<'all' | 'error' | 'warning'>('all')
  const [filter, setFilter] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return entries.filter((entry) => (level === 'all' || (level === 'error' ? entry.level === 'error' : entry.level === 'error' || entry.level === 'warning')) && (!needle || entry.text.toLowerCase().includes(needle)))
  }, [entries, level, filter])

  // Follows new output while the list is scrolled to the end.
  useEffect(() => {
    const list = listRef.current
    if (list && list.scrollHeight - list.scrollTop - list.clientHeight < 80) list.scrollTop = list.scrollHeight
  }, [shown])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2">
        <Segmented value={level} onChange={setLevel} options={[{ value: 'all', label: 'All' }, { value: 'error', label: 'Errors' }, { value: 'warning', label: 'Warnings' }]} />
        <label className="flex min-w-0 flex-1 items-center gap-1 rounded-control border border-line bg-control px-1.5">
          <Search className="size-3 shrink-0 text-subtle" />
          <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter" aria-label="Filter console" className="h-6 min-w-0 flex-1 bg-transparent text-secondary" />
        </label>
        <IconButton label="Clear console" onClick={() => {
          useBrowser.setState((store) => ({ console: { ...store.console, [tabId]: [] } }))
          void api.browser.clearConsole(tabId).catch(() => undefined)
        }}>
          <Ban className="size-3.5" />
        </IconButton>
      </div>
      <div ref={listRef} role="log" aria-label="Console output" tabIndex={0} className="selectable min-h-0 flex-1 overflow-y-auto font-mono text-code" data-testid="browser-console">
        {shown.length === 0 ? (
          <p className="px-3 py-3 font-sans text-secondary text-subtle">{entries.length === 0 ? 'Nothing logged yet.' : 'Nothing matches.'}</p>
        ) : (
          shown.map((entry) => (
            <div key={entry.seq} className={cn('border-b border-line px-2.5 py-1 break-words whitespace-pre-wrap', LEVEL_STYLE[entry.level])}>
              <span className="mr-2 text-subtle tabular-nums">{new Date(entry.time).toLocaleTimeString()}</span>
              {entry.source !== 'console' ? <span className="mr-1.5 rounded-control bg-hover px-1 text-micro text-subtle">{entry.source}</span> : null}
              {entry.text}
              {entry.url ? (
                <span className="ml-2 text-subtle">
                  {entry.url.split('/').pop()}
                  {entry.line ? `:${entry.line}` : ''}
                </span>
              ) : null}
              {entry.stack ? <div className="mt-0.5 pl-4 text-subtle">{entry.stack.map((frame) => `at ${frame}`).join('\n')}</div> : null}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

/* ───────────── Network ───────────── */

function statusClass(entry: NetworkEntry): string {
  if (entry.failed && entry.failed !== 'canceled') return 'text-danger'
  if (entry.status !== undefined && entry.status >= 400) return 'text-danger'
  if (entry.status !== undefined && entry.status >= 300) return 'text-warning'
  return 'text-fg'
}

function Detail({ tabId, id, onClose }: { tabId: string; id: string; onClose: () => void }) {
  const [detail, setDetail] = useState<NetworkDetail | null | undefined>(undefined)
  const [body, setBody] = useState<string | null>(null)
  const [loadingBody, setLoadingBody] = useState(false)
  const entry = useBrowser((store) => store.network[tabId]?.find((item) => item.id === id))

  useEffect(() => {
    setBody(null)
    void api.browser
      .networkDetail(tabId, id)
      .then(setDetail)
      .catch(() => setDetail(null))
  }, [tabId, id, entry?.status, entry?.durationMs])

  if (detail === undefined) return <p className="p-3 text-secondary text-subtle">Loading…</p>
  if (detail === null) return <p className="p-3 text-secondary text-subtle">This request is no longer in the log.</p>
  const section = (title: string, headers: Record<string, string>) => (
    <div>
      <p className="section-label mb-1">{title}</p>
      {Object.keys(headers).length === 0 ? (
        <p className="text-secondary text-subtle">None</p>
      ) : (
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-code">
          {Object.entries(headers).map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="truncate text-muted">{key}</dt>
              <dd className="break-all">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
  const timing = detail.timing ? Object.entries(detail.timing).filter(([, value]) => value !== undefined && value > 0) : []
  const total = timing.reduce((sum, [, value]) => sum + (value ?? 0), 0)
  return (
    <div className="selectable flex min-h-0 flex-1 flex-col overflow-y-auto p-2.5 text-secondary" data-testid="browser-network-detail">
      <div className="mb-2 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-code break-all">
            <span className="font-semibold">{detail.method}</span> {detail.url}
          </p>
          <p className={cn('mt-0.5 text-secondary', statusClass(detail))}>
            {detail.failed ? `Failed: ${detail.failed}` : `${detail.status ?? 'pending'} ${detail.statusText ?? ''}`} · {detail.type} · {detail.mimeType ?? 'no type'} · {detail.size !== undefined ? formatBytes(detail.size) : '-'} · {detail.durationMs !== undefined ? `${detail.durationMs} ms` : 'in flight'}
            {detail.remoteAddress ? ` · ${detail.remoteAddress}` : ''}
            {detail.protocol ? ` · ${detail.protocol}` : ''}
          </p>
          {detail.initiator ? <p className="truncate text-meta text-subtle">Initiator: {detail.initiator}</p> : null}
        </div>
        <IconButton label="Close details" onClick={onClose}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      {timing.length > 0 ? (
        <div className="mb-2.5">
          <p className="section-label mb-1">Timing</p>
          <div className="flex h-2 overflow-hidden rounded-control bg-hover">
            {timing.map(([phase, value], index) => (
              <Tooltip key={phase} label={`${phase}: ${value} ms`}>
                <span style={{ width: `${((value ?? 0) / total) * 100}%`, opacity: 0.4 + (index / timing.length) * 0.6 }} className="bg-fg" />
              </Tooltip>
            ))}
          </div>
          <p className="mt-1 text-meta text-muted">{timing.map(([phase, value]) => `${phase} ${value} ms`).join(' · ')}</p>
        </div>
      ) : null}
      <div className="flex flex-col gap-2.5">
        {section('Request headers', detail.requestHeaders)}
        {section('Response headers', detail.responseHeaders)}
        {detail.requestBody ? (
          <div>
            <p className="section-label mb-1">Request body</p>
            <pre className="max-h-48 overflow-auto rounded-control bg-hover p-2 font-mono text-code whitespace-pre-wrap">{detail.requestBody}</pre>
          </div>
        ) : null}
        <div>
          <p className="section-label mb-1">Response body</p>
          {body !== null ? (
            <pre className="max-h-72 overflow-auto rounded-control bg-hover p-2 font-mono text-code whitespace-pre-wrap">{body}</pre>
          ) : (
            <Button size="sm" variant="ghost" loading={loadingBody} onClick={() => {
              setLoadingBody(true)
              void api.browser
                .responseBody(tabId, id)
                .then((result) => setBody(!result ? 'Not available (a redirect, or it did not finish).' : result.base64 ? `${formatBytes(result.size)} of binary data.` : `${result.text}${result.truncated ? '\n… (cut)' : ''}`))
                .catch((error) => setBody(errorMessage(error)))
                .finally(() => setLoadingBody(false))
            }}>
              Load body
            </Button>
          )}
        </div>
        <p className="text-meta text-subtle">Cookie, authorization and token values are hidden; Roar never shows or sends them.</p>
      </div>
    </div>
  )
}

function NetworkView({ tabId }: { tabId: string }) {
  const entries = useBrowser((store) => store.network[tabId] ?? EMPTY_NETWORK)
  const [filter, setFilter] = useState('')
  const [failedOnly, setFailedOnly] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return entries.filter((entry) => (!failedOnly || (entry.failed && entry.failed !== 'canceled') || (entry.status ?? 0) >= 400) && (!needle || entry.url.toLowerCase().includes(needle) || entry.type.toLowerCase() === needle))
  }, [entries, filter, failedOnly])

  return (
    <div className="flex min-h-0 flex-1">
      <div className={cn('flex min-h-0 min-w-0 flex-col', selected ? 'w-1/2 border-r border-line' : 'flex-1')}>
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2">
          <label className="flex min-w-0 flex-1 items-center gap-1 rounded-control border border-line bg-control px-1.5">
            <Search className="size-3 shrink-0 text-subtle" />
            <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter by address or type (fetch, xhr, document…)" aria-label="Filter requests" className="h-6 min-w-0 flex-1 bg-transparent text-secondary" />
          </label>
          <button type="button" onClick={() => setFailedOnly((value) => !value)} aria-pressed={failedOnly} className={cn('h-6 rounded-control px-2 text-secondary transition-colors duration-150 ease-ui', failedOnly ? 'bg-danger-soft text-danger' : 'text-muted hover:bg-hover')}>
            Failed
          </button>
          <IconButton label="Clear network log" onClick={() => {
            useBrowser.setState((store) => ({ network: { ...store.network, [tabId]: [] } }))
            setSelected(null)
            void api.browser.clearNetwork(tabId).catch(() => undefined)
          }}>
            <Trash2 className="size-3.5" />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="browser-network">
          {shown.length === 0 ? (
            <p className="px-3 py-3 text-secondary text-subtle">{entries.length === 0 ? 'No requests yet. Reload the page to record them.' : 'Nothing matches.'}</p>
          ) : (
            <table className="w-full table-fixed text-left font-mono text-code">
              <thead className="sticky top-0 bg-surface text-meta text-subtle">
                <tr>
                  <th className="w-14 px-2 py-1 font-normal">Status</th>
                  <th className="w-12 px-1 py-1 font-normal">Method</th>
                  <th className="px-1 py-1 font-normal">Address</th>
                  <th className="hidden w-16 px-1 py-1 font-normal @[36rem]:table-cell">Type</th>
                  <th className="hidden w-16 px-1 py-1 text-right font-normal @[30rem]:table-cell">Size</th>
                  <th className="w-16 px-2 py-1 text-right font-normal">Time</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((entry) => (
                  <tr
                    key={entry.id}
                    tabIndex={0}
                    onClick={() => setSelected(entry.id)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      setSelected(entry.id)
                    }}
                    className={cn('cursor-pointer border-b border-line hover:bg-hover focus-visible:bg-active', selected === entry.id && 'bg-active')}
                  >
                    <td className={cn('px-2 py-0.5', statusClass(entry))}>{entry.failed ? (entry.failed === 'canceled' ? '(canceled)' : 'failed') : (entry.status ?? '…')}</td>
                    <td className="px-1 py-0.5 text-muted">{entry.method}</td>
                    <td className="truncate px-1 py-0.5">
                      <Tooltip label={entry.url}>
                        <span className="block truncate">{entry.url.replace(/^https?:\/\/[^/]+/, '') || entry.url}</span>
                      </Tooltip>
                    </td>
                    <td className="hidden truncate px-1 py-0.5 text-muted @[36rem]:table-cell">{entry.type}</td>
                    <td className="hidden px-1 py-0.5 text-right text-muted @[30rem]:table-cell">{entry.fromCache ? 'cache' : entry.size !== undefined ? formatBytes(entry.size) : ''}</td>
                    <td className="px-2 py-0.5 text-right text-muted tabular-nums">{entry.durationMs !== undefined ? `${entry.durationMs} ms` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      {selected ? <Detail tabId={tabId} id={selected} onClose={() => setSelected(null)} /> : null}
    </div>
  )
}

/* ───────────── Design ───────────── */

function SelectionCard({ item, index }: { item: Selection; index: number }) {
  const remove = useBrowser((store) => store.removeSelection)
  const setSources = useBrowser((store) => store.setSources)
  const openFilePath = useWorkspace((store) => store.openFilePath)
  const [details, setDetails] = useState<{ rules: Array<{ selector: string; source: string; declarations: string[] }> } | null>(null)
  const [open, setOpen] = useState(false)
  const root = sourceRoot()
  const element = item.element

  const findSources = (): void => {
    if (!root) return
    setSources(item.key, null)
    void api.browser
      .source(element, root.id)
      .then((sources) => setSources(item.key, sources))
      .catch((error) => {
        setSources(item.key, [])
        logError('browser.source', error)
      })
  }

  useEffect(() => {
    if (item.sources === undefined && root) findSources()
    // Looked up once per selection; the button looks again.
  }, [item.key])

  const sources = item.sources ?? element.source
  return (
    <div
      className="rounded-card border border-line bg-elevated text-ui"
      onMouseEnter={() => void api.browser.highlight(element.selector).catch(() => undefined)}
      onMouseLeave={() => void api.browser.highlight(null).catch(() => undefined)}
      data-testid="design-selection"
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <span className="flex size-4 shrink-0 items-center justify-center rounded-control bg-raised text-micro font-normal text-fg">{index}</span>
        <button type="button" className="flex min-h-6 min-w-0 flex-1 items-center gap-1 text-left" onClick={() => {
          setOpen((value) => !value)
          if (!details) void api.browser.inspect(element.selector).then((result) => setDetails({ rules: result.rules })).catch(() => setDetails({ rules: [] }))
        }}>
          <ChevronRight className={cn('size-3 shrink-0 text-subtle transition-transform duration-150 ease-ui', open && 'rotate-90')} />
          <span className="shrink-0 font-mono text-code text-muted">{`<${element.tag}${element.id ? `#${element.id}` : ''}>`}</span>
          <span className="min-w-0 truncate text-muted">{element.text || element.selector}</span>
        </button>
        <IconButton label="Remove from selection" onClick={() => remove(item.key)}>
          <X className="size-3" />
        </IconButton>
      </div>
      <div className="flex flex-col gap-1 border-t border-line px-2.5 py-1.5">
        <Tooltip label={element.selector}>
          <p className="truncate font-mono text-code text-subtle">{element.selector}</p>
        </Tooltip>
        {element.components.length > 0 ? <p className="truncate text-meta text-muted">Components: {element.components.slice(0, 5).join(' < ')}</p> : null}
        {item.sources === null ? (
          <p className="flex items-center gap-1 text-meta text-subtle">
            <LoaderCircle className="size-3 animate-spin" /> Looking for its source…
          </p>
        ) : sources && sources.length > 0 ? (
          <div className="flex flex-col">
            {sources.slice(0, 4).map((location) => (
              <Tooltip key={`${location.file}:${location.line}`} label="Open in the editor">
                <button
                  type="button"
                  className="flex min-h-6 min-w-0 items-center gap-1 rounded-control px-1 py-0.5 text-left font-mono text-code text-fg transition-colors duration-150 ease-ui hover:bg-hover"
                  onClick={() => {
                    if (!root) return
                    const rel = location.file.replace(/\\/g, '/').slice(root.path.replace(/\\/g, '/').replace(/\/$/, '').length + 1)
                    void openFilePath(root.id, rel, location.line)
                  }}
                >
                  <FileCode className="size-3 shrink-0 text-subtle" />
                  <span className="truncate">{describeSource(location, root?.path)}</span>
                </button>
              </Tooltip>
            ))}
          </div>
        ) : (
          <p className="text-meta text-subtle">
            {root ? 'No source found for it in ' : 'Open the project folder to find its source. '}
            {root ? <span className="font-mono">{root.path.split(/[\\/]/).pop()}</span> : null}
            {root ? (
              <button type="button" className="ml-1 text-accent hover:underline" onClick={findSources}>
                Look again
              </button>
            ) : null}
          </p>
        )}
      </div>
      {open ? (
        <div className="selectable flex flex-col gap-1.5 border-t border-line px-2.5 py-2 font-mono text-code">
          <p className="text-muted">
            {element.box.width}×{element.box.height} at {element.box.x},{element.box.y}
          </p>
          <div className="grid grid-cols-[auto_1fr] gap-x-3">
            {Object.entries(element.styles)
              .filter(([, value]) => value && value !== 'none' && value !== 'normal' && value !== 'auto')
              .map(([key, value]) => (
                <div key={key} className="contents">
                  <span className="text-subtle">{key}</span>
                  <span className="break-all">{value}</span>
                </div>
              ))}
          </div>
          {details === null ? (
            <p className="text-subtle">Reading the CSS rules…</p>
          ) : details.rules.length > 0 ? (
            <div className="flex flex-col gap-1">
              {details.rules.map((rule, at) => (
                <div key={at} className="rounded-control bg-hover px-1.5 py-1">
                  <p className="text-muted">
                    {rule.selector} <span className="text-subtle">— {rule.source}</span>
                  </p>
                  <p className="text-muted">{rule.declarations.join('; ')}</p>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function DesignView() {
  const state = useBrowser((store) => store.state)
  const selection = useBrowser((store) => store.selection)
  const clearSelection = useBrowser((store) => store.clearSelection)
  const annotate = useBrowser((store) => store.annotate)
  const [css, setCss] = useState('')
  const [note, setNote] = useState('')
  const [applied, setApplied] = useState('')
  const tab = activeTab(state)
  const picking = state?.picking ?? false
  const experiments = state?.cssExperiments ?? 0

  // A new page has none of the experiments of the last one.
  useEffect(() => {
    if (experiments === 0) setApplied('')
  }, [experiments])

  const apply = (): void => {
    if (!css.trim()) return
    void api.browser
      .css(css)
      .then(() => setApplied((previous) => `${previous}${previous ? '\n\n' : ''}${css.trim()}`))
      .catch((error) => useApp.getState().toast('error', errorMessage(error)))
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2.5" data-testid="browser-design">
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant={picking ? 'primary' : 'secondary'} icon={<Crosshair className="size-3.5" />} disabled={!tab} onClick={() => void api.browser.pick(!picking).catch((error) => useApp.getState().toast('error', errorMessage(error)))}>
          {picking ? 'Selecting… click elements' : 'Select elements'}
        </Button>
        <Button size="sm" variant="ghost" icon={<Camera className="size-3.5" />} disabled={!tab} onClick={() => void annotate()}>
          Annotate screenshot
        </Button>
        {selection.length > 0 ? (
          <Button size="sm" variant="ghost" onClick={clearSelection}>
            Clear selection
          </Button>
        ) : null}
      </div>
      {selection.length === 0 ? (
        <p className="mb-2 text-secondary text-muted">
          Select elements on the page to point the agent at them: each keeps its selector, styles, components and where it is defined in your source. Click several to select several.
        </p>
      ) : (
        <div className="mb-2 flex flex-col gap-1.5">
          {selection.map((item, index) => (
            <SelectionCard key={item.key} item={item} index={index + 1} />
          ))}
        </div>
      )}
      <div className="mb-2">
        <p className="section-label mb-1">Try CSS on the page</p>
        <TextArea
          value={css}
          onChange={(event) => setCss(event.target.value)}
          rows={3}
          spellCheck={false}
          placeholder={selection[0] ? `${selection[0].element.selector} { gap: 16px; }` : '.card { gap: 16px; }'}
          className="font-mono text-code"
          aria-label="CSS to try"
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              apply()
            }
          }}
        />
        <div className="mt-1 flex items-center gap-1.5">
          <Button size="sm" disabled={!tab || !css.trim()} onClick={apply} data-testid="design-apply-css">
            Apply
          </Button>
          <Button size="sm" variant="ghost" disabled={experiments === 0} onClick={() => void api.browser.css(null).then(() => setApplied('')).catch(() => undefined)}>
            Reset ({experiments})
          </Button>
          <span className="text-meta text-subtle">Changes only this page view, never your files. Ctrl+Enter applies.</span>
        </div>
      </div>
      <TextArea value={note} onChange={(event) => setNote(event.target.value)} rows={2} placeholder="What should change? (optional)" aria-label="Note for the agent" className="mb-1.5 text-secondary" />
      <Button
        variant="primary"
        size="sm"
        icon={<Send className="size-3.5" />}
        disabled={!tab || (selection.length === 0 && !note.trim() && !applied)}
        data-testid="design-send"
        onClick={() => {
          if (!tab) return
          void sendToAgent({ url: tab.url, elements: selection.map((item) => ({ element: item.element, sources: item.sources })), css: applied, note }).then(() => {
            setNote('')
            void api.browser.pick(false).catch(() => undefined)
          })
        }}
      >
        Add to the agent's message
      </Button>
    </div>
  )
}

/* ───────────── The inspector ───────────── */

export function Inspector() {
  const state = useBrowser((store) => store.state)
  const loadTab = useBrowser((store) => store.loadTab)
  const tab = useApp((app) => app.settings.layout.browser.inspectorTab)
  const errors = activeTab(state)?.errors ?? 0
  const tabId = state?.activeTab ?? null

  useEffect(() => {
    if (tabId) void loadTab(tabId)
  }, [tabId, loadTab])

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface" data-testid="browser-inspector">
      <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-line px-1.5">
        <div
          role="tablist"
          aria-label="Inspector"
          className="flex items-center gap-0.5"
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
          {(['console', 'network', 'design'] as Tab[]).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              data-testid={`inspector-tab-${id}`}
              onClick={() => browserPane.toggleInspector(true, id)}
              className={cn('flex h-7 items-center gap-1 rounded-control px-2 text-secondary transition-colors duration-150 ease-ui', tab === id ? 'bg-active font-normal text-fg' : 'text-muted hover:text-fg')}
            >
              {id === 'console' ? 'Console' : id === 'network' ? 'Network' : 'Design'}
              {id === 'console' && errors > 0 ? <span className="rounded-full bg-danger-soft px-1 text-micro leading-4 font-normal text-danger">{errors}</span> : null}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <IconButton label="Hide inspector" onClick={() => browserPane.toggleInspector(false)}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      {tab === 'design' ? (
        <DesignView />
      ) : !tabId ? (
        <p className="p-3 text-secondary text-subtle">Open a page to see its console and network.</p>
      ) : tab === 'console' ? (
        <ConsoleView tabId={tabId} />
      ) : (
        <NetworkView tabId={tabId} />
      )}
    </div>
  )
}
