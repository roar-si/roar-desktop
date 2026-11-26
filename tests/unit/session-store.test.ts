import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_PARAMS,
  DEFAULT_SETTINGS,
  chatRequestSchema,
  conversationSchema,
  type ChatEvent,
  type ChatRequest,
  type Conversation,
  type Message,
  type ProviderConfig
} from '../../src/shared/schemas'

/**
 * The renderer's automatic-context behaviour, exercised against a stubbed
 * bridge: compaction runs at the threshold and preserves every original; the
 * next request carries the summary; a finished turn gets exactly one recap.
 *
 * Every test imports the store modules afresh (`vi.resetModules`), so the
 * module-level queues the store keeps (active jobs, pending sends, recap
 * claims) never leak from one scenario into the next.
 */

type ChatStoreModule = typeof import('../../src/renderer/src/store/chat')
type AppStoreModule = typeof import('../../src/renderer/src/store/app')

let useChat: ChatStoreModule['useChat']
let useApp: AppStoreModule['useApp']

let saved: Conversation[] = []
let started: ChatRequest[] = []
let completions: ChatRequest[] = []
let emit: ((event: ChatEvent) => void) | null = null
/** When set, the next completion waits for `release` — a slow summary request. */
let gate: { promise: Promise<void>; release: () => void } | null = null
/** When set, the next chat.start waits for `release` — a request in flight. */
let startGate: { promise: Promise<void>; release: () => void } | null = null
/** Timers the store scheduled through `window`, cleared after each test. */
const timers = new Set<ReturnType<typeof setTimeout>>()

const PROVIDER: ProviderConfig = {
  id: 'p1',
  name: 'Mock',
  protocol: 'openai',
  baseUrl: 'http://127.0.0.1:1',
  enabled: true,
  headers: {},
  extraBody: '',
  maxTokensParam: 'max_tokens',
  includeUsage: true,
  models: [{ id: 'm1', contextWindow: 10_000 }],
  createdAt: 1,
  hasApiKey: true
}

function message(index: number, parentId: string | null, role: Message['role'], content: string): Message {
  return { id: `m${index}`, parentId, role, content, createdAt: index + 1, status: 'complete' }
}

/** Ten turns of ~1.1K tokens each: past the 8K threshold of the 10K mock model. */
function longConversation(id = 'c1', count = 10): Conversation {
  const messages: Message[] = []
  for (let index = 0; index < count; index++) {
    messages.push(message(index, index === 0 ? null : `m${index - 1}`, index % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(4_000)))
  }
  return {
    id,
    title: 'Long chat',
    createdAt: 1,
    updatedAt: 10,
    pinned: false,
    model: { providerId: 'p1', modelId: 'm1' },
    systemPrompt: 'Be helpful.',
    personaId: null,
    projectId: null,
    agent: false,
    folds: [],
    params: { ...DEFAULT_PARAMS },
    messages: Object.fromEntries(messages.map((item) => [item.id, item])),
    leafId: `m${count - 1}`
  }
}

/** The same branch with its oldest span already folded, as a previous session left it. */
function foldedConversation(id = 'c2'): Conversation {
  const conversation = longConversation(id)
  conversation.folds = [
    { id: 'f1', messageIds: ['m0', 'm1', 'm2', 'm3'], summary: 'An earlier part of the chat.', tokens: 1_000, createdAt: 50 }
  ]
  return conversation
}

function reply(request: ChatRequest): string {
  if (request.system.includes('running summary')) return 'SUMMARY OF THE FOLDED SPAN'
  if (request.system.includes('one-line recaps')) return 'Recap: folding long sessions and recapping each turn.'
  return ''
}

