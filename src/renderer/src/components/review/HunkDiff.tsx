import { MessageSquarePlus, RotateCcw, SquareArrowOutUpRight, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { DiffLine } from '@/lib/diff'
import { buildHunks } from '@/lib/hunks'
import { cn } from '@/lib/utils'
import { useReview, type ReviewComment } from '@/store/review'
import { Button } from '../ui'

interface HunkDiffProps {
  before: string
  after: string
  /** Undoing single hunks is offered when the change can be partly taken back. */
  onUndoHunk?: (hunk: number) => void
  onOpenLine?: (line: number) => void
  busy?: boolean
  /** Where line comments go; without it, lines cannot be commented. */
  commentTarget?: { session: string; path: string }
}

function lineNumber(line: DiffLine): { line: number; side: 'new' | 'old' } {
  return line.type === 'del' ? { line: line.oldLine ?? 0, side: 'old' } : { line: line.newLine ?? 0, side: 'new' }
}

function CommentBox({ onSave, onCancel }: { onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState('')
  return (
    <div className="border-y border-line bg-elevated px-3 py-2 font-sans" onClick={(event) => event.stopPropagation()}>
      <textarea
        autoFocus
        dir="auto"
        value={text}
        rows={2}
        aria-label="Comment for the agent"
        placeholder="What should the agent change here?"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onCancel()
          } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && text.trim()) {
            event.preventDefault()
            onSave(text)
          }
        }}
        className="selectable block w-full resize-y rounded-control border border-line bg-control px-2 py-1.5 text-ui leading-relaxed transition-colors duration-150 ease-ui focus:border-fg/25 focus-visible:outline-none"
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <span className="mr-auto text-meta text-subtle">Ctrl Enter to add</span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!text.trim()} onClick={() => onSave(text)}>
          Add comment
        </Button>
      </div>
    </div>
  )
}

function CommentNote({ comment }: { comment: ReviewComment }) {
  const remove = useReview((state) => state.removeComment)
  return (
    <div className="flex items-start gap-2 border-y border-line bg-hover px-3 py-1.5 font-sans text-secondary" data-testid="review-comment">
      <MessageSquarePlus className="mt-0.5 size-3.5 shrink-0 text-icon" />
      <p className="selectable min-w-0 flex-1 leading-relaxed break-words whitespace-pre-wrap text-fg" dir="auto">
        {comment.text}
      </p>
      <button type="button" aria-label="Delete comment" onClick={() => remove(comment.id)} className="relative shrink-0 rounded-control p-0.5 text-subtle transition-colors duration-150 ease-ui after:absolute after:-inset-1 after:content-[''] hover:text-fg">
        <X className="size-3" />
      </button>
    </div>
  )
}

/**
 * A diff shown as hunks: each run of changes with a little context, its own
 * undo, and comment buttons on every line. Unchanged stretches between hunks
 * are elided and counted.
 */
