import { RotateCcw, X } from 'lucide-react'
import { useState } from 'react'
import { WORKBENCH_COMFORT, visibleSidebarWidth } from '@/lib/responsive'
import { useApp } from '@/store/app'
import { useLayout } from '@/store/workbench'
import { IconButton, Resizer, useDragSize, useWindowWidth } from './ui'

/** The smallest preview pane, and the workbench it must leave beside it. */
const MIN_PREVIEW = 320
const PREVIEW_DIVIDER = 7
const PREVIEW_DOCK_MIN = WORKBENCH_COMFORT + PREVIEW_DIVIDER + MIN_PREVIEW

/**
 * Renders model-written HTML/SVG next to the workbench. The iframe is sandboxed
 * without `allow-same-origin` and served from its own scheme, so the content
 * can run scripts but cannot reach the app, its storage, or the bridge.
 *
 * A narrow window keeps the workbench whole: the preview floats over it at half
 * the workbench width (its own minimum at the window minimum) until closed.
 */
export function PreviewPanel() {
  const preview = useApp((state) => state.preview)
  const closePreview = useApp((state) => state.closePreview)
  const sidebarOpen = useApp((state) => state.settings.sidebarOpen)
  const savedSidebar = useLayout((layout) => layout.sidebarWidth)
  const viewport = useWindowWidth()
  const [saved, setSaved] = useState(() => Math.round(window.innerWidth * 0.4))
  const [reloadKey, setReloadKey] = useState(0)

  const sidebar = sidebarOpen ? visibleSidebarWidth(viewport, savedSidebar) : 0
  const available = Math.max(0, viewport - sidebar - (sidebarOpen ? 1 : 0))
  const dockedMax = Math.max(MIN_PREVIEW, available - PREVIEW_DIVIDER - WORKBENCH_COMFORT)
  const clampWidth = (value: number): number => Math.min(dockedMax, Math.max(MIN_PREVIEW, value))
  const size = useDragSize(saved, clampWidth, setSaved)
  const width = clampWidth(size.value)
  const floating = available > 0 && available < PREVIEW_DOCK_MIN
  const floatingWidth = Math.min(Math.max(size.value, MIN_PREVIEW), Math.max(MIN_PREVIEW, Math.floor(available / 2)))

  if (!preview) return null

  const content = (
    <>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line pr-1 pl-3">
        <span className="flex-1 truncate text-[12.5px] font-medium">{preview.title}</span>
        <IconButton label="Reload preview" size="sm" onClick={() => setReloadKey((key) => key + 1)}>
          <RotateCcw className="size-3.5" />
        </IconButton>
        <IconButton label="Close preview" size="sm" onClick={closePreview}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 p-2">
        <iframe
          key={`${preview.url}-${reloadKey}`}
          title={preview.title}
          src={preview.url}
          sandbox="allow-scripts allow-modals allow-forms"
          referrerPolicy="no-referrer"
          className="size-full rounded-lg border border-line bg-white"
        />
      </div>
    </>
  )

  if (floating) {
    return (
      <aside
        className="absolute inset-y-0 right-0 z-30 flex animate-panel-in flex-col border-l border-line bg-surface shadow-pop"
        style={{ width: floatingWidth }}
        aria-label="Preview"
      >
        {content}
      </aside>
    )
  }

  return (
    <>
      <Resizer
        orientation="vertical"
        label="Resize preview"
        value={width}
        min={MIN_PREVIEW}
        max={dockedMax}
        className="border-l border-line"
        onDrag={(delta) => size.drag(delta, -1)}
        onCommit={size.commit}
        onStep={(direction) => size.step(width - direction * 24)}
      />
      <aside className="flex h-full shrink-0 animate-panel-in flex-col bg-surface" style={{ width }} aria-label="Preview">
        {content}
      </aside>
    </>
  )
}
