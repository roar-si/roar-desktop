import { FileText, Image, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Attachment } from '@shared/schemas'
import { api, cn, formatBytes } from '@/lib/utils'
import { Tooltip } from './ui'

const MAX_CACHED = 48
const urlCache = new Map<string, Promise<string>>()

function loadUrl(id: string): Promise<string> {
  let pending = urlCache.get(id)
  if (!pending) {
    pending = api.attachments.read(id)
    urlCache.set(id, pending)
    pending.catch(() => urlCache.delete(id))
    while (urlCache.size > MAX_CACHED) {
      const oldest = urlCache.keys().next().value
      if (oldest === undefined) break
      urlCache.delete(oldest)
    }
  }
  return pending
}

export function useAttachmentUrl(attachment: Attachment): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (attachment.kind !== 'image') return
    let alive = true
    loadUrl(attachment.id)
      .then((value) => alive && setUrl(value))
      .catch(() => alive && setUrl(null))
    return () => {
      alive = false
    }
  }, [attachment.id, attachment.kind])
  return url
}

function ImageThumb({ attachment, large }: { attachment: Attachment; large?: boolean }) {
  const url = useAttachmentUrl(attachment)
  return (
    <Tooltip label={attachment.name}>
      <div
        className={cn(
          'overflow-hidden rounded-card border border-line bg-hover',
          large ? 'max-h-64 max-w-72' : 'size-14'
        )}
      >
        {url ? (
          <img src={url} alt={attachment.name} className={cn(large ? 'max-h-64 w-auto object-contain' : 'size-full object-cover')} />
        ) : (
          <div className={cn('flex items-center justify-center text-subtle', large ? 'h-32 w-48' : 'size-full')}>
            <Image className="size-5" />
          </div>
        )}
      </div>
    </Tooltip>
  )
}

function FileChip({ attachment }: { attachment: Attachment }) {
  return (
    <Tooltip label={attachment.name}>
      <div className="flex h-14 max-w-56 items-center gap-2.5 rounded-card border border-line bg-hover pr-3 pl-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-control text-icon">
          <FileText className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-ui font-normal">{attachment.name}</span>
          <span className="block text-meta text-subtle">
            {attachment.kind === 'pdf' ? 'PDF' : 'Text'} · {formatBytes(attachment.size)}
          </span>
        </span>
      </div>
    </Tooltip>
  )
}

/** Attachments shown inside a sent message. */
export function MessageAttachments({ attachments }: { attachments: Attachment[] }) {
  const single = attachments.length === 1
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {attachments.map((attachment) =>
        attachment.kind === 'image' ? (
          <ImageThumb key={attachment.id} attachment={attachment} large={single} />
        ) : (
          <FileChip key={attachment.id} attachment={attachment} />
        )
      )}
    </div>
  )
}

/** Attachments waiting in the composer, each removable. */
export function PendingAttachments({ attachments, onRemove }: { attachments: Attachment[]; onRemove: (id: string) => void }) {
  return (
    <div className="flex flex-wrap gap-2 px-3 pt-3">
      {attachments.map((attachment) => (
        <div key={attachment.id} className="group/att relative animate-pop-in">
          {attachment.kind === 'image' ? <ImageThumb attachment={attachment} /> : <FileChip attachment={attachment} />}
          <button
            type="button"
            aria-label={`Remove ${attachment.name}`}
            onClick={() => onRemove(attachment.id)}
            className="hover-reveal absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border border-line bg-elevated text-muted opacity-0 shadow-float transition-opacity group-hover/att:opacity-100 hover:text-fg focus-visible:opacity-100 after:absolute after:-inset-0.5 after:content-['']"
          >
            <X className="size-3" />
          </button>
        </div>
      ))}
    </div>
  )
}
