import { create } from 'zustand'
import {
  DEFAULT_PARAMS,
  type AnalysisReport,
  type Attachment,
  type ChatEvent,
  type ChatParams,
  type ChatRequestMessage,
  type Conversation,
  type ConversationMeta,
  type Message,
  type ModelRef
} from '@shared/schemas'
import { buildChildIndex, collectSubtree, deepestLeaf, pathTo, siblingsOf } from '@shared/tree'
import { analysisChatMessage, analysisSystemPrompt } from '@/lib/analysisFormat'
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
}

interface ChatStore {
  metas: ConversationMeta[]
  conversations: Record<string, Conversation>
  activeId: string | null
  draft: ChatConfig
  /** conversationId → requestId for every reply currently being generated. */
  streaming: Record<string, string>

  init(): Promise<void>
  refreshList(): Promise<void>
  open(id: string): Promise<void>
  newChat(): void
  send(text: string, attachments: Attachment[]): Promise<boolean>
  /** Opens a fresh chat that asks the model to explain a static analysis report. */
  startAnalysisChat(report: AnalysisReport): Promise<void>
  stop(conversationId: string): void
  regenerate(conversationId: string, assistantId: string, model?: ModelRef): Promise<void>
  editAndResend(conversationId: string, userMessageId: string, text: string): Promise<void>
  selectSibling(conversationId: string, messageId: string, step: -1 | 1): void
  deleteMessage(conversationId: string, messageId: string): void
  updateConfig(patch: Partial<ChatConfig>): void
  rename(id: string, title: string): void
  togglePin(id: string): void
  remove(id: string): Promise<void>
  removeAll(): Promise<void>
}

const streams = new Map<string, ActiveStream>()
let flushHandle: number | null = null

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
      role: message.role,
      content: message.content,
      attachments: attachments.length > 0 ? attachments : undefined,
      rounds: rounds.length > 0 ? rounds : undefined
    })
  }
  return history
}

