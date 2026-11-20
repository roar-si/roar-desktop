import { describe, expect, it } from 'vitest'
import {
  AUTO_COMPACT_TOKENS,
  MAX_FOLDED_SUMMARY_CHARS,
  chunkTranscript,
  cleanRecap,
  clampSummary,
  contextBudget,
  digestTranscript,
  estimateMessageTokens,
  estimateTextTokens,
  foldedMessageIds,
  foldsForIds,
  foldsForPath,
  measureSession,
  messageBody,
  planFold,
  recapTranscript
} from '../../src/shared/context'
import { summarizeFold, type SummaryComplete } from '../../src/renderer/src/lib/compaction'
import { DEFAULT_PARAMS, type ContextFold, type Conversation, type Message } from '../../src/shared/schemas'

function message(id: string, role: Message['role'], content: string, extra: Partial<Message> = {}): Message {
  return { id, parentId: null, role, content, createdAt: 1, status: 'complete', ...extra }
}

/** A straight branch of alternating user/assistant messages, ids m0, m1, … */
function branch(count: number, content: (index: number) => string = () => 'x'.repeat(5_000)): Message[] {
  return Array.from({ length: count }, (_, index) =>
    message(`m${index}`, index % 2 === 0 ? 'user' : 'assistant', content(index), { createdAt: index + 1 })
  )
}

function conversation(messages: Message[], folds: ContextFold[] = [], systemPrompt = 'sys'): Conversation {
  const ordered = messages.slice().sort((a, b) => a.createdAt - b.createdAt)
  // Chain the branch in creation order so `pathTo` reaches every message.
  const linked = ordered.map((item, index) => ({ ...item, parentId: index === 0 ? null : ordered[index - 1]!.id }))
  return {
    id: 'c1',
    title: 'Test',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    model: null,
    systemPrompt,
    personaId: null,
    projectId: null,
    agent: false,
    folds,
    params: { ...DEFAULT_PARAMS },
    messages: Object.fromEntries(linked.map((item) => [item.id, item])),
    leafId: linked.at(-1)?.id ?? null
  }
}

function fold(id: string, messageIds: string[], createdAt: number, summary = 'summary text'): ContextFold {
  return { id, messageIds, summary, tokens: 100, createdAt }
}

describe('token estimation and budget', () => {
  it('counts ASCII high and wide characters per character', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens('a'.repeat(3_500))).toBe(1_000)
    expect(estimateTextTokens('日本語')).toBe(3)
    expect(estimateTextTokens('ab日本')).toBe(3)
  })

  it('charges every part of a message: content, reasoning, attachments and tool steps', () => {
    const plain = message('u1', 'user', 'a'.repeat(350))
    expect(estimateMessageTokens(plain)).toBe(4 + 100)
    const full = message('a1', 'assistant', 'a'.repeat(350), {
      reasoning: 'b'.repeat(350),
      attachments: [
        { id: 'i1', name: 'photo.png', mimeType: 'image/png', size: 1, kind: 'image' },
        { id: 'p1', name: 'paper.pdf', mimeType: 'application/pdf', size: 1, kind: 'pdf' }
      ],
      rounds: [
        {
          text: 'c'.repeat(350),
          calls: [{ id: 'call_1', name: 'grep', input: { pattern: 'needle' }, output: 'd'.repeat(350) }]
        }
      ]
    })
    // content + reasoning + one round's text + call name and JSON + output, plus attachments.
    expect(estimateMessageTokens(full)).toBeGreaterThan(4 + 100 * 4 + 1_200 + 3_000)
  })

  it('compacts at 512K, or at 80% of a smaller reported window', () => {
    expect(AUTO_COMPACT_TOKENS).toBe(512_000)
    expect(contextBudget()).toEqual({ threshold: 512_000, keep: 128_000 })
    expect(contextBudget(1_000_000)).toEqual({ threshold: 512_000, keep: 128_000 })
    expect(contextBudget(200_000)).toEqual({ threshold: 160_000, keep: 56_000 })
    expect(contextBudget(10_000)).toEqual({ threshold: 8_000, keep: 4_000 })
  })
})

