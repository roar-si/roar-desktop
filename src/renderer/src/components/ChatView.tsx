import { ArrowDown, BookOpen, Code, Lightbulb, Mail, Plug } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { foldsForIds } from '@shared/context'
import { buildChildIndex, siblingsOf } from '@shared/tree'
import { cn, greeting } from '@/lib/utils'
import { listModelOptions, useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { NEW_CHAT_KEY, useComposer } from '@/store/composer'
import { Composer } from './Composer'
import { MessageItem } from './MessageItem'
import { CompactingNote, FoldBanners, SessionRecap } from './SessionContext'
import { Button, Logo } from './ui'

const SUGGESTIONS = [
  { icon: Code, label: 'Write code', prompt: 'Write a TypeScript function that ' },
  { icon: Lightbulb, label: 'Brainstorm', prompt: 'Give me ten unexpected ideas for ' },
  { icon: BookOpen, label: 'Explain a concept', prompt: 'Explain, step by step and with an example, how ' },
  { icon: Mail, label: 'Draft a message', prompt: 'Draft a short, friendly message to ' }
]

function EmptyState() {
  const providers = useApp((state) => state.providers)
  const openSettings = useApp((state) => state.openSettings)
  const setText = useComposer((state) => state.setText)
  const focus = useComposer((state) => state.focus)
  const hasModels = listModelOptions(providers).length > 0

  return (
    <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-[12vh]">
      <div className="w-full max-w-2xl animate-rise-in">
        <div className="mb-8 flex flex-col items-center text-center">
          <Logo className="mb-5 size-11" />
          <h1 className="text-[28px] font-semibold tracking-tight">{greeting()}</h1>
          <p className="mt-1.5 text-[14px] text-muted">
            {hasModels ? 'What would you like to work on?' : 'Connect a model provider to start chatting.'}
          </p>
        </div>

        {hasModels ? (
          <>
            <Composer autoFocus />
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {SUGGESTIONS.map(({ icon: Icon, label, prompt }) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    setText(NEW_CHAT_KEY, prompt)
                    focus()
                  }}
                  className="flex h-8.5 items-center gap-2 rounded-full border border-line px-3.5 text-[12.5px] text-muted transition-colors hover:border-line-strong hover:bg-hover hover:text-fg"
                >
                  <Icon className="size-3.5" />
                  {label}
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="mx-auto max-w-md rounded-2xl border border-line bg-elevated p-6 text-center shadow-float">
            <span className="mx-auto mb-4 flex size-10 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <Plug className="size-5" />
            </span>
            <h2 className="text-[15px] font-semibold">Bring any model</h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-muted">
              Anthropic, OpenAI, Gemini, OpenRouter, Groq, Mistral, local models through Ollama or LM Studio — or any endpoint that
              speaks one of their APIs.
            </p>
            <Button variant="primary" className="mt-5" onClick={() => openSettings('providers')} data-testid="connect-provider">
              Connect a provider
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

export function ChatView() {
  const activeId = useChat((state) => state.activeId)
  const conversation = useChat((state) => (state.activeId ? state.conversations[state.activeId] : undefined))
  const busy = useChat((state) => (state.activeId ? state.streaming[state.activeId] !== undefined : false))
  const compacting = useChat((state) => (state.activeId ? state.compacting[state.activeId] === true : false))
  const structure = useChat((state) => state.structure)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)

  // Streaming updates the conversation object on every flushed delta. The
  // thread's shape only changes when messages are added or removed, so the path
  // walk and the child index are keyed on that instead. Content is read from the
  // current conversation below, so text still appears as it streams.
  const threadIds = useMemo(() => {
    if (!conversation) return []
    const ids: string[] = []
    const seen = new Set<string>()
    let cursor = conversation.leafId
    while (cursor !== null) {
      const message = conversation.messages[cursor]
      if (!message || seen.has(cursor)) break
      seen.add(cursor)
      ids.push(cursor)
      cursor = message.parentId
    }
    return ids.reverse()
  }, [conversation?.id, conversation?.leafId, structure])

  const thread = useMemo(
    () => threadIds.map((id) => conversation?.messages[id]).filter((message): message is NonNullable<typeof message> => message !== undefined),
    [threadIds, conversation]
  )
  const folds = useMemo(() => foldsForIds(threadIds, conversation?.folds), [threadIds, conversation?.folds])
  // The recap describes the branch it was written on; switching branches hides
  // it until that branch's turn finishes and writes its own.
  const recapValid =
    conversation?.recap !== undefined &&
    (conversation.recapLeaf === undefined || threadIds.includes(conversation.recapLeaf))
  const index = useMemo(
    () => (conversation ? buildChildIndex(conversation) : null),
    [conversation?.id, structure]
  )
  const last = thread[thread.length - 1]
  const followKey = `${thread.length}:${last?.content.length ?? 0}:${last?.reasoning?.length ?? 0}:${last?.status ?? ''}`

  // A newly opened chat starts at its latest message.
  useLayoutEffect(() => {
    stickRef.current = true
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [activeId])

  // Follow streaming output, unless the reader has scrolled up.
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element && stickRef.current) element.scrollTop = element.scrollHeight
  }, [followKey])

  // Sending a message always brings the view back down.
  useEffect(() => {
    if (last?.role === 'user' || (last?.status === 'streaming' && last.content.length === 0)) {
      stickRef.current = true
      const element = scrollRef.current
      if (element) element.scrollTo({ top: element.scrollHeight })
    }
  }, [last?.id, last?.role, last?.status, last?.content.length])

  if (!conversation || thread.length === 0 || !index) return <EmptyState />

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget
          const distance = element.scrollHeight - element.scrollTop - element.clientHeight
          stickRef.current = distance < 80
          setAtBottom(distance < 80)
        }}
        className="min-h-0 flex-1 overflow-y-auto"
        data-testid="message-list"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-6 pt-6 pb-10">
          {folds.length > 0 ? <FoldBanners folds={folds} /> : null}
          {thread.map((message, position) => (
            <MessageItem
              key={message.id}
              conversationId={conversation.id}
              message={message}
              siblings={siblingsOf(conversation, index, message.id)}
              isLast={position === thread.length - 1}
              busy={busy}
            />
          ))}
        </div>
      </div>

      <div className="relative px-6 pb-5">
        <div className="pointer-events-none absolute inset-x-0 -top-8 h-8 bg-gradient-to-t from-bg to-transparent" />
        <button
          type="button"
          aria-label="Scroll to the latest message"
          onClick={() => {
            stickRef.current = true
            scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
          }}
          className={cn(
            'absolute -top-12 left-1/2 z-10 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-elevated text-muted shadow-pop transition-all duration-200 hover:text-fg',
            atBottom ? 'pointer-events-none translate-y-2 opacity-0' : 'opacity-100'
          )}
        >
          <ArrowDown className="size-4" />
        </button>
        <div className="mx-auto w-full max-w-3xl">
          {compacting ? <CompactingNote /> : recapValid ? <SessionRecap text={conversation.recap!} /> : null}
          <Composer />
          <p className="mt-2 text-center text-[11px] text-subtle">AI can make mistakes. Check important information.</p>
        </div>
      </div>
    </div>
  )
}
