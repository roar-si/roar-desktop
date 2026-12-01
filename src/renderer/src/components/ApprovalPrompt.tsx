import { FilePlus, FileText, Globe, Network, ShieldAlert, Terminal } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import type { PendingApproval } from '@/store/chat'
import { useChat } from '@/store/chat'
import { useWorkspace } from '@/store/workspace'
import { Button, Tooltip } from './ui'
import { DiffView } from './workspace/DiffView'

/** Seconds left before the main process refuses an unanswered request on its own. */
function secondsLeft(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
}

/** The words and icon of each kind of held request. */
const COPY = {
  run_command: {
    title: 'Run this command?',
    announce: 'The agent is waiting for approval to run a command.',
    allow: 'Run command',
    Icon: Terminal
  },
  browser: {
    title: 'Let the agent do this in the browser?',
    announce: 'The agent is waiting for approval of a browser action.',
    allow: 'Allow',
    Icon: Globe
  },
  network: {
    title: 'Let the agent save this network rule?',
    announce: 'The agent is waiting for approval to save a network rule that can send requests, or their credentials, somewhere they were not addressed.',
    allow: 'Save rule',
    Icon: Network
  }
} as const

function useSecondsLeft(expiresAt: number): number {
  const [left, setLeft] = useState(() => secondsLeft(expiresAt))
  useEffect(() => {
    const tick = (): void => setLeft(secondsLeft(expiresAt))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [expiresAt])
  return left
}

/**
 * One held command, browser action or network rule, answered where the agent
 * asked for it: in the asking session's composer. Nothing happens until it is
 * approved; Deny (or Escape, or the countdown running out) refuses it.
 */
export function ApprovalPrompt({ pending, more = 0, onDecided }: { pending: PendingApproval; more?: number; onDecided?: () => void }) {
  const approve = useChat((state) => state.approve)
  const { request } = pending
  const titleId = useId()
  const left = useSecondsLeft(request.expiresAt)
  const copy = COPY[request.tool]
  const deny = (): void => {
    approve(request.id, false)
    onDecided?.()
  }
  const allow = (): void => {
    approve(request.id, true)
    onDecided?.()
  }

  return (
    <div
      data-testid="approval-prompt"
      role="group"
      aria-labelledby={titleId}
      className="mx-3 mt-3 animate-rise-in rounded-card border border-danger/25 bg-danger-soft/40 p-3"
    >
      {/* Announced once, when the request arrives; the card itself stays quiet while the countdown ticks. */}
      <p role="alert" className="sr-only">
        {copy.announce}
      </p>
      <div className="flex items-center gap-2">
        <ShieldAlert className="size-3.5 shrink-0 text-danger" aria-hidden="true" />
        <h3 id={titleId} className="min-w-0 flex-1 truncate text-ui font-medium text-fg">
          {copy.title}
        </h3>
        <span className="shrink-0 text-meta text-subtle tabular-nums">{left > 0 ? `declines in ${left}s` : 'declining…'}</span>
      </div>
      <pre className="selectable mt-2 max-h-24 overflow-auto rounded-control border border-line bg-code-surface px-2.5 py-2 font-mono text-secondary leading-relaxed break-words whitespace-pre-wrap text-fg">
        {request.command}
      </pre>
      <p className="mt-1.5 flex items-center gap-1.5 font-mono text-meta break-all text-subtle">
        <copy.Icon className="size-3 shrink-0" aria-hidden="true" />
        <span className="truncate">
          {request.cwd}
          {request.shell ? `  ·  ${request.shell}` : ''}
        </span>
      </p>
      <ul className="mt-1.5 flex list-disc flex-col gap-0.5 pl-5 text-secondary text-muted">
        {request.risks.map((risk) => (
          <li key={risk}>{risk}</li>
        ))}
      </ul>
      <div className="mt-2.5 flex items-center justify-end gap-1.5">
        {more > 0 ? <span className="mr-auto text-meta text-subtle">+{more} more waiting</span> : null}
        <Button variant="ghost" size="sm" onClick={deny}>
          Deny
        </Button>
        <Button variant="danger" size="sm" onClick={allow} data-testid="approval-allow">
          {copy.allow}
        </Button>
      </div>
    </div>
  )
}

/**
 * A model-proposed file edit, reviewed as a diff where the message that
 * proposed it lives. Nothing reaches the filesystem without Apply.
 */
export function EditApprovalPrompt() {
  const edit = useWorkspace((state) => state.pendingEdit)
  const applying = useWorkspace((state) => state.applyingEdit)
  const confirmEdit = useWorkspace((state) => state.confirmEdit)
  const cancelEdit = useWorkspace((state) => state.cancelEdit)
  const titleId = useId()
  if (!edit) return null

  return (
    <div
      data-testid="edit-approval"
      role="group"
      aria-labelledby={titleId}
      className="mx-3 mt-3 animate-rise-in rounded-card border border-line bg-surface p-3"
    >
      <p role="alert" className="sr-only">
        {edit.isNew ? 'The model proposed creating a file.' : 'The model proposed changes to a file.'}
      </p>
      <div className="flex items-center gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-control bg-control text-icon">
          {edit.isNew ? <FilePlus className="size-3.5" aria-hidden="true" /> : <FileText className="size-3.5" aria-hidden="true" />}
        </span>
        <h3 id={titleId} className="min-w-0 flex-1 truncate text-ui font-medium text-fg">
          {edit.isNew ? 'Create file' : 'Apply changes'}
        </h3>
        <Tooltip label={`${edit.rootName} › ${edit.path}`}>
          <span className="min-w-0 truncate font-mono text-meta text-subtle">{`${edit.rootName} › ${edit.path}`}</span>
        </Tooltip>
      </div>
      <div className="mt-2 max-h-56 overflow-auto">
        <DiffView before={edit.original} after={edit.next} />
      </div>
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-meta text-subtle">This writes to your disk.</p>
        <div className="flex shrink-0 gap-1.5">
          <Button variant="ghost" size="sm" onClick={cancelEdit}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" loading={applying} onClick={() => void confirmEdit()}>
            {edit.isNew ? 'Create file' : 'Apply to disk'}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * The approvals of one session, stacked above its message box: held commands
 * first, then a proposed file edit waiting for review.
 */
export function ApprovalTray({ session, onDecided }: { session: string | null; onDecided?: () => void }) {
  const approvals = useChat((state) => (session ? state.approvals : undefined))
  const edit = useWorkspace((state) => (session && state.pendingEdit?.conversationId === session ? state.pendingEdit : null))
  if (!session) return null
  const waiting = approvals?.filter((item) => item.conversationId === session) ?? []
  const pending = waiting[0]

  return (
    <>
      {pending ? <ApprovalPrompt pending={pending} more={Math.max(0, waiting.length - 1)} onDecided={onDecided} /> : null}
      {edit ? <EditApprovalPrompt /> : null}
    </>
  )
}
