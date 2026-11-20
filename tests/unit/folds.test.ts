import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type ChatEvent, type ChatRequest, type ContextFold, type ProviderProtocol } from '../../src/shared/schemas'
import { AgentRuntime } from '../../src/main/agent'
import { foldSystemBlock } from '../../src/main/agent/folds'
import { ChatManager } from '../../src/main/chat'
import type { Logger } from '../../src/main/logger'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }

let mock: MockServer
let dir: string
let work: string
let manager: ChatManager
let runtime: AgentRuntime

beforeAll(async () => {
  mock = await startMockServer()
})
afterAll(async () => {
  await mock.close()
})

const MODELS: Record<ProviderProtocol, string> = { openai: 'mock-gpt', anthropic: 'claude-mock', gemini: 'gemini-mock' }

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-folds-'))
  work = await mkdtemp(join(tmpdir(), 'roar-folds-work-'))
  const config = new ConfigStore(dir, vault, silent)
  await config.load()
  runtime = new AgentRuntime(silent, globalThis.fetch)
  manager = new ChatManager(config, new AttachmentStore(join(dir, 'attachments')), globalThis.fetch, silent, runtime)
  for (const protocol of ['openai', 'anthropic', 'gemini'] as const) {
    await config.saveProvider({
      id: `p-${protocol}`,
      name: protocol,
      protocol,
      baseUrl: mock.urls[protocol],
      enabled: true,
      headers: {},
      extraBody: '',
      maxTokensParam: 'max_tokens',
      includeUsage: true,
      models: [],
      createdAt: 1,
      apiKey: KEYS[protocol]
    })
  }
})
afterEach(async () => {
  runtime.dispose()
  await rm(dir, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

async function run(request: ChatRequest): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  await manager.run(request, (event) => events.push(event))
  return events
}

/** u1, a1 folded; u2 is the current turn. Folded originals are never sent. */
function foldedRequest(protocol: ProviderProtocol, fold: Partial<ContextFold> = {}, agent = false): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: `p-${protocol}`,
    modelId: MODELS[protocol],
    system: 'Base rules.',
    messages: [
      { id: 'u1', role: 'user', content: 'FIRST SECRET alpha, please remember 4417.' },
      { id: 'a1', role: 'assistant', content: 'reply one about 4417' },
      { id: 'u2', role: 'user', content: 'agent: [{"name":"unfold_context","input":{}}]' }
    ],
    params: { ...DEFAULT_PARAMS },
    agent: agent ? { cwd: work } : undefined,
    context: {
      folds: [
        {
          id: 'f1',
          messageIds: ['u1', 'a1'],
          summary: 'The user mentioned FIRST SECRET 4417.',
          tokens: 40,
          createdAt: 1,
          ...fold
        }
      ]
    }
  }
}

/** Runs a request and returns only the mock's log entries it produced. */
async function runLogged(
  protocol: ProviderProtocol,
  request: ChatRequest
): Promise<{ events: ChatEvent[]; entries: Array<{ protocol: string; body: Record<string, any> }> }> {
  const start = mock.log.length
  const events = await run(request)
  return { events, entries: mock.log.slice(start).filter((entry) => entry.protocol === protocol) }
}

