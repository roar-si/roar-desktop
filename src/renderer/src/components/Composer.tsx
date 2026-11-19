import { ArrowUp, Brain, Check, ChevronDown, Paperclip, Square, Terminal, UserRound, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import type { Attachment, ReasoningEffort } from '@shared/schemas'
import { api, cn, errorMessage, logError } from '@/lib/utils'
import { findModel, useApp } from '@/store/app'
import { useActiveConfig, useChat } from '@/store/chat'
import { NEW_CHAT_KEY, useComposer } from '@/store/composer'
import { PendingAttachments } from './Attachments'
import { Popover } from './ui'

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

function EffortControl() {
  const config = useActiveConfig()
  const providers = useApp((state) => state.providers)
  const updateConfig = useChat((state) => state.updateConfig)
  const option = findModel(providers, config.model)
  const supported = option?.model.effortLevels
  const current = EFFORTS.find((effort) => effort.value === config.params.reasoningEffort) ?? EFFORTS[0]!

  return (
    <Popover
      side="top"
      trigger={(props) => (
        <button
          type="button"
          {...props}
          title="Reasoning effort"
          className={cn(
            'flex h-8 items-center gap-1.5 rounded-lg px-2 text-[12.5px] transition-colors hover:bg-hover',
            config.params.reasoningEffort === 'default' ? 'text-muted' : 'text-accent'
          )}
        >
          <Brain className="size-4" />
          <span className="hidden sm:inline">{current.label}</span>
          <ChevronDown className="size-3 opacity-60" />
        </button>
      )}
    >
      {(close) => (
        <div className="w-60 p-1.5">
          <p className="px-2.5 pt-1.5 pb-2 text-[11.5px] leading-snug text-subtle">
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
                  updateConfig({ params: { ...config.params, reasoningEffort: effort.value } })
                  close()
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left hover:bg-hover disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <span className="flex-1">
                  <span className="block text-[13px]">{effort.label}</span>
                  <span className="block text-[11.5px] text-subtle">{unsupported ? 'Not supported by this model' : effort.hint}</span>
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

/** Agent mode gives the model tools for this computer: files anywhere and every installed shell. */
function AgentToggle() {
  const config = useActiveConfig()
  const updateConfig = useChat((state) => state.updateConfig)
  return (
    <button
      type="button"
      onClick={() => updateConfig({ agent: !config.agent })}
      aria-pressed={config.agent}
      data-testid="agent-toggle"
      title={config.agent ? 'Agent mode on: the model can work with files and run commands on this computer' : 'Agent mode off: chat only'}
      className={cn(
        'flex h-8 items-center gap-1.5 rounded-lg px-2 text-[12.5px] transition-colors hover:bg-hover',
        config.agent ? 'text-accent' : 'text-muted'
      )}
    >
      <Terminal className="size-4" />
      <span className="hidden sm:inline">Agent</span>
    </button>
  )
}

function PersonaChip() {
  const config = useActiveConfig()
  const personas = useApp((state) => state.personas)
  const updateConfig = useChat((state) => state.updateConfig)
  const persona = personas.find((item) => item.id === config.personaId)
  if (!persona) return null
  return (
    <span className="flex h-7 max-w-44 items-center gap-1.5 rounded-lg bg-accent-soft pr-1 pl-2 text-[12px] text-accent">
      <UserRound className="size-3.5 shrink-0" />
      <span className="truncate">{persona.name}</span>
      <button
        type="button"
        aria-label="Remove persona"
        onClick={() => updateConfig({ personaId: null, systemPrompt: useApp.getState().settings.defaultSystemPrompt })}
        className="flex size-5 items-center justify-center rounded hover:bg-accent/15"
      >
        <X className="size-3" />
      </button>
    </span>
  )
}

export function Composer({ autoFocus }: { autoFocus?: boolean }) {
  const activeId = useChat((state) => state.activeId)
  const key = activeId ?? NEW_CHAT_KEY
  const text = useComposer((state) => state.texts[key] ?? '')
  const attachments = useComposer((state) => state.attachments[key] ?? EMPTY)
  const focusTick = useComposer((state) => state.focusTick)
  const setText = useComposer((state) => state.setText)
  const setAttachments = useComposer((state) => state.setAttachments)
  const clear = useComposer((state) => state.clear)
  const streaming = useChat((state) => (activeId ? state.streaming[activeId] !== undefined : false))
  const send = useChat((state) => state.send)
  const stop = useChat((state) => state.stop)
  const sendOnEnter = useApp((state) => state.settings.sendOnEnter)
  const providers = useApp((state) => state.providers)
  const toast = useApp((state) => state.toast)
  const config = useActiveConfig()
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
  useEffect(() => {
    if (autoFocus || focusTick > 0) inputRef.current?.focus()
  }, [key, focusTick, autoFocus])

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
    const ok = await send(sentText, sentAttachments)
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
    event.preventDefault()
    setDragging(false)
    void importFiles([...event.dataTransfer.files])
  }

  const wantsImages = attachments.some((attachment) => attachment.kind === 'image')
  const visionWarning = wantsImages && option?.model.vision === false

  return (
    <div
      className="relative"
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
          'rounded-[20px] border bg-elevated shadow-float transition-[border-color,box-shadow] duration-200',
          dragging ? 'border-accent ring-4 ring-accent/15' : 'border-line-strong focus-within:border-accent/50 focus-within:ring-4 focus-within:ring-accent/10'
        )}
      >
        {attachments.length > 0 ? (
          <PendingAttachments attachments={attachments} onRemove={(id) => setAttachments(key, attachments.filter((item) => item.id !== id))} />
        ) : null}
        <textarea
          ref={inputRef}
          dir="auto"
          rows={1}
          value={text}
          data-testid="composer-input"
          placeholder={activeId ? 'Reply…' : 'Ask anything…'}
          onChange={(event) => setText(key, event.target.value)}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && streaming && activeId) {
              event.preventDefault()
              stop(activeId)
              return
            }
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            const wantsSend = sendOnEnter ? !event.shiftKey : event.ctrlKey || event.metaKey
            if (wantsSend) {
              event.preventDefault()
              void submit()
            }
          }}
          className="selectable block max-h-80 min-h-[52px] w-full resize-none bg-transparent px-4.5 pt-3.5 pb-1 text-[calc(0.9375rem*var(--font-scale,1))] leading-relaxed placeholder:text-subtle"
        />
        <div className="flex items-center gap-1 px-2.5 pt-1 pb-2.5">
          <button
            type="button"
            onClick={() => void pick()}
            title="Attach files (images, PDFs, text)"
            aria-label="Attach files"
            className="flex size-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <Paperclip className="size-4" />
          </button>
          <EffortControl />
          <AgentToggle />
          <PersonaChip />
          <div className="flex-1" />
          {uploading > 0 ? <span className="mr-1 text-[11.5px] text-subtle">Attaching…</span> : null}
          {streaming && activeId ? (
            <button
              type="button"
              onClick={() => stop(activeId)}
              aria-label="Stop generating"
              title="Stop (Esc)"
              className="flex size-8 items-center justify-center rounded-full bg-fg text-bg transition-transform hover:scale-105"
            >
              <Square className="size-3 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!canSend}
              aria-label="Send message"
              data-testid="send-button"
              className="flex size-8 items-center justify-center rounded-full bg-accent text-accent-fg transition-[transform,opacity] hover:scale-105 disabled:scale-100 disabled:opacity-30"
            >
              <ArrowUp className="size-4" strokeWidth={2.5} />
            </button>
          )}
        </div>
      </div>
      {dragging ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-[20px] bg-accent-soft text-[13px] font-medium text-accent">
          Drop files to attach
        </div>
      ) : null}
      {visionWarning ? (
        <p className="mt-2 px-2 text-[12px] text-accent">This model may not accept images. Choose a vision model if the request fails.</p>
      ) : null}
    </div>
  )
}
