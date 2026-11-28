import { Check, ChevronDown, FilePen, FilePlus, FileX, LoaderCircle, RotateCcw, SquareArrowOutUpRight } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { useReview, type ReviewTarget } from '@/store/review'
import { Button, IconButton, Tooltip } from '../ui'
import { HunkDiff } from './HunkDiff'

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
  const segments = path
    .slice(0, cut)
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0)
  const shown = segments.slice(-2).join(separator)
  const elided = segments.length > 2
  return { dir: `${elided ? `…${separator}` : ''}${shown}${separator}`, name: path.slice(cut + 1) }
}

const DECISION_LABEL = { kept: 'kept', restored: 'undone', removed: 'creation undone', expired: 'review ended' } as const

/** One recorded file change: its diff by hunk, and the controls that keep or undo it. */
export const FileReview = memo(function FileReview({ target, defaultOpen = false }: { target: ReviewTarget; defaultOpen?: boolean }) {
  const { file, reviewId, session } = target
  const diff = useReview((state) => state.diffs[`${reviewId}::${file.path}`])
  const busy = useReview((state) => state.busy[`${reviewId}::${file.path}`] === true)
  const loadDiff = useReview((state) => state.loadDiff)
  const keep = useReview((state) => state.keep)
  const undo = useReview((state) => state.undo)
  const undoHunk = useReview((state) => state.undoHunk)
  const openInEditor = useReview((state) => state.openInEditor)
  const commentCount = useReview((state) => state.comments.filter((comment) => comment.session === session && comment.path === file.path).length)
  const [open, setOpen] = useState(defaultOpen)
  const undone = file.decision === 'restored' || file.decision === 'removed'
  // Made in an earlier run of the app: it stayed as written, and its controls ended with that run.
  const expired = file.decision === 'expired'
  const closed = undone || expired

  useEffect(() => {
    if (open && !closed) void loadDiff(reviewId, file.path)
  }, [open, closed, reviewId, file.path, loadDiff])

  const Icon = file.decision === 'removed' ? FileX : file.created ? FilePlus : FilePen
  const { dir, name } = splitPath(file.path)
  const stats = diff?.state === 'ready' && diff.after !== null && !diff.tooLarge ? diff : null

  return (
    <div className="@container rounded-card border border-line bg-elevated" data-testid="review-file" data-path={file.path} data-decision={file.decision ?? 'pending'}>
      <div className="flex min-w-0 items-center gap-1.5 py-1.5 pr-1.5 pl-2.5">
        <Tooltip label={expired ? 'This change was made in an earlier run of Roar. It stayed as written; its saved copy is in the agent output folder.' : undefined}>
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            disabled={closed}
            aria-expanded={open && !closed}
            data-review-row
            className="flex min-w-0 flex-1 items-center gap-2 rounded-control text-left disabled:cursor-default"
          >
            <Icon className={cn('size-3.5 shrink-0', undone ? 'text-subtle' : file.created ? 'text-ok' : 'text-icon')} />
            <span className="flex min-w-0 flex-1 items-baseline font-mono text-code" dir="ltr">
              <Tooltip label={file.path}>
                <span className="flex min-w-0 flex-1 items-baseline">
                  {dir ? <span className="hidden min-w-0 truncate text-subtle @[26rem]:inline">{dir}</span> : null}
                  <span className={cn('min-w-0 truncate', undone ? 'text-subtle line-through' : 'text-fg')}>{name}</span>
                </span>
              </Tooltip>
            </span>
            {commentCount > 0 ? <span className="hidden shrink-0 rounded-control bg-active px-1.5 py-px text-micro text-fg @[22rem]:inline">{commentCount} note{commentCount === 1 ? '' : 's'}</span> : null}
            <span
              className={cn(
                'hidden shrink-0 rounded-control px-1.5 py-px text-micro @[19rem]:inline',
                file.decision === 'kept' ? 'bg-ok/10 text-ok' : closed ? 'bg-hover text-subtle' : 'bg-active text-fg'
              )}
            >
              {file.decision ? DECISION_LABEL[file.decision] : file.created ? 'new file' : 'edited'}
            </span>
            {!closed ? <ChevronDown className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150 ease-ui', open && 'rotate-180')} /> : null}
          </button>
        </Tooltip>
        {!undone ? (
          <span className="hidden @[18rem]:flex">
            <IconButton label={`Open ${name} in the editor`} onClick={() => void openInEditor(session, file.path)}>
              <SquareArrowOutUpRight className="size-3.5" />
            </IconButton>
          </span>
        ) : null}
        {file.decision === undefined ? (
          <Button size="sm" variant="ghost" icon={<Check className="size-3" />} onClick={() => keep(target)} data-testid="review-keep" title="Keep this change as written">
            Keep
          </Button>
        ) : null}
        {!closed && !(diff?.state === 'ready' && diff.beforeMissing) ? (
          <Button
            size="sm"
            variant="ghost"
            icon={busy ? <LoaderCircle className="size-3 animate-spin" /> : <RotateCcw className="size-3" />}
            disabled={busy}
            onClick={() => void undo(target)}
            data-testid="review-undo"
            title={file.created ? 'Move this new file out of the workspace' : 'Restore this file to its content before this reply'}
          >
            Undo
          </Button>
        ) : null}
      </div>
      {open && !closed ? (
        <div className="animate-fade-in border-t border-line p-2">
          {diff === undefined || diff.state === 'loading' ? (
            <p className="flex items-center gap-2 px-1 py-2 text-secondary text-subtle">
              <LoaderCircle className="size-3.5 animate-spin" /> Loading the change…
            </p>
          ) : diff.state === 'error' ? (
            <p className="selectable px-1 py-2 text-secondary text-danger">{diff.message}</p>
          ) : diff.tooLarge ? (
            <p className="px-1 py-2 text-secondary text-subtle">This file is too large to show as a diff. Open it in the editor to review it.</p>
          ) : diff.after === null ? (
            <p className="px-1 py-2 text-secondary text-subtle">The file no longer exists, so there is nothing to show.</p>
          ) : diff.beforeMissing ? (
            <p className="px-1 py-2 text-secondary text-subtle">
              The saved copy of this file's previous content cannot be read, so this change cannot be shown or undone; it can only be kept. Open the file to review it.
            </p>
          ) : stats ? (
            <HunkDiff
              before={stats.before}
              after={stats.after!}
              busy={busy}
              onUndoHunk={file.created ? undefined : (hunk) => void undoHunk(target, hunk)}
              onOpenLine={(line) => void openInEditor(session, file.path, line)}
              commentTarget={{ session, path: file.path }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
})
