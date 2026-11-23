import { ArrowDown, Binary, Bug, ChevronRight, CornerDownLeft, FolderSearch, Plug, ShieldCheck } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { foldsForIds } from '@shared/context'
import { buildChildIndex, siblingsOf } from '@shared/tree'
import { cn } from '@/lib/utils'
import { listModelOptions, projectById, useApp } from '@/store/app'
import { useChat } from '@/store/chat'
import { composerKey, useComposer } from '@/store/composer'
import { useWorkbenchUi } from '@/store/workbench'
import { Composer } from './Composer'
import { MessageItem } from './MessageItem'
import { CompactingNote, FoldBanners, SessionRecap } from './SessionContext'
import { Button, Logo } from './ui'

/** Starting points that reflect what Roar is for: systems, security and backend engineering. */
const STARTERS = [
  {
    icon: Bug,
    label: 'Debug a failure',
    detail: 'Trace a stack trace or unexpected result to its root cause and land a test that reproduces it.',
    prompt: 'Find the root cause of this failure and fix it, with a test that reproduces it: '
  },
  {
    icon: ShieldCheck,
    label: 'Security review',
    detail: 'Audit this project for weaknesses, ranked by severity with file and line evidence.',
    prompt: 'Review this project for security weaknesses, ranked by severity with file and line evidence: '
  },
  {
    icon: Binary,
    label: 'Analyze a binary',
    detail: 'Inspect an executable statically: its structure, imports and anything suspicious.',
    prompt: 'Statically analyze this executable and explain its structure, imports and anything suspicious: '
  },
  {
    icon: FolderSearch,
    label: 'Map the architecture',
    detail: 'Chart the components, data flow and riskiest areas of a codebase.',
    prompt: 'Map the architecture of this codebase: components, data flow and the riskiest areas. '
  }
]

