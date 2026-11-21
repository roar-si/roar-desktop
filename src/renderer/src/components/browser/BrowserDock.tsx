import type { ReactNode } from 'react'
import { useApp } from '@/store/app'
import { browserPane } from '@/store/browser'
import { Resizer, useDragSize } from '../ui'
import { BrowserPane } from './BrowserPane'

/** The pane's size limits: the workbench beside it keeps room to work. */
function clampFor(dock: 'right' | 'bottom'): (value: number) => number {
  return (value) => (dock === 'right' ? Math.min(Math.max(320, value), Math.max(360, window.innerWidth - 520)) : Math.min(Math.max(240, value), Math.max(280, window.innerHeight - 260)))
}

/**
 * Hosts the browser pane beside the workbench (right) or under it (bottom), in
 * both workbenches, with a divider that resizes it. The workbench stays whole.
 */
export function BrowserDock({ children }: { children: ReactNode }) {
  const browser = useApp((state) => state.settings.layout.browser)
  const size = useDragSize(browser.size, clampFor(browser.dock), browserPane.setSize)
  if (!browser.open) return <>{children}</>
  const right = browser.dock === 'right'
  return (
    <div className={right ? 'flex min-h-0 min-w-0 flex-1' : 'flex min-h-0 min-w-0 flex-1 flex-col'} data-testid="browser-dock" data-dock={browser.dock}>
      <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
      <Resizer
        orientation={right ? 'vertical' : 'horizontal'}
        label="Resize browser"
        value={size.value}
        min={right ? 320 : 240}
        max={right ? 2400 : 1600}
        className={right ? 'border-l border-line' : 'border-t border-line'}
        onDrag={(delta) => size.drag(delta, -1)}
        onCommit={size.commit}
        onStep={(direction) => size.step(size.value - direction * 32)}
        onReset={() => size.step(right ? 560 : 360)}
      />
      <div className="flex min-h-0 min-w-0 shrink-0 flex-col" style={right ? { width: size.value } : { height: size.value }}>
        <BrowserPane />
      </div>
    </div>
  )
}
