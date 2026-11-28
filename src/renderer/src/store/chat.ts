import { create } from 'zustand'
import {
  cleanRecap,
  contextBudget,
  estimateMessageTokens,
  foldsForPath,
  measureSession,
  planFold,
  recapTranscript
} from '@shared/context'
import {
  DEFAULT_PARAMS,
  type AnalysisReport,
  type Attachment,
  type ChatEvent,
  type ChatParams,
  type ChatRequestMessage,
  type ContextFold,
  type Conversation,
  type ConversationMeta,
  type Message,
  type ModelRef,
  type ApprovalRequest,
  type ReviewFile
} from '@shared/schemas'
import { withDecision } from '@shared/review'
import { buildChildIndex, collectSubtree, deepestLeaf, pathTo, siblingsOf } from '@shared/tree'
import { analysisChatMessage, analysisSystemPrompt } from '@/lib/analysisFormat'
import { summarizeFold } from '@/lib/compaction'
import { api, errorMessage, logError, uid } from '@/lib/utils'
import { activeProject, findModel, listModelOptions, modelDisplayName, projectById, useApp } from './app'

/** Settings a chat carries; a not-yet-started chat keeps them in `draft`. */
export interface ChatConfig {
  model: ModelRef | null
  systemPrompt: string
  personaId: string | null
  projectId: string | null
  params: ChatParams
  /** The model can use tools on this computer (files and shells). */
  agent: boolean
}

interface ActiveStream {
  requestId: string
  conversationId: string
  messageId: string
  startedAt: number
  firstTokenAt: number | null
  text: string
  reasoning: string
  /** Writes the turn's progress to disk periodically, while the app is running. */
  saveTimer: number | null
  /** The turn changed since its last save. */
  dirty: boolean
}

/** A destructive command waiting for the user, and the reply that asked. */
export interface PendingApproval {
  requestId: string
  /** The session that asked; its composer hosts the inline approval. */
  conversationId: string
  request: ApprovalRequest
}

interface ChatStore {
  metas: ConversationMeta[]
  conversations: Record<string, Conversation>
  activeId: string | null
  draft: ChatConfig
  /** conversationId → requestId for every reply currently being generated. */
  streaming: Record<string, string>
  /** conversationId → true while earlier messages are being folded into a summary. */
  compacting: Record<string, boolean>
  /** conversationId → what verification is running right now (checks take a while). */
  verifying: Record<string, string>
  /** Destructive commands waiting for the user's answer, oldest first. */
  approvals: PendingApproval[]
  /**
   * Bumped whenever a conversation's message tree changes shape (messages added
   * or removed, or a conversation replaced from disk). Streamed text does not
   * bump it, so views can memoize the thread's structure without recomputing on
   * every delta.
   */
  structure: number
  /**
   * The session the draft most recently became. The workbench puts it in the
   * draft's tile, wherever focus is by then.
   */
  promotedDraft: string | null

  init(): Promise<void>
  refreshList(): Promise<void>
  /** Loads a session without showing it (a tile restored from the last launch). */
  load(id: string): Promise<boolean>
  open(id: string): Promise<void>
  newChat(): void
  /** Shows the draft as it is, without starting it over. */
  focusDraft(): void
  /** Writes every reply still streaming to disk, for when the window goes away. */
  flushProgress(): void
  /** Sends into `target` (a session, or null for the draft), whichever session is focused. */
  send(text: string, attachments: Attachment[], target: string | null): Promise<boolean>
  /** Records the reader's decision on one file of a reply's review, and saves it with the session. */
  setReviewDecision(conversationId: string, messageId: string, path: string, decision: ReviewFile['decision']): void
  /** Opens a fresh chat that asks the model to explain a static analysis report. */
  startAnalysisChat(report: AnalysisReport): Promise<void>
  stop(conversationId: string): void
  /** Answers a destructive command's approval request. */
  approve(approvalId: string, approved: boolean): void
  regenerate(conversationId: string, assistantId: string, model?: ModelRef): Promise<void>
  editAndResend(conversationId: string, userMessageId: string, text: string): Promise<void>
  selectSibling(conversationId: string, messageId: string, step: -1 | 1): void
  deleteMessage(conversationId: string, messageId: string): void
  /** Changes a session's settings: `target`, or the focused session when omitted. */
  updateConfig(patch: Partial<ChatConfig>, target?: string | null): void
  rename(id: string, title: string): void
  togglePin(id: string): void
  /** Retires the "restored from a backup" banner of a session, saved with it. */
  acknowledgeRecovery(id: string): void
  remove(id: string): Promise<void>
  removeAll(): Promise<void>
}

const streams = new Map<string, ActiveStream>()
let flushHandle: number | null = null
/**
 * How often a reply being generated is written to disk. A crash, a power loss
 * or a forced quit then keeps everything the model had produced up to the last
 * save instead of losing the whole turn.
 */
const STREAM_SAVE_INTERVAL_MS = 1_500

function defaultDraft(): ChatConfig {
  const { settings, providers } = useApp.getState()
  const preferred = findModel(providers, settings.defaultModel)
  const fallback = listModelOptions(providers)[0]
  // A new chat started inside a project inherits the project's instructions.
  const project = activeProject(useApp.getState())
  return {
    model: preferred?.ref ?? fallback?.ref ?? null,
    systemPrompt: project && project.instructions.trim().length > 0 ? project.instructions : settings.defaultSystemPrompt,
    personaId: null,
    projectId: project?.id ?? null,
    params: { ...DEFAULT_PARAMS },
    agent: settings.agentByDefault
  }
}

