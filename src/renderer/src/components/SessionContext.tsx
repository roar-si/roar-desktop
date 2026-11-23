import { ChevronRight, Layers, Loader2, Sparkles } from 'lucide-react'
import { useState } from 'react'
import type { ContextFold } from '@shared/schemas'
import { cn } from '@/lib/utils'

/**
 * The two automatic-context affordances: the note explaining that earlier
 * messages are folded (with the summary the model reads), and the one-line
 * session recap that sits above the composer.
 */

export function FoldBanners({ folds }: { folds: ContextFold[] }) {
  if (folds.length === 0) return null
  return (
    <div className="flex flex-col gap-2" data-testid="context-folds">
      {folds.map((fold) => (
        <FoldBanner key={fold.id} fold={fold} />
      ))}
    </div>
  )
}

function FoldBanner({ fold }: { fold: ContextFold }) {
  const [open, setOpen] = useState(false)
  const count = fold.messageIds.length
  return (
    <div className="rounded-card border border-line bg-elevated/60 px-3.5 py-2.5 text-secondary">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 text-left"
        data-testid="context-fold"
      >
        <Layers className="size-3.5 shrink-0 text-icon" />
        <span className="min-w-0 flex-1 leading-relaxed text-muted">
          {count} earlier message{count === 1 ? ' is' : 's are'} summarized for the model.{' '}
          <span className="text-subtle">Every original stays in this chat and can be read or searched.</span>
        </span>
        <ChevronRight className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {open ? (
        <div className="mt-2.5 max-h-72 animate-fade-in overflow-y-auto rounded-control border border-line bg-bg px-3 py-2.5">
          <p className="mb-1.5 section-label">Summary the model reads</p>
          <p className="selectable text-ui leading-relaxed whitespace-pre-wrap text-muted">{fold.summary}</p>
        </div>
      ) : null}
    </div>
  )
}

export function CompactingNote() {
  return (
    <div className="flex animate-fade-in items-center gap-2 px-1 pb-2 text-secondary text-muted" data-testid="compacting-indicator">
      <Loader2 className="size-3.5 shrink-0 animate-spin text-icon" />
      <span className="truncate">Compacting earlier messages into a summary…</span>
    </div>
  )
}

export function SessionRecap({ text }: { text: string }) {
  return (
    <div className="flex animate-fade-in items-center gap-2 px-1 pb-2 text-secondary text-muted" data-testid="session-recap" title={text}>
      <Sparkles className="size-3.5 shrink-0 text-icon" />
      <span className="truncate">{text}</span>
    </div>
  )
}
