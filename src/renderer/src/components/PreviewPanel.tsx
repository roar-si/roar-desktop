import { RotateCcw, X } from 'lucide-react'
import { useState } from 'react'
import { useApp } from '@/store/app'
import { IconButton, Resizer, useDragSize } from './ui'

const clampWidth = (value: number): number => Math.min(window.innerWidth - 420, Math.max(320, value))

/**
 * Renders model-written HTML/SVG next to the workbench. The iframe is sandboxed
 * without `allow-same-origin` and served from its own scheme, so the content
 * can run scripts but cannot reach the app, its storage, or the bridge.
 */
export function PreviewPanel() {
  const preview = useApp((state) => state.preview)
  const closePreview = useApp((state) => state.closePreview)
  const [saved, setSaved] = useState(() => Math.round(window.innerWidth * 0.4))
  const size = useDragSize(saved, clampWidth, setSaved)
  const [reloadKey, setReloadKey] = useState(0)

  if (!preview) return null

  return (
    <>
      <Resizer
        orientation="vertical"
        label="Resize preview"
        value={size.value}
        min={320}
        max={window.innerWidth - 420}
        className="border-l border-line"
        onDrag={(delta) => size.drag(delta, -1)}
        onCommit={size.commit}
        onStep={(direction) => size.step(size.value - direction * 24)}
      />
      <aside className="flex h-full shrink-0 animate-fade-in flex-col bg-surface" style={{ width: size.value }} aria-label="Preview">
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
      </aside>
    </>
  )
}
