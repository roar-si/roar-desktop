import {
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleExclamationPoint,
  Copy,
  Pencil,
  RefreshCw,
  Shuffle,
  Trash
} from 'lucide-react'
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Message } from '@shared/schemas'
import type { SiblingInfo } from '@shared/tree'
import { cn, formatDuration, formatTokens } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { AgentPlan } from './AgentPlan'
import { AppliedInstructions } from './AppliedInstructions'
import { ChangeReview } from './ChangeReview'
import { MessageAttachments } from './Attachments'
import { Markdown, useCopy } from './Markdown'
import { ModelMenu } from './ModelPicker'
import { ToolCallList } from './ToolCalls'
import { GateCard, VerificationPanel, VerifyingLine } from './Verification'
import { Button, IconButton } from './ui'

interface MessageItemProps {
  conversationId: string
  message: Message
  siblings: SiblingInfo
  isLast: boolean
  busy: boolean
}

function BranchNav({ conversationId, messageId, siblings, disabled }: { conversationId: string; messageId: string; siblings: SiblingInfo; disabled: boolean }) {
  const select = useChat((state) => state.selectSibling)
  if (siblings.ids.length < 2) return null
  return (
    <div className="flex items-center text-secondary text-subtle tabular-nums">
      <IconButton label="Previous version" disabled={disabled || siblings.position === 0} onClick={() => select(conversationId, messageId, -1)}>
        <ChevronLeft className="size-3.5" />
      </IconButton>
      <span className="min-w-8 text-center">
        {siblings.position + 1} / {siblings.ids.length}
      </span>
      <IconButton
        label="Next version"
        disabled={disabled || siblings.position === siblings.ids.length - 1}
        onClick={() => select(conversationId, messageId, 1)}
      >
        <ChevronRight className="size-3.5" />
      </IconButton>
    </div>
  )
}

