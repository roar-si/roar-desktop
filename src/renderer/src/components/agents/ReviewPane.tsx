import { Activity, Check, CircleCheck, CircleX, FileDiff, LoaderCircle, MessageSquareText, RotateCcw, Send, ShieldAlert, Wrench, X } from 'lucide-react'
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { isPending, threadReviews } from '@shared/review'
import type { ToolCall } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { useChat } from '@/store/chat'
import { useReview } from '@/store/review'
import { useWorkbenchUi, workbench } from '@/store/workbench'
import { AgentPlan } from '../AgentPlan'
import { pendingOf } from '../SessionStatus'
import { FileReview } from '../review/FileReview'
import { TurnBrowser } from '../browser/TurnBrowser'
import { ICONS, LABELS, formatDuration, summary } from '../ToolCalls'
import { Button, IconButton } from '../ui'

type Tab = 'changes' | 'activity'

/** Alt+Up and Alt+Down walk the changed files; the row keeps keyboard focus. */
function walkRows(event: KeyboardEvent<HTMLDivElement>): void {
  if (!event.altKey || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-review-row]:not(:disabled)')]
  if (rows.length === 0) return
  event.preventDefault()
  const current = rows.findIndex((row) => row.contains(document.activeElement))
  const next = event.key === 'ArrowDown' ? Math.min(rows.length - 1, current + 1) : Math.max(0, current === -1 ? 0 : current - 1)
  rows[next]?.focus()
  rows[next]?.scrollIntoView({ block: 'nearest' })
}

function Empty({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <span className="flex size-10 items-center justify-center rounded-xl bg-hover text-subtle">{icon}</span>
      <p className="text-[13px] font-medium">{title}</p>
      <p className="max-w-64 text-[12px] leading-relaxed text-muted">{body}</p>
    </div>
  )
}

function Changes({ session }: { session: string }) {
  const conversation = useChat((state) => state.conversations[session])
  const keepAll = useReview((state) => state.keepAll)
  const undoAll = useReview((state) => state.undoAll)
  const comments = useReview((state) => state.comments)
  const sendComments = useReview((state) => state.sendComments)
  const removeComment = useReview((state) => state.removeComment)
  const busy = useChat((state) => state.streaming[session] !== undefined)
  const turns = useMemo(() => (conversation ? threadReviews(conversation) : []), [conversation])
  const mine = comments.filter((comment) => comment.session === session)

  if (turns.length === 0) {
    return (
      <Empty
        icon={<FileDiff className="size-5" />}
        title="No changes to review"
        body="Files the agent writes in this session appear here, by turn, with their diffs. Keep or undo each file, or single changes inside it."
      />
    )
  }

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2" onKeyDown={walkRows} data-testid="review-changes">
        {turns
          .slice()
          .reverse()
          .map((turn) => {
            const pending = turn.files.filter(isPending).length
            return (
              <section key={turn.messageId} className="mb-3" aria-label={`Turn ${turn.turn}`}>
                <div className="sticky top-0 z-[1] flex items-center gap-1.5 bg-surface px-1 pt-1 pb-1.5">
                  <h3 className="text-[11px] font-medium tracking-wide text-subtle uppercase">Turn {turn.turn}</h3>
                  <span className="text-[11px] text-subtle">
                    · {turn.files.length} file{turn.files.length === 1 ? '' : 's'}
                    {pending > 0 ? ` · ${pending} to review` : ' · reviewed'}
                  </span>
                  <span className="flex-1" />
                  {pending > 0 ? (
                    <>
                      <Button size="sm" variant="ghost" icon={<Check className="size-3" />} onClick={() => keepAll(session, turn)} className="h-6 px-1.5">
                        Keep all
                      </Button>
                      <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3" />} onClick={() => void undoAll(session, turn)} className="h-6 px-1.5">
                        Undo all
                      </Button>
                    </>
                  ) : null}
                </div>
                <TurnBrowser message={conversation?.messages[turn.messageId]} />
                <div className="flex flex-col gap-1">
                  {turn.files.map((file) => (
                    <FileReview key={file.path} target={{ session, messageId: turn.messageId, reviewId: turn.reviewId, file }} />
                  ))}
                </div>
              </section>
            )
          })}
        <p className="px-1 pb-2 text-[11px] text-subtle">Alt ↑ / Alt ↓ moves between files.</p>
      </div>
      {mine.length > 0 ? (
        <div className="border-t border-line bg-elevated px-3 py-2.5 animate-rise-in" data-testid="review-comments">
          <div className="mb-2 flex items-center gap-1.5 text-[12px]">
            <MessageSquareText className="size-3.5 text-accent" />
            <span className="font-medium">
              {mine.length} comment{mine.length === 1 ? '' : 's'} for the agent
            </span>
          </div>
          <ul className="mb-2 flex max-h-28 flex-col gap-1 overflow-y-auto">
            {mine.map((comment) => (
              <li key={comment.id} className="flex items-start gap-1.5 text-[11.5px]">
                <span className="shrink-0 font-mono text-subtle">
                  {comment.path.split(/[\\/]/).pop()}:{comment.line}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted">{comment.text}</span>
                <button type="button" aria-label="Delete comment" onClick={() => removeComment(comment.id)} className="relative shrink-0 text-subtle after:absolute after:-inset-1.5 after:content-[''] hover:text-fg">
                  <X className="size-3" />
                </button>
              </li>
            ))}
          </ul>
          <Button variant="primary" size="sm" className="w-full" icon={<Send className="size-3" />} disabled={busy} onClick={() => void sendComments(session)} data-testid="send-comments">
            {busy ? 'Waiting for the reply to finish' : 'Send comments to the agent'}
          </Button>
        </div>
      ) : null}
    </>
  )
}

