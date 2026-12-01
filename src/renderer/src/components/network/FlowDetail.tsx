import { CirclePause, Columns2, Pencil, Play, Send, X } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type {
  NetworkFlowDetail,
  NetworkBodyInfo,
  NetworkBodyResult,
  NetworkCompareResult,
  NetworkHeader,
  NetworkSendRequest
} from '@shared/network'
import { api, cn, errorMessage, formatBytes, formatDuration, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button, IconButton, Modal, SelectMenu, Spinner, TextArea, TextInput, Tooltip } from '../ui'
import { clockTime, flowHost, methodTone, statusText, statusTone } from './format'
import { PaneBack } from './PaneBack'

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-line">
      <div className="flex h-7 items-center gap-2 px-2.5">
        <h3 className="text-meta font-medium tracking-wide text-subtle uppercase">{title}</h3>
        <div className="ml-auto flex items-center gap-1">{action}</div>
      </div>
      <div className="pb-2">{children}</div>
    </section>
  )
}

const INSPECTION_LABEL: Record<NetworkFlowDetail['inspection'], string> = {
  decrypted: 'decrypted',
  'metadata-only': 'metadata only',
  passthrough: 'passed through'
}

function Info({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex gap-2 px-2.5 py-0.5">
      <span className="w-[86px] shrink-0 text-meta text-subtle">{label}</span>
      <span className={cn('min-w-0 flex-1 text-meta break-words text-fg', mono && 'font-mono')}>{children}</span>
    </div>
  )
}

function HeaderList({ headers }: { headers: NetworkHeader[] }) {
  if (headers.length === 0) return <p className="px-2.5 text-meta text-subtle">No headers.</p>
  return (
    <dl className="px-2.5 font-mono text-meta leading-relaxed">
      {headers.map((header, index) => (
        <div key={`${header.name}-${index}`} className="flex gap-2 py-0.5">
          <dt className="shrink-0 text-subtle">{header.name}:</dt>
          <dd className="min-w-0 selectable break-all text-fg">{header.value}</dd>
        </div>
      ))}
    </dl>
  )
}

interface LoadedBody {
  text: string
  /** The absolute byte offset after the last range returned, for the next one. */
  next: number
  total: number
  truncated: boolean
  binary: boolean
  redacted: boolean
  contentType: string | null
  encoding: string | null
}

const BODY_CHUNK = 64_000

