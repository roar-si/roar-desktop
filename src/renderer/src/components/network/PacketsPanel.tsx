import { Download, FolderOpen, Network, Trash } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { NetworkPacketCapture } from '@shared/network'
import { api, cn, errorMessage, formatBytes, logError, relativeTime } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button, IconButton, Spinner, Tooltip } from '../ui'
import { clockTime } from './format'
import { PaneBack } from './PaneBack'

/** Imported packet captures, their TCP connections, and the flows those connections carried. */
export function PacketsPanel({ onOpenFlow }: { onOpenFlow: (flowId: string) => void }) {
  const packets = useNetwork((state) => state.packets)
  const [selected, setSelected] = useState<string | null>(null)
  const [capture, setCapture] = useState<NetworkPacketCapture | null>(null)
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const selectedRef = useRef<string | null>(null)

  const toast = (kind: 'success' | 'error', message: string): void => useApp.getState().toast(kind, message)

  // A capture removed elsewhere must not stay open.
  useEffect(() => {
    if (selected && !packets.some((packet) => packet.id === selected)) {
      selectedRef.current = null
      setSelected(null)
      setCapture(null)
    }
  }, [packets, selected])

  const open = async (id: string): Promise<void> => {
    selectedRef.current = id
    setSelected(id)
    setCapture(null)
    setLoading(true)
    try {
      const result = await api.network.packet(id)
      if (selectedRef.current !== id) return
      setCapture(result)
    } catch (error) {
      if (selectedRef.current !== id) return
      logError('network.packet', error)
      toast('error', errorMessage(error))
    } finally {
      if (selectedRef.current === id) setLoading(false)
    }
  }

  const back = (): void => {
    selectedRef.current = null
    setSelected(null)
    setCapture(null)
    setLoading(false)
  }

  const importCapture = async (): Promise<void> => {
    setImporting(true)
    try {
      const result = await api.network.importPackets()
      if (result) {
        await useNetwork.getState().refreshPackets()
        selectedRef.current = result.summary.id
        setSelected(result.summary.id)
        setCapture(result)
        toast('success', `Imported ${result.summary.packets} packets in ${result.summary.connections} connections.`)
      }
    } catch (error) {
      logError('network.importPackets', error)
      toast('error', errorMessage(error))
    } finally {
      setImporting(false)
    }
  }

  const exportCapture = async (id: string): Promise<void> => {
    try {
      const result = await api.network.exportPackets(id)
      if (result) toast('success', `Wrote ${result.packets} packets to ${result.path}.`)
    } catch (error) {
      logError('network.exportPackets', error)
      toast('error', errorMessage(error))
    }
  }

  const remove = (id: string, name: string): void => {
    useApp.getState().ask({
      title: 'Remove this capture?',
      message: `"${name}" and its connection index are deleted from Roar. The original file is untouched.`,
      confirmLabel: 'Remove capture',
      danger: true,
      onConfirm: async () => {
        try {
          await api.network.removePackets(id)
          await useNetwork.getState().refreshPackets()
        } catch (error) {
          logError('network.removePackets', error)
          toast('error', errorMessage(error))
        }
      }
    })
  }

  const clear = (): void => {
    useApp.getState().ask({
      title: 'Clear every capture?',
      message: 'Every imported packet capture is deleted from Roar. The original files are untouched.',
      confirmLabel: 'Clear captures',
      danger: true,
      onConfirm: async () => {
        try {
          await api.network.clearPackets()
          await useNetwork.getState().refreshPackets()
        } catch (error) {
          logError('network.clearPackets', error)
          toast('error', errorMessage(error))
        }
      }
    })
  }

  if (selected) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PaneBack label={capture?.summary.name ?? 'Capture'} onBack={back} />
        {loading ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : !capture ? (
          <p className="p-4 text-secondary text-muted">This capture is no longer available.</p>
        ) : (
          <>
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-2 py-1.5">
              <span className="rounded-control border border-line px-1.5 py-0.5 font-mono text-meta text-muted uppercase">{capture.summary.format}</span>
              <span className="text-meta text-subtle">{formatBytes(capture.summary.bytes)}</span>
              <span className="text-meta text-subtle">{capture.summary.packets} packets</span>
              <span className="text-meta text-subtle">
                {capture.summary.correlatedFlows}/{capture.summary.connections} connections matched
              </span>
              <div className="ml-auto flex items-center gap-1">
                <IconButton label="Export this capture" onClick={() => void exportCapture(capture.summary.id)}>
                  <Download className="size-4" />
                </IconButton>
                <IconButton label="Remove this capture" onClick={() => remove(capture.summary.id, capture.summary.name)}>
                  <Trash className="size-4" />
                </IconButton>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <p className="border-b border-line px-2.5 py-1.5 text-meta text-subtle">
                {clockTime(capture.summary.firstAt)} – {clockTime(capture.summary.lastAt)} · imported {relativeTime(capture.summary.importedAt)}
              </p>
              {capture.summary.truncated ? (
                <p className="border-b border-line bg-warning-soft px-2.5 py-1.5 text-meta text-warning">
                  The capture reached the import limit before the end of the file.
                </p>
              ) : null}
              {capture.connections.length === 0 ? (
                <p className="p-4 text-secondary text-muted">No TCP connections were found in this capture.</p>
              ) : (
                capture.connections.map((connection) => (
                  <div key={connection.key} className="border-b border-line px-2.5 py-2">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-meta text-fg">{connection.key}</span>
                      <span className="shrink-0 text-meta text-subtle">{connection.packets} pkts</span>
                      <span className="shrink-0 text-meta text-subtle">{formatBytes(connection.bytes)}</span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-meta text-subtle">
                      {connection.rttMs !== null ? <span>RTT {connection.rttMs}ms</span> : null}
                      <span>{connection.syn} SYN</span>
                      <span>{connection.fin} FIN</span>
                      <span className={cn(connection.reset > 0 && 'text-danger')}>{connection.reset} RST</span>
                      <span>
                        {clockTime(connection.firstAt)} – {clockTime(connection.lastAt)}
                      </span>
                    </div>
                    {connection.flowIds.length > 0 ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {connection.flowIds.map((id) => (
                          <Tooltip key={id} label={`Open flow ${id}`}>
                            <button
                              type="button"
                              onClick={() => onOpenFlow(id)}
                              className="rounded-control border border-line px-1.5 py-0.5 font-mono text-meta text-info-accent transition-colors duration-150 hover:bg-hover"
                            >
                              {id.slice(0, 10)}
                            </button>
                          </Tooltip>
                        ))}
                      </div>
                    ) : (
                      <p className="mt-1 text-meta text-subtle">No captured flow matches this connection.</p>
                    )}
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-2 py-1.5">
        <span className="text-secondary text-muted">
          {packets.length === 0 ? 'No captures' : `${packets.length} ${packets.length === 1 ? 'capture' : 'captures'}`}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {packets.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={clear}>
              Clear
            </Button>
          ) : null}
          <Button size="sm" variant="primary" icon={<FolderOpen className="size-3.5" />} loading={importing} onClick={() => void importCapture()}>
            Import
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {packets.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
            <Network className="size-6 text-subtle" />
            <p className="text-ui text-fg">Import a packet capture</p>
            <p className="max-w-[290px] text-secondary leading-relaxed text-muted">
              Roar reads pcap and pcapng files and correlates their TCP, UDP, DNS and QUIC exchanges with captured flows.
              To record live traffic instead, use the Capture tab: the privileged daemon writes pcapng from its tunnel, or from the machine&rsquo;s devices.
            </p>
            <Button size="sm" loading={importing} onClick={() => void importCapture()}>
              Choose a file
            </Button>
          </div>
        ) : (
          packets.map((packet) => (
            <div key={packet.id} className="flex items-center gap-2 border-b border-line px-2.5 py-2">
              <button type="button" onClick={() => void open(packet.id)} className="min-w-0 flex-1 text-left">
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-ui text-fg">{packet.name}</span>
                  <span className="shrink-0 rounded-control border border-line px-1 py-0.5 font-mono text-meta text-muted uppercase">{packet.format}</span>
                </span>
                <span className="mt-0.5 flex items-center gap-2 text-meta text-subtle">
                  <span>{packet.packets} packets</span>
                  <span>{formatBytes(packet.bytes)}</span>
                  <span>
                    {packet.correlatedFlows}/{packet.connections} matched
                  </span>
                  <span className="ml-auto">{relativeTime(packet.importedAt)}</span>
                </span>
              </button>
              <IconButton label={`Remove ${packet.name}`} onClick={() => remove(packet.id, packet.name)}>
                <Trash className="size-3.5" />
              </IconButton>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