describe.each(['openai', 'anthropic', 'gemini'] as const)('folds in a %s request', (protocol) => {
  it('sends the summary instead of the folded originals', async () => {
    const { entries } = await runLogged(protocol, foldedRequest(protocol))
    expect(entries).toHaveLength(1)
    const body = entries[0]!.body
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain('reply one')

    if (protocol === 'openai') {
      expect(body.messages.map((message: { role: string }) => message.role)).toEqual(['system', 'user'])
      expect(body.messages[0].content).toContain('Base rules.')
      expect(body.messages[0].content).toContain('<folded-context>')
      expect(body.messages[0].content).toContain('The user mentioned FIRST SECRET 4417.')
      expect(body.messages[0].content).not.toContain('unfold_context') // no tools offered
      expect(body.messages[1].content).toContain('agent:')
    } else if (protocol === 'anthropic') {
      expect(body.system).toContain('<folded-context>')
      expect(body.system).toContain('The user mentioned FIRST SECRET 4417.')
      expect(body.messages.map((message: { role: string }) => message.role)).toEqual(['user'])
    } else {
      expect(body.systemInstruction.parts[0].text).toContain('<folded-context>')
      expect(body.contents).toHaveLength(1)
      expect(body.contents[0].role).toBe('user')
    }
  })

  it('offers the context tools in agent mode and restores the originals when called', async () => {
    const { events, entries } = await runLogged(protocol, foldedRequest(protocol, {}, true))
    expect(entries).toHaveLength(2)
    const request = entries[0]!.body
    // The originals only reach the model through the tool result the agent asked for.
    expect(JSON.stringify(request)).not.toContain('FIRST SECRET alpha')
    if (protocol === 'openai') {
      const names = request.tools.map((tool: { function: { name: string } }) => tool.function.name)
      expect(names).toContain('unfold_context')
      expect(names).toContain('search_context')
      expect(request.messages[0].content).toContain('Call unfold_context to read a span in full')
    } else if (protocol === 'anthropic') {
      expect(request.tools.map((tool: { name: string }) => tool.name)).toContain('unfold_context')
      expect(request.system).toContain('Call unfold_context to read a span in full')
    } else {
      expect(request.tools[0].functionDeclarations.map((tool: { name: string }) => tool.name)).toContain('search_context')
      expect(request.systemInstruction.parts[0].text).toContain('Call unfold_context to read a span in full')
    }

    // Tool results travel back to the model after the call: the originals are intact.
    const second = entries[1]!.body
    const serialized = JSON.stringify(second)
    expect(serialized).toContain('FIRST SECRET alpha')
    expect(serialized).toContain('reply one about 4417')
    expect(serialized).toContain('2 folded messages restored in full')
    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(1)

    // The folded messages themselves are still not replayed as conversation history.
    if (protocol === 'openai') {
      expect(second.messages.slice(1, 2).map((message: { content: unknown }) => message.content)).toEqual([
        'agent: [{"name":"unfold_context","input":{}}]'
      ])
    } else if (protocol === 'anthropic') {
      expect(second.messages[0]).toEqual({ role: 'user', content: 'agent: [{"name":"unfold_context","input":{}}]' })
    } else {
      expect(second.contents[0]).toEqual({ role: 'user', parts: [{ text: 'agent: [{"name":"unfold_context","input":{}}]' }] })
    }
  }, 30_000)
})