const bridge = {
  conversations: {
    list: async () => [],
    get: async (id: string) => (saved.find((item) => item.id === id) ?? null),
    save: async (conversation: Conversation) => {
      saved = [...saved.filter((item) => item.id !== conversation.id), conversation]
      return {
        id: conversation.id,
        title: conversation.title,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        pinned: conversation.pinned,
        messageCount: Object.keys(conversation.messages).length,
        projectId: conversation.projectId,
        cwd: null
      }
    }
  },
  chat: {
    start: async (request: ChatRequest) => {
      const held = startGate
      startGate = null
      if (held) await held.promise
      started.push(request)
    },
    stop: async () => {},
    onEvent: (handler: (event: ChatEvent) => void) => {
      emit = handler
    },
    complete: async (request: ChatRequest) => {
      completions.push(request)
      const held = gate
      gate = null
      if (held) await held.promise
      return reply(request)
    }
  },
  app: { log: () => {} }
}

async function until(check: () => boolean, timeout = 4_000): Promise<void> {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for the store')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** Holds the next completion request open until the returned function runs. */
function holdNextCompletion(): () => void {
  let release = (): void => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  gate = { promise, release }
  return release
}

/** Holds the next chat.start open until the returned function runs. */
function holdNextStart(): () => void {
  let release = (): void => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  startGate = { promise, release }
  return release
}

/** Fresh copies of the store modules, with their own module-level queues. */
async function loadStores(): Promise<void> {
  vi.resetModules()
  useChat = (await import('../../src/renderer/src/store/chat')).useChat
  useApp = (await import('../../src/renderer/src/store/app')).useApp
}

beforeEach(async () => {
  vi.stubGlobal('window', {
    roar: bridge,
    setTimeout: (handler: () => void, delay?: number) => {
      const handle = setTimeout(() => {
        timers.delete(handle)
        handler()
      }, delay)
      timers.add(handle)
      return handle
    },
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle)
      clearTimeout(handle)
    },
    requestAnimationFrame: (handler: () => void) => {
      handler()
      return 1
    },
    cancelAnimationFrame: () => {}
  })
  await loadStores()
  saved = [longConversation('c1'), foldedConversation('c2'), foldedConversation('c3'), longConversation('c4')]
  started = []
  completions = []
  emit = null
  gate = null
  startGate = null
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, autoTitle: false }, providers: [PROVIDER] })
  useChat.setState({ conversations: {}, activeId: null, metas: [], streaming: {}, compacting: {}, structure: 0 })
  await useChat.getState().init()
})