describe('folds applied to a branch', () => {
  const path = [message('m0', 'user', 'a'), message('m1', 'assistant', 'b'), message('m2', 'user', 'c')]

  it('applies only folds whose every message is on the path, oldest first', () => {
    const folds = [fold('f1', ['m1'], 5), fold('f2', ['m0'], 1), fold('f3', ['m0', 'other'], 0), fold('f4', [], 2)]
    expect(foldsForPath(path, folds).map((item) => item.id)).toEqual(['f2', 'f1'])
    expect(foldsForPath(path, undefined)).toEqual([])
  })

  it('collects the ids every fold hides', () => {
    expect([...foldedMessageIds([fold('f1', ['m0', 'm1'], 1), fold('f2', ['m1'], 2)])].sort()).toEqual(['m0', 'm1'])
  })

  it('selects the same folds from ids alone, the form the thread view uses', () => {
    const folds = [fold('f1', ['m1'], 5), fold('f2', ['m0'], 1), fold('f3', ['m0', 'other'], 0)]
    expect(foldsForIds(['m0', 'm1', 'm2'], folds).map((item) => item.id)).toEqual(['f2', 'f1'])
    expect(foldsForIds(['m1'], folds).map((item) => item.id)).toEqual(['f1'])
    expect(foldsForIds([], folds)).toEqual([])
    expect(foldsForIds(['m0'], undefined)).toEqual([])
  })
})

describe('measureSession', () => {
  it('replaces folded messages with their summaries and keeps the total', () => {
    const user = message('u1', 'user', 'a'.repeat(3_500))
    const reply = message('a1', 'assistant', 'reply', {
      createdAt: 2,
      usage: { inputTokens: 300, outputTokens: 50 }
    })
    const plain = measureSession(conversation([user, reply]), 'a1')
    expect(plain.total).toBe(plain.context)
    expect(plain.context).toBe(1 + 1_004 + 6)
    expect(plain.reported).toBe(350)

    const folded = measureSession(conversation([user, reply], [fold('f1', ['u1'], 3)]), 'a1')
    expect(folded.context).toBe(1 + estimateTextTokens('summary text') + 6)
    expect(folded.total).toBe(plain.total)
    // The fold is newer than the reply, so its usage no longer describes the next request.
    expect(folded.reported).toBe(0)
  })

  it('uses provider usage only for a single-request reply made after the newest fold', () => {
    const user = message('u1', 'user', 'a'.repeat(3_500))
    const reply = message('a1', 'assistant', 'reply', {
      createdAt: 5,
      usage: { inputTokens: 900, outputTokens: 100 }
    })
    const measured = measureSession(conversation([user, reply], [fold('f1', ['u1'], 1)]), 'a1')
    expect(measured.reported).toBe(1_000)
    expect(measured.context).toBe(1_000)

    const agentReply = message('a1', 'assistant', 'reply', {
      createdAt: 5,
      usage: { inputTokens: 900, outputTokens: 100 },
      rounds: [{ text: '', calls: [{ id: 'call_1', name: 'grep', input: {} }] }]
    })
    expect(measureSession(conversation([user, agentReply], [fold('f1', ['u1'], 1)]), 'a1').reported).toBe(0)
  })
})