function StarterAccordion() {
  const setText = useComposer((state) => state.setText)
  const focus = useComposer((state) => state.focus)
  const [open, setOpen] = useState<string | null>(null)
  const panelId = useId()

  const insert = (prompt: string): void => {
    setText(composerKey(null), prompt)
    focus(composerKey(null))
  }

  return (
    <div className="mt-3 w-full overflow-hidden rounded-card border border-line bg-elevated" data-testid="starters">
      {STARTERS.map(({ icon: Icon, label, detail, prompt }, position) => {
        const expanded = open === label
        const id = `${panelId}-${position}`
        return (
          <div key={label} className={cn(position > 0 && 'border-t border-line', expanded && 'bg-elevated')}>
            <h2>
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={expanded ? id : undefined}
                onClick={() => setOpen(expanded ? null : label)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-hover/60"
              >
                <Icon className={cn('size-4 shrink-0 text-icon transition-colors duration-150 ease-ui', expanded && 'text-fg')} />
                <span className="min-w-0 flex-1 truncate text-ui">{label}</span>
                <ChevronRight className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150', expanded && 'rotate-90')} />
              </button>
            </h2>
            {expanded ? (
              <div id={id} className="animate-fade-in px-3 pb-2.5">
                <p className="text-secondary leading-relaxed text-muted">{detail}</p>
                <Button variant="secondary" size="sm" className="mt-2" icon={<CornerDownLeft className="size-3.5" />} onClick={() => insert(prompt)}>
                  Insert prompt
                </Button>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function DraftStart({ compact }: { compact: boolean }) {
  const providers = useApp((state) => state.providers)
  const openSettings = useApp((state) => state.openSettings)
  const draftProject = useChat((state) => state.draft.projectId)
  const project = useApp((state) => projectById(state, draftProject))
  const hasModels = listModelOptions(providers).length > 0

  // `my-auto` centres while there is room and stops clipping the top when the tile is shorter
  // than the draft screen, which is exactly the short workbench of a bottom-docked browser.
  return (
    <div className="flex flex-1 flex-col items-center overflow-y-auto px-5 pt-5 pb-[8vh]">
      <div className="my-auto w-full max-w-2xl animate-rise-in">
        <div className={cn('flex flex-col items-center text-center', compact ? 'mb-5' : 'mb-7')}>
          <Logo className={cn('mb-4', compact ? 'size-8' : 'size-10')} />
          <h1 className={cn('font-semibold tracking-tight', compact ? 'text-heading' : 'text-title')}>{hasModels ? 'New session' : 'Welcome to Roar'}</h1>
          <p className="mt-1.5 text-ui text-muted">
            {hasModels
              ? project
                ? `Working in ${project.name}${project.rootPath ? '' : ' (no folder)'}.`
                : 'Describe the task. The agent works on this computer and shows its evidence.'
              : 'Connect a model provider to start a session.'}
          </p>
        </div>

        {hasModels ? (
          <div>
            <Composer session={null} autoFocus />
            {compact ? null : <StarterAccordion />}
          </div>
        ) : (
          <div className="mx-auto max-w-md rounded-card border border-line bg-elevated p-6 text-center shadow-float">
            <span className="mx-auto mb-4 flex size-10 items-center justify-center rounded-card bg-control text-icon">
              <Plug className="size-5" />
            </span>
            <h2 className="text-title font-semibold">Bring any model</h2>
            <p className="mt-1.5 text-ui leading-relaxed text-muted">
              Anthropic, OpenAI, Gemini, OpenRouter, Groq, Mistral, local models through Ollama or LM Studio — or any endpoint that speaks one of
              their APIs.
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

function Loading() {
  return (
    <div className="flex flex-1 flex-col gap-3 px-5 py-6" aria-busy="true">
      <span className="sr-only">Loading session…</span>
      <div className="skeleton h-4 w-2/5" aria-hidden="true" />
      <div className="skeleton h-3 w-4/5" aria-hidden="true" />
      <div className="skeleton h-3 w-3/5" aria-hidden="true" />
      <div className="mt-2 flex justify-end">
        <div className="skeleton h-10 w-1/2 rounded-composer" aria-hidden="true" />
      </div>
      <div className="skeleton h-3 w-5/6" aria-hidden="true" />
      <div className="skeleton h-3 w-2/3" aria-hidden="true" />
    </div>
  )
}

/**
 * One session: its thread, following the output while it streams, and its
 * composer. `compact` drops the starter suggestions when the tile is small.
 */
export function SessionView({ session, compact = false }: { session: string | null; compact?: boolean }) {
  const conversation = useChat((state) => (session ? state.conversations[session] : undefined))
  const busy = useChat((state) => (session ? state.streaming[session] !== undefined : false))
  const compacting = useChat((state) => (session ? state.compacting[session] === true : false))
  const structure = useChat((state) => state.structure)
  const load = useChat((state) => state.load)
  const scrollRequest = useWorkbenchUi((state) => (state.scrollRequest?.session === session ? state.scrollRequest : null))
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)

  const [missing, setMissing] = useState<string | null>(null)
  useEffect(() => {
    if (!session || conversation) return
    let alive = true
    void load(session).then((found) => alive && !found && setMissing(session))
    return () => {
      alive = false
    }
  }, [session, conversation, load])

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
  const recapValid = conversation?.recap !== undefined && (conversation.recapLeaf === undefined || threadIds.includes(conversation.recapLeaf))
  const index = useMemo(() => (conversation ? buildChildIndex(conversation) : null), [conversation?.id, structure])
  const last = thread[thread.length - 1]
  const followKey = `${thread.length}:${last?.content.length ?? 0}:${last?.reasoning?.length ?? 0}:${last?.status ?? ''}`

  // A newly shown session starts at its latest message.
  useLayoutEffect(() => {
    stickRef.current = true
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [session, conversation === undefined])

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

  // The activity list asked to see a tool call: bring it into view and mark it briefly.
  useEffect(() => {
    if (!scrollRequest) return
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-call-id="${CSS.escape(scrollRequest.callId)}"]`)
    if (!target) return
    stickRef.current = false
    target.scrollIntoView({ block: 'center', behavior: 'smooth' })
    target.dataset.flash = 'true'
    const timer = window.setTimeout(() => delete target.dataset.flash, 1400)
    return () => window.clearTimeout(timer)
  }, [scrollRequest])

  if (session === null) return <DraftStart compact={compact} />
  if (missing === session && !conversation) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-ui text-muted" role="alert">
        This session could not be loaded. Its file may have been removed. Close the tile to continue.
      </div>
    )
  }
  if (!conversation || !index) return <Loading />

  return (
    <div key={conversation.id} className="relative flex min-h-0 animate-fade-in flex-1 flex-col">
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
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 px-5 pt-5 pb-8">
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

      <div className="relative px-4 pb-3">
        <div className="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-gradient-to-t from-bg to-transparent" />
        <button
          type="button"
          aria-label="Scroll to the latest message"
          tabIndex={atBottom ? -1 : 0}
          onClick={() => {
            stickRef.current = true
            scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
          }}
          className={cn(
            'absolute -top-11 left-1/2 z-10 flex size-7 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-elevated text-icon shadow-pop transition-[opacity,transform,color,background-color] duration-150 ease-ui hover:bg-hover hover:text-fg',
            atBottom ? 'pointer-events-none translate-y-2 opacity-0' : 'opacity-100'
          )}
        >
          <ArrowDown className="size-4" />
        </button>
        <div className="mx-auto w-full max-w-3xl">
          {compacting ? <CompactingNote /> : recapValid ? <SessionRecap text={conversation.recap!} /> : null}
          <Composer session={conversation.id} />
        </div>
      </div>
    </div>
  )
}