export const useChat = create<ChatStore>((set, get) => {
  const persist = async (conversationId: string): Promise<void> => {
    const conversation = get().conversations[conversationId]
    if (!conversation) return
    try {
      const meta = await api.conversations.save(conversation)
      set((state) => ({ metas: upsertMeta(state.metas, meta) }))
    } catch (error) {
      logError('conversations.save', error)
      useApp.getState().toast('error', `Could not save this chat: ${errorMessage(error)}`)
    }
  }

  const mutate = (conversationId: string, change: (conversation: Conversation) => Conversation): void => {
    set((state) => {
      const current = state.conversations[conversationId]
      if (!current) return state
      return { conversations: { ...state.conversations, [conversationId]: change(current) } }
    })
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
      patchMessage(stream.conversationId, stream.messageId, (message) => ({
        ...message,
        content: message.content + text,
        reasoning: reasoning ? (message.reasoning ?? '') + reasoning : message.reasoning
      }))
    }
  }
  const scheduleFlush = (): void => {
    flushHandle ??= window.requestAnimationFrame(flushStreams)
  }

  const finishStream = (stream: ActiveStream, patch: (message: Message) => Message): void => {
    if (flushHandle !== null) window.cancelAnimationFrame(flushHandle)
    flushStreams()
    streams.delete(stream.requestId)
    const durationMs = Date.now() - stream.startedAt
    const firstTokenMs = stream.firstTokenAt === null ? undefined : stream.firstTokenAt - stream.startedAt
    patchMessage(stream.conversationId, stream.messageId, (message) => patch({ ...message, durationMs, firstTokenMs }))
    mutate(stream.conversationId, (conversation) => ({ ...conversation, updatedAt: Date.now() }))
    set((state) => {
      const { [stream.conversationId]: _finished, ...rest } = state.streaming
      return { streaming: rest }
    })
    void persist(stream.conversationId).then(() => maybeGenerateTitle(stream.conversationId))
  }

  const handleEvent = (event: ChatEvent): void => {
    const stream = streams.get(event.requestId)
    if (!stream) return
    switch (event.type) {
      case 'text':
        stream.firstTokenAt ??= Date.now()
        stream.text += event.delta
        scheduleFlush()
        break
      case 'reasoning':
        stream.firstTokenAt ??= Date.now()
        stream.reasoning += event.delta
        scheduleFlush()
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
        patchMessage(stream.conversationId, stream.messageId, (message) => ({
          ...message,
          content: '',
          reasoning: undefined,
          rounds: [
            ...(message.rounds ?? []),
            { text: message.content, reasoning: message.reasoning || undefined, calls: event.calls.map((call) => ({ ...call })) }
          ]
        }))
        break
      case 'tool_result':
        patchMessage(stream.conversationId, stream.messageId, (message) => ({
          ...message,
          rounds: message.rounds?.map((round) => ({
            ...round,
            calls: round.calls.map((call) => (call.id === event.id && call.output === undefined ? { ...call, output: event.output, isError: event.isError } : call))
          }))
        }))
        break
      case 'done':
        finishStream(stream, (message) => ({
          ...settleCalls(message),
          status: 'complete',
          finishReason: event.finishReason,
          finishDetail: event.detail
        }))
        break
      case 'error':
        finishStream(stream, (message) => ({ ...settleCalls(message), status: 'error', error: event.message }))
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
    mutate(conversationId, (current) => ({
      ...current,
      messages: { ...current.messages, [assistant.id]: assistant },
      leafId: assistant.id,
      updatedAt: Date.now()
    }))
    streams.set(requestId, {
      requestId,
      conversationId,
      messageId: assistant.id,
      startedAt: Date.now(),
      firstTokenAt: null,
      text: '',
      reasoning: ''
    })
    set((state) => ({ streaming: { ...state.streaming, [conversationId]: requestId } }))
    void persist(conversationId)

    try {
      await api.chat.start({
        requestId,
        providerId: option.ref.providerId,
        modelId: option.ref.modelId,
        system: conversation.systemPrompt,
        messages: historyFor(conversation, parentId),
        params: conversation.params,
        agent: conversation.agent ? { cwd: projectById(app, conversation.projectId)?.rootPath ?? null } : undefined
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

    async init() {
      api.chat.onEvent(handleEvent)
      set({ metas: await api.conversations.list(), draft: defaultDraft() })
    },

    async refreshList() {
      set({ metas: await api.conversations.list() })
    },

    async open(id) {
      if (!get().conversations[id]) {
        const conversation = await api.conversations.get(id)
        if (!conversation) {
          useApp.getState().toast('error', 'That chat could not be found.')
          await get().refreshList()
          return
        }
        set((state) => ({ conversations: { ...state.conversations, [id]: conversation } }))
      }
      set({ activeId: id })
    },

    newChat() {
      set({ activeId: null, draft: defaultDraft() })
    },

    async send(text, attachments) {
      const content = text.trim()
      if (content.length === 0 && attachments.length === 0) return false
      const app = useApp.getState()
      let conversationId = get().activeId
      if (conversationId && get().streaming[conversationId]) return false

      const config = conversationId ? get().conversations[conversationId] : get().draft
      if (!config || !findModel(app.providers, config.model)) {
        app.toast('error', 'Choose a model before sending. Add a provider in Settings if none are listed.')
        return false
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
          leafId: null
        }
        conversationId = created.id
        set((state) => ({
          conversations: { ...state.conversations, [created.id]: created },
          activeId: created.id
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
      await generate(conversationId, user.id)
      return true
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
        leafId: null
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
      await generate(conversation.id, user.id)
    },

    stop(conversationId) {
      const requestId = get().streaming[conversationId]
      if (requestId) void api.chat.stop(requestId).catch((error) => logError('chat.stop', error))
    },

    async regenerate(conversationId, assistantId, model) {
      const conversation = get().conversations[conversationId]
      const parentId = conversation?.messages[assistantId]?.parentId
      if (!conversation || !parentId || get().streaming[conversationId]) return
      await generate(conversationId, parentId, model)
    },

    async editAndResend(conversationId, userMessageId, text) {
      const conversation = get().conversations[conversationId]
      const original = conversation?.messages[userMessageId]
      const content = text.trim()
      if (!conversation || !original || get().streaming[conversationId]) return
      if (content.length === 0 && (original.attachments ?? []).length === 0) return
      // A sibling, not an overwrite: the original prompt and its replies stay reachable.
      const edited: Message = { ...original, id: uid(), content, createdAt: Date.now() }
      mutate(conversationId, (current) => ({
        ...current,
        messages: { ...current.messages, [edited.id]: edited },
        leafId: edited.id
      }))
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
      // Land on a neighbouring branch if there is one, otherwise on the parent.
      const neighbour = ids[position + 1] ?? ids[position - 1]
      let leafId = conversation.leafId
      if (leafId !== null && removed.has(leafId)) {
        const remaining: Conversation = { ...conversation, messages }
        leafId = neighbour ? deepestLeaf(buildChildIndex(remaining), neighbour) : target.parentId
      }
      mutate(conversationId, (current) => ({ ...current, messages, leafId, updatedAt: Date.now() }))
      void persist(conversationId)
    },

    updateConfig(patch) {
      const { activeId } = get()
      if (patch.model) void useApp.getState().updateSettings({ defaultModel: patch.model })
      if (!activeId) {
        set((state) => ({ draft: { ...state.draft, ...patch } }))
        return
      }
      mutate(activeId, (conversation) => ({ ...conversation, ...patch }))
      void persist(activeId)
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

    async remove(id) {
      get().stop(id)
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
      await api.conversations.removeAll()
      set({ conversations: {}, metas: [], activeId: null, draft: defaultDraft() })
    }
  }
})

/** The config the composer and top bar are currently editing. */
export function useActiveConfig(): ChatConfig {
  return useChat((state) => (state.activeId ? (state.conversations[state.activeId] ?? state.draft) : state.draft))
}