/** One body of the exchange, loaded on request and grown a range at a time. */
function BodySection({ flowId, part, info }: { flowId: string; part: 'request' | 'response'; info: NetworkBodyInfo | null }) {
  const [loaded, setLoaded] = useState<LoadedBody | null>(null)
  const [loading, setLoading] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    setLoaded(null)
    setProblem(null)
    setLoading(false)
  }, [flowId, part])

  const load = async (append: boolean): Promise<void> => {
    setLoading(true)
    setProblem(null)
    try {
      const offset = append && loaded ? loaded.next : 0
      const result: NetworkBodyResult = await api.network.body({ flowId, part, offset, length: BODY_CHUNK })
      setLoaded((previous) => {
        const text = result.text ?? ''
        return {
          text: append && previous ? previous.text + text : text,
          next: result.offset + result.length,
          total: result.total,
          truncated: result.truncated,
          binary: result.binary,
          redacted: result.redacted,
          contentType: result.contentType,
          encoding: result.encoding
        }
      })
    } catch (error) {
      logError(`network.body.${part}`, error)
      setProblem(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }

  if (!info || info.size === 0) return <p className="px-2.5 text-meta text-subtle">No {part} body.</p>

  const remaining = loaded ? Math.max(0, loaded.total - loaded.next) : info.size

  return (
    <div className="px-2.5">
      <p className="text-meta text-subtle">
        {formatBytes(info.size)}
        {info.contentType ? ` · ${info.contentType}` : ''}
        {info.encoding ? ` · ${info.encoding}` : ''}
        {info.truncated ? ` · ${formatBytes(info.stored)} kept` : ''}
      </p>
      {info.truncated ? (
        <p className="mt-0.5 text-meta text-warning">
          The capture limit stopped at {formatBytes(info.stored)}; the rest of this body was not stored.
        </p>
      ) : null}
      {problem ? <p className="mt-1 text-meta text-danger">{problem}</p> : null}
      {!loaded ? (
        <Button size="sm" className="mt-1.5" loading={loading} onClick={() => void load(false)}>
          Load body
        </Button>
      ) : loaded.binary ? (
        <p className="mt-1.5 text-meta leading-relaxed text-muted">
          Binary body, {formatBytes(loaded.total)}
          {loaded.contentType ? ` (${loaded.contentType})` : ''}. The agent can retrieve it with network_body.
        </p>
      ) : (
        <>
          {loaded.redacted ? <p className="mt-1 text-meta text-warning">Credential-shaped values are hidden here.</p> : null}
          <pre className="selectable mt-1.5 max-h-72 overflow-auto rounded-control border border-line bg-control p-2 font-mono text-meta leading-relaxed whitespace-pre-wrap break-all text-fg">
            {loaded.text || '(empty)'}
          </pre>
          {loaded.truncated ? (
            <div className="mt-1.5 flex items-center gap-2">
              <Button size="sm" loading={loading} onClick={() => void load(true)}>
                Load more
              </Button>
              <span className="text-meta text-subtle">
                {formatBytes(remaining)} left of {formatBytes(loaded.total)}
              </span>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

interface EditorState {
  method: string
  url: string
  headers: string
  body: string
  /** The body as it was loaded, to tell an edit from an untouched replay. */
  originalBody: string
  /** The captured body can be shown and sent; false when it is binary, cut, or unreadable. */
  bodyKnown: boolean
  bodyRedacted: boolean
  loading: boolean
}

function headerText(headers: NetworkHeader[]): string {
  return headers.map((header) => `${header.name}: ${header.value}`).join('\n')
}

/** A flow's full record, with replay, an edit-and-send form and a comparison. */
export function FlowDetail({ onOpenBreakpoints }: { onOpenBreakpoints: () => void }) {
  const detail = useNetwork((state) => state.detail)
  const detailLoading = useNetwork((state) => state.detailLoading)
  const flows = useNetwork((state) => state.flows)
  const selectFlow = useNetwork((state) => state.selectFlow)
  const [replaying, setReplaying] = useState(false)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [editorProblem, setEditorProblem] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [compareOpen, setCompareOpen] = useState(false)
  const [compareWith, setCompareWith] = useState('')
  const [comparing, setComparing] = useState(false)
  const [comparison, setComparison] = useState<NetworkCompareResult | null>(null)
  const [compareProblem, setCompareProblem] = useState<string | null>(null)

  const flowId = detail?.id

  useEffect(() => {
    setEditor(null)
    setEditorProblem(null)
    setComparison(null)
    setCompareOpen(false)
    setCompareWith('')
  }, [flowId])

  const notify = (kind: 'success' | 'error', message: string): void => useApp.getState().toast(kind, message)

  const replay = async (): Promise<void> => {
    if (!detail) return
    setReplaying(true)
    try {
      const result = await api.network.send({ replayOf: detail.id })
      notify('success', `Replayed: ${result.status} ${result.statusText} in ${formatDuration(result.durationMs)}.`)
      await useNetwork.getState().refreshFlows()
      await selectFlow(result.flowId)
    } catch (error) {
      logError('network.replay', error)
      notify('error', errorMessage(error))
    } finally {
      setReplaying(false)
    }
  }

  const openEditor = async (): Promise<void> => {
    if (!detail) return
    setEditorProblem(null)
    setEditor({
      method: detail.method,
      url: detail.url,
      headers: headerText(detail.requestHeaders),
      body: '',
      originalBody: '',
      bodyKnown: true,
      bodyRedacted: false,
      loading: detail.bodies.request !== null && detail.bodies.request.size > 0
    })
    const info = detail.bodies.request
    if (!info || info.size === 0) return
    try {
      const result = await api.network.body({ flowId: detail.id, part: 'request', length: 1_000_000 })
      setEditor((current) => {
        if (!current) return current
        const usable = !result.binary && !result.truncated && result.text !== null
        return {
          ...current,
          body: usable ? (result.text ?? '') : '',
          originalBody: usable ? (result.text ?? '') : '',
          bodyKnown: usable,
          bodyRedacted: usable && result.redacted,
          loading: false
        }
      })
    } catch (error) {
      logError('network.editBody', error)
      setEditor((current) => (current ? { ...current, bodyKnown: false, loading: false } : current))
    }
  }

  const sendEdited = async (): Promise<void> => {
    if (!detail || !editor) return
    const patch: Record<string, string> = {}
    const originals = new Map(detail.requestHeaders.map((header) => [header.name.toLowerCase(), header.value]))
    const seen = new Set<string>()
    for (const line of editor.headers.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const colon = trimmed.indexOf(':')
      if (colon <= 0) {
        setEditorProblem(`"${trimmed}" is not a "Name: value" header.`)
        return
      }
      const name = trimmed.slice(0, colon).trim()
      const value = trimmed.slice(colon + 1).trim()
      seen.add(name.toLowerCase())
      if (originals.get(name.toLowerCase()) !== value) patch[name] = value
    }
    // A header removed here would have no way to say so to the send call, and
    // the captured headers are masked, so a wholesale copy is not an option.
    const removed = [...originals.keys()].filter((name) => !seen.has(name))
    if (removed.length > 0) {
      setEditorProblem(`This editor can change or add headers, not remove them (${removed.join(', ')}). Use a rewrite rule to remove a header.`)
      return
    }
    const request: NetworkSendRequest = { replayOf: detail.id, headers: patch, applyRules: true }
    if (editor.method.trim().toUpperCase() !== detail.method) request.method = editor.method.trim()
    // The shown address is masked; an untouched address keeps the captured one.
    if (editor.url !== detail.url) request.url = editor.url
    if (editor.bodyKnown && editor.body !== editor.originalBody) request.body = editor.body
    setSending(true)
    setEditorProblem(null)
    try {
      const result = await api.network.send(request)
      notify('success', `Sent: ${result.status} ${result.statusText} in ${formatDuration(result.durationMs)}${result.mocked ? ' (answered by a rule)' : ''}.`)
      setEditor(null)
      await useNetwork.getState().refreshFlows()
      await selectFlow(result.flowId)
    } catch (error) {
      logError('network.sendEdited', error)
      setEditorProblem(errorMessage(error))
    } finally {
      setSending(false)
    }
  }

  const compare = async (): Promise<void> => {
    if (!detail || !compareWith) return
    setComparing(true)
    setCompareProblem(null)
    try {
      setComparison(await api.network.compare(detail.id, compareWith))
    } catch (error) {
      logError('network.compare', error)
      setCompareProblem(errorMessage(error))
    } finally {
      setComparing(false)
    }
  }

  if (!detail) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PaneBack label="Flow" onBack={() => void selectFlow(null)} />
        <div className="flex flex-1 items-center justify-center p-4">
          {detailLoading ? <Spinner /> : <p className="text-secondary text-muted">This flow is no longer in the history.</p>}
        </div>
      </div>
    )
  }

  const candidates = flows.filter((flow) => flow.id !== detail.id)
  const ruleChanged = detail.rules.length > 0 || detail.mocked

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PaneBack label="Flow" onBack={() => void selectFlow(null)} />

      <div className="flex shrink-0 flex-col gap-1.5 border-b border-line px-2 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn('shrink-0 font-mono text-meta font-medium', methodTone(detail.method))}>{detail.method}</span>
          <span className={cn('shrink-0 font-mono text-meta tabular-nums', statusTone(detail))}>{statusText(detail)}</span>
          <Tooltip label={detail.url}>
            <span className="min-w-0 flex-1 truncate text-ui text-fg">{detail.url}</span>
          </Tooltip>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" icon={<Play className="size-3.5" />} loading={replaying} onClick={() => void replay()}>
            Replay
          </Button>
          <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={() => void openEditor()} disabled={editor !== null}>
            Edit &amp; send
          </Button>
          <div className="ml-auto flex items-center gap-1">
            <IconButton
              label="Compare with another flow"
              onClick={() => {
                setCompareOpen(true)
                setComparison(null)
                setCompareProblem(null)
              }}
              disabled={candidates.length === 0}
            >
              <Columns2 className="size-4" />
            </IconButton>
          </div>
        </div>
      </div>

      {detail.pausedAt ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-warning/20 bg-warning-soft px-2.5 py-1.5 text-secondary text-warning">
          <CirclePause className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">Paused at the {detail.pausedAt}. The exchange waits until it is continued or dropped.</span>
          <Button size="sm" onClick={onOpenBreakpoints}>
            Open
          </Button>
        </div>
      ) : null}

      {editor ? (
        <div className="shrink-0 border-b border-line bg-control/60 p-2.5">
          <div className="flex items-center gap-1.5">
            <TextInput
              value={editor.method}
              onChange={(event) => setEditor({ ...editor, method: event.target.value })}
              aria-label="Method"
              className="h-7 w-20 font-mono"
            />
            <TextInput
              value={editor.url}
              onChange={(event) => setEditor({ ...editor, url: event.target.value })}
              aria-label="Address"
              className="h-7 min-w-0 flex-1 font-mono text-secondary"
            />
          </div>
          <label className="mt-2 block text-meta text-subtle" htmlFor="network-edit-headers">
            Headers
          </label>
          <TextArea
            id="network-edit-headers"
            rows={4}
            value={editor.headers}
            onChange={(event) => setEditor({ ...editor, headers: event.target.value })}
            className="mt-1 font-mono text-secondary"
          />
          <label className="mt-2 block text-meta text-subtle" htmlFor="network-edit-body">
            Body
          </label>
          <TextArea
            id="network-edit-body"
            rows={4}
            value={editor.body}
            disabled={!editor.bodyKnown || editor.loading}
            placeholder={editor.loading ? 'Loading the captured body…' : undefined}
            onChange={(event) => setEditor({ ...editor, body: event.target.value })}
            className="mt-1 font-mono text-secondary"
          />
          <p className="mt-1 text-meta leading-relaxed text-subtle">
            {editor.bodyKnown
              ? 'Values shown as [redacted] are placeholders. Leaving a header or the body untouched sends the captured value; changing it sends what is written here.'
              : 'The captured body is binary or larger than this editor, so the request is sent with the body unchanged.'}
          </p>
          {editor.bodyRedacted ? <p className="mt-1 text-meta text-warning">The captured body contains hidden credential values; editing it sends the placeholders as written.</p> : null}
          {editorProblem ? <p className="mt-1 text-meta text-danger">{editorProblem}</p> : null}
          <div className="mt-2 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setEditor(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" icon={<Send className="size-3.5" />} loading={sending} disabled={editor.loading} onClick={() => void sendEdited()}>
              Send
            </Button>
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        <Section title="Overview">
          <Info label="Address" mono>
            {detail.url}
          </Info>
          <Info label="Status" mono>
            {detail.status === undefined ? 'Pending' : `${detail.status}${detail.statusText ? ` ${detail.statusText}` : ''}`}
            {detail.error ? <span className="text-danger"> · {detail.error}</span> : null}
          </Info>
          <Info label="Protocol">
            {detail.protocol}
            {detail.scheme ? ` · ${detail.scheme}` : ''} · {detail.transport} · {INSPECTION_LABEL[detail.inspection]}
          </Info>
          <Info label="Started">
            {clockTime(detail.startedAt)} · {detail.durationMs === undefined ? 'running' : formatDuration(detail.durationMs)}
          </Info>
          <Info label="Size">
            {formatBytes(detail.requestBytes)} sent · {formatBytes(detail.responseBytes)} received
          </Info>
          <Info label="Client" mono>
            {detail.client.address}:{detail.client.port}
            {detail.client.process ? ` · ${detail.client.process.name} (${detail.client.process.pid})` : ''}
          </Info>
          {detail.client.process?.signer ? <Info label="Signed by">{detail.client.process.signer}</Info> : null}
          <Info label="Server" mono>
            {detail.server.address}:{detail.server.port}
          </Info>
          {detail.upstreamLocalPort !== null ? (
            <Info label="Upstream port" mono>
              {detail.upstreamLocalPort}
            </Info>
          ) : null}
          {detail.captureId ? (
            <Info label="Live capture" mono>
              {detail.captureId}
            </Info>
          ) : null}
          {detail.tabId ? (
            <Info label="Browser tab" mono>
              {detail.tabId}
            </Info>
          ) : null}
          {detail.replayOf ? (
            <Info label="Replay of" mono>
              {detail.replayOf}
            </Info>
          ) : null}
          {detail.rewritten ? <Info label="Rewritten">A rule or breakpoint changed this exchange.</Info> : null}
          {ruleChanged ? (
            <Info label="Rules">
              {detail.mocked ? 'Answered by a rule' : detail.rules.join(', ')}
            </Info>
          ) : null}
        </Section>

        {detail.tls ? (
          <Section title="TLS">
            <Info label="Version">{detail.tls.version ?? 'Unknown'}</Info>
            <Info label="Cipher" mono>
              {detail.tls.cipher ?? 'Unknown'}
            </Info>
            <Info label="Negotiated" mono>
              {detail.tls.alpn ?? 'Unknown'}
            </Info>
            <Info label="Upstream" mono>
              {detail.tls.upstreamProtocol ?? 'Unknown'}
              {detail.tls.upstreamReused ? ' · reused connection' : ''}
            </Info>
            {detail.tls.upstreamSubject ? (
              <Info label="Server cert" mono>
                {detail.tls.upstreamSubject}
              </Info>
            ) : null}
            {detail.tls.verificationError ? (
              <Info label="Verification">
                <span className="text-danger">{detail.tls.verificationError}</span>
              </Info>
            ) : null}
          </Section>
        ) : null}

        {detail.quic ? (
          <Section title="QUIC">
            <Info label="Version">{detail.quic.version}</Info>
            <Info label="ALPN" mono>
              {detail.quic.alpn || 'None offered'}
            </Info>
            <Info label="Connection" mono>
              {detail.quic.connectionId}
            </Info>
            <Info label="IDs" mono>
              dcid {detail.quic.dcid || '—'} · scid {detail.quic.scid || '—'}
            </Info>
            <Info label="0-RTT">{detail.quic.zeroRtt ? 'Used (early data)' : 'Not used'}</Info>
            <Info label="Migration">
              {detail.quic.migrated ? `The client moved ${detail.quic.migrationCount} time${detail.quic.migrationCount === 1 ? '' : 's'}` : 'None'}
            </Info>
            {detail.inspection === 'metadata-only' ? (
              <Info label="Inspection">
                Roar did not decrypt this connection; it shows what QUIC exposes without keys. The connection was relayed untouched.
              </Info>
            ) : null}
          </Section>
        ) : null}

        {detail.dns ? (
          <Section title="DNS">
            <Info label="Question" mono>
              {detail.dns.qname} {detail.dns.qtype}
            </Info>
            <Info label="Answer">{detail.dns.rcode || 'No answer'}</Info>
            {detail.dns.answers.length > 0 ? (
              <Info label="Records" mono>
                {detail.dns.answers.map((answer, index) => (
                  <span key={index} className="block">
                    {answer}
                  </span>
                ))}
              </Info>
            ) : null}
            {detail.dns.doh ? <Info label="Transport">DNS over HTTPS</Info> : null}
            {detail.dns.echPresent ? <Info label="ECH">An HTTPS record carries an Encrypted Client Hello configuration (left untouched).</Info> : null}
          </Section>
        ) : null}

        {detail.datagrams ? (
          <Section title="Datagrams">
            <Info label="Sent">{detail.datagrams.sent}</Info>
            <Info label="Received">{detail.datagrams.received}</Info>
            {detail.datagrams.dropped > 0 ? <Info label="Dropped">{detail.datagrams.dropped} under load</Info> : null}
            {detail.datagrams.dtls ? <Info label="DTLS">The datagrams are DTLS, relayed without decryption.</Info> : null}
          </Section>
        ) : null}

        {detail.inspection === 'passthrough' && !detail.datagrams && !detail.dns ? (
          <Section title="Raw connection">
            <Info label="Inspection">
              Relayed without decryption: Roar counted its bytes and kept its timing, end and errors. Half-closes and resets passed through as they happened.
            </Info>
          </Section>
        ) : null}

        {detail.security ? (
          <Section title="Security">
            <Info label="Origin">
              {detail.security.originChanged ? (
                <span className="text-danger">
                  {detail.security.baselineOrigin} → {detail.security.finalOrigin}
                </span>
              ) : (
                detail.security.finalOrigin
              )}
            </Info>
            {detail.security.originChanged && detail.security.approval === 'not-required' && detail.security.credentialHeaders.length > 0 ? (
              <Info label="Warning">
                <span className="text-danger">
                  A rule sent this request to another origin carrying {detail.security.credentialHeaders.join(', ')}. Check the rule if that was not intended.
                </span>
              </Info>
            ) : null}
            <Info label="Destination">
              <span className={detail.security.destinationClass === 'public' ? undefined : 'text-danger'}>{detail.security.destinationClass}</span>
              {detail.security.pinnedAddress ? ` · ${detail.security.pinnedAddress}` : ''}
            </Info>
            <Info label="Credentials">
              {detail.security.credentialHeaders.length === 0 ? 'none' : detail.security.credentialHeaders.join(', ')}
              {detail.security.credentialPolicy ? ` · ${detail.security.credentialPolicy}` : ''}
            </Info>
            <Info label="Source">
              {detail.security.credentialSource === 'none'
                ? 'no credentials'
                : detail.security.credentialSource === 'stored'
                  ? 'the captured request'
                  : detail.security.credentialSource === 'explicit'
                    ? 'supplied with the send'
                    : 'a network rule'}
            </Info>
            <Info label="Approval">
              {detail.security.approval === 'approved'
                ? 'approved by you'
                : detail.security.approval === 'not-required'
                  ? 'not required'
                  : detail.security.approval === 'denied'
                    ? 'denied'
                    : 'expired'}
            </Info>
            {detail.security.redirectChain.length > 1 ? (
              <Info label="Redirects" mono>
                {detail.security.redirectChain.join(' → ')}
              </Info>
            ) : null}
            {detail.security.executor ? (
              <Info label="Enforced by">
                {detail.security.executor === 'daemon'
                  ? 'the network daemon, which checked the approval and the destination again just before connecting'
                  : "Roar's own process (recorded before every send ran in the network engine)"}
              </Info>
            ) : null}
          </Section>
        ) : null}

        {detail.ruleTrace.length > 0 ? (
          <Section title="Rule trace">
            <ul className="flex flex-col gap-1.5 px-2.5">
              {detail.ruleTrace.map((entry) => (
                <li key={entry.ruleId} className="rounded-control border border-line px-2 py-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className={cn('size-1.5 shrink-0 rounded-full', entry.matched ? 'bg-ok' : 'bg-line-strong')} />
                    <span className="min-w-0 flex-1 truncate text-meta text-fg">{entry.name}</span>
                    <span className="shrink-0 text-meta text-subtle">{entry.matched ? 'matched' : 'skipped'}</span>
                  </div>
                  {entry.reasons.length > 0 ? (
                    <ul className="mt-1 flex flex-col gap-0.5 pl-3">
                      {entry.reasons.map((reason, index) => (
                        <li key={index} className="text-meta leading-relaxed text-subtle">
                          {reason}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {entry.actions.length > 0 ? (
                    <p className="mt-1 pl-3 text-meta text-info-accent">{entry.actions.join(' · ')}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {detail.messages.length > 0 ? (
          <Section title={`Messages (${detail.messages.length})`}>
            <ul className="flex flex-col gap-1 px-2.5">
              {detail.messages.map((message) => (
                <li key={message.seq} className="rounded-control border border-line px-2 py-1.5">
                  <div className="flex items-center gap-2 text-meta text-subtle">
                    <span className={message.direction === 'up' ? 'text-info-accent' : 'text-ok'}>{message.direction === 'up' ? '↑' : '↓'}</span>
                    <span>{message.kind}</span>
                    <span className="ml-auto tabular-nums">{clockTime(message.at)}</span>
                    <span className="tabular-nums">{formatBytes(message.bytes)}</span>
                  </div>
                  {message.text ? (
                    <pre className="selectable mt-1 max-h-32 overflow-auto font-mono text-meta leading-relaxed whitespace-pre-wrap break-all text-fg">{message.text}</pre>
                  ) : null}
                  {message.truncated ? <p className="mt-0.5 text-meta text-warning">The message was cut at the capture limit.</p> : null}
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        <Section title="Request headers">
          <HeaderList headers={detail.requestHeaders} />
        </Section>

        <Section title="Request body">
          <BodySection flowId={detail.id} part="request" info={detail.bodies.request} />
        </Section>

        <Section title="Response headers">
          <HeaderList headers={detail.responseHeaders} />
        </Section>

        <Section title="Response body">
          <BodySection flowId={detail.id} part="response" info={detail.bodies.response} />
        </Section>
      </div>

      {compareOpen ? (
        <Modal onClose={() => setCompareOpen(false)} className="w-full max-w-lg" labelledBy="network-compare-title">
          <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
            <h2 id="network-compare-title" className="text-ui font-medium">
              Compare flows
            </h2>
            <div className="ml-auto">
              <IconButton label="Close" onClick={() => setCompareOpen(false)}>
                <X className="size-4" />
              </IconButton>
            </div>
          </div>
          <div className="p-4">
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-secondary text-muted">This flow</span>
              <span className="min-w-0 flex-1 truncate font-mono text-meta text-fg">
                {detail.method} {flowHost(detail.url)}
              </span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <span className="shrink-0 text-secondary text-muted">Against</span>
              <div className="min-w-0 flex-1">
                <SelectMenu
                  value={compareWith}
                  onChange={setCompareWith}
                  options={[
                    { value: '', label: 'Choose a flow' },
                    ...candidates.map((flow) => ({
                      value: flow.id,
                      label: `${flow.method} ${flowHost(flow.url)}${flow.status === undefined ? '' : ` (${flow.status})`}`
                    }))
                  ]}
                  label="Flow to compare with"
                  className="w-full"
                />
              </div>
              <Button size="sm" loading={comparing} disabled={!compareWith} onClick={() => void compare()}>
                Compare
              </Button>
            </div>
            {compareProblem ? <p className="mt-2 text-secondary text-danger">{compareProblem}</p> : null}
            {comparison ? (
              <div className="mt-3 flex max-h-[50vh] flex-col gap-2 overflow-y-auto">
                <p className="text-meta text-subtle">{comparison.note}</p>
                <div className="rounded-control border border-line px-2 py-1.5">
                  <div className="flex items-center gap-2 text-meta">
                    <span className="text-subtle">Status</span>
                    <span className={comparison.status.same ? 'text-ok' : 'text-warning'}>
                      {comparison.status.a ?? '—'} → {comparison.status.b ?? '—'}
                    </span>
                    <span className="ml-auto text-subtle">
                      {comparison.timing.a === undefined ? '—' : formatDuration(comparison.timing.a)} → {comparison.timing.b === undefined ? '—' : formatDuration(comparison.timing.b)}
                    </span>
                  </div>
                </div>
                <div className="rounded-control border border-line px-2 py-1.5">
                  <p className="text-meta text-subtle">Body</p>
                  <p className={cn('mt-0.5 text-meta', comparison.body.same ? 'text-ok' : 'text-warning')}>{comparison.body.note}</p>
                </div>
                {comparison.headers.filter((header) => !header.same).length === 0 ? (
                  <p className="text-meta text-subtle">The headers are the same.</p>
                ) : (
                  comparison.headers
                    .filter((header) => !header.same)
                    .map((header) => (
                      <div key={header.name} className="rounded-control border border-line px-2 py-1.5 font-mono text-meta">
                        <p className="text-subtle">{header.name}</p>
                        <p className="break-all text-fg">a: {header.a.join(', ') || '—'}</p>
                        <p className="break-all text-fg">b: {header.b.join(', ') || '—'}</p>
                      </div>
                    ))
                )}
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
