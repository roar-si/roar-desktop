import { RotateCcw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { IconButton } from './ui'

const MIN_WIDTH = 320

/**
 * Renders model-written HTML/SVG next to the chat. The iframe is sandboxed
 * without `allow-same-origin` and served from its own scheme, so the content
 * can run scripts but cannot reach the app, its storage, or the bridge.
 */
export function PreviewPanel() {
  const preview = useApp((state) => state.preview)
  const closePreview = useApp((state) => state.closePreview)
  const [width, setWidth] = useState(() => Math.round(window.innerWidth * 0.42))
  const [reloadKey, setReloadKey] = useState(0)
  const [resizing, setResizing] = useState(false)
  const startRef = useRef<{ x: number; width: number } | null>(null)
  const platform = useApp((state) => state.info?.platform)

  useEffect(() => {
    if (!resizing) return
    const onMove = (event: PointerEvent): void => {
      const start = startRef.current
      if (!start) return
      const max = window.innerWidth - 420
      setWidth(Math.max(MIN_WIDTH, Math.min(max, start.width + (start.x - event.clientX))))
    }
    const onUp = (): void => setResizing(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [resizing])

  if (!preview) return null

  return (
    <aside className="relative flex h-full shrink-0 animate-fade-in flex-col border-l border-line bg-surface" style={{ width }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize preview"
        onPointerDown={(event) => {
          startRef.current = { x: event.clientX, width }
          setResizing(true)
        }}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-accent/30"
      />
      <div className={cn('drag flex h-12 shrink-0 items-center gap-1 pl-4', platform === 'darwin' ? 'pr-3' : 'pr-[148px]')}>
        <span className="flex-1 truncate text-[13px] font-medium">{preview.title}</span>
        <IconButton label="Reload preview" onClick={() => setReloadKey((key) => key + 1)}>
          <RotateCcw className="size-4" />
        </IconButton>
        <IconButton label="Close preview" onClick={closePreview}>
          <X className="size-4" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 p-3 pt-0">
        <iframe
          key={`${preview.url}-${reloadKey}`}
          title={preview.title}
          src={preview.url}
          sandbox="allow-scripts allow-modals allow-forms"
          referrerPolicy="no-referrer"
          className="size-full rounded-xl border border-line bg-white"
          style={{ pointerEvents: resizing ? 'none' : 'auto' }}
        />
      </div>
    </aside>
  )
}
