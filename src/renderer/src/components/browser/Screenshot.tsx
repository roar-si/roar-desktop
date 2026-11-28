import { ImageOff } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ToolImage } from '@shared/schemas'
import { api, cn } from '@/lib/utils'
import { Modal, Tooltip } from '../ui'

/** Data URLs of screenshots already loaded, so lists and cards do not read them again. */
const cache = new Map<string, Promise<string>>()

function load(path: string): Promise<string> {
  let pending = cache.get(path)
  if (!pending) {
    pending = api.browser.readCapture(path)
    pending.catch(() => cache.delete(path))
    cache.set(path, pending)
    if (cache.size > 60) cache.delete(cache.keys().next().value!)
  }
  return pending
}

/** A screenshot the agent or the user took, as a thumbnail that opens full size. */
export function Screenshot({ image, caption, className }: { image: Pick<ToolImage, 'path' | 'width' | 'height'>; caption?: string; className?: string }) {
  const [src, setSrc] = useState<string | null>(null)
  const [missing, setMissing] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    void load(image.path)
      .then((url) => !cancelled && setSrc(url))
      .catch(() => !cancelled && setMissing(true))
    return () => {
      cancelled = true
    }
  }, [image.path])

  if (missing) {
    return (
      <span className={cn('flex h-20 w-32 items-center justify-center gap-1 rounded-card border border-line text-meta text-subtle', className)}>
        <ImageOff className="size-3.5" /> Gone
      </span>
    )
  }
  return (
    <>
      <Tooltip label={caption ?? 'Open the screenshot'}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={cn('block overflow-hidden rounded-card border border-line bg-hover transition-colors duration-150 ease-ui hover:border-line-strong', className)}
          data-testid="screenshot-thumb"
        >
          {src ? <img src={src} alt={caption ?? 'Screenshot'} className="h-20 w-auto max-w-56 object-cover object-top" /> : <span className="block h-20 w-32 animate-pulse" />}
        </button>
      </Tooltip>
      {open && src ? (
        <Modal onClose={() => setOpen(false)} className="flex max-h-[92vh] w-[min(1400px,96vw)] flex-col">
          <div className="flex items-center gap-2 border-b border-line px-4 py-2.5 text-secondary">
            <span className="min-w-0 flex-1 truncate text-muted">{caption}</span>
            {image.width && image.height ? <span className="text-subtle tabular-nums">{image.width}×{image.height}</span> : null}
            <button type="button" className="rounded-control px-2 py-0.5 text-muted transition-colors duration-150 ease-ui hover:bg-hover" onClick={() => void api.app.openEvidence(image.path).catch(() => undefined)}>
              Open file
            </button>
            <button type="button" className="rounded-control px-2 py-0.5 text-muted transition-colors duration-150 ease-ui hover:bg-hover" onClick={() => setOpen(false)}>
              Close
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-code-surface p-3">
            <img src={src} alt={caption ?? 'Screenshot'} className="mx-auto max-w-full" />
          </div>
        </Modal>
      ) : null}
    </>
  )
}