describe('planFold', () => {
  it('keeps the recent window verbatim and starts the kept thread on a user message', () => {
    const path = branch(13)
    const plan = planFold(path, [], 8_000)
    expect(plan).not.toBeNull()
    expect(plan!.messageIds).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5'])
    expect(plan!.foldId).toBeNull()
    expect(plan!.tokens).toBeGreaterThanOrEqual(1_000)
    // The cut landed on an assistant turn and moved back to the user turn that opened it.
    expect(path[7]!.role).toBe('assistant')
    expect(path[6]!.role).toBe('user')
  })

  it('extends the newest applicable fold instead of starting another', () => {
    const path = [...branch(13), message('m13', 'assistant', 'x'.repeat(5_000), { createdAt: 14 })]
    const applied = [fold('f1', ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'], 1)]
    const plan = planFold(path, applied, 8_000)
    expect(plan).toEqual({
      messageIds: ['m6', 'm7'],
      foldId: 'f1',
      tokens: expect.any(Number)
    })
    expect(plan!.tokens).toBeGreaterThanOrEqual(1_000)

    // Nothing new to fold once the running summary covers the whole prefix.
    expect(planFold(path, [fold('f1', path.slice(0, 8).map((item) => item.id), 1)], 8_000)).toBeNull()
  })

  it('declines when the fold would be tiny or the thread is short', () => {
    expect(planFold(branch(10, () => 'tiny'), [], 1)).toBeNull()
    expect(planFold(branch(4), [], 1)).toBeNull()
  })
})

describe('transcript text', () => {
  it('renders everything a message carried as plain text', () => {
    const body = messageBody({
      role: 'assistant',
      content: 'Done.',
      reasoning: 'thinking',
      attachments: [{ name: 'notes.txt', kind: 'text' }],
      rounds: [
        {
          text: 'Looking.',
          calls: [
            { name: 'read_file', input: { path: 'notes.txt' }, output: 'alpha', isError: false },
            { name: 'write_file', input: { path: 'x' }, output: 'denied', isError: true }
          ]
        }
      ]
    })
    expect(body).toContain('Done.')
    expect(body).toContain('[reasoning]\nthinking')
    expect(body).toContain('[attachment: notes.txt (text)]')
    expect(body).toContain('[tool call read_file] {"path":"notes.txt"}')
    expect(body).toContain('[tool result]\nalpha')
    expect(body).toContain('[tool result (error)]\ndenied')
  })

  it('chunks a transcript to a token budget and clips what is too large', () => {
    const small = [message('u1', 'user', 'a'.repeat(100)), message('a1', 'assistant', 'b'.repeat(100))]
    const chunks = chunkTranscript(small, 1_000)
    expect(chunks).toHaveLength(1)
    expect(chunks[0]).toContain('### User')
    expect(chunks[0]).toContain('### Assistant')

    const huge = chunkTranscript([message('u1', 'user', 'a'.repeat(30_000))], 1_000)
    expect(huge).toHaveLength(1)
    expect(huge[0]).toContain('characters omitted; the original is intact')
    expect(huge[0]!.length).toBeLessThan(4_000)
  })

  it('digests every message to one line, and recaps from the newest end', () => {
    const messages = [
      message('u1', 'user', 'first\nquestion'),
      message('a1', 'assistant', 'answer', { reasoning: 'hidden reasoning' })
    ]
    const digest = digestTranscript(messages)
    expect(digest).toContain('- User: first question')
    expect(digest).toContain('- Assistant: answer')

    const recap = recapTranscript(messages)
    expect(recap).toContain('### User\nfirst question')
    expect(recap).toContain('### Assistant\nanswer')
    expect(recap).not.toContain('hidden reasoning')
    expect(recapTranscript(messages, ['Earlier summary text'])).toContain('### Earlier summary\nEarlier summary text')
    // A small budget keeps the folded summary and the newest message only.
    const small = recapTranscript(messages, ['Folded.'], 60)
    expect(small.length).toBeLessThan(90)
    expect(small).toContain('Folded.')
    expect(small).toContain('### Assistant\nanswer')
    expect(small).not.toContain('first question')
  })

  it('clamps a summary to its limit', () => {
    expect(clampSummary('  hi  ')).toBe('hi')
    const clamped = clampSummary('x'.repeat(MAX_FOLDED_SUMMARY_CHARS + 50))
    expect(clamped.length).toBeGreaterThan(MAX_FOLDED_SUMMARY_CHARS)
    expect(clamped).toContain('[… summary truncated]')
  })

  it('cleans one line out of whatever the recap model wrote', () => {
    expect(cleanRecap('')).toBe('')
    expect(cleanRecap('  \n')).toBe('')
    expect(cleanRecap('**Recap:** "We fixed the parser and the tests pass."\nignored second line')).toBe(
      'We fixed the parser and the tests pass.'
    )
    expect(cleanRecap('- Session summary — Renamed the store module')).toBe('Renamed the store module')
    expect(cleanRecap('   a   long\nline   ')).toBe('a long')
    expect(cleanRecap('x'.repeat(400)).length).toBe(220)
  })
})

describe('summarizeFold', () => {
  function recorder(answer: (system: string, user: string, call: number) => string | Promise<string>): {
    complete: SummaryComplete
    calls: Array<{ system: string; user: string }>
  } {
    const calls: Array<{ system: string; user: string }> = []
    const complete: SummaryComplete = async (system, user) => {
      calls.push({ system, user })
      return answer(system, user, calls.length)
    }
    return { complete, calls }
  }

  it('summarizes a small span directly, building on the previous summary', async () => {
    const { complete, calls } = recorder(() => 'Fresh summary.')
    const result = await summarizeFold(complete, 'Older summary.', [message('u1', 'user', 'hello')])
    expect(result).toBe('Fresh summary.')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.user).toContain('<previous-summary>\nOlder summary.\n</previous-summary>')
    expect(calls[0]!.user).toContain('### User\nhello')
    expect(calls[0]!.system).toContain('running summary')
  })

  it('summarizes large spans in parts and merges them', async () => {
    const messages = branch(3, () => 'x'.repeat(30_000)).map((item, index): Message => ({ ...item, role: index % 2 ? 'assistant' : 'user' }))
    const { complete, calls } = recorder((_system, user) => (user.startsWith('<parts>') ? 'MERGED SUMMARY' : 'PART'))
    const result = await summarizeFold(complete, '', messages, 20_000)
    expect(result).toBe('MERGED SUMMARY')
    expect(calls).toHaveLength(4)
    const parts = calls.filter((call) => call.user.includes('<conversation-part'))
    expect(parts).toHaveLength(3)
    expect(parts.map((call) => call.user.match(/index="(\d+)"/)![1]).sort()).toEqual(['1', '2', '3'])
    const merge = calls.find((call) => call.user.startsWith('<parts>'))!
    expect(merge.user).toContain('<part index="1">')
    expect(merge.user).toContain('Merge the previous summary')
  })

  it('falls back to a deterministic digest when the model fails', async () => {
    const single = recorder(() => {
      throw new Error('offline')
    })
    const one = await summarizeFold(single.complete, 'Previous.', [message('u1', 'user', 'hello there')])
    expect(one).toContain('Previous.')
    expect(one).toContain('### User\nhello there')
    expect(single.calls).toHaveLength(1)

    // Six parts, three workers: after the first failure each worker stops asking
    // the model, and no merge request is attempted.
    const many = recorder(() => {
      throw new Error('offline')
    })
    const messages = branch(6, () => 'x'.repeat(30_000))
    const result = await summarizeFold(many.complete, '', messages, 20_000)
    expect(result).toContain('- User:')
    expect(many.calls.length).toBeLessThanOrEqual(3)
  })

  it('keeps the part summaries when only the merge call fails', async () => {
    const { complete } = recorder((_system, user) => {
      if (user.startsWith('<parts>')) throw new Error('merge failed')
      return 'PART TEXT'
    })
    const messages = branch(6, () => 'x'.repeat(30_000))
    const result = await summarizeFold(complete, '', messages, 20_000)
    // digestTranscript of the originals, since the parts could not be merged.
    expect(result).toContain('- User: xxxx')
    expect(result).not.toContain('MERGED')
  })
})