function CallRow({ call, session }: { call: ToolCall; session: string }) {
  const scrollToCall = useWorkbenchUi((state) => state.scrollToCall)
  const Icon = ICONS[call.name] ?? Wrench
  const running = call.output === undefined
  return (
    <button
      type="button"
      onClick={() => scrollToCall(session, call.id)}
      className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors duration-150 hover:bg-hover"
      title="Show in the session"
    >
      <Icon className="size-3.5 shrink-0 text-muted" />
      <span className="shrink-0 text-muted">{LABELS[call.name] ?? call.name}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg">{summary(call)}</span>
      {call.durationMs !== undefined && !running ? <span className="shrink-0 font-mono text-[10.5px] text-subtle tabular-nums">{formatDuration(call.durationMs)}</span> : null}
      <span key={running ? 'running' : call.isError ? 'error' : 'done'} className="flex shrink-0 animate-status-in">
        {running ? (
          <LoaderCircle className="size-3.5 animate-spin text-accent" aria-label="Running" />
        ) : call.isError ? (
          <CircleX className="size-3.5 text-danger" aria-label="Failed" />
        ) : (
          <CircleCheck className="size-3.5 text-ok" aria-label="Done" />
        )}
      </span>
    </button>
  )
}

function ActivityList({ session }: { session: string }) {
  const conversation = useChat((state) => state.conversations[session])
  const requestId = useChat((state) => state.streaming[session])
  const verifying = useChat((state) => state.verifying[session])
  const approvals = useChat((state) => state.approvals)
  const reply = conversation?.leafId ? conversation.messages[conversation.leafId] : undefined
  const assistant = reply?.role === 'assistant' ? reply : undefined
  const rounds = assistant?.rounds ?? []
  const calls = rounds.flatMap((round) => round.calls.filter((call) => call.name !== 'update_plan' || call.isError))
  const waiting = requestId ? approvals.filter((item) => item.requestId === requestId) : []
  const failed = calls.filter((call) => call.isError).length

  if (!assistant) {
    return <Empty icon={<Activity className="size-5" />} title="Nothing running" body="When the agent works, its plan and every tool it runs are listed here as they happen." />
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5" data-testid="review-activity">
      <div className="mb-2.5 flex items-center gap-2 px-1 text-[12px]">
        <span key={requestId ? 'running' : assistant.status === 'error' ? 'error' : 'done'} className="flex animate-status-in">
          {requestId ? <LoaderCircle className="size-3.5 animate-spin text-accent" /> : assistant.status === 'error' ? <CircleX className="size-3.5 text-danger" /> : <CircleCheck className="size-3.5 text-ok" />}
        </span>
        <span className="font-medium">{requestId ? (verifying ? 'Verifying' : 'Working') : assistant.status === 'error' ? 'Stopped with an error' : 'Finished'}</span>
        <span className="text-subtle">
          · {calls.length} tool call{calls.length === 1 ? '' : 's'}
          {failed > 0 ? ` · ${failed} failed` : ''}
          {assistant.durationMs !== undefined && !requestId ? ` · ${formatDuration(assistant.durationMs)}` : ''}
        </span>
      </div>
      {verifying && requestId ? <p className="mb-2 truncate px-1 text-[11.5px] text-muted">{verifying}</p> : null}
      {waiting.map((item) => (
        <div key={item.request.id} className="mb-2.5 flex items-start gap-2 rounded-lg border border-danger/25 bg-danger-soft px-2.5 py-2 text-[12px]">
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-danger" />
          <span className="min-w-0 flex-1">
            <span className="block font-medium">Waiting for your approval</span>
            <span className="block truncate font-mono text-[11px] text-muted">{item.request.command}</span>
          </span>
        </div>
      ))}
      <AgentPlan rounds={rounds} live={requestId !== undefined} />
      <TurnBrowser message={assistant} />
      {calls.length > 0 ? (
        <div className="flex flex-col">
          {calls.map((call) => (
            <CallRow key={call.id} call={call} session={session} />
          ))}
        </div>
      ) : (
        <p className="px-1 text-[12px] text-subtle">No tools used in the latest reply.</p>
      )}
    </div>
  )
}

