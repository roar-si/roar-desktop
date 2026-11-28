import { CircleAlert, FileDiff, LoaderCircle, ShieldAlert } from 'lucide-react'
import type { Conversation, ConversationMeta } from '@shared/schemas'
import { isPending, lastReply, threadReviews } from '@shared/review'
import { cn } from '@/lib/utils'
import { useChat } from '@/store/chat'
import { Tooltip } from './ui'

export type SessionState =
  | { kind: 'approval' }
  | { kind: 'running' }
  | { kind: 'review'; count: number }
  | { kind: 'failed' }
  | { kind: 'idle' }

type ChatState = ReturnType<typeof useChat.getState>

/**
 * Changes waiting for review on a session's shown branch. Conversations are
 * replaced, never mutated, when they change, so the count is kept per object:
 * status marks re-render on every streamed frame without walking threads again.
 */
const pendingCache = new WeakMap<Conversation, number>()
export function pendingOf(conversation: Conversation): number {
  let count = pendingCache.get(conversation)
  if (count === undefined) {
    count = threadReviews(conversation).reduce((sum, turn) => sum + turn.files.filter(isPending).length, 0)
    pendingCache.set(conversation, count)
  }
  return count
}

/**
 * Ordered by how much it needs the reader: an approval blocks the agent, review
 * waits on them. `meta` saves a search of the list when the caller has it.
 */
export function sessionStateOf(state: ChatState, session: string, meta?: ConversationMeta): SessionState {
  const requestId = state.streaming[session]
  if (requestId && state.approvals.some((item) => item.requestId === requestId)) return APPROVAL
  if (requestId) return RUNNING
  const conversation = state.conversations[session]
  // Sessions not loaded this run report through their saved summary.
  const summary = conversation ? undefined : (meta ?? state.metas.find((item) => item.id === session))
  const count = conversation ? pendingOf(conversation) : (summary?.pendingReview ?? 0)
  if (count > 0) return reviewState(count)
  const failed = conversation ? lastReply(conversation)?.status === 'error' : summary?.failed === true
  return failed ? FAILED : IDLE
}

/** Whether a session waits on the reader rather than on the agent. */
export function needsReader(state: SessionState): boolean {
  return state.kind === 'approval' || state.kind === 'review' || state.kind === 'failed'
}

export function useSessionState(session: string | null, meta?: ConversationMeta): SessionState {
  // States are shared constants (review states interned by count), so identity comparison suffices.
  return useChat((state) => (session === null ? IDLE : sessionStateOf(state, session, meta)))
}

const IDLE: SessionState = { kind: 'idle' }
const APPROVAL: SessionState = { kind: 'approval' }
const RUNNING: SessionState = { kind: 'running' }
const FAILED: SessionState = { kind: 'failed' }
const reviews = new Map<number, SessionState>()
function reviewState(count: number): SessionState {
  let state = reviews.get(count)
  if (!state) {
    state = { kind: 'review', count }
    reviews.set(count, state)
  }
  return state
}

export function describeState(state: SessionState): string | null {
  switch (state.kind) {
    case 'approval':
      return 'Waiting for your approval'
    case 'running':
      return 'Working'
    case 'review':
      return `${state.count} change${state.count === 1 ? '' : 's'} to review`
    case 'failed':
      return 'The last reply failed'
    default:
      return null
  }
}

/** A compact marker of a session's state; nothing is shown for an idle session. */
export function SessionStatusMark({ state, className }: { state: SessionState; className?: string }) {
  const label = describeState(state)
  if (!label) return null
  return (
    <Tooltip label={label}>
      <span role="status" className={cn('flex shrink-0 items-center gap-1 text-meta tabular-nums', className)} aria-label={label} data-status={state.kind}>
        <span key={state.kind} className="flex animate-status-in items-center gap-1">
          {state.kind === 'approval' ? <ShieldAlert className="size-3.5 text-danger" /> : null}
          {state.kind === 'running' ? <LoaderCircle className="size-3.5 animate-spin text-subtle" /> : null}
          {state.kind === 'failed' ? <CircleAlert className="size-3.5 text-danger" /> : null}
          {state.kind === 'review' ? (
            <>
              <FileDiff className="size-3.5 text-subtle" />
              <span className="text-subtle">{state.count}</span>
            </>
          ) : null}
        </span>
      </span>
    </Tooltip>
  )
}
