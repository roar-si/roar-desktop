import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useApp } from '@/store/app'
import { browserPane } from '@/store/browser'
import { useReviewVisible } from '@/store/workbench'
import { Resizer, useDragSize } from '../ui'
import { BrowserPane } from './BrowserPane'

/** The smallest pane each side can be, and the divider's hit area. */
const MIN_BROWSER = 320
const MIN_BROWSER_HEIGHT = 240
const MIN_WORKBENCH_HEIGHT = 200
const DIVIDER = 7

/**
 * Room the open side panes take inside each workbench, so the tile or editor
 * beside them keeps the width its own layout needs. These mirror the minimums
 * in AgentsWorkbench (tile 320, review 280) and EditorWorkbench (group 360,
 * agent 300); the pane's resizer is the same 7px as the dock divider.
 */
const MIN_TILE = 320
const MIN_REVIEW = 280
const MIN_EDITOR_GROUP = 360
const MIN_AGENT = 300
/** The rail with the "Show review"/"Show agent" button when the pane is closed. */
const RAIL = 36

/**
 * Hosts the browser pane beside the workbench (right) or under it (bottom), in
 * both workbenches, with a divider that resizes it. The workbench stays whole.
 *
 * The pane is drawn at the saved size only while the dock has room for both it
 * and the workbench; otherwise it shrinks to the space left. The saved size is
 * kept, so widening the window restores the pane instead of losing the choice.
 */
export function BrowserDock({ children }: { children: ReactNode }) {
  const browser = useApp((state) => state.settings.layout.browser)
  const mode = useApp((state) => state.settings.layout.workbench)
  const reviewVisible = useReviewVisible()
  const agentOpen = useApp((state) => state.settings.layout.editor.agentOpen)
  const dockRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  const right = browser.dock === 'right'

  useLayoutEffect(() => {
    const element = dockRef.current
    if (!element) return
    const update = (): void => {
      const next = { width: element.clientWidth, height: element.clientHeight }
      setBox((current) => (current.width === next.width && current.height === next.height ? current : next))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [browser.open])

  // Room left by the divider; the pane may take what the workbench does not need.
  const limit = right ? Math.max(0, box.width - DIVIDER) : Math.max(0, box.height - DIVIDER)
  // A right-docked pane yields to the workbench's open review or agent pane:
  // without that room the workbench has to float it over the tile, covering the composer.
  const sideNeeds =
    mode === 'agents'
      ? reviewVisible
        ? MIN_TILE + DIVIDER + MIN_REVIEW
        : MIN_TILE + RAIL
      : agentOpen
        ? MIN_EDITOR_GROUP + DIVIDER + MIN_AGENT
        : MIN_EDITOR_GROUP + RAIL
  const workbenchNeeds = right ? sideNeeds : MIN_WORKBENCH_HEIGHT
  const minimum = right ? MIN_BROWSER : MIN_BROWSER_HEIGHT
  const maxExtent = limit > 0 ? Math.min(limit, Math.max(minimum, limit - workbenchNeeds)) : browser.size
  const minExtent = Math.min(minimum, maxExtent)
  const clamp = (value: number): number => Math.min(Math.max(minExtent, value), maxExtent)
  const size = useDragSize(browser.size, clamp, browserPane.setSize)

  if (!browser.open) return <>{children}</>
  // When the browser's minimum would leave the workbench without the room its own
  // open review or agent needs, it floats over the workbench instead: a split there
  // makes that pane float over the tile and cover the composer. Closing the browser
  // restores the workbench whole.
  const overlay = right && limit > 0 && limit - MIN_BROWSER < sideNeeds
  const extent = clamp(size.value)
  // Floating, the pane takes half the dock at most so the tile stays in view
  // beside it, and its own minimum when the dock is narrower than twice that: at
  // the window's minimum, or at a high zoom, it covers part of the tile instead.
  // Collapsing the sidebar or closing the browser gives the workbench its room.
  const floating = Math.min(Math.max(size.value, MIN_BROWSER), Math.max(MIN_BROWSER, Math.floor(limit / 2)))

  return (
    <div
      ref={dockRef}
      className={right ? 'relative flex min-h-0 min-w-0 flex-1' : 'relative flex min-h-0 min-w-0 flex-1 flex-col'}
      data-testid="browser-dock"
      data-dock={browser.dock}
      data-floating={overlay ? 'true' : undefined}
    >
      <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
      {overlay ? (
        <div
          className="absolute inset-y-0 right-0 z-30 flex min-w-0 animate-fade-in flex-col border-l border-line bg-bg shadow-pop"
          style={{ width: floating }}
        >
          <BrowserPane />
        </div>
      ) : (
        <>
          <Resizer
            orientation={right ? 'vertical' : 'horizontal'}
            label="Resize browser"
            value={extent}
            min={minExtent}
            max={maxExtent}
            className={right ? 'border-l border-line' : 'border-t border-line'}
            onDrag={(delta) => size.drag(delta, -1)}
            onCommit={size.commit}
            onStep={(direction) => size.step(clamp(extent - direction * 32))}
            onReset={() => size.step(clamp(right ? 560 : 360))}
          />
          {/* The page is a native view that does not move with a CSS transform; fade it in rather than sliding it. */}
          <div className="flex min-h-0 min-w-0 shrink-0 animate-fade-in flex-col" style={right ? { width: extent } : { height: extent }}>
            <BrowserPane />
          </div>
        </>
      )}
    </div>
  )
}