/** The focused session's changes to review and its live activity, beside the tiles. */
export function ReviewPane() {
  const session = useChat((state) => state.activeId)
  const title = useChat((state) => (state.activeId ? state.conversations[state.activeId]?.title : undefined))
  const pending = useChat((state) => {
    const conversation = state.activeId ? state.conversations[state.activeId] : undefined
    return conversation ? pendingOf(conversation) : 0
  })
  const running = useChat((state) => (state.activeId ? state.streaming[state.activeId] !== undefined : false))
  const [tab, setTab] = useState<Tab>('changes')

  return (
    <aside className="flex h-full min-w-0 flex-col bg-surface" aria-label="Review" data-testid="review-pane">
      <div className="flex h-10 shrink-0 items-center gap-0.5 border-b border-line pr-1.5 pl-2">
        <div
          role="tablist"
          aria-label="Review views"
          className="flex min-w-0 shrink items-center gap-0.5 overflow-x-auto [scrollbar-width:none]"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
            const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
            const current = items.indexOf(event.target as HTMLElement)
            if (current === -1) return
            event.preventDefault()
            const next = event.key === 'ArrowLeft' ? Math.max(0, current - 1) : event.key === 'ArrowRight' ? Math.min(items.length - 1, current + 1) : event.key === 'Home' ? 0 : items.length - 1
            items[next]?.focus()
            items[next]?.click()
          }}
        >
          {(['changes', 'activity'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)}
              data-testid={`review-tab-${id}`}
              className={cn('flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12.5px] transition-colors', tab === id ? 'bg-active font-medium text-fg' : 'text-muted hover:text-fg')}
            >
              {id === 'changes' ? 'Changes' : 'Activity'}
              {id === 'changes' && pending > 0 ? <span className="rounded-full bg-accent px-1.5 text-[10.5px] leading-4 font-semibold text-accent-fg tabular-nums animate-status-in">{pending}</span> : null}
              {id === 'activity' && running ? <span className="size-1.5 animate-pulse rounded-full bg-accent" /> : null}
            </button>
          ))}
        </div>
        <span className="min-w-0 flex-1 truncate px-2 text-right text-[11.5px] text-subtle" title={title}>
          {title}
        </span>
        <IconButton label="Hide review (Ctrl+Shift+R)" size="sm" onClick={() => workbench.toggleReview(false)}>
          <X className="size-3.5" />
        </IconButton>
      </div>
      {session === null ? (
        <Empty icon={<FileDiff className="size-5" />} title="No session focused" body="Start a session or focus a tile to review what its agent changed." />
      ) : tab === 'changes' ? (
        <Changes session={session} />
      ) : (
        <ActivityList session={session} />
      )}
    </aside>
  )
}
