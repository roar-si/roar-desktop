import type { Conversation, Message, ReviewFile } from './schemas'
import { pathTo } from './tree'

/** One agent reply's file changes on the thread being read. */
export interface TurnReview {
  /** The assistant message that made the changes. */
  messageId: string
  /** The id the review controls act on (the reply's request id). */
  reviewId: string
  /** 1-based position of the reply among the thread's replies. */
  turn: number
  files: ReviewFile[]
}

/** A change still waiting for the reader to keep or undo it. */
export function isPending(file: ReviewFile): boolean {
  return file.decision === undefined
}

/** The replies on the shown branch that changed files, oldest first. */
export function threadReviews(conversation: Conversation, leafId: string | null = conversation.leafId): TurnReview[] {
  const turns: TurnReview[] = []
  let turn = 0
  for (const message of pathTo(conversation, leafId)) {
    if (message.role !== 'assistant') continue
    turn++
    const review = message.verification?.review
    if (!review || review.files.length === 0 || message.status === 'streaming') continue
    turns.push({ messageId: message.id, reviewId: review.id, turn, files: review.files })
  }
  return turns
}

/** How many changed files on the shown branch still wait for a decision. */
export function pendingReviewCount(conversation: Conversation): number {
  let count = 0
  for (const turn of threadReviews(conversation)) count += turn.files.filter(isPending).length
  return count
}

/** The last reply on the shown branch, if any. */
export function lastReply(conversation: Conversation): Message | undefined {
  const leaf = conversation.leafId === null ? undefined : conversation.messages[conversation.leafId]
  return leaf?.role === 'assistant' ? leaf : undefined
}

/** Records the reader's decision on one file of one reply's review. */
export function withDecision(message: Message, path: string, decision: ReviewFile['decision']): Message {
  const review = message.verification?.review
  if (!message.verification || !review) return message
  return {
    ...message,
    verification: {
      ...message.verification,
      review: { ...review, files: review.files.map((file) => (file.path === path ? { ...file, decision } : file)) }
    }
  }
}
