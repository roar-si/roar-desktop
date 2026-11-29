import { Download, Radio, Trash } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { NetworkCapturePacket, NetworkLiveCapture } from '@shared/network'
import { api, cn, errorMessage, formatBytes, logError, relativeTime } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button, IconButton, Spinner, Tooltip } from '../ui'
import { clockTime } from './format'
import { PaneBack } from './PaneBack'

const PAGE = 200

interface Filters {
  protocol: string
  direction: string
  address: string
  port: string
}

const EMPTY_FILTERS: Filters = { protocol: '', direction: '', address: '', port: '' }

function captureState(capture: NetworkLiveCapture): string {
  if (capture.active) return 'recording'
  if (capture.recovered) return 'recovered'
  return 'closed'
}

function packetName(packet: NetworkCapturePacket): string {
  if (packet.protocol) return packet.protocol
  return packet.transport || 'raw'
}

/** Live pcapng captures the daemon wrote, their packets, and the flows they carried. */
export function CapturePanel({ onOpenFlow }: { onOpenFlow: (flowId: string) => void }) {
  const captures = useNetwork((state) => state.liveCaptures)
  const status = useNetwork((state) => state.status)
  const [openId, setOpenId] = useState<string | null>(null)
  const [packets, setPackets] = useState<NetworkCapturePacket[]>([])
  const [nextOffset, setNextOffset] = useState(0)
  const [done, setDone] = useState(true)
  const [scanned, setScanned] = useState(0)
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const requestId = useRef(0)

  const toast = (kind: 'success' | 'error', message: string): void => useApp.getState().toast(kind, message)
  const engineRunning = Boolean(status?.engine?.active && status.engine.interface)

  // A capture removed elsewhere must not stay open.
  useEffect(() => {
    if (openId && !captures.some((capture) => capture.id === openId)) {
      setOpenId(null)
      setPackets([])
      setSelected(null)
    }
  }, [captures, openId])

  const queryOf = (offset: number): Parameters<typeof api.network.capturePackets>[1] => ({
    offset,
    limit: PAGE,
    ...(filters.protocol ? { protocol: filters.protocol } : {}),
    ...(filters.direction ? { direction: filters.direction as 'inbound' | 'outbound' } : {}),
    ...(filters.address.trim() ? { address: filters.address.trim() } : {}),
    ...(/^\d+$/.test(filters.port.trim()) ? { port: Number(filters.port.trim()) } : {})
  })

  const load = async (id: string, from: number, replace: boolean): Promise<void> => {
    const ticket = ++requestId.current
    setLoading(true)
    try {
      const page = await api.network.capturePackets(id, queryOf(from))
      if (requestId.current !== ticket) return
      setPackets((current) => (replace ? page.packets : [...current, ...page.packets]))
      setNextOffset(page.nextOffset)
      setDone(page.done)
      setScanned(page.scanned)
    } catch (error) {
      if (requestId.current !== ticket) return
      logError('network.capturePackets', error)
      toast('error', errorMessage(error))
    } finally {
      if (requestId.current === ticket) setLoading(false)
    }
  }

  const open = (capture: NetworkLiveCapture): void => {
    setOpenId(capture.id)
    setPackets([])
    setSelected(null)
    setNextOffset(0)
    setDone(true)
    void load(capture.id, 0, true)
  }

  const back = (): void => {
    requestId.current += 1
    setOpenId(null)
    setPackets([])
    setSelected(null)
    setLoading(false)
  }

  const applyFilters = (patch: Partial<Filters>): void => {
    const next = { ...filters, ...patch }
    setFilters(next)
    if (!openId) return
    void (async () => {
      // Use the filters just built, not the state update that has not run yet.
      const ticket = ++requestId.current
      setLoading(true)
      try {
        const page = await api.network.capturePackets(openId, {
          offset: 0,
          limit: PAGE,
          ...(next.protocol ? { protocol: next.protocol } : {}),
          ...(next.direction ? { direction: next.direction as 'inbound' | 'outbound' } : {}),
          ...(next.address.trim() ? { address: next.address.trim() } : {}),
          ...(/^\d+$/.test(next.port.trim()) ? { port: Number(next.port.trim()) } : {})
        })
        if (requestId.current !== ticket) return
        setPackets(page.packets)
        setNextOffset(page.nextOffset)
        setDone(page.done)
        setScanned(page.scanned)
        setSelected(null)
      } catch (error) {
        if (requestId.current !== ticket) return
        logError('network.capturePackets', error)
        toast('error', errorMessage(error))
      } finally {
        if (requestId.current === ticket) setLoading(false)
      }
    })()
  }

  const exportCapture = async (id: string): Promise<void> => {
    try {
      const result = await api.network.exportLiveCapture(id)
      if (result) toast('success', `Wrote ${formatBytes(result.bytes)} of pcapng to ${result.path}.`)
    } catch (error) {
      logError('network.exportLiveCapture', error)
      toast('error', errorMessage(error))
    }
  }

  const remove = (capture: NetworkLiveCapture): void => {
    useApp.getState().ask({
      title: 'Delete this live capture?',
      message: `"${capture.name}" and its packet evidence are deleted from the daemon's capture directory. This cannot be undone.`,
      confirmLabel: 'Delete capture',
      danger: true,
      onConfirm: async () => {
        try {
          await api.network.removeLiveCapture(capture.id)
          await useNetwork.getState().refreshLiveCaptures()
        } catch (error) {
          logError('network.removeLiveCapture', error)
          toast('error', errorMessage(error))
        }
      }
    })
  }

  if (openId) {
    const capture = captures.find((entry) => entry.id === openId)
    const packet = selected === null ? null : (packets.find((entry) => entry.index === selected) ?? null)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PaneBack label={capture?.name ?? 'Live capture'} onBack={back} />
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-2 py-1.5">
          <span className="rounded-control border border-line px-1.5 py-0.5 font-mono text-meta text-muted uppercase">pcapng</span>
          {capture ? (
            <>
              <span className={cn('text-meta', capture.active ? 'text-ok' : 'text-subtle')}>{captureState(capture)}</span>
              <span className="text-meta text-subtle">{capture.packets} packets</span>
              <span className="text-meta text-subtle">{formatBytes(capture.bytes)}</span>
              {capture.drops > 0 ? <span className="text-meta text-warning">{capture.drops} dropped</span> : null}
            </>
          ) : null}
          <div className="ml-auto flex items-center gap-1">
            <IconButton label="Export this capture as pcapng" onClick={() => void exportCapture(openId)}>
              <Download className="size-4" />
            </IconButton>
            {capture && !capture.active ? (
              <IconButton label="Delete this capture" onClick={() => remove(capture)}>
                <Trash className="size-4" />
              </IconButton>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-2 py-1.5">
          <select
            aria-label="Protocol filter"
            value={filters.protocol}
            onChange={(event) => applyFilters({ protocol: event.target.value })}
            className="h-6 rounded-control border border-line bg-surface px-1 text-meta text-fg"
          >
            <option value="">All protocols</option>
            <option value="tcp">TCP</option>
            <option value="udp">UDP</option>
            <option value="dns">DNS</option>
            <option value="quic">QUIC</option>
            <option value="icmp">ICMP</option>
          </select>
          <select
            aria-label="Direction filter"
            value={filters.direction}
            onChange={(event) => applyFilters({ direction: event.target.value })}
            className="h-6 rounded-control border border-line bg-surface px-1 text-meta text-fg"
          >
            <option value="">Both directions</option>
            <option value="outbound">Outbound</option>
            <option value="inbound">Inbound</option>
          </select>
          <input
            aria-label="Address filter"
            placeholder="Address"
            value={filters.address}
            onChange={(event) => applyFilters({ address: event.target.value })}
            className="h-6 w-28 rounded-control border border-line bg-surface px-1.5 font-mono text-meta text-fg placeholder:text-subtle"
          />
          <input
            aria-label="Port filter"
            placeholder="Port"
            inputMode="numeric"
            value={filters.port}
            onChange={(event) => applyFilters({ port: event.target.value.replace(/[^0-9]/g, '') })}
            className="h-6 w-16 rounded-control border border-line bg-surface px-1.5 font-mono text-meta text-fg placeholder:text-subtle"
          />
          <span className="ml-auto text-meta text-subtle">
            {packets.length} shown{scanned > 0 ? ` · ${scanned} decoded` : ''}
          </span>
        </div>
        <div className="flex min-h-0 flex-1">
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && packets.length === 0 ? (
              <div className="flex h-full items-center justify-center">
                <Spinner />
              </div>
            ) : packets.length === 0 ? (
              <p className="p-4 text-secondary text-muted">No packets match these filters.</p>
            ) : (
              <>
                {packets.map((entry) => (
                  <button
                    key={entry.index}
                    type="button"
                    onClick={() => setSelected(entry.index === selected ? null : entry.index)}
                    className={cn(
                      'flex w-full items-center gap-2 border-b border-line px-2 py-1 text-left font-mono text-meta transition-colors duration-150 hover:bg-hover',
                      entry.index === selected ? 'bg-active' : ''
                    )}
                  >
                    <span className="w-10 shrink-0 text-subtle">#{entry.index}</span>
                    <span className="w-16 shrink-0 text-subtle">{clockTime(entry.at)}</span>
                    <span className={cn('w-14 shrink-0 uppercase', entry.direction === 'inbound' ? 'text-info-accent' : 'text-muted')}>{entry.direction.slice(0, 7)}</span>
                    <span className="w-12 shrink-0 text-fg">{packetName(entry)}</span>
                    <span className="min-w-0 flex-1 truncate text-fg">
                      {entry.source}:{entry.sourcePort} → {entry.destination}:{entry.destinationPort}
                    </span>
                    <span className="w-14 shrink-0 text-right text-subtle">{formatBytes(entry.length)}</span>
                    {entry.dns ? <span className="hidden max-w-40 shrink-0 truncate text-muted min-[520px]:inline">{entry.dns.qname}</span> : null}
                  </button>
                ))}
                {!done ? (
                  <div className="p-2">
                    <Button size="sm" variant="ghost" loading={loading} onClick={() => openId && void load(openId, nextOffset, false)}>
                      Load more
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </div>
          {packet ? (
            <aside className="w-72 shrink-0 overflow-y-auto border-l border-line p-2.5 text-meta">
              <p className="mb-1 font-mono text-fg">
                #{packet.index} · {packetName(packet)}
              </p>
              <p className="text-subtle">
                {packet.source}:{packet.sourcePort} → {packet.destination}:{packet.destinationPort}
              </p>
              <p className="mt-0.5 text-subtle">
                {clockTime(packet.at)} · {packet.direction} · {formatBytes(packet.length)}
              </p>
              {packet.dns ? (
                <div className="mt-2">
                  <p className="text-fg">DNS {packet.dns.qtype} {packet.dns.qname}</p>
                  <p className="text-subtle">{packet.dns.rcode}</p>
                  {packet.dns.answers.length > 0 ? (
                    <ul className="mt-0.5 space-y-0.5 font-mono text-muted">
                      {packet.dns.answers.map((answer, index) => (
                        <li key={`${answer}-${index}`}>{answer}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              {packet.quic ? (
                <div className="mt-2 space-y-0.5 font-mono">
                  <p className="text-fg">QUIC v{packet.quic.version}</p>
                  <p className="text-subtle">dcid {packet.quic.dcid}</p>
                  <p className="text-subtle">scid {packet.quic.scid}</p>
                </div>
              ) : null}
              {packet.flowIds.length > 0 ? (
                <div className="mt-2">
                  <p className="text-subtle">Flows</p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {packet.flowIds.map((id) => (
                      <Tooltip key={id} label={`Open flow ${id}`}>
                        <button
                          type="button"
                          onClick={() => onOpenFlow(id)}
                          className="rounded-control border border-line px-1.5 py-0.5 font-mono text-meta text-info-accent transition-colors duration-150 hover:bg-hover"
                        >
                          {id.slice(0, 12)}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-subtle">No captured flow matches this packet.</p>
              )}
            </aside>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-2 py-1.5">
        <span className="text-secondary text-muted">
          {captures.length === 0 ? 'No live captures' : `${captures.length} live capture${captures.length === 1 ? '' : 's'}`}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {captures.some((capture) => capture.active) ? (
            <Button size="sm" variant="secondary" onClick={() => void useNetwork.getState().stopLiveCapture()}>
              Stop
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              icon={<Radio className="size-3.5" />}
              disabled={!engineRunning}
              onClick={() => void useNetwork.getState().startLiveCapture()}
            >
              Record
            </Button>
          )}
        </div>
      </div>
      {!engineRunning ? (
        <p className="border-b border-line bg-warning-soft px-2.5 py-1.5 text-meta text-warning">
          Live capture records the daemon&rsquo;s tunnel. Enable the network environment with the privileged service; the local proxy cannot be recorded here.
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {captures.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
            <Radio className="size-6 text-subtle" />
            <p className="text-ui text-fg">Record the tunnel</p>
            <p className="max-w-[300px] text-secondary leading-relaxed text-muted">
              Live capture writes every packet the privilege daemon intercepts to pcapng, in both directions. Packets are correlated with captured flows by their 5-tuple and time.
            </p>
          </div>
        ) : (
          captures.map((capture) => (
            <div key={capture.id} className="flex items-center gap-2 border-b border-line px-2.5 py-2">
              <button type="button" onClick={() => open(capture)} className="min-w-0 flex-1 text-left">
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-ui text-fg">{capture.name}</span>
                  <span className={cn('shrink-0 text-meta', capture.active ? 'text-ok' : 'text-subtle')}>{captureState(capture)}</span>
                </span>
                <span className="mt-0.5 flex items-center gap-2 text-meta text-subtle">
                  <span>{capture.packets} packets</span>
                  <span>{formatBytes(capture.bytes)}</span>
                  {capture.drops > 0 ? <span className="text-warning">{capture.drops} dropped</span> : null}
                  <span className="ml-auto">{relativeTime(capture.startedAt)}</span>
                </span>
              </button>
              <IconButton label={`Export ${capture.name}`} onClick={() => void exportCapture(capture.id)}>
                <Download className="size-3.5" />
              </IconButton>
              {!capture.active ? (
                <IconButton label={`Delete ${capture.name}`} onClick={() => remove(capture)}>
                  <Trash className="size-3.5" />
                </IconButton>
              ) : null}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
