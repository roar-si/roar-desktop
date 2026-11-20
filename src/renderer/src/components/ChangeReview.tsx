import { ChevronDown, FilePen, FilePlus, FileX, LoaderCircle, RotateCcw } from 'lucide-react'
import { memo, useState } from 'react'
import type { ReplyReview } from '@shared/schemas'
import { api, cn, errorMessage, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { DiffView } from './workspace/DiffView'
import { Button } from './ui'

type DiffState = { state: 'loading' } | { state: 'ready'; before: string | null; after: string | null; tooLarge: boolean } | { state: 'error'; message: string }

/**
 * A path split into its file name and the folder holding it, with the folder
 * cut to its last two segments. The name is always shown whole and the closest
 * folders stay visible, so two files with the same name in different folders
 * remain distinguishable in a narrow row; the full path is the row's tooltip.
 */
function splitPath(path: string): { dir: string | null; name: string } {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (cut === -1) return { dir: null, name: path }
  const separator = path[cut]!
  const segments = path.slice(0, cut).split(/[\\/]+/).filter((segment) => segment.length > 0)
  const shown = segments.slice(-2).join(separator)
  const elided = segments.length > 2
  return { dir: `${elided ? `…${separator}` : ''}${shown}${separator}`, name: path.slice(cut + 1) }
}

/** One recorded file change: its diff, and the controls that keep or undo it. */
function FileChange({ reviewId, path, created }: { reviewId: string; path: string; created: boolean }) {
  const toast = useApp((state) => state.toast)
  const [open, setOpen] = useState(false)
  const [diff, setDiff] = useState<DiffState | null>(null)
  const [undone, setUndone] = useState<null | 'restored' | 'removed'>(null)
  const [busy, setBusy] = useState(false)

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (!next || diff || undone) return
    setDiff({ state: 'loading' })
    void api.chat
      .changeDiff(reviewId, path)
      .then((result) => setDiff({ state: 'ready', before: result.before, after: result.after, tooLarge: result.tooLarge }))
      .catch((error: unknown) => {
        logError('chat.changeDiff', error)
        setDiff({ state: 'error', message: errorMessage(error) })
      })
  }

  const undo = async (): Promise<void> => {
    setBusy(true)
    try {
      const action = await api.chat.undoChange(reviewId, path)
      setUndone(action)
      setOpen(false)
      toast('success', action === 'removed' ? `Undid the creation of ${path}. It was moved to the agent's output folder.` : `Restored ${path} to its content before this reply.`)
    } catch (error) {
      logError('chat.undoChange', error)
      toast('error', `Could not undo ${path}: ${errorMessage(error)}`)
    } finally {
      setBusy(false)
    }
  }

  const Icon = undone === 'removed' ? FileX : created ? FilePlus : FilePen
  const { dir, name } = splitPath(path)
  return (
    <div className="rounded-xl border border-line bg-elevated" data-testid="review-file" data-path={path}>
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={toggle}
          disabled={undone !== null}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
        >
          <Icon className={cn('size-3.5 shrink-0', undone ? 'text-subtle' : created ? 'text-ok' : 'text-muted')} />
          <span className="flex min-w-0 flex-1 items-baseline font-mono text-[12px]" title={path} dir="ltr">
            {dir ? <span className="min-w-0 truncate text-subtle">{dir}</span> : null}
            <span className={cn('shrink-0', undone ? 'text-subtle line-through' : 'text-fg')}>{name}</span>
          </span>
          <span className="shrink-0 rounded bg-hover px-1.5 py-px text-[10.5px] text-subtle">
            {undone === 'removed' ? 'creation undone' : undone === 'restored' ? 'restored' : created ? 'new file' : 'edited'}
          </span>
          {undone === null ? (
            <ChevronDown className={cn('size-3.5 shrink-0 text-subtle transition-transform', open && 'rotate-180')} />
          ) : null}
        </button>
        {undone === null ? (
          <Button
            size="sm"
            variant="ghost"
            icon={busy ? <LoaderCircle className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
            disabled={busy}
            onClick={() => void undo()}
            title={created ? 'Move this new file out of the workspace' : 'Restore this file to its content before this reply'}
          >
            Undo
          </Button>
        ) : null}
      </div>
      {open && undone === null ? (
        <div className="animate-fade-in border-t border-line p-2.5">
          {diff === null || diff.state === 'loading' ? (
            <p className="flex items-center gap-2 px-1 py-2 text-[12px] text-subtle">
              <LoaderCircle className="size-3.5 animate-spin" /> Loading the change…
            </p>
          ) : diff.state === 'error' ? (
            <p className="selectable px-1 py-2 text-[12px] text-danger">{diff.message}</p>
          ) : diff.tooLarge ? (
            <p className="px-1 py-2 text-[12px] text-subtle">This file is too large to show as a diff. Open it in the workspace to review it.</p>
          ) : diff.after === null ? (
            <p className="px-1 py-2 text-[12px] text-subtle">The file no longer exists, so there is nothing to show.</p>
          ) : (
            <DiffView before={diff.before ?? ''} after={diff.after} />
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The file changes of this reply, each with its diff and an undo. "Keep" is
 * simply leaving the change in place; this panel is where the reply's work
 * becomes inspectable without leaving the chat.
 */
export const ChangeReview = memo(function ChangeReview({ review }: { review: ReplyReview }) {
  if (review.files.length === 0) return null
  return (
    <div className="mt-3 rounded-xl border border-line bg-elevated text-[13px]" data-testid="change-review">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <FilePen className="size-3.5 shrink-0 text-muted" />
        <span className="font-medium text-fg">Files this reply changed</span>
        <span className="ml-auto font-mono text-[11px] text-subtle tabular-nums">{review.files.length}</span>
      </div>
      <div className="flex flex-col gap-1.5 px-3 py-2.5">
        <p className="text-[11.5px] text-subtle">Review each change; undo returns the file to how it was before this reply.</p>
        {review.files.map((file) => (
          <FileChange key={file.path} reviewId={review.id} path={file.path} created={file.created} />
        ))}
      </div>
    </div>
  )
})