afterEach(() => {
  for (const timer of timers) clearTimeout(timer)
  timers.clear()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('automatic context in the chat store', () => {
  it('folds the oldest span at the threshold, keeps every original, and sends the summary next', async () => {
    await useChat.getState().open('c1')
    await until(() => (useChat.getState().conversations.c1?.folds.length ?? 0) === 1)

    const conversation = useChat.getState().conversations.c1!
    const fold = conversation.folds[0]!
    expect(fold.messageIds).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(fold.summary).toBe('SUMMARY OF THE FOLDED SPAN')
    expect(fold.tokens).toBeGreaterThan(1_000)
    // Folding changes what the model is sent, not the chat: no reorder in the
    // sidebar, and the branch's own "last updated" time is untouched.
    expect(conversation.updatedAt).toBe(10)
    // Nothing was removed: the chat still shows all ten turns.
    expect(Object.keys(conversation.messages).sort()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'])
    expect(conversation.leafId).toBe('m9')
    // And the fold was written to disk with the originals.
    await until(() => saved.some((item) => item.id === 'c1' && item.folds.length === 1))
    const stored = saved.find((item) => item.id === 'c1')!
    expect(Object.keys(stored.messages)).toHaveLength(10)
    expect(stored.folds[0]).toMatchObject({ messageIds: ['m0', 'm1', 'm2', 'm3'], summary: 'SUMMARY OF THE FOLDED SPAN' })
    // The compactor is done and the UI note is gone.
    expect(useChat.getState().compacting.c1).toBeUndefined()

    await useChat.getState().send('keep going', [], useChat.getState().activeId)
    expect(started).toHaveLength(1)
    const request = started[0]!
    expect(request.system).toBe('Be helpful.')
    expect(request.context?.folds).toHaveLength(1)
    expect(request.context?.folds[0]).toMatchObject({ id: fold.id, messageIds: ['m0', 'm1', 'm2', 'm3'] })
    // The request still carries every message; only folds mark what the model may skip.
    expect(request.messages.map((item) => item.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', expect.any(String)])
    expect(request.messages.at(-1)?.content).toBe('keep going')
  }, 20_000)

  it('does not let an attempt that finds nothing to fold block compaction of the same chat later', async () => {
    // Seven 4K messages are over the 8K threshold, but the oldest six must stay
    // verbatim, so there is no plan. The attempt must leave nothing behind: once
    // the chat grows, the same chat compacts on the very next attempt.
    saved = [longConversation('c7', 7)]
    await useChat.getState().open('c7')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(useChat.getState().compacting.c7).toBeUndefined()
    expect(useChat.getState().conversations.c7?.folds).toEqual([])

    // The chat grows by five turns; nothing in the store resets the job map.
    const grown = useChat.getState().conversations.c7!
    const extra: Message[] = []
    for (let index = 7; index < 12; index++) {
      extra.push(message(index, `m${index - 1}`, index % 2 === 0 ? 'user' : 'assistant', 'y'.repeat(4_000)))
    }
    useChat.setState((state) => ({
      conversations: {
        ...state.conversations,
        c7: {
          ...grown,
          messages: { ...grown.messages, ...Object.fromEntries(extra.map((item) => [item.id, item])) },
          leafId: 'm11'
        }
      },
      structure: state.structure + 1
    }))
    await useChat.getState().open('c7')
    await until(() => (useChat.getState().conversations.c7?.folds.length ?? 0) === 1)
    expect(useChat.getState().conversations.c7?.folds[0]?.messageIds).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
  }, 20_000)

  it('keeps the new summary when the fold being extended disappears mid-flight', async () => {
    const conversation = longConversation('c5', 16)
    conversation.folds = [
      { id: 'f1', messageIds: ['m0', 'm1', 'm2', 'm3'], summary: 'An earlier part of the chat.', tokens: 1_000, createdAt: 50 }
    ]
    saved = [conversation]
    const release = holdNextCompletion()
    await useChat.getState().open('c5')
    await until(() => useChat.getState().compacting.c5 === true)

    // While the merge is being written, the existing fold is dropped (its
    // messages were deleted elsewhere). The result must still be kept.
    useChat.setState((state) => ({
      conversations: { ...state.conversations, c5: { ...state.conversations.c5!, folds: [] } }
    }))
    release()
    await until(() => (useChat.getState().conversations.c5?.folds.length ?? 0) === 1)

    const fold = useChat.getState().conversations.c5!.folds[0]!
    expect(fold.summary).toBe('SUMMARY OF THE FOLDED SPAN')
    expect(fold.messageIds).toEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9'])
    expect(fold.id).not.toBe('f1')
  }, 20_000)

  it('compacts the same chat again after a finished job, extending its running summary', async () => {
    saved = [longConversation('c1')]
    await useChat.getState().open('c1')
    await until(() => (useChat.getState().conversations.c1?.folds.length ?? 0) === 1)
    const first = useChat.getState().conversations.c1!.folds[0]!
    expect(first.messageIds).toEqual(['m0', 'm1', 'm2', 'm3'])

    // More turns arrive and the per-chat cooldown has passed.
    const grown = useChat.getState().conversations.c1!
    const extra: Message[] = []
    for (let index = 10; index < 20; index++) {
      extra.push(message(index, `m${index - 1}`, index % 2 === 0 ? 'user' : 'assistant', 'z'.repeat(4_000)))
    }
    useChat.setState((state) => ({
      conversations: {
        ...state.conversations,
        c1: {
          ...grown,
          messages: { ...grown.messages, ...Object.fromEntries(extra.map((item) => [item.id, item])) },
          leafId: 'm19'
        }
      },
      structure: state.structure + 1
    }))
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    await useChat.getState().open('c1')
    await until(() => (useChat.getState().conversations.c1?.folds[0]?.messageIds.length ?? 0) > 4)
    const extended = useChat.getState().conversations.c1!.folds[0]!
    // One running summary per branch: the same fold, now covering more turns.
    expect(extended.id).toBe(first.id)
    expect(extended.messageIds.slice(0, 4)).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(extended.messageIds.length).toBeGreaterThan(4)
  }, 20_000)

  it('writes a recap once when an old session is opened, and never twice for the same turn', async () => {
    // c3 was left by a previous session with a fold already in place.
    await useChat.getState().open('c3')
    const recapCalls = (): ChatRequest[] => completions.filter((item) => item.system.includes('one-line recaps'))
    // Idle for a moment: the finished session is recapped once.
    await until(() => useChat.getState().conversations.c3?.recap !== undefined)
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    expect(recapCalls()).toHaveLength(1)

    const conversation = useChat.getState().conversations.c3!
    expect(conversation.recap).toBe('folding long sessions and recapping each turn.')
    expect(conversation.recapLeaf).toBe(conversation.leafId)
    expect(recapCalls()[0]!.messages[0]!.content).toContain('Recap this session.')
    expect(recapCalls()[0]!.providerId).toBe('p1')
    // The recap reflects the folded session without re-sending its originals.
    expect(recapCalls()[0]!.messages[0]!.content).toContain('An earlier part of the chat.')

    // Reopening is another idle moment, but this turn already has its recap.
    await useChat.getState().open('c3')
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    expect(recapCalls()).toHaveLength(1)
    expect(useChat.getState().conversations.c3?.recapLeaf).toBe(conversation.recapLeaf)

    // A new turn: no recap mid-stream, one after it finishes.
    await useChat.getState().send('next question', [], useChat.getState().activeId)
    const request = started.at(-1)!
    emit!({ requestId: request.requestId, type: 'text', delta: 'An answer.' })
    expect(recapCalls()).toHaveLength(1)
    emit!({ requestId: request.requestId, type: 'done', finishReason: 'stop' })
    await until(() => recapCalls().length === 2)
    const updated = useChat.getState().conversations.c3!
    expect(updated.recapLeaf).toBe(updated.leafId)
    expect(updated.recapLeaf).not.toBe(conversation.recapLeaf)
    // The request that produced the turn carried the earlier fold.
    expect(request.context?.folds[0]?.summary).toBe('An earlier part of the chat.')
  }, 30_000)

  it('tries the recap again after a failed attempt, and only once the model answers', async () => {
    saved = [foldedConversation('c6')]
    const recapCalls = (): ChatRequest[] => completions.filter((item) => item.system.includes('one-line recaps'))
    let attempts = 0
    const answer = bridge.chat.complete
    bridge.chat.complete = async (request: ChatRequest) => {
      if (request.system.includes('one-line recaps') && attempts++ === 0) throw new Error('provider down')
      return answer(request)
    }
    try {
      // The first idle moment fails before anything is shown.
      await useChat.getState().open('c6')
      await new Promise((resolve) => setTimeout(resolve, 1_800))
      expect(attempts).toBe(1)
      expect(useChat.getState().conversations.c6?.recap).toBeUndefined()
      expect(useChat.getState().conversations.c6?.recapLeaf).toBeUndefined()
      // Nothing was claimed: the next idle moment retries and succeeds.
      await useChat.getState().open('c6')
      await until(() => useChat.getState().conversations.c6?.recapLeaf !== undefined)
      expect(attempts).toBe(2)
      expect(recapCalls().length).toBe(1)
      expect(useChat.getState().conversations.c6?.recap).toBe('folding long sessions and recapping each turn.')
      // And the successful attempt claims the turn: a third idle moment is a no-op.
      await useChat.getState().open('c6')
      await new Promise((resolve) => setTimeout(resolve, 1_800))
      expect(attempts).toBe(2)
    } finally {
      bridge.chat.complete = answer
    }
  }, 20_000)

  it('waits for a running fold instead of dropping the message, and queued sends start separate turns', async () => {
    const release = holdNextCompletion()
    await useChat.getState().open('c4')
    await until(() => useChat.getState().compacting.c4 === true)
    expect(completions).toHaveLength(1)

    // The user types while the fold is still being summarized.
    const first = useChat.getState().send('one more thing', [], useChat.getState().activeId)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(started).toHaveLength(0)

    release()
    expect(await first).toBe(true)
    await until(() => started.length === 1)
    expect(useChat.getState().conversations.c4?.folds).toHaveLength(1)
    expect(started[0]!.context?.folds).toHaveLength(1)

    const request = started[0]!
    // A second submission mid-stream is refused; once the turn ends, the next
    // send starts its own turn under the new leaf.
    expect(await useChat.getState().send('while streaming', [], useChat.getState().activeId)).toBe(false)
    emit!({ requestId: request.requestId, type: 'text', delta: 'Answer.' })
    emit!({ requestId: request.requestId, type: 'done', finishReason: 'stop' })
    await until(() => useChat.getState().streaming.c4 === undefined)
    expect(await useChat.getState().send('after the reply', [], useChat.getState().activeId)).toBe(true)
    await until(() => started.length === 2)
    expect(started[1]!.messages.at(-1)?.content).toBe('after the reply')
  }, 20_000)

  it('lets a send in another chat start while one request is still in flight', async () => {
    // Both chats sit below their threshold, so this test is about the send
    // queue alone, not about compaction.
    saved = [foldedConversation('c2'), foldedConversation('c3')]
    const releaseStart = holdNextStart()
    await useChat.getState().open('c2')
    // The first chat's request is held open.
    const first = useChat.getState().send('question one', [], useChat.getState().activeId)
    await until(() => startGate === null && useChat.getState().streaming.c2 !== undefined)
    expect(started).toHaveLength(0)

    // Another chat is opened and sent while the first request has not started
    // delivering. Its send must not wait on the first chat's queue.
    await useChat.getState().open('c3')
    const second = useChat.getState().send('question two', [], useChat.getState().activeId)
    await until(() => started.length === 1, 2_000)
    expect(started[0]!.messages.at(-1)?.content).toBe('question two')

    releaseStart()
    expect(await first).toBe(true)
    expect(await second).toBe(true)
    await until(() => started.length === 2)
    expect(started[1]!.messages.at(-1)?.content).toBe('question one')
  }, 20_000)

  it('accepts a later send in the same chat once the previous one finished', async () => {
    saved = [foldedConversation('c2')]
    await useChat.getState().open('c2')
    await new Promise((resolve) => setTimeout(resolve, 100))
    // A quick sequence of finished turns: each send releases its gate, and no
    // settled gate is left in the queue to delay the next one.
    for (let turn = 1; turn <= 3; turn++) {
      expect(await useChat.getState().send(`turn ${turn}`, [], useChat.getState().activeId)).toBe(true)
      const request = started.at(-1)!
      emit!({ requestId: request.requestId, type: 'text', delta: `answer ${turn}` })
      emit!({ requestId: request.requestId, type: 'done', finishReason: 'stop' })
      await until(() => useChat.getState().streaming.c2 === undefined)
    }
    expect(started).toHaveLength(3)
    expect(started.map((item) => item.messages.at(-1)?.content)).toEqual(['turn 1', 'turn 2', 'turn 3'])
    // Still a single branch: every turn hangs off the previous answer.
    expect(started[2]!.messages.length).toBe(started[0]!.messages.length + 4)
  }, 20_000)

  it('bumps the structure counter for tree changes only, never for streamed text', async () => {    await useChat.getState().open('c3')
    await until(() => useChat.getState().conversations.c3?.recap !== undefined)
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    const before = useChat.getState().structure

    await useChat.getState().send('a new turn', [], useChat.getState().activeId)
    expect(useChat.getState().structure).toBeGreaterThan(before)
    const afterSend = useChat.getState().structure

    const request = started.at(-1)!
    emit!({ requestId: request.requestId, type: 'text', delta: 'Streaming answer.' })
    // Delta text changes the conversation object but not its shape.
    expect(useChat.getState().structure).toBe(afterSend)
    expect(useChat.getState().conversations.c3?.messages[useChat.getState().conversations.c3!.leafId!]?.content).toBe('Streaming answer.')

    emit!({ requestId: request.requestId, type: 'done', finishReason: 'stop' })
    await until(() => useChat.getState().streaming.c3 === undefined)
    expect(useChat.getState().structure).toBe(afterSend)
  }, 20_000)

  it('writes a streaming reply to disk as it arrives, so a crash keeps its progress', async () => {
    saved = [foldedConversation('c2')]
    await useChat.getState().open('c2')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(await useChat.getState().send('a long job', [], useChat.getState().activeId)).toBe(true)
    const request = started.at(-1)!

    const leafNow = (): Message | undefined => {
      const conversation = useChat.getState().conversations.c2!
      return conversation.messages[conversation.leafId!]
    }
    const storedLeaf = (): Message | undefined => {
      const conversation = saved.find((item) => item.id === 'c2')
      return conversation ? conversation.messages[conversation.leafId!] : undefined
    }

    // Text arriving is saved mid-stream, with the reply still marked streaming.
    emit!({ requestId: request.requestId, type: 'text', delta: 'Working on it.' })
    await until(() => storedLeaf()?.content === 'Working on it.')
    expect(storedLeaf()?.status).toBe('streaming')

    // A tool call and its result are saved too, before the turn ends.
    emit!({ requestId: request.requestId, type: 'round', calls: [{ id: 't1', name: 'grep', input: { pattern: 'x' } }] })
    emit!({ requestId: request.requestId, type: 'tool_result', id: 't1', output: 'found it', isError: false })
    await until(() => storedLeaf()?.rounds?.[0]?.calls[0]?.output === 'found it')
    expect(storedLeaf()?.rounds?.[0]?.text).toBe('Working on it.')

    // The live reply and the saved copy agree, so whatever was on screen is on disk.
    expect(storedLeaf()?.content).toBe(leafNow()?.content)
    expect(storedLeaf()?.rounds).toEqual(leafNow()?.rounds)

    // Once the app closes mid-turn, the main process reads that copy as interrupted.
    emit!({ requestId: request.requestId, type: 'done', finishReason: 'stop' })
    await until(() => useChat.getState().streaming.c2 === undefined)
  }, 20_000)

  it('carries an interrupted reply into the next turn, so the agent knows what it already did', async () => {
    // A reply that was cut off by a crash: the main process kept its text and
    // marked it interrupted. Asking about its last command must reach the model
    // with that command in the history.
    const conversation = foldedConversation('c12')
    const interrupted: Message = {
      id: 'a2',
      parentId: 'm9',
      role: 'assistant',
      content: 'I ran the build and it failed. Let me look at the process that crashed.',
      createdAt: 90,
      status: 'complete',
      finishReason: 'interrupted',
      rounds: [
        {
          text: '',
          calls: [{ id: 'k1', name: 'run_command', input: { command: 'npm run build' }, output: 'Segmentation fault', isError: true }]
        }
      ]
    }
    conversation.messages.a2 = interrupted
    conversation.leafId = 'a2'
    saved = [conversation]

    await useChat.getState().open('c12')
    expect(await useChat.getState().send('Do not run that command again.', [], useChat.getState().activeId)).toBe(true)
    const request = started.at(-1)!
    const replayed = request.messages.find((item) => item.id === 'a2')
    expect(replayed?.content).toContain('Let me look at the process that crashed')
    expect(replayed?.rounds?.[0]?.calls[0]).toMatchObject({ id: 'k1', output: 'Segmentation fault' })
  }, 20_000)
})

describe('agent state in the chat store', () => {
  /** A short agent chat whose one reply made a tool call. */
  function agentConversation(): Conversation {
    const user = message(0, null, 'user', 'look around')
    const reply: Message = {
      ...message(1, 'm0', 'assistant', 'Done.'),
      rounds: [{ text: '', calls: [{ id: 'old1', name: 'read_file', input: { path: 'a' }, output: 'aaa', isError: false }] }]
    }
    return { ...longConversation('c9', 0), title: 'Agent chat', agent: true, createdAt: 5, messages: { m0: user, m1: reply }, leafId: 'm1' }
  }

  it('records native turns, saved results and cleared calls, and sends them back with the next request', async () => {
    saved = [agentConversation()]
    await useChat.getState().open('c9')
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(await useChat.getState().send('continue', [], useChat.getState().activeId)).toBe(true)
    const request = started.at(-1)!
    // The run knows its conversation, the memory scope, a start date that never changes, and whether to verify.
    expect(request.agent).toEqual({ cwd: null, conversationId: 'c9', projectId: null, startedAt: 5, manageContext: true, verify: true })

    const roundNative = { protocol: 'openai' as const, providerId: 'p1', modelId: 'm1', data: { role: 'assistant', content: null, reasoning_content: 'why' } }
    const finalNative = { protocol: 'openai' as const, providerId: 'p1', modelId: 'm1', prefix: 'abc', data: { role: 'assistant', content: 'All set.' } }
    emit!({ requestId: request.requestId, type: 'round', calls: [{ id: 'n1', name: 'grep', input: { pattern: 'x' } }], native: roundNative })
    emit!({ requestId: request.requestId, type: 'tool_result', id: 'n1', output: 'preview', isError: false, outputPath: '/tmp/full.txt', durationMs: 42 })
    emit!({
      requestId: request.requestId,
      type: 'context',
      cleared: [
        { messageId: 'm1', round: 0, call: 0, outputPath: '/tmp/old1.txt' },
        { round: 0, call: 0, outputPath: '/tmp/full.txt' },
        // A reference that no longer exists is ignored.
        { messageId: 'm1', round: 7, call: 0, outputPath: '/tmp/none.txt' }
      ],
      tokensBefore: 100,
      tokensAfter: 50
    })
    emit!({ requestId: request.requestId, type: 'text', delta: 'All set.' })
    emit!({ requestId: request.requestId, type: 'done', finishReason: 'stop', native: finalNative })
    await until(() => useChat.getState().streaming.c9 === undefined)

    const conversation = useChat.getState().conversations.c9!
    expect(conversation.messages.m1!.rounds![0]!.calls[0]).toMatchObject({ id: 'old1', output: 'aaa', cleared: true, outputPath: '/tmp/old1.txt' })
    const reply = conversation.messages[conversation.leafId!]!
    expect(reply.native).toEqual(finalNative)
    expect(reply.rounds![0]!.native).toEqual(roundNative)
    expect(reply.rounds![0]!.calls[0]).toEqual({ id: 'n1', name: 'grep', input: { pattern: 'x' }, output: 'preview', isError: false, outputPath: '/tmp/full.txt', durationMs: 42, cleared: true })
    // What is saved to disk passes the same validation the main process applies.
    await until(() => saved.find((item) => item.id === 'c9')?.messages[reply.id]?.native !== undefined)
    expect(() => conversationSchema.parse(saved.find((item) => item.id === 'c9'))).not.toThrow()

    expect(await useChat.getState().send('again', [], useChat.getState().activeId)).toBe(true)
    const next = started.at(-1)!
    expect(() => chatRequestSchema.parse(next)).not.toThrow()
    const replayed = next.messages.find((item) => item.id === reply.id)!
    expect(replayed.native).toEqual(finalNative)
    expect(replayed.rounds![0]!.native).toEqual(roundNative)
    expect(replayed.rounds![0]!.calls[0]).toMatchObject({ cleared: true, outputPath: '/tmp/full.txt' })
    expect(next.messages.find((item) => item.id === 'm1')!.rounds![0]!.calls[0]).toMatchObject({ cleared: true, outputPath: '/tmp/old1.txt' })
  }, 20_000)

  it('turns context management off with automatic compaction', async () => {
    useApp.setState({ settings: { ...DEFAULT_SETTINGS, autoTitle: false, autoCompact: false } })
    saved = [agentConversation()]
    await useChat.getState().open('c9')
    expect(await useChat.getState().send('continue', [], useChat.getState().activeId)).toBe(true)
    expect(started.at(-1)!.agent?.manageContext).toBe(false)
  }, 20_000)

  it('records verification: evidence on calls, gate rounds, live status and the reply status, and replays gate rounds', async () => {
    saved = [agentConversation()]
    await useChat.getState().open('c9')
    expect(await useChat.getState().send('fix it', [], useChat.getState().activeId)).toBe(true)
    const request = started.at(-1)!
    const id = request.requestId
    const check = { id: '/p::test', name: 'test', kind: 'test' as const, source: 'project' as const, root: '/p', command: 'npm test', status: 'failed' as const, startedAt: 1, durationMs: 9, summary: 'exit code 1' }
    const run = { id: 'v1', trigger: 'gate' as const, startedAt: 1, durationMs: 9, roots: [{ root: '/p', tracking: 'git' as const, changedFiles: ['src/a.ts'] }], checks: [check], status: 'failed' as const }
    emit!({ requestId: id, type: 'round', calls: [{ id: 'w1', name: 'verify', input: {} }] })
    emit!({ requestId: id, type: 'tool_result', id: 'w1', output: 'Status: failed.', isError: true, verification: { ...run, id: 'v0', trigger: 'agent' } })
    emit!({ requestId: id, type: 'text', delta: 'All done.' })
    emit!({ requestId: id, type: 'verify_status', text: 'Verifying /p — test: npm test (1/1)' })
    await until(() => useChat.getState().verifying.c9 !== undefined)
    emit!({ requestId: id, type: 'verify_status', text: null })
    emit!({ requestId: id, type: 'gate', cycle: 1, message: '[Roar verification] test fails', run })
    emit!({ requestId: id, type: 'text', delta: 'The failure predates my change.' })
    const verification = { status: 'failed' as const, headline: 'Failed: test fails on the final state.', changedFiles: [], changedCount: 0, checks: [{ ...check, fresh: true }], gateCycles: 1, runs: 2 }
    emit!({ requestId: id, type: 'done', finishReason: 'stop', verification })
    await until(() => useChat.getState().streaming.c9 === undefined)

    expect(useChat.getState().verifying.c9).toBeUndefined()
    const conversation = useChat.getState().conversations.c9!
    const reply = conversation.messages[conversation.leafId!]!
    expect(reply.content).toBe('The failure predates my change.')
    expect(reply.verification).toEqual(verification)
    expect(reply.rounds!.map((round) => [round.text, round.calls.length, round.gate?.cycle])).toEqual([
      ['', 1, undefined],
      ['All done.', 0, 1]
    ])
    expect(reply.rounds![0]!.calls[0]!.verification?.id).toBe('v0')
    expect(reply.rounds![1]!.gate).toEqual({ cycle: 1, message: '[Roar verification] test fails', run })
    await until(() => saved.find((item) => item.id === 'c9')?.messages[reply.id]?.verification !== undefined)
    expect(() => conversationSchema.parse(saved.find((item) => item.id === 'c9'))).not.toThrow()

    expect(await useChat.getState().send('again', [], useChat.getState().activeId)).toBe(true)
    const next = started.at(-1)!
    expect(() => chatRequestSchema.parse(next)).not.toThrow()
    expect(next.messages.find((item) => item.id === reply.id)!.rounds![1]!.gate?.message).toBe('[Roar verification] test fails')
  }, 20_000)

  it('turns automatic verification off with its setting', async () => {
    useApp.setState({ settings: { ...DEFAULT_SETTINGS, autoTitle: false, verifyChanges: false } })
    saved = [agentConversation()]
    await useChat.getState().open('c9')
    expect(await useChat.getState().send('continue', [], useChat.getState().activeId)).toBe(true)
    expect(started.at(-1)!.agent?.verify).toBe(false)
  }, 20_000)
})