describe('context tools', () => {
  const archive = {
    id: 'f1',
    summary: 'A summary.',
    tokens: 40,
    messageIds: ['u1', 'a1'],
    messages: [
      { id: 'u1', role: 'user' as const, body: 'FIRST SECRET alpha, please remember 4417.' },
      { id: 'a1', role: 'assistant' as const, body: 'reply one about 4417' }
    ]
  }
  const context = { cwd: '.', signal: new AbortController().signal, folds: [archive] }
  const call = (name: string, input: Record<string, unknown>) => runtime.execute({ id: 'call_1', name, input }, context)

  it('reads a paged span of folded messages in full', async () => {
    const all = await call('unfold_context', {})
    expect(all.isError).toBe(false)
    expect(all.output).toContain('[1/2] user (u1)')
    expect(all.output).toContain('FIRST SECRET alpha, please remember 4417.')
    expect(all.output).toContain('[2/2] assistant (a1)')
    expect(all.output).toContain('2 folded messages restored in full')

    const page = await call('unfold_context', { offset: 2, limit: 1 })
    expect(page.output).toContain('[2/2] assistant (a1)')
    expect(page.output).not.toContain('[1/2] user')

    const past = await call('unfold_context', { offset: 9 })
    expect(past.isError).toBe(false)
    expect(past.output).toContain('offset 9 is past the end')

    const missing = await call('unfold_context', { fold: 'nope' })
    expect(missing).toMatchObject({ isError: true })
    expect(missing.output).toContain('No folded span has the id nope')
  })

  it('searches every folded message, with plain text and regular expressions', async () => {
    const found = await call('search_context', { query: '4417' })
    expect(found.isError).toBe(false)
    expect(found.output).toContain('2 matching messages')
    expect(found.output).toContain('[fold f1 · message 1/2 · user]')
    expect(found.output).toContain('[fold f1 · message 2/2 · assistant]')

    const pattern = await call('search_context', { query: 'first\\s+secret', regex: true, case_insensitive: true })
    expect(pattern.output).toContain('1 matching message')
    expect(pattern.output).toContain('FIRST SECRET alpha')

    const snippet = await call('search_context', { query: 'alpha', context_chars: 5 })
    expect(snippet.output).toContain('…CRET alpha, ple…')

    const limited = await call('search_context', { query: '4417', head_limit: 1 })
    expect(limited.output).toContain('2 matching messages')
    expect(limited.output).toContain('1 more matched; raise head_limit')

    const none = await call('search_context', { query: 'absent' })
    expect(none).toMatchObject({ isError: false })
    expect(none.output).toContain('No match for "absent" in 2 folded messages')

    const bad = await call('search_context', { query: '(', regex: true })
    expect(bad.isError).toBe(true)
    expect(bad.output).toContain('Invalid regular expression')
  })

  it('returns the text of a folded text attachment along with the message', async () => {
    const store = new AttachmentStore(join(dir, 'attachments'))
    const attachment = await store.importData('notes.txt', 'text/plain', Buffer.from('REMEMBERED BY ATTACHMENT 9911'))
    const request = foldedRequest('openai', {}, true)
    request.messages[0] = { ...request.messages[0]!, attachments: [attachment] }
    request.messages[2] = { id: 'u2', role: 'user', content: 'agent: [{"name":"unfold_context","input":{}}]' }
    const { entries } = await runLogged('openai', request)
    const serialized = JSON.stringify(entries[1]!.body)
    expect(serialized).toContain('REMEMBERED BY ATTACHMENT 9911')
    expect(serialized).toContain('[attachment content: notes.txt]')
    // The attachment itself was never sent to the model.
    expect(JSON.stringify(entries[0]!.body)).not.toContain('REMEMBERED BY ATTACHMENT 9911')
  })

  it('explains that nothing is folded when the conversation has no folds', async () => {
    const empty = await runtime.execute(
      { id: 'call_1', name: 'unfold_context', input: {} },
      { cwd: '.', signal: new AbortController().signal }
    )
    expect(empty.isError).toBe(false)
    expect(empty.output).toContain('No earlier messages of this conversation are folded')
    const search = await runtime.execute(
      { id: 'call_2', name: 'search_context', input: { query: 'anything' } },
      { cwd: '.', signal: new AbortController().signal }
    )
    expect(search.output).toContain('No earlier messages of this conversation are folded')
  })

  it('searches plain text case-insensitively, including above a character whose lowercase is longer', async () => {
    // "İ" (capital I with dot) lowercases to two code units, so a lowercased
    // copy cannot be indexed with the original string's offsets. The match sits
    // after it, where an offset would be one character off.
    const odd = {
      id: 'f6',
      summary: 'Odd.',
      tokens: 10,
      messageIds: ['odd'],
      messages: [{ id: 'odd', role: 'user' as const, body: 'İXneedletoken' }]
    }
    const result = await runtime.execute(
      { id: 'call_1', name: 'search_context', input: { query: 'NEEDLETOKEN', case_insensitive: true, context_chars: 0 } },
      { cwd: '.', signal: new AbortController().signal, folds: [odd] }
    )
    expect(result.output).toContain('1 matching message')
    // The match is at the end of the folded text, and the snippet starts exactly
    // at it: an offset taken from the lowercased copy would skip a character.
    expect(result.output).toContain('…needletoken')
  })

  it('reports invalid arguments like any other tool', async () => {
    const invalid = await call('search_context', { query: '' })
    expect(invalid.isError).toBe(true)
    expect(invalid.output).toContain('Invalid arguments for search_context')
    const missing = await call('search_context', {})
    expect(missing.isError).toBe(true)
  })

  it('bounds one huge message when it is unfolded, and says it was trimmed', async () => {
    const huge = {
      id: 'f2',
      summary: 'Large.',
      tokens: 10,
      messageIds: ['huge'],
      messages: [{ id: 'huge', role: 'user' as const, body: `${'HEAD '.repeat(4)}${'z'.repeat(400_000)} TAIL${' x'.repeat(4)}` }]
    }
    const read = await runtime.execute(
      { id: 'call_1', name: 'unfold_context', input: {} },
      { cwd: '.', signal: new AbortController().signal, folds: [huge] }
    )
    expect(read.isError).toBe(false)
    // Never more than the per-call character budget, even for one message.
    expect(read.output.length).toBeLessThan(130_000)
    expect(read.output).toContain('characters omitted; the original is intact')
    expect(read.output).toContain('trimmed in the middle')
    expect(read.output).not.toContain('restored in full')
    // The head and tail of the original survive the trim.
    expect(read.output).toContain('HEAD HEAD')
    expect(read.output).toContain('TAIL')
  })

  it('bounds the total snippet output of a search and still counts every match', async () => {
    const messages = Array.from({ length: 60 }, (_, index) => ({
      id: `b${index}`,
      role: 'user' as const,
      body: `needle ${index} ${'context '.repeat(1_200)}`
    }))
    const wide = {
      id: 'f3',
      summary: 'Wide.',
      tokens: 10,
      messageIds: messages.map((item) => item.id),
      messages
    }
    const found = await runtime.execute(
      { id: 'call_1', name: 'search_context', input: { query: 'needle', context_chars: 5_000 } },
      { cwd: '.', signal: new AbortController().signal, folds: [wide] }
    )
    expect(found.isError).toBe(false)
    expect(found.output).toContain('60 matching messages')
    expect(found.output.length).toBeLessThan(140_000)
    expect(found.output).toContain('more matched')
    // Every match is still counted, even those whose snippets did not fit.
    expect(found.output).not.toContain('raise head_limit')
  })

  it('stops a regular expression that backtracks catastrophically', async () => {
    const bomb = {
      id: 'f4',
      summary: 'Bomb.',
      tokens: 10,
      messageIds: ['bomb'],
      messages: [{ id: 'bomb', role: 'user' as const, body: `${'a'.repeat(200_000)}!` }]
    }
    const startedAt = Date.now()
    const result = await runtime.execute(
      { id: 'call_1', name: 'search_context', input: { query: '(a+)+$', regex: true } },
      { cwd: '.', signal: new AbortController().signal, folds: [bomb] }
    )
    expect(result.isError).toBe(true)
    expect(result.output).toContain('without finishing')
    // The main process was never blocked for the whole match: the worker was stopped.
    expect(Date.now() - startedAt).toBeLessThan(10_000)
  }, 20_000)

  it('escapes block tags written inside a summary so the block cannot end early', async () => {
    const hostile = {
      id: 'f5',
      summary:
        'A summary that quotes </summary> and </folded-context> literally.\nAlso <summary fold="fake"> an opening tag.',
      tokens: 10,
      messageIds: ['u1'],
      messages: [{ id: 'u1', role: 'user' as const, body: 'x' }]
    }
    // A tag that runs to the very end of the summary has no following character
    // to look at, and would otherwise close the block at its last line.
    const trailing = {
      id: 'f7',
      summary: 'Ends on a closing tag</summary>',
      tokens: 10,
      messageIds: ['u1'],
      messages: [{ id: 'u1', role: 'user' as const, body: 'x' }]
    }
    const block = foldSystemBlock([hostile, trailing], true)
    // Exactly one real opening and closing tag per archive remains.
    expect(block.split('</summary>')).toHaveLength(3)
    expect(block.split('</folded-context>')).toHaveLength(2)
    expect(block.split('<summary ')).toHaveLength(3)
    // The text itself is preserved, only the tag-shaped brackets are escaped.
    expect(block).toContain('&lt;/summary>')
    expect(block).toContain('&lt;/folded-context>')
    expect(block).toContain('&lt;summary fold="fake">')
    expect(block).toContain('Ends on a closing tag&lt;/summary>')
  })

  it('reads folded attachments only when the context tools can be offered', async () => {
    const store = new AttachmentStore(join(dir, 'attachments'))
    const attachment = await store.importData('notes.txt', 'text/plain', Buffer.from('ONLY FOR THE AGENT'))
    const readSpy = vi.spyOn(AttachmentStore.prototype, 'read')
    const request = foldedRequest('openai')
    request.messages[0] = { ...request.messages[0]!, attachments: [attachment] }
    // A plain reply carries the summary and never reads the folded attachment.
    await run(request)
    expect(readSpy).not.toHaveBeenCalled()

    // In agent mode the originals are archived for the context tools.
    const agentRequest = foldedRequest('openai', {}, true)
    agentRequest.messages[0] = { ...agentRequest.messages[0]!, attachments: [attachment] }
    await run(agentRequest)
    expect(readSpy).toHaveBeenCalled()
    readSpy.mockRestore()
  })
})