export function HunkDiff({ before, after, onUndoHunk, onOpenLine, busy, commentTarget }: HunkDiffProps) {
  const diff = useMemo(() => buildHunks(before, after), [before, after])
  const comments = useReview((state) => state.comments)
  const addComment = useReview((state) => state.addComment)
  const [composing, setComposing] = useState<string | null>(null)
  const relevant = commentTarget ? comments.filter((comment) => comment.session === commentTarget.session && comment.path === commentTarget.path) : []

  if (diff.hunks.length === 0) {
    return <p className="px-3 py-2.5 text-secondary text-subtle">No differences: the file matches its content before this reply.</p>
  }

  const renderLine = (line: DiffLine, key: string) => {
    const { line: number, side } = lineNumber(line)
    const id = `${side}:${number}`
    const notes = relevant.filter((comment) => comment.side === side && comment.line === number)
    return (
      <div key={key}>
        <div className={cn('group/line flex whitespace-pre', line.type === 'add' && 'bg-ok/10', line.type === 'del' && 'bg-danger/10')}>
          <span className="w-9 shrink-0 px-1 text-right text-subtle tabular-nums select-none">{line.oldLine ?? ''}</span>
          <span className="w-9 shrink-0 px-1 text-right text-subtle tabular-nums select-none">{line.newLine ?? ''}</span>
          <span className="relative w-6 shrink-0 text-center select-none">
            {commentTarget ? (
              <button
                type="button"
                aria-label={`Comment on ${side === 'old' ? 'removed ' : ''}line ${number}`}
                onClick={() => setComposing(id)}
                className="absolute inset-0 flex items-center justify-center text-muted opacity-0 transition-colors duration-150 ease-ui group-hover/line:opacity-100 focus-visible:opacity-100 hover:text-fg"
              >
                <MessageSquarePlus className="size-3" />
              </button>
            ) : null}
            <span className={cn('group-hover/line:invisible', line.type === 'add' && 'text-ok', line.type === 'del' && 'text-danger')}>
              {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ''}
            </span>
          </span>
          <span className="selectable flex-1 pr-3">{line.text || ' '}</span>
        </div>
        {notes.map((comment) => (
          <CommentNote key={comment.id} comment={comment} />
        ))}
        {composing === id && commentTarget ? (
          <CommentBox
            onCancel={() => setComposing(null)}
            onSave={(text) => {
              addComment({ session: commentTarget.session, path: commentTarget.path, line: number, side, excerpt: line.text, text })
              setComposing(null)
            }}
          />
        ) : null}
      </div>
    )
  }

  const position = new Map(diff.lines.map((line, at) => [line, at]))
  let previousEnd = 0
  return (
    <div className="overflow-hidden rounded-card border border-line bg-code-surface" dir="ltr" data-testid="hunk-diff">
      <div className="flex items-center gap-3 border-b border-line px-3 py-1.5 font-sans text-meta">
        <span className="font-mono text-ok">+{diff.added}</span>
        <span className="font-mono text-danger">−{diff.removed}</span>
        <span className="text-subtle">
          {diff.hunks.length} change{diff.hunks.length === 1 ? '' : 's'}
        </span>
      </div>
      <div className="max-h-[60vh] overflow-auto font-mono text-code leading-relaxed">
        {diff.hunks.map((hunk) => {
          // Context already shown after the previous hunk is not repeated before this one.
          const leading = hunk.before.filter((line) => position.get(line)! >= previousEnd)
          const firstShown = leading[0] ?? hunk.changes[0]!
          const gap = Math.max(0, position.get(firstShown)! - previousEnd)
          const lastShown = hunk.after[hunk.after.length - 1] ?? hunk.changes[hunk.changes.length - 1]!
          previousEnd = position.get(lastShown)! + 1
          return (
            <div key={hunk.index} data-testid="hunk">
              <div className="flex items-center gap-2 border-y border-line bg-hover px-3 py-1 font-sans text-meta whitespace-nowrap text-subtle first:border-t-0">
                <span className="min-w-0 truncate tabular-nums">
                  {gap > 0 ? `${gap} unchanged line${gap === 1 ? '' : 's'} · ` : ''}line {hunk.newStart}
                </span>
                <span className="font-mono text-ok">+{hunk.added}</span>
                <span className="font-mono text-danger">−{hunk.removed}</span>
                <span className="flex-1" />
                {onOpenLine ? (
                  <button type="button" onClick={() => onOpenLine(hunk.newStart)} className="flex items-center gap-1 rounded-control px-1.5 py-0.5 transition-colors duration-150 ease-ui hover:bg-active hover:text-fg">
                    <SquareArrowOutUpRight className="size-3" /> Open
                  </button>
                ) : null}
                {onUndoHunk ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onUndoHunk(hunk.index)}
                    aria-label={`Undo change at line ${hunk.newStart}`}
                    className="flex items-center gap-1 rounded-control px-1.5 py-0.5 transition-colors duration-150 ease-ui hover:bg-active hover:text-fg disabled:opacity-40"
                  >
                    <RotateCcw className="size-3" /> Undo
                  </button>
                ) : null}
              </div>
              {leading.map((line, at) => renderLine(line, `b${at}`))}
              {hunk.changes.map((line, at) => renderLine(line, `c${at}`))}
              {hunk.after.map((line, at) => renderLine(line, `a${at}`))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