function CopyButton({ text }: { text: string }) {
  const [copied, copy] = useCopy()
  return (
    <IconButton label={copied ? 'Copied' : 'Copy'} onClick={() => copy(text)}>
      <span key={copied ? 'copied' : 'copy'} className="flex animate-icon-in">
        {copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
      </span>
    </IconButton>
  )
}

function Actions({ children, visible, className }: { children: ReactNode; visible: boolean; className?: string }) {
  return (
    <div
      className={cn(
        'message-actions flex items-center gap-0.5 transition-opacity duration-150 [&_button]:size-6',
        className,
        visible ? 'opacity-100' : 'opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100'
      )}
    >
      {children}
    </div>
  )
}

/* ───────────── User message ───────────── */

function UserMessage({ conversationId, message, siblings, busy }: MessageItemProps) {
  const editAndResend = useChat((state) => state.editAndResend)
  const sendOnEnter = useApp((state) => state.settings.sendOnEnter)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!editing || !inputRef.current) return
    const input = inputRef.current
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 360)}px`
  }, [editing])

  const submit = (): void => {
    const text = draft.trim()
    if (text.length === 0 && (message.attachments ?? []).length === 0) return
    setEditing(false)
    if (text !== message.content.trim()) void editAndResend(conversationId, message.id, text)
  }

  return (
    <div className="group/msg flex animate-message-in flex-col items-end gap-1.5" data-role="user">
      {message.attachments && message.attachments.length > 0 ? <MessageAttachments attachments={message.attachments} /> : null}
      {editing ? (
        <div className="w-full rounded-composer border border-focus bg-elevated p-2 shadow-float ring-1 ring-focus">
          <textarea
            ref={inputRef}
            dir="auto"
            aria-label="Edit message"
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value)
              event.target.style.height = 'auto'
              event.target.style.height = `${Math.min(event.target.scrollHeight, 360)}px`
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                setEditing(false)
                setDraft(message.content)
              } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                const wantsSend = sendOnEnter ? !event.shiftKey : event.ctrlKey || event.metaKey
                if (wantsSend) {
                  event.preventDefault()
                  submit()
                }
              }
            }}
            className="selectable block max-h-90 w-full resize-none bg-transparent px-2 py-1.5 text-body leading-6"
          />
          <div className="flex items-center justify-between gap-2 px-1 pt-1">
            <span className="text-secondary text-subtle">Sending creates a new branch; the original stays available.</span>
            <div className="flex gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditing(false)
                  setDraft(message.content)
                }}
              >
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={submit} disabled={busy}>
                Send
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex w-full min-w-0 items-end justify-end gap-1.5">
          {message.content.length > 0 ? (
            <div
              dir="auto"
              className="message-text selectable min-w-0 max-w-[85%] rounded-[20px] bg-raised px-3 py-2 leading-6 break-words whitespace-pre-wrap"
            >
              {message.content}
            </div>
          ) : null}
          <Actions visible={false} className="order-first">
            <BranchNav conversationId={conversationId} messageId={message.id} siblings={siblings} disabled={busy} />
            <CopyButton text={message.content} />
            <IconButton
              label="Edit"
              disabled={busy}
              onClick={() => {
                setDraft(message.content)
                setEditing(true)
              }}
            >
              <Pencil className="size-3.5" />
            </IconButton>
          </Actions>
        </div>
      )}
    </div>
  )
}

/* ───────────── Assistant message ───────────── */

function Reasoning({ text, live, conversationId }: { text: string; live: boolean; conversationId: string }) {
  const [open, setOpen] = useState(live)
  const bodyRef = useRef<HTMLDivElement>(null)

  // Expanded while the model is thinking, collapsed once the answer starts.
  useEffect(() => setOpen(live), [live])
  useEffect(() => {
    if (live && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight
  }, [text, live])

  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex items-center gap-1.5 rounded-control py-1 pr-2 text-ui text-muted hover:text-fg"
      >
        <Brain className="size-3.5" />
        <span className={cn(live && 'thinking-label')}>{live ? 'Thinking…' : 'Thought process'}</span>
        <ChevronDown className={cn('size-3.5 transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open ? (
        <div
          ref={bodyRef}
          className="mt-1 max-h-72 animate-fade-in overflow-y-auto border-l-2 border-line pl-4 text-ui leading-relaxed text-muted"
        >
          <Markdown content={text} className="text-ui! leading-relaxed!" conversationId={conversationId} />
        </div>
      ) : null}
    </div>
  )
}

function Notice({ tone, children }: { tone: 'warn' | 'error' | 'muted'; children: ReactNode }) {
  return (
    <div
      className={cn(
        'mt-3 flex animate-rise-in items-start gap-2 rounded-card border px-3.5 py-2.5 text-ui leading-relaxed',
        tone === 'error' && 'border-danger/25 bg-danger-soft text-fg',
        tone === 'warn' && 'border-warning/30 bg-warning-soft text-fg',
        tone === 'muted' && 'border-line bg-hover text-muted'
      )}
    >
      {children}
    </div>
  )
}

function usageSummary(message: Message): string | null {
  const parts: string[] = []
  const usage = message.usage
  if (usage?.inputTokens !== undefined) parts.push(`${formatTokens(usage.inputTokens)} in`)
  if (usage?.outputTokens !== undefined) parts.push(`${formatTokens(usage.outputTokens)} out`)
  if (usage?.cachedTokens) parts.push(`${formatTokens(usage.cachedTokens)} cached`)
  if (message.durationMs !== undefined) parts.push(formatDuration(message.durationMs))
  if (usage?.outputTokens && message.durationMs !== undefined) {
    const generating = message.durationMs - (message.firstTokenMs ?? 0)
    if (generating > 250) parts.push(`${(usage.outputTokens / (generating / 1000)).toFixed(0)} tok/s`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function AssistantMessage({ conversationId, message, siblings, isLast, busy }: MessageItemProps) {
  const regenerate = useChat((state) => state.regenerate)
  const deleteMessage = useChat((state) => state.deleteMessage)
  const send = useChat((state) => state.send)
  const openSettings = useApp((state) => state.openSettings)
  const ask = useApp((state) => state.ask)
  const streaming = message.status === 'streaming'
  const hasContent = message.content.length > 0
  const reasoning = message.reasoning ?? ''
  const rounds = message.rounds ?? []
  const toolRunning = rounds.some((round) => round.calls.some((call) => call.output === undefined))
  const verifying = useChat((state) => (streaming ? state.verifying[conversationId] : undefined))
  const summary = usageSummary(message)

  return (
    <div className="group/msg animate-message-in" data-role="assistant">
      <div className="mb-2 flex items-center gap-2 text-secondary text-subtle">
        <span className="size-1.5 rounded-full bg-subtle opacity-60" />
        <span className="font-normal text-muted">{message.modelLabel ?? 'Assistant'}</span>
      </div>

      {/* The plan stays at the top, where it was when the model wrote it, so it
          reads as the shape of the work rather than a summary of the output. */}
      <AgentPlan rounds={rounds} live={streaming} />

      {rounds.map((round, index) => (
        <div key={index}>
          {round.reasoning ? <Reasoning text={round.reasoning} live={false} conversationId={conversationId} /> : null}
          {round.text.trim().length > 0 ? <Markdown content={round.text} conversationId={conversationId} /> : null}
          {round.gate ? <GateCard gate={round.gate} /> : null}
          {round.calls.length > 0 ? <ToolCallList calls={round.calls} /> : null}
        </div>
      ))}

      {reasoning.length > 0 ? <Reasoning text={reasoning} live={streaming && !hasContent} conversationId={conversationId} /> : null}

      {hasContent ? (
        <Markdown content={message.content} streaming={streaming} conversationId={conversationId} />
      ) : streaming && reasoning.length === 0 && !toolRunning && !verifying ? (
        <div className="flex h-7 items-center gap-1" aria-label="Waiting for the response">
          {[0, 1, 2].map((dot) => (
            <span key={dot} className="waiting-dot size-1.5 rounded-full bg-subtle" />
          ))}
        </div>
      ) : null}

      {verifying ? <VerifyingLine text={verifying} /> : null}

      {message.instructions && message.instructions.length > 0 ? <AppliedInstructions applied={message.instructions} /> : null}
      {message.verification ? <VerificationPanel summary={message.verification} /> : null}
      {message.verification?.review && !streaming ? <ChangeReview session={conversationId} messageId={message.id} review={message.verification.review} /> : null}

      {message.status === 'error' ? (
        <Notice tone="error">
          <CircleExclamationPoint className="mt-0.5 size-4 shrink-0 text-danger" />
          <div className="min-w-0 flex-1">
            <p className="selectable break-words">{message.error ?? 'The request failed.'}</p>
            <div className="mt-2 flex gap-1.5">
              <Button size="sm" variant="secondary" icon={<RefreshCw className="size-3" />} disabled={busy} onClick={() => void regenerate(conversationId, message.id)}>
                Retry
              </Button>
              {message.model ? (
                <Button size="sm" variant="ghost" onClick={() => openSettings('providers', message.model?.providerId)}>
                  Provider settings
                </Button>
              ) : null}
            </div>
          </div>
        </Notice>
      ) : null}

      {message.status === 'complete' && message.finishReason === 'length' ? (
        <Notice tone="warn">
          <CircleExclamationPoint className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex-1">
            <p>{message.finishDetail ?? 'The response reached the output token limit and was cut off.'}</p>
            {isLast ? (
              <Button size="sm" className="mt-2" disabled={busy} onClick={() => void send('Continue exactly where you left off.', [], conversationId)}>
                Continue
              </Button>
            ) : null}
          </div>
        </Notice>
      ) : null}
      {message.status === 'complete' && (message.finishReason === 'refusal' || message.finishReason === 'content_filter') ? (
        <Notice tone="warn">
          <CircleExclamationPoint className="mt-0.5 size-4 shrink-0 text-warning" />
          <p className="selectable">
            {message.finishDetail ??
              (message.finishReason === 'refusal'
                ? 'The model declined to respond to this request.'
                : "The provider's content filter stopped this response.")}
          </p>
        </Notice>
      ) : null}
      {message.status === 'complete' && message.finishReason === 'aborted' ? (
        <p className="mt-2 text-secondary text-subtle italic">Stopped</p>
      ) : null}
      {message.status === 'complete' && message.finishReason === 'interrupted' ? (
        <Notice tone="warn">
          <CircleExclamationPoint className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <p className="selectable break-words">
              The app closed before this reply finished. Everything it had produced up to that point is kept above, and the next message
              carries it as context.
            </p>
            {isLast ? (
              <Button size="sm" className="mt-2" disabled={busy} onClick={() => void send('Continue exactly where you left off.', [], conversationId)}>
                Continue
              </Button>
            ) : null}
          </div>
        </Notice>
      ) : null}

      {!streaming ? (
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <Actions visible={isLast}>
            <BranchNav conversationId={conversationId} messageId={message.id} siblings={siblings} disabled={busy} />
            {hasContent ? <CopyButton text={message.content} /> : null}
            <IconButton label="Regenerate" disabled={busy} onClick={() => void regenerate(conversationId, message.id)}>
              <RefreshCw className="size-3.5" />
            </IconButton>
            <ModelMenu
              value={message.model ?? null}
              onSelect={(ref) => void regenerate(conversationId, message.id, ref)}
              trigger={(props) => (
                <IconButton label="Regenerate with another model" disabled={busy} {...props}>
                  <Shuffle className="size-3.5" />
                </IconButton>
              )}
            />
            <IconButton
              label="Delete this response"
              disabled={busy}
              onClick={() =>
                ask({
                  title: 'Delete this response?',
                  message: isLast
                    ? 'It will be removed from this session. This cannot be undone.'
                    : 'It and every reply after it will be removed from this session. Other branches stay.',
                  confirmLabel: 'Delete response',
                  danger: true,
                  onConfirm: () => deleteMessage(conversationId, message.id)
                })
              }
            >
              <Trash className="size-3.5" />
            </IconButton>
          </Actions>
          {summary ? (
            <span className="text-meta text-subtle tabular-nums opacity-0 transition-opacity group-hover/msg:opacity-100">{summary}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export const MessageItem = memo(function MessageItem(props: MessageItemProps) {
  return props.message.role === 'user' ? <UserMessage {...props} /> : <AssistantMessage {...props} />
})