/** Recorded for a tool call that never reported a result. */
const INTERRUPTED = 'Interrupted before it finished.'

function settleCalls(message: Message): Message {
  if (!message.rounds?.some((round) => round.calls.some((call) => call.output === undefined))) return message
  return {
    ...message,
    rounds: message.rounds.map((round) => ({
      ...round,
      calls: round.calls.map((call) => (call.output === undefined ? { ...call, output: INTERRUPTED, isError: true } : call))
    }))
  }
}

function upsertMeta(metas: ConversationMeta[], meta: ConversationMeta): ConversationMeta[] {
  return [meta, ...metas.filter((item) => item.id !== meta.id)].sort((a, b) => b.updatedAt - a.updatedAt)
}

function titleFromPrompt(text: string, attachments: Attachment[]): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length === 0) return attachments[0]?.name ?? 'New chat'
  return clean.length > 60 ? `${clean.slice(0, 57)}…` : clean
}

function cleanTitle(raw: string): string {
  const firstLine = raw.split('\n').find((line) => line.trim().length > 0) ?? ''
  return firstLine
    .replace(/^#+\s*/, '')
    .replace(/^title:\s*/i, '')
    .replace(/^["'“”‘’*_`]+|["'“”‘’*_`.]+$/g, '')
    .trim()
    .slice(0, 80)
}

/** The messages a provider needs to produce the reply that follows `leafId`. */
function historyFor(conversation: Conversation, leafId: string): ChatRequestMessage[] {
  const history: ChatRequestMessage[] = []
  for (const message of pathTo(conversation, leafId)) {
    const attachments = message.role === 'user' ? (message.attachments ?? []) : []
    const rounds = message.role === 'assistant' ? (settleCalls(message).rounds ?? []) : []
    // Failed or stopped-before-output replies carry nothing a model can use.
    if (message.content.trim().length === 0 && attachments.length === 0 && rounds.length === 0) continue
    history.push({
      id: message.id,
      role: message.role,
      content: message.content,
      attachments: attachments.length > 0 ? attachments : undefined,
      rounds: rounds.length > 0 ? rounds : undefined,
      native: message.role === 'assistant' ? message.native : undefined
    })
  }
  return history
}

/** Marks one tool call in a reply as cleared from the model's context. */
function markCleared(message: Message, round: number, call: number, outputPath: string): Message {
  const target = message.rounds?.[round]?.calls[call]
  if (!target || !message.rounds) return message
  return {
    ...message,
    rounds: message.rounds.map((item, roundIndex) =>
      roundIndex !== round ? item : { ...item, calls: item.calls.map((entry, callIndex) => (callIndex === call ? { ...entry, cleared: true, outputPath } : entry)) }
    )
  }
}

export const useChat = create<ChatStore>((set, get) => {
  /** Saves run one at a time per chat, so an older snapshot never overwrites a newer one. */
  const persistChains = new Map<string, Promise<void>>()
  /** Summaries are long; a chat runs at most one compaction at a time. */
  const compactingJobs = new Map<string, Promise<void>>()
  /**
   * Sends are serialized per chat, so a send that waited on a fold starts its
   * own turn. The key is the chat id, or '' for the not-yet-started draft.
   */
  const sendQueues = new Map<string, Promise<void>>()
  /** A failed or pointless attempt is not retried on every turn. */
  const compactAttempts = new Map<string, number>()
  /** One recap per finished turn: the leaf is the assistant reply's id. */
  const recappedLeaves = new Map<string, string>()
  const recapTimers = new Map<string, number>()

  const persist = (conversationId: string): Promise<void> => {
    const previous = persistChains.get(conversationId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const conversation = get().conversations[conversationId]
      if (!conversation) return
      try {
        const meta = await api.conversations.save(conversation)
        set((state) => ({ metas: upsertMeta(state.metas, meta) }))
      } catch (error) {
        logError('conversations.save', error)
        useApp.getState().toast('error', `Could not save this chat: ${errorMessage(error)}`)
      }
    })
    persistChains.set(conversationId, next)
    void next.finally(() => {
      if (persistChains.get(conversationId) === next) persistChains.delete(conversationId)
    })
    return next
  }

  const mutate = (conversationId: string, change: (conversation: Conversation) => Conversation): void => {
    set((state) => {
      const current = state.conversations[conversationId]
      if (!current) return state
      return { conversations: { ...state.conversations, [conversationId]: change(current) } }
    })
  }

  /**
   * Startup recovery is reported once, plainly: a restored session is not the
   * original file, and messages made after its backup may be missing. The
   * session itself carries a banner with the details; this is the heads-up.
   */
  const announceRecovery = async (): Promise<void> => {
    try {
      for (const event of await api.conversations.recoveryEvents()) {
        if (event.type === 'recovered') {
          const first = event.items[0]
          if (!first) continue
          useApp.getState().toast(
            'info',
            event.items.length === 1
              ? `"${first.title}" was restored from a backup made ${new Date(first.backupAt).toLocaleString()}. Messages made after it may be missing.`
              : `${event.items.length} sessions were restored from backups. Messages made after each backup may be missing.`
          )
        } else {
          const first = event.items[0]
          if (!first) continue
          useApp.getState().toast(
            'error',
            event.items.length === 1
              ? `A session file was damaged and no backup could restore it. The original was kept at ${first.damagedFile ?? 'the data folder'}.`
              : `${event.items.length} session files were damaged and no backup could restore them. The originals were kept in the data folder.`
          )
        }
      }
    } catch (error) {
      logError('conversations.recoveryEvents', error)
    }
  }

  /** Records a change to a message tree so views rebuild their thread indexes. */
  const bumpStructure = (): void => {
    set((state) => ({ structure: state.structure + 1 }))
  }

  const patchMessage = (conversationId: string, messageId: string, patch: (message: Message) => Message): void => {
    mutate(conversationId, (conversation) => {
      const message = conversation.messages[messageId]
      if (!message) return conversation
      return { ...conversation, messages: { ...conversation.messages, [messageId]: patch(message) } }
    })
  }

  /** Moves buffered deltas into the store at most once per animation frame. */
  const flushStreams = (): void => {
    flushHandle = null
    for (const stream of streams.values()) {
      if (stream.text.length === 0 && stream.reasoning.length === 0) continue
      const { text, reasoning } = stream
      stream.text = ''
      stream.reasoning = ''
      stream.dirty = true
      patchMessage(stream.conversationId, stream.messageId, (message) => ({
        ...message,
        content: message.content + text,
        reasoning: reasoning ? (message.reasoning ?? '') + reasoning : message.reasoning
      }))
    }
  }

  /**
   * Saves a reply that is still streaming, at most every STREAM_SAVE_INTERVAL_MS.
   * Each save carries the message in its `streaming` state, which is what makes
   * the main process settle it as interrupted rather than lost if the app closes
   * without the turn ever finishing. The reply's content, reasoning, tool calls
   * and results all travel with the conversation, so nothing it had produced is
   * dropped.
   */
  const saveProgress = (stream: ActiveStream): void => {
    if (stream.saveTimer !== null) return
    stream.saveTimer = window.setTimeout(() => {
      stream.saveTimer = null
      if (streams.get(stream.requestId) !== stream || !stream.dirty) return
      stream.dirty = false
      void persist(stream.conversationId)
    }, STREAM_SAVE_INTERVAL_MS)
  }

  const stopProgress = (stream: ActiveStream): void => {
    if (stream.saveTimer === null) return
    window.clearTimeout(stream.saveTimer)
    stream.saveTimer = null
  }

  /**
   * Writes every reply still streaming to disk right now. Used when the window
   * is going away (a quit, a reload), so the last moments of a turn are not
   * lost to the interval, and on `pagehide` even when the app is being torn down
   * without a clean shutdown. The messages keep their `streaming` status; the
   * main process settles them as interrupted on the next load.
   */
  const flushProgress = (): void => {
    for (const stream of streams.values()) {
      stopProgress(stream)
      if (!stream.dirty) continue
      stream.dirty = false
      void persist(stream.conversationId)
    }
  }

  const scheduleFlush = (): void => {
    flushHandle ??= window.requestAnimationFrame(flushStreams)
  }

  const setVerifying = (conversationId: string, text: string | null): void => {
    set((state) => {
      if (text === null) {
        if (!(conversationId in state.verifying)) return state
        const { [conversationId]: _done, ...rest } = state.verifying
        return { verifying: rest }
      }
      return { verifying: { ...state.verifying, [conversationId]: text } }
    })
  }

  const finishStream = (stream: ActiveStream, patch: (message: Message) => Message): void => {
    if (flushHandle !== null) window.cancelAnimationFrame(flushHandle)
    flushStreams()
    stopProgress(stream)
    streams.delete(stream.requestId)
    setVerifying(stream.conversationId, null)
    // A stop or failure must not leave an approval dialog for this stream's
    // command that can no longer run. Another chat may still be streaming with
    // its own approval pending, so only this stream's entries are removed.
    set((state) => {
      const remaining = state.approvals.filter((item) => item.requestId !== stream.requestId)
      return remaining.length === state.approvals.length ? state : { approvals: remaining }
    })
    const durationMs = Date.now() - stream.startedAt
    const firstTokenMs = stream.firstTokenAt === null ? undefined : stream.firstTokenAt - stream.startedAt
    patchMessage(stream.conversationId, stream.messageId, (message) => patch({ ...message, durationMs, firstTokenMs }))
    mutate(stream.conversationId, (conversation) => ({ ...conversation, updatedAt: Date.now() }))
    set((state) => {
      const { [stream.conversationId]: _finished, ...rest } = state.streaming
      return { streaming: rest }
    })
    void persist(stream.conversationId).then(() => maybeGenerateTitle(stream.conversationId))
    scheduleRecap(stream.conversationId)
    void compactIfNeeded(stream.conversationId, get().conversations[stream.conversationId]?.leafId ?? null)
  }

  const handleEvent = (event: ChatEvent): void => {
    const stream = streams.get(event.requestId)
    if (!stream) return
    switch (event.type) {
      case 'text':
        stream.firstTokenAt ??= Date.now()
        stream.text += event.delta
        stream.dirty = true
        scheduleFlush()
        saveProgress(stream)
        break
      case 'reasoning':
        stream.firstTokenAt ??= Date.now()
        stream.reasoning += event.delta
        stream.dirty = true
        scheduleFlush()
        saveProgress(stream)
        break
      case 'usage':
        patchMessage(stream.conversationId, stream.messageId, (message) => ({
          ...message,
          usage: { ...message.usage, ...event.usage }
        }))
        break
      case 'round':
        // The text streamed so far belongs to this step; the next step starts empty.
        if (flushHandle !== null) window.cancelAnimationFrame(flushHandle)
        flushStreams()
        stream.dirty = true
        patchMessage(stream.conversationId, stream.messageId, (message) => ({
          ...message,
          content: '',
          reasoning: undefined,
          rounds: [
            ...(message.rounds ?? []),
            {
              text: message.content,
              reasoning: message.reasoning || undefined,
              calls: event.calls.map((call) => ({ ...call })),
              ...(event.native ? { native: event.native } : {})
            }
          ]
        }))
        saveProgress(stream)
        break
      case 'tool_result':
        stream.dirty = true
        patchMessage(stream.conversationId, stream.messageId, (message) => ({
          ...message,
          rounds: message.rounds?.map((round) => ({
            ...round,
            calls: round.calls.map((call) =>
              call.id === event.id && call.output === undefined
                ? {
                    ...call,
                    output: event.output,
                    isError: event.isError,
                    ...(event.outputPath ? { outputPath: event.outputPath } : {}),
                    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
                    ...(event.verification ? { verification: event.verification } : {}),
                    ...(event.images ? { images: event.images } : {})
                  }
                : call
            )
          }))
        }))
        // A long tool call is the most likely moment to crash or be closed, and
        // its result is the part a later turn would most need.
        saveProgress(stream)
        break
      case 'gate':
        // The model ended its turn with work that was not established: that turn
        // and Roar's message back to it form a round, and the next step starts empty.
        if (flushHandle !== null) window.cancelAnimationFrame(flushHandle)
        flushStreams()
        stream.dirty = true
        patchMessage(stream.conversationId, stream.messageId, (message) => ({
          ...message,
          content: '',
          reasoning: undefined,
          rounds: [
            ...(message.rounds ?? []),
            {
              text: message.content,
              reasoning: message.reasoning || undefined,
              calls: [],
              gate: { cycle: event.cycle, message: event.message, ...(event.run ? { run: event.run } : {}) },
              ...(event.native ? { native: event.native } : {})
            }
          ]
        }))
        saveProgress(stream)
        break
      case 'verify_status':
        setVerifying(stream.conversationId, event.text)
        break
      case 'approval':
        set((state) => ({
          approvals: [
            ...state.approvals.filter((item) => item.request.id !== event.request.id),
            { requestId: event.requestId, conversationId: stream.conversationId, request: event.request }
          ]
        }))
        break
      case 'approval_done':
        set((state) => ({ approvals: state.approvals.filter((item) => item.request.id !== event.id) }))
        if (!event.approved) useApp.getState().toast('info', `Command not run: ${event.reason ?? 'not approved'}.`)
        break
      case 'instructions':
        // Which project instruction files apply (never their text), shown under the reply.
        patchMessage(stream.conversationId, stream.messageId, (message) => ({ ...message, instructions: event.applied }))
        break
      case 'context':
        // Recorded on the calls themselves, so every later request sends the same notes.
        for (const entry of event.cleared) {
          patchMessage(stream.conversationId, entry.messageId ?? stream.messageId, (message) => markCleared(message, entry.round, entry.call, entry.outputPath))
        }
        api.app.log('info', `Cleared ${event.cleared.length} tool result(s) from the model's context (~${event.tokensBefore} → ~${event.tokensAfter} tokens)`)
        break
      case 'done':
        finishStream(stream, (message) => ({
          ...settleCalls(message),
          status: 'complete',
          finishReason: event.finishReason,
          finishDetail: event.detail,
          ...(event.native ? { native: event.native } : {}),
          ...(event.verification ? { verification: event.verification } : {})
        }))
        break
      case 'error':
        finishStream(stream, (message) => ({
          ...settleCalls(message),
          status: 'error',
          error: event.message,
          ...(event.verification ? { verification: event.verification } : {})
        }))
        break
    }
  }

  /** Names a chat after its first exchange, using the model that answered. */
  const maybeGenerateTitle = async (conversationId: string): Promise<void> => {
    const conversation = get().conversations[conversationId]
    if (!conversation || conversation.titleLocked || !useApp.getState().settings.autoTitle) return
    const thread = pathTo(conversation, conversation.leafId)
    const [first, reply] = thread
    if (thread.length !== 2 || !first || !reply || reply.status !== 'complete' || !reply.model) return
    if (reply.content.trim().length === 0 || first.content.trim().length === 0) return
    mutate(conversationId, (current) => ({ ...current, titleLocked: true }))
    try {
      const raw = await api.chat.complete({
        requestId: `title-${uid()}`,
        providerId: reply.model.providerId,
        modelId: reply.model.modelId,
        system:
          'You write titles for chat conversations. Reply with only the title: 3 to 6 words, in the language of the conversation, no quotes and no trailing punctuation.',
        messages: [
          {
            role: 'user',
            content: `Write a title for this conversation.\n\n<user>\n${first.content.slice(0, 1500)}\n</user>\n\n<assistant>\n${reply.content.slice(0, 1500)}\n</assistant>`
          }
        ],
        params: { ...DEFAULT_PARAMS }
      })
      const title = cleanTitle(raw)
      if (title.length === 0 || !get().conversations[conversationId]) return
      mutate(conversationId, (current) => ({ ...current, title }))
    } catch (error) {
      // The prompt-derived title stays; a failed title is not worth interrupting the user.
      api.app.log('warn', `Title generation failed: ${errorMessage(error)}`)
    }
    await persist(conversationId)
  }

  /** A completion request that writes a summary, using the chat's own model. */
  const summaryWriter = (ref: ModelRef) => async (system: string, user: string): Promise<string> =>
    api.chat.complete({
      requestId: `fold-${uid()}`,
      providerId: ref.providerId,
      modelId: ref.modelId,
      system,
      messages: [{ role: 'user', content: user }],
      params: { ...DEFAULT_PARAMS, maxTokens: 4096 }
    })

  /**
   * Folds the oldest unfolded part of a branch into a running summary once the
   * request it would produce reaches the model's threshold. Originals are kept;
   * only the next request changes.
   */
  const compactIfNeeded = async (conversationId: string, leafId: string | null, model?: ModelRef): Promise<void> => {
    const running = compactingJobs.get(conversationId)
    if (running) {
      await running
      return
    }
    if (!useApp.getState().settings.autoCompact || leafId === null) return
    const conversation = get().conversations[conversationId]
    if (!conversation) return
    const option = findModel(useApp.getState().providers, model ?? conversation.model)
    if (!option) return
    const budget = contextBudget(option.model.contextWindow)
    if (measureSession(conversation, leafId).context < budget.threshold) return
    const lastAttempt = compactAttempts.get(conversationId) ?? 0
    if (Date.now() - lastAttempt < 20_000) return

    // Decide what would be folded before a job exists. A turn with nothing worth
    // folding must return here: a job created only to return early would leave a
    // resolved entry in the map, and every later attempt would await it forever.
    const plan = planFold(pathTo(conversation, leafId), conversation.folds, budget.keep)
    if (!plan) return
    const extended = plan.foldId ? conversation.folds?.find((fold) => fold.id === plan.foldId) : undefined
    const messages = plan.messageIds
      .map((id) => conversation.messages[id])
      .filter((message): message is Message => message !== undefined)
    if (messages.length === 0) return
    compactAttempts.set(conversationId, Date.now())

    const job = (async () => {
      set((state) => ({ compacting: { ...state.compacting, [conversationId]: true } }))
      try {
        const summary = await summarizeFold(
          summaryWriter(option.ref),
          extended?.summary ?? '',
          messages,
          option.model.contextWindow
        )
        if (summary.trim().length === 0) return

        // The chat may have changed while the summary was written: messages can
        // be gone and the fold being extended may have been dropped with them.
        // Re-derive it from the current state, keep only live ids, and start a
        // fresh fold when the old one is gone, so the summary is never discarded.
        const latest = get().conversations[conversationId]
        if (!latest) return
        const present = plan.messageIds.filter((id) => latest.messages[id] !== undefined)
        if (present.length === 0) return
        const target = plan.foldId ? latest.folds?.find((fold) => fold.id === plan.foldId) : undefined
        const added = present.filter((id) => !target?.messageIds.includes(id))
        if (added.length === 0) return
        const tokens = added.reduce((sum, id) => sum + estimateMessageTokens(latest.messages[id]!), 0)
        const fold: ContextFold = {
          id: target?.id ?? uid(),
          messageIds: target ? [...target.messageIds, ...added] : added,
          summary,
          tokens: (target?.tokens ?? 0) + tokens,
          createdAt: Date.now()
        }
        // Folding changes what the model is sent, not the chat itself: the list
        // order and its "last updated" time stay tied to real messages.
        mutate(conversationId, (current) => {
          const folds = current.folds ?? []
          return {
            ...current,
            folds: target ? folds.map((item) => (item.id === fold.id ? fold : item)) : [...folds, fold]
          }
        })
        await persist(conversationId)
        api.app.log('info', `Folded ${added.length} message${added.length === 1 ? '' : 's'} (${fold.tokens} tokens) in ${conversationId}`)
      } catch (error) {
        api.app.log('warn', `Context compaction failed: ${errorMessage(error)}`)
      } finally {
        set((state) => {
          const { [conversationId]: _done, ...rest } = state.compacting
          return { compacting: rest }
        })
      }
    })()
    compactingJobs.set(conversationId, job)
    const cleanup = (): void => {
      if (compactingJobs.get(conversationId) === job) compactingJobs.delete(conversationId)
    }
    void job.then(cleanup, cleanup)
    await job
  }

  /**
   * A turn has finished (or the session went idle). One recap per finished
   * turn, on the model that answered it, shown above the composer.
   */
  const generateRecap = async (conversationId: string): Promise<void> => {
    if (!useApp.getState().settings.autoRecap) return
    const conversation = get().conversations[conversationId]
    if (!conversation || get().streaming[conversationId]) return
    const leafId = conversation.leafId
    if (leafId === null) return
    const reply = conversation.messages[leafId]
    if (!reply || reply.role !== 'assistant' || reply.status === 'streaming') return
    // A turn that produced nothing (a failure before the first token) changes
    // nothing worth recapping, and the provider is likely still down.
    if (reply.content.trim().length === 0 && (reply.rounds ?? []).length === 0) return
    // One recap per finished turn, across app restarts too.
    if (conversation.recapLeaf === leafId) return
    if (recappedLeaves.get(conversationId) === leafId) return
    // The provider may have no model for this turn; that is not the turn's
    // fault, so nothing is claimed and the next idle moment tries again.
    const option = findModel(useApp.getState().providers, reply.model ?? conversation.model)
    if (!option) return
    recappedLeaves.set(conversationId, leafId)
    const claim = (): boolean => recappedLeaves.get(conversationId) === leafId
    const release = (): void => {
      if (claim()) recappedLeaves.delete(conversationId)
    }
    const path = pathTo(conversation, leafId)
    // Folded spans contribute their running summaries, so the recap covers the
    // whole session while remaining small.
    const folded = foldsForPath(path, conversation.folds).map((fold) => fold.summary)

    try {
      const raw = await api.chat.complete({
        requestId: `recap-${uid()}`,
        providerId: option.ref.providerId,
        modelId: option.ref.modelId,
        system:
          'You write one-line recaps of chat sessions. Reply with a single line of at most 120 characters: what the session is about and where it stands. No quotes, no label and no trailing punctuation.',
        messages: [{ role: 'user', content: `Recap this session.\n\n${recapTranscript(path, folded)}` }],
        params: { ...DEFAULT_PARAMS }
      })
      const recap = cleanRecap(raw)
      if (recap.length === 0) {
        release()
        return
      }
      // The reader moved to another branch while the recap was written.
      if (get().conversations[conversationId]?.leafId !== leafId) {
        release()
        return
      }
      mutate(conversationId, (current) => ({ ...current, recap, recapAt: Date.now(), recapLeaf: leafId }))
      await persist(conversationId)
    } catch (error) {
      // Nothing was shown, so the attempt is not spent: the turn can still be
      // recapped once the provider answers again.
      release()
      api.app.log('warn', `Session recap failed: ${errorMessage(error)}`)
    }
  }

  /** Waits out a short idle beat, then recaps the turn that just finished. */
  const scheduleRecap = (conversationId: string): void => {
    const timer = recapTimers.get(conversationId)
    if (timer !== undefined) window.clearTimeout(timer)
    recapTimers.set(
      conversationId,
      window.setTimeout(() => {
        recapTimers.delete(conversationId)
        void generateRecap(conversationId)
      }, 1_500)
    )
  }

  /** Adds an empty assistant message under `parentId` and starts streaming into it. */
  const generate = async (conversationId: string, parentId: string, override?: ModelRef): Promise<void> => {
    const conversation = get().conversations[conversationId]
    if (!conversation) return
    const app = useApp.getState()
    const option = findModel(app.providers, override ?? conversation.model)
    if (!option) {
      app.toast('error', 'Choose a model before sending. Add a provider in Settings if none are listed.')
      return
    }

    // A long branch is folded once before this reply is assembled, so the
    // model starts from the summary rather than an oversized request.
    await compactIfNeeded(conversationId, parentId, option.ref)
    const current = get().conversations[conversationId]
    if (!current || get().streaming[conversationId]) return

    const requestId = uid()
    const assistant: Message = {
      id: uid(),
      parentId,
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      status: 'streaming',
      model: option.ref,
      modelLabel: modelDisplayName(option.model)
    }
    mutate(conversationId, (state) => ({
      ...state,
      messages: { ...state.messages, [assistant.id]: assistant },
      leafId: assistant.id,
      updatedAt: Date.now()
    }))
    bumpStructure()
    streams.set(requestId, {
      requestId,
      conversationId,
      messageId: assistant.id,
      startedAt: Date.now(),
      firstTokenAt: null,
      text: '',
      reasoning: '',
      saveTimer: null,
      dirty: false
    })
    set((state) => ({ streaming: { ...state.streaming, [conversationId]: requestId } }))
    void persist(conversationId)

    const path = pathTo(current, parentId)
    const folds = foldsForPath(path, current.folds)
    try {
      await api.chat.start({
        requestId,
        providerId: option.ref.providerId,
        modelId: option.ref.modelId,
        system: current.systemPrompt,
        messages: historyFor(current, parentId),
        params: current.params,
        agent: current.agent
          ? {
              cwd: projectById(app, current.projectId)?.rootPath ?? null,
              conversationId,
              projectId: current.projectId,
              startedAt: current.createdAt,
              manageContext: app.settings.autoCompact,
              verify: app.settings.verifyChanges
            }
          : undefined,
        context: folds.length > 0 ? { folds } : undefined
      })
    } catch (error) {
      const stream = streams.get(requestId)
      if (stream) finishStream(stream, (message) => ({ ...message, status: 'error', error: errorMessage(error) }))
    }
  }

  return {
    metas: [],
    conversations: {},
    activeId: null,
    draft: { model: null, systemPrompt: '', personaId: null, projectId: null, params: { ...DEFAULT_PARAMS }, agent: false },
    streaming: {},
    compacting: {},
    verifying: {},
    approvals: [],
    structure: 0,
    promotedDraft: null,

    async init() {
      api.chat.onEvent(handleEvent)
      set({ metas: await api.conversations.list(), draft: defaultDraft() })
      void announceRecovery()
    },

    flushProgress() {
      flushProgress()
    },

    async refreshList() {
      set({ metas: await api.conversations.list() })
    },

    async load(id) {
      if (get().conversations[id]) return true
      const conversation = await api.conversations.get(id).catch((error: unknown) => {
        logError('conversations.get', error)
        return null
      })
      if (!conversation) return false
      // Another load of the same session may have finished first; keep that copy.
      if (get().conversations[id]) return true
      set((state) => ({ conversations: { ...state.conversations, [id]: conversation } }))
      bumpStructure()
      return true
    },

    async open(id) {
      if (!(await get().load(id))) {
        useApp.getState().toast('error', 'That session could not be found.')
        await get().refreshList()
        return
      }
      set({ activeId: id })
      // A long chat kept from a previous session is folded before its next request.
      void compactIfNeeded(id, get().conversations[id]?.leafId ?? null)
      // Opening a chat is an idle moment: recap it if its last turn has none.
      scheduleRecap(id)
    },

    newChat() {
      set({ activeId: null, draft: defaultDraft() })
    },

    focusDraft() {
      if (get().activeId !== null) set({ activeId: null })
    },

    setReviewDecision(conversationId, messageId, path, decision) {
      patchMessage(conversationId, messageId, (message) => withDecision(message, path, decision))
      void persist(conversationId)
    },

    async send(text, attachments, target) {
      const content = text.trim()
      if (content.length === 0 && attachments.length === 0) return false
      let conversationId = target
      if (target && get().streaming[target]) return false
      // A draft send that waits behind another one must not start a second
      // session from the same draft once the first has turned it into one.
      const promotedAtStart = get().promotedDraft
      // A fold may be finishing in the background; let it finish so this turn
      // is assembled from the folded context instead of being dropped.
      const pending = conversationId ? compactingJobs.get(conversationId) : undefined
      if (pending) await pending
      // Sends resume one at a time within a chat, so a queue of quick
      // submissions starts one turn each rather than racing over the same leaf.
      // Another chat's send is independent and never waits on this one.
      const queueKey = target ?? ''
      const previous = sendQueues.get(queueKey) ?? Promise.resolve()
      let release = (): void => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      sendQueues.set(queueKey, gate)
      const finish = (value: boolean): boolean => {
        release()
        // Leave no settled entry behind; a queued send has already replaced it.
        if (sendQueues.get(queueKey) === gate) sendQueues.delete(queueKey)
        return value
      }
      await previous
      const app = useApp.getState()
      // The session was deleted, or the draft started, while this send waited:
      // the text goes back to its composer instead of landing somewhere else.
      if (target !== null && !get().conversations[target]) return finish(false)
      if (target === null && get().promotedDraft !== promotedAtStart) return finish(false)
      if (conversationId && get().streaming[conversationId]) return finish(false)

      try {
        const config = conversationId ? get().conversations[conversationId] : get().draft
        if (!config || !findModel(app.providers, config.model)) {
          app.toast('error', 'Choose a model before sending. Add a provider in Settings if none are listed.')
          return finish(false)
        }

        const now = Date.now()
        if (!conversationId) {
          const draft = get().draft
          const created: Conversation = {
            id: uid(),
            title: titleFromPrompt(content, attachments),
            createdAt: now,
            updatedAt: now,
            pinned: false,
            model: draft.model,
            systemPrompt: draft.systemPrompt,
            personaId: draft.personaId,
            projectId: draft.projectId,
            params: draft.params,
            agent: draft.agent,
            messages: {},
            leafId: null,
            folds: []
          }
          conversationId = created.id
          set((state) => ({
            conversations: { ...state.conversations, [created.id]: created },
            // Focus stays where the reader put it; only a focused draft follows.
            activeId: state.activeId === null ? created.id : state.activeId,
            promotedDraft: created.id
          }))
        }

        const user: Message = {
          id: uid(),
          parentId: get().conversations[conversationId]?.leafId ?? null,
          role: 'user',
          content,
          attachments: attachments.length > 0 ? attachments : undefined,
          createdAt: now,
          status: 'complete'
        }
        mutate(conversationId, (current) => ({
          ...current,
          messages: { ...current.messages, [user.id]: user },
          leafId: user.id,
          updatedAt: now
        }))
        bumpStructure()
        await generate(conversationId, user.id)
        return finish(true)
      } finally {
        // Idempotent with `finish`; a thrown request still releases the queue.
        finish(true)
      }
    },

    async startAnalysisChat(report) {
      const app = useApp.getState()
      const draft = defaultDraft()
      if (!findModel(app.providers, draft.model)) {
        app.toast('error', 'Choose a model before analyzing. Add a provider in Settings if none are listed.')
        return
      }
      const now = Date.now()
      const conversation: Conversation = {
        id: uid(),
        title: `Analysis: ${report.name}`.slice(0, 60),
        titleLocked: true,
        createdAt: now,
        updatedAt: now,
        pinned: false,
        model: draft.model,
        systemPrompt: analysisSystemPrompt(report),
        personaId: null,
        projectId: activeProject(app)?.id ?? null,
        params: { ...DEFAULT_PARAMS },
        agent: false,
        messages: {},
        leafId: null,
        folds: []
      }
      const user: Message = {
        id: uid(),
        parentId: null,
        role: 'user',
        content: analysisChatMessage(report),
        createdAt: now,
        status: 'complete'
      }
      conversation.messages[user.id] = user
      conversation.leafId = user.id
      set((state) => ({ conversations: { ...state.conversations, [conversation.id]: conversation }, activeId: conversation.id }))
      bumpStructure()
      await generate(conversation.id, user.id)
    },

    stop(conversationId) {
      const requestId = get().streaming[conversationId]
      if (!requestId) return
      // What the reply has produced up to the stop is saved even if the run's
      // own `done` never arrives (the app may close right after).
      const stream = streams.get(requestId)
      if (stream) {
        if (flushHandle !== null) window.cancelAnimationFrame(flushHandle)
        flushStreams()
        stopProgress(stream)
        stream.dirty = false
        void persist(conversationId)
      }
      void api.chat.stop(requestId).catch((error) => logError('chat.stop', error))
    },

    approve(approvalId, approved) {
      const pending = get().approvals.find((item) => item.request.id === approvalId)
      if (!pending) return
      void api.chat.approve(pending.requestId, approvalId, approved).catch((error) => {
        logError('chat.approve', error)
        useApp.getState().toast('error', `Could not answer the approval: ${errorMessage(error)}`)
      })
    },

    async regenerate(conversationId, assistantId, model) {
      const conversation = get().conversations[conversationId]
      const parentId = conversation?.messages[assistantId]?.parentId
      if (!conversation || !parentId || get().streaming[conversationId]) return
      const pending = compactingJobs.get(conversationId)
      if (pending) await pending
      if (get().streaming[conversationId]) return
      await generate(conversationId, parentId, model)
    },

    async editAndResend(conversationId, userMessageId, text) {
      const conversation = get().conversations[conversationId]
      const original = conversation?.messages[userMessageId]
      const content = text.trim()
      if (!conversation || !original || get().streaming[conversationId]) return
      if (content.length === 0 && (original.attachments ?? []).length === 0) return
      const pending = compactingJobs.get(conversationId)
      if (pending) await pending
      if (get().streaming[conversationId]) return
      // A sibling, not an overwrite: the original prompt and its replies stay reachable.
      const edited: Message = { ...original, id: uid(), content, createdAt: Date.now() }
      mutate(conversationId, (current) => ({
        ...current,
        messages: { ...current.messages, [edited.id]: edited },
        leafId: edited.id
      }))
      bumpStructure()
      await generate(conversationId, edited.id)
    },

    selectSibling(conversationId, messageId, step) {
      const conversation = get().conversations[conversationId]
      if (!conversation || get().streaming[conversationId]) return
      const index = buildChildIndex(conversation)
      const { ids, position } = siblingsOf(conversation, index, messageId)
      const target = ids[position + step]
      if (!target) return
      mutate(conversationId, (current) => ({ ...current, leafId: deepestLeaf(index, target) }))
      bumpStructure()
      void persist(conversationId)
    },

    deleteMessage(conversationId, messageId) {
      const conversation = get().conversations[conversationId]
      const target = conversation?.messages[messageId]
      if (!conversation || !target || get().streaming[conversationId]) return
      const index = buildChildIndex(conversation)
      const { ids, position } = siblingsOf(conversation, index, messageId)
      const removed = new Set(collectSubtree(index, messageId))
      const messages = Object.fromEntries(Object.entries(conversation.messages).filter(([id]) => !removed.has(id)))
      // A fold cannot keep the ids of messages that are gone; a fold left with
      // nothing to describe is dropped. Its summary still covered deleted
      // content, so the whole fold goes if any of its messages did.
      const folds = (conversation.folds ?? []).filter((fold) => !fold.messageIds.some((id) => removed.has(id)))
      // Land on a neighbouring branch if there is one, otherwise on the parent.
      const neighbour = ids[position + 1] ?? ids[position - 1]
      let leafId = conversation.leafId
      if (leafId !== null && removed.has(leafId)) {
        const remaining: Conversation = { ...conversation, messages }
        leafId = neighbour ? deepestLeaf(buildChildIndex(remaining), neighbour) : target.parentId
      }
      mutate(conversationId, (current) => ({ ...current, messages, folds, leafId, updatedAt: Date.now() }))
      bumpStructure()
      void persist(conversationId)
    },

    updateConfig(patch, target) {
      const session = target === undefined ? get().activeId : target
      if (patch.model) void useApp.getState().updateSettings({ defaultModel: patch.model })
      if (!session) {
        set((state) => ({ draft: { ...state.draft, ...patch } }))
        return
      }
      mutate(session, (conversation) => ({ ...conversation, ...patch }))
      void persist(session)
    },

    rename(id, title) {
      const clean = title.trim().slice(0, 200)
      if (clean.length === 0) return
      const apply = (): void => {
        mutate(id, (conversation) => ({ ...conversation, title: clean, titleLocked: true }))
        void persist(id)
      }
      if (get().conversations[id]) apply()
      else void get().open(id).then(apply)
    },

    togglePin(id) {
      const activeBefore = get().activeId
      const apply = (): void => {
        mutate(id, (conversation) => ({ ...conversation, pinned: !conversation.pinned }))
        void persist(id)
      }
      if (get().conversations[id]) apply()
      else {
        void api.conversations.get(id).then((conversation) => {
          if (!conversation) return
          set((state) => ({ conversations: { ...state.conversations, [id]: conversation }, activeId: activeBefore }))
          apply()
        })
      }
    },

    acknowledgeRecovery(id) {
      if (!get().conversations[id]) return
      mutate(id, (conversation) =>
        conversation.recovery ? { ...conversation, recovery: { ...conversation.recovery, acknowledged: true } } : conversation
      )
      void persist(id)
    },

    async remove(id) {
      get().stop(id)
      const timer = recapTimers.get(id)
      if (timer !== undefined) window.clearTimeout(timer)
      recapTimers.delete(id)
      recappedLeaves.delete(id)
      compactAttempts.delete(id)
      try {
        await api.conversations.remove(id)
      } catch (error) {
        logError('conversations.remove', error)
        useApp.getState().toast('error', `Could not delete the chat: ${errorMessage(error)}`)
        return
      }
      set((state) => {
        const { [id]: _removed, ...rest } = state.conversations
        return {
          conversations: rest,
          metas: state.metas.filter((meta) => meta.id !== id),
          activeId: state.activeId === id ? null : state.activeId,
          draft: state.activeId === id ? defaultDraft() : state.draft
        }
      })
    },

    async removeAll() {
      for (const id of Object.keys(get().streaming)) get().stop(id)
      for (const timer of recapTimers.values()) window.clearTimeout(timer)
      recapTimers.clear()
      recappedLeaves.clear()
      compactAttempts.clear()
      await api.conversations.removeAll()
      set({ conversations: {}, metas: [], activeId: null, draft: defaultDraft(), compacting: {}, verifying: {}, approvals: [] })
    }
  }
})

/** The settings of one session (null: the draft), as its composer and header edit them. */
export function useSessionConfig(session: string | null): ChatConfig {
  return useChat((state) => (session ? (state.conversations[session] ?? state.draft) : state.draft))
}
