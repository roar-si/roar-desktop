import { Check, FilePen, PanelRight, RotateCcw } from 'lucide-react'
import { memo } from 'react'
import type { ReplyReview } from '@shared/schemas'
import { isPending } from '@shared/review'
import { useReview } from '@/store/review'
import { workbench } from '@/store/workbench'
import { FileReview } from './review/FileReview'
import { Button } from './ui'

/**
 * The file changes of one reply, each with its diff, Keep and Undo. Decisions
 * are saved with the session, so the same state shows here, in the Review pane
 * and after a restart.
 */
export const ChangeReview = memo(function ChangeReview({ session, messageId, review }: { session: string; messageId: string; review: ReplyReview }) {
  const keepAll = useReview((state) => state.keepAll)
  const undoAll = useReview((state) => state.undoAll)
  if (review.files.length === 0) return null
  const pending = review.files.filter(isPending).length
  const turn = { messageId, reviewId: review.id, turn: 0, files: review.files }

  return (
    <div className="mt-3 rounded-xl border border-line bg-surface text-[13px]" data-testid="change-review">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2">
        <FilePen className="size-3.5 shrink-0 text-muted" />
        <span className="font-medium text-fg">
          {review.files.length} file{review.files.length === 1 ? '' : 's'} changed
        </span>
        <span className="text-[12px] text-subtle">{pending > 0 ? `${pending} to review` : 'all reviewed'}</span>
        <span className="flex-1" />
        {pending > 0 ? (
          <>
            <Button size="sm" variant="ghost" icon={<Check className="size-3" />} onClick={() => keepAll(session, turn)}>
              Keep all
            </Button>
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3" />} onClick={() => void undoAll(session, turn)}>
              Undo all
            </Button>
          </>
        ) : null}
        <Button size="sm" variant="ghost" icon={<PanelRight className="size-3" />} onClick={() => workbench.toggleReview(true)} title="Open the session's Review pane (Ctrl+Shift+R)">
          Review
        </Button>
      </div>
      <div className="flex flex-col gap-1.5 p-2">
        {review.files.map((file) => (
          <FileReview key={file.path} target={{ session, messageId, reviewId: review.id, file }} />
        ))}
      </div>
    </div>
  )
})
