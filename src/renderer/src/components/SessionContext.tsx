import { ChevronRight, History, Layers, Loader2, Sparkles } from 'lucide-react'
import { useState } from 'react'
import type { ConversationRecovery, ContextFold, RecoveryReason } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { Tooltip } from './ui'

/**
 * The automatic-context affordances: the note explaining that earlier messages
 * are folded (with the summary the model reads), the one-line session recap
 * that sits above the composer, and the notice on a session that was restored
 * from an automatic backup.
 */

/** What is said about each kind of damage a session file was found with. */
const REASON_TEXT: Record<RecoveryReason, string> = {
  missing: 'The session file was gone from the data folder.',
  unreadable: 'The session file could not be read.',
  'zero-filled': 'The session file had lost its contents (every byte was empty), as an unclean shutdown of the computer can leave a file.',
  truncated: 'The session file was cut off partway through.',
  malformed: 'The session file no longer held a readable session.'
}

/**
 * Shown above the transcript of a session that was recovered from an automatic
 * backup. It says plainly that this is not the original and what may be missing,
 * names where the damaged original was kept, and stays until acknowledged.
 */
export function RecoveryBanner({ recovery, onAcknowledge }: { recovery: ConversationRecovery; onAcknowledge: () => void }) {
  const [open, setOpen] = useState(false)
  const when = new Date(recovery.backupAt).toLocaleString()
  return (
    <div className="rounded-card border border-line bg-elevated/60 px-3.5 py-2.5 text-secondary" data-testid="recovery-banner">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 text-left"
      >
        <History className="size-3.5 shrink-0 text-icon" />
        <span className="min-w-0 flex-1 leading-relaxed text-muted">
          Restored from a backup made {when}. This is not the original session: messages and agent work made after it may be missing.{' '}
          <span className="text-subtle">The damaged original file was kept — nothing was deleted.</span>
        </span>
        <ChevronRight className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {open ? (
        <div className="mt-2.5 animate-fade-in rounded-control border border-line bg-bg px-3 py-2.5">
          <p className="selectable text-ui leading-relaxed text-muted">{REASON_TEXT[recovery.reason]}</p>
          {recovery.damagedFile ? (
            <p className="mt-1.5 text-sm leading-relaxed text-subtle">
              The original file was kept at <span className="selectable font-mono break-all">{recovery.damagedFile}</span> — nothing was deleted.
            </p>
          ) : null}
          <div className="mt-2.5 flex justify-end">
            <button
              type="button"
              onClick={onAcknowledge}
              className="rounded-control border border-line px-2.5 py-1 text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
            >
              Got it
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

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
    <Tooltip label={text}>
      <div className="flex animate-fade-in items-center gap-2 px-1 pb-2 text-secondary text-muted" data-testid="session-recap">
        <Sparkles className="size-3.5 shrink-0 text-icon" />
        <span className="truncate">{text}</span>
      </div>
    </Tooltip>
  )
}
