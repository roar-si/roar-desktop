import { useLayoutEffect, useRef, useState } from 'react'
import { useApp } from '@/store/app'
import { Resizer, useDragSize } from '../ui'
import { NetworkPane } from './NetworkPane'

/** The smallest the panel and the workbench beside it may become. */
const MIN_NETWORK = 360
const MIN_WORKBENCH = 360
const DIVIDER = 7

/**
 * Hosts the network panel beside the workbench, at the saved width. The panel
 * yields to the workbench when the window is too narrow for both: it floats
 * over the right edge instead of squeezing the workbench below its minimum.
 */
export function NetworkDock() {
  const open = useApp((state) => state.settings.layout.network.open)
  const saved = useApp((state) => state.settings.layout.network.width)
  const updateLayout = useApp((state) => state.updateLayout)
  const hostRef = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(0)

  useLayoutEffect(() => {
    if (!open) return
    const parent = hostRef.current?.parentElement
    if (!parent) return
    const update = (): void => setAvailable(parent.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [open])

  const limit = Math.max(0, available - DIVIDER)
  const max = limit > 0 ? Math.max(MIN_NETWORK, limit - MIN_WORKBENCH) : saved
  const clamp = (value: number): number => Math.min(Math.max(MIN_NETWORK, value), max)
  const size = useDragSize(saved, clamp, (width) =>
    updateLayout((layout) => ({ ...layout, network: { ...layout.network, width } }))
  )

  if (!open) return null
  const overlay = limit > 0 && limit - MIN_NETWORK < MIN_WORKBENCH
  const width = clamp(size.value)
  // Floating, it takes the saved width but leaves a strip of the workbench visible.
  const floating = limit > 0 ? Math.min(width, Math.max(MIN_NETWORK, limit - 48)) : width

  return (
    <div ref={hostRef} className="relative flex min-h-0 shrink-0" data-testid="network-dock">
      {overlay ? (
        <div
          className="absolute inset-y-0 right-0 z-30 flex min-h-0 animate-fade-in flex-col border-l border-line bg-surface shadow-pop"
          style={{ width: floating }}
        >
          <NetworkPane />
        </div>
      ) : (
        <>
          <Resizer
            orientation="vertical"
            label="Resize network panel"
            value={width}
            min={MIN_NETWORK}
            max={max}
            className="border-l border-line"
            onDrag={(delta) => size.drag(delta, -1)}
            onCommit={size.commit}
            onStep={(direction) => size.step(clamp(width - direction * 32))}
            onReset={() => size.step(clamp(620))}
          />
          <div className="flex min-h-0 shrink-0 animate-fade-in flex-col border-l border-line bg-surface" style={{ width }}>
            <NetworkPane />
          </div>
        </>
      )}
    </div>
  )
}
