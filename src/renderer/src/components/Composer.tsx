import { ArrowUp, Brain, Check, ChevronDown, Paperclip, SlidersHorizontal, Square, Terminal, UserRound, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { DEFAULT_PARAMS, type Attachment, type ReasoningEffort } from '@shared/schemas'
import { api, cn, errorMessage, logError } from '@/lib/utils'
import { findModel, useApp } from '@/store/app'
import { useChat, useSessionConfig } from '@/store/chat'
import { composerKey, useComposer } from '@/store/composer'
import { PendingAttachments } from './Attachments'
import { ApprovalTray } from './ApprovalPrompt'
import { ModelPicker } from './ModelPicker'
import { SessionSettings } from './SessionSettings'
import { Popover, Tooltip } from './ui'

const EMPTY: Attachment[] = []
const MAX_ATTACHMENTS = 16
/** Pastes longer than this become a text attachment instead of flooding the box. */
const LONG_PASTE_CHARS = 12_000

const EFFORTS: Array<{ value: ReasoningEffort; label: string; hint: string }> = [
  { value: 'default', label: 'Auto', hint: "The model's own default" },
  { value: 'low', label: 'Low', hint: 'Fastest, least thinking' },
  { value: 'medium', label: 'Medium', hint: 'Balanced' },
  { value: 'high', label: 'High', hint: 'Thinks carefully' },
  { value: 'xhigh', label: 'Extra high', hint: 'For hard problems' },
  { value: 'max', label: 'Max', hint: 'No limit on thinking' }
]

const TOOL = 'flex h-6 shrink-0 items-center gap-1 rounded-control px-1.5 text-ui leading-[1.125rem] font-normal transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg'

function EffortControl({ session }: { session: string | null }) {
  const config = useSessionConfig(session)
  const providers = useApp((state) => state.providers)
  const updateConfig = useChat((state) => state.updateConfig)
  const option = findModel(providers, config.model)
  const supported = option?.model.effortLevels
  const current = EFFORTS.find((effort) => effort.value === config.params.reasoningEffort) ?? EFFORTS[0]!

  return (
    <Popover
      side="top"
      trigger={(props) => (
        <Tooltip label={`Reasoning effort: ${current.label}`}>
          <button
            type="button"
            {...props}
            aria-label={`Reasoning effort: ${current.label}`}
            className={cn(TOOL, config.params.reasoningEffort === 'default' ? 'text-muted' : 'text-fg')}
          >
            <Brain className="size-3.5" />
            <span className="hidden @[30rem]:inline">{current.label}</span>
            <ChevronDown className="size-3 opacity-60" />
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <div className="w-60 p-1.5">
          <p className="px-2.5 pt-1.5 pb-2 text-secondary leading-snug text-subtle">
            How hard the model thinks before answering. Higher is slower and uses more tokens.
          </p>
          {EFFORTS.map((effort) => {
            const unsupported = effort.value !== 'default' && supported !== undefined && !supported.includes(effort.value)
            return (
              <button
                key={effort.value}
                type="button"
                disabled={unsupported}
                onClick={() => {
                  updateConfig({ params: { ...config.params, reasoningEffort: effort.value } }, session)
                  close()
                }}
                className="flex min-h-7 w-full items-center gap-2 rounded-control px-2 py-1 text-left transition-colors duration-150 ease-ui hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <span className="flex-1">
                  <span className="block text-ui">{effort.label}</span>
                  <span className="block text-secondary text-subtle">{unsupported ? 'Not supported by this model' : effort.hint}</span>
                </span>
                {effort.value === config.params.reasoningEffort ? <Check className="size-3.5 text-accent" /> : null}
              </button>
            )
          })}
        </div>
      )}
    </Popover>
  )
}

/** Agent mode gives the model tools for this computer: files and every installed shell. */
function AgentToggle({ session }: { session: string | null }) {
  const config = useSessionConfig(session)
  const updateConfig = useChat((state) => state.updateConfig)
  return (
    <Tooltip label={config.agent ? 'Agent mode on: the model can work with files and run commands on this computer' : 'Agent mode off: chat only'}>
      <button
        type="button"
        onClick={() => updateConfig({ agent: !config.agent }, session)}
        aria-pressed={config.agent}
        data-testid="agent-toggle"
        className={cn(TOOL, config.agent ? 'text-accent' : 'text-muted')}
      >
        <Terminal className="size-3.5" />
        <span className="hidden @[30rem]:inline">Agent</span>
      </button>
    </Tooltip>
  )
}

function SettingsButton({ session }: { session: string | null }) {
  const config = useSessionConfig(session)
  const customized =
    config.systemPrompt.trim().length > 0 ||
    config.params.temperature !== null ||
    config.params.topP !== null ||
    config.params.maxTokens !== null ||
    config.params.reasoningEffort !== DEFAULT_PARAMS.reasoningEffort
  return (
    <Popover
      side="top"
      align="end"
      trigger={(props, open) => (
        <Tooltip label="Session settings">
          <button type="button" {...props} aria-label="Session settings" className={cn(TOOL, open ? 'bg-active text-fg' : 'text-muted')}>
            <span className="relative">
              <SlidersHorizontal className="size-3.5" />
              {customized ? <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-fg" /> : null}
            </span>
          </button>
        </Tooltip>
      )}
    >
      {() => <SessionSettings key={session ?? 'draft'} session={session} />}
    </Popover>
  )
}

function PersonaChip({ session }: { session: string | null }) {
  const config = useSessionConfig(session)
  const personas = useApp((state) => state.personas)
  const updateConfig = useChat((state) => state.updateConfig)
  const persona = personas.find((item) => item.id === config.personaId)
  if (!persona) return null
  return (
    <span className="flex h-6 max-w-36 min-w-0 animate-pop-in items-center gap-1 rounded-control px-1.5 text-ui leading-[1.125rem] text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg">
      <UserRound className="size-3.5 shrink-0" />
      <span className="truncate">{persona.name}</span>
      <button
        type="button"
        aria-label="Remove persona"
        onClick={() => updateConfig({ personaId: null, systemPrompt: useApp.getState().settings.defaultSystemPrompt }, session)}
        className="relative flex size-4 items-center justify-center rounded-control text-icon transition-colors duration-150 ease-ui after:absolute after:-inset-0.5 after:content-[''] hover:bg-active hover:text-fg"
      >
        <X className="size-3" />
      </button>
    </span>
  )
}

/** The message box of one session, with that session's model, effort, agent mode and settings. */
export function Composer({ session, autoFocus }: { session: string | null; autoFocus?: boolean }) {
  const key = composerKey(session)
  const text = useComposer((state) => state.texts[key] ?? '')
  const attachments = useComposer((state) => state.attachments[key] ?? EMPTY)
  const focusRequest = useComposer((state) => (state.focusRequest?.key === key ? state.focusRequest.tick : 0))
  const setText = useComposer((state) => state.setText)
  const setAttachments = useComposer((state) => state.setAttachments)
  const clear = useComposer((state) => state.clear)
  const streaming = useChat((state) => (session ? state.streaming[session] !== undefined : false))
  const send = useChat((state) => state.send)
  const stop = useChat((state) => state.stop)
  const approve = useChat((state) => state.approve)
  const updateConfig = useChat((state) => state.updateConfig)
  const sendOnEnter = useApp((state) => state.settings.sendOnEnter)
  const fontScale = useApp((state) => state.settings.fontScale)
  const providers = useApp((state) => state.providers)
  const toast = useApp((state) => state.toast)
  const config = useSessionConfig(session)
  const [uploading, setUploading] = useState(0)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const resize = useCallback(() => {
    const input = inputRef.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 320)}px`
  }, [])

  useEffect(resize, [text, resize])
  // A font-size change reflows wrapped text without changing the textarea's
  // border-box width, so the width observer cannot see it. Measure on the next
  // frame, after the app has applied the new scale to the document.
  useEffect(() => {
    const frame = requestAnimationFrame(resize)
    return () => cancelAnimationFrame(frame)
  }, [fontScale, resize])
  // The textarea is re-created when the panes around it change. Re-measure when
  // its width changes, so a measurement taken at zero width does not leave an
  // empty composer at the height cap. The border-box width ignores the
  // textarea's own scrollbar, which would otherwise feed back into the resize.
  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    let width = input.offsetWidth
    const observer = new ResizeObserver(() => {
      if (input.offsetWidth === width) return
      width = input.offsetWidth
      resize()
    })
    observer.observe(input)
    resize()
    return () => observer.disconnect()
  }, [resize])
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus()
  }, [key, autoFocus])
  useEffect(() => {
    if (focusRequest === 0) return
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [focusRequest])

  const addAttachments = useCallback(
    (added: Attachment[]) => {
      if (added.length === 0) return
      const current = useComposer.getState().attachments[key] ?? EMPTY
      const combined = [...current, ...added]
      if (combined.length > MAX_ATTACHMENTS) toast('error', `You can attach up to ${MAX_ATTACHMENTS} files to one message.`)
      setAttachments(key, combined.slice(0, MAX_ATTACHMENTS))
    },
    [key, setAttachments, toast]
  )

  const importFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return
      setUploading((count) => count + 1)
      const imported: Attachment[] = []
      try {
        for (const file of files.slice(0, MAX_ATTACHMENTS)) {
          try {
            imported.push(await api.attachments.importData(file.name || 'pasted-image.png', file.type, await file.arrayBuffer()))
          } catch (error) {
            toast('error', errorMessage(error))
          }
        }
      } finally {
        addAttachments(imported)
        setUploading((count) => count - 1)
      }
    },
    [addAttachments, toast]
  )

  const pick = async (): Promise<void> => {
    setUploading((count) => count + 1)
    try {
      addAttachments(await api.attachments.pick())
    } catch (error) {
      logError('attachments.pick', error)
      toast('error', errorMessage(error))
    } finally {
      setUploading((count) => count - 1)
      inputRef.current?.focus()
    }
  }

  const option = findModel(providers, config.model)
  const canSend = !streaming && uploading === 0 && (text.trim().length > 0 || attachments.length > 0)

  const submit = async (): Promise<void> => {
    if (!canSend) return
    const sentText = text
    const sentAttachments = attachments
    clear(key)
    const ok = await send(sentText, sentAttachments, session)
    if (!ok) {
      setText(key, sentText)
      setAttachments(key, sentAttachments)
    }
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = [...event.clipboardData.files]
    if (files.length > 0) {
      event.preventDefault()
      void importFiles(files)
      return
    }
    const pasted = event.clipboardData.getData('text/plain')
    if (pasted.length > LONG_PASTE_CHARS) {
      event.preventDefault()
      const file = new File([pasted], `pasted-text-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.txt`, { type: 'text/plain' })
      void importFiles([file])
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    setDragging(false)
    void importFiles([...event.dataTransfer.files])
  }

  const wantsImages = attachments.some((attachment) => attachment.kind === 'image')
  const visionWarning = wantsImages && option?.model.vision === false

  return (
    <div
      className="relative w-full"
      data-composer=""
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <div
        className={cn(
          'rounded-composer border bg-elevated shadow-float transition-[border-color,box-shadow] duration-150 ease-ui',
          dragging ? 'border-accent ring-1 ring-accent' : 'border-line-strong focus-within:border-fg/35'
        )}
      >
        <ApprovalTray session={session} onDecided={() => inputRef.current?.focus()} />
        {attachments.length > 0 ? (
          <PendingAttachments attachments={attachments} onRemove={(id) => setAttachments(key, attachments.filter((item) => item.id !== id))} />
        ) : null}
        <textarea
          ref={inputRef}
          dir="auto"
          rows={1}
          value={text}
          data-testid="composer-input"
          aria-label={session ? 'Message this session' : 'Describe a task to start a session'}
          placeholder={session ? 'Reply, or give the next instruction…' : config.agent ? 'Describe a task for the agent…' : 'Ask anything…'}
          onChange={(event) => setText(key, event.target.value)}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && session) {
              // A held approval is the session's blocked state: Escape refuses
              // it, exactly as the dialog did. Otherwise Escape stops streaming.
              const held = useChat.getState().approvals.find((item) => item.conversationId === session)
              if (held) {
                event.preventDefault()
                approve(held.request.id, false)
                return
              }
              if (streaming) {
                event.preventDefault()
                stop(session)
                return
              }
            }
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            const wantsSend = sendOnEnter ? !event.shiftKey : event.ctrlKey || event.metaKey
            if (wantsSend) {
              event.preventDefault()
              void submit()
            }
          }}
          className="composer-input selectable block max-h-80 min-h-16 w-full resize-none bg-transparent px-3 pt-2.5 pb-0 text-body leading-6 placeholder:text-muted focus-visible:outline-none"
        />
        <div className="flex h-10 min-w-0 items-center gap-0.5 px-2.5 pb-2">
          <Tooltip label="Attach files (images, PDFs, text)">
            <button
              type="button"
              onClick={() => void pick()}
              aria-label="Attach files"
              className="relative flex size-5 shrink-0 items-center justify-center rounded-full text-muted transition-colors duration-150 ease-ui after:absolute after:-inset-1.5 after:content-[''] hover:bg-hover hover:text-fg"
            >
              <Paperclip className="size-3.5" />
            </button>
          </Tooltip>
          <div className="min-w-0 flex-1" />
          <PersonaChip session={session} />
          <EffortControl session={session} />
          <AgentToggle session={session} />
          <SettingsButton session={session} />
          <div className="min-w-0 shrink">
            <ModelPicker value={config.model} onChange={(model) => updateConfig({ model }, session)} />
          </div>
          {uploading > 0 ? <span className="mr-0.5 shrink-0 text-secondary text-subtle">Attaching…</span> : null}
          {streaming && session ? (
            <Tooltip label="Stop (Esc)">
              <button
                type="button"
                onClick={() => stop(session)}
                aria-label="Stop generating"
                className="ml-0.5 flex size-[25px] shrink-0 items-center justify-center rounded-full bg-fg text-bg transition-colors duration-150 ease-ui hover:bg-fg/90"
              >
                <span key="stop" className="flex animate-icon-in">
                  <Square className="size-3 fill-current" />
                </span>
              </button>
            </Tooltip>
          ) : (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!canSend}
              aria-label="Send message"
              data-testid="send-button"
              className="ml-0.5 flex size-[25px] shrink-0 items-center justify-center rounded-full bg-fg text-bg transition-[color,background-color,opacity] duration-150 ease-ui hover:bg-fg/90 active:bg-fg/80 disabled:bg-fg/10 disabled:text-muted"
            >
              <span key="send" className="flex animate-icon-in">
                <ArrowUp className="size-4" />
              </span>
            </button>
          )}
        </div>
      </div>
      {dragging ? (
        <div className="pointer-events-none absolute inset-0 flex animate-fade-in items-center justify-center rounded-composer bg-control/95 text-ui text-fg">
          Drop files to attach
        </div>
      ) : null}
      {visionWarning ? (
        <p className="mt-2 px-1 text-secondary text-warning">This model may not accept images. Choose a vision model if the request fails.</p>
      ) : null}
    </div>
  )
}
