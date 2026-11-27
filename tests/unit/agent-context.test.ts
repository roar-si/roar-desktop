import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clearedToolOutput, estimateMessageTokens } from '../../src/shared/context'
import {
  DEFAULT_PARAMS,
  type ChatEvent,
  type ChatRequest,
  type ChatRequestMessage,
  type ModelInfo,
  type NativeTurnRecord,
  type ProviderProtocol
} from '../../src/shared/schemas'
import { AgentRuntime, type AgentPaths } from '../../src/main/agent'
import { estimateRequestTokens } from '../../src/main/agent/clearing'
import { removeConversationFiles, resultLimit } from '../../src/main/agent/output'
import { ChatManager } from '../../src/main/chat'
import type { Logger } from '../../src/main/logger'
import { anthropicPrefix, buildAnthropicParams } from '../../src/main/providers/anthropic'
import { buildOpenAiBody } from '../../src/main/providers/openai'
import type { AdapterContext, ChatTurn, NormalizedMessage, StreamRequest, ToolDefinition } from '../../src/main/providers/types'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type ResolvedProvider, type Vault } from '../../src/main/store/config'
import { ConversationStore } from '../../src/main/store/conversations'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

/**
 * The model owns its context: provider-native reasoning survives from turn to
 * turn (and is dropped exactly when the provider would reject it), long tool
 * results are kept whole in files instead of being cut, old results are
 * cleared near the limit with a note the model can follow, read-only calls run
 * together, and a conversation's agent files live and die with it.
 */

const lines: string[] = []
const recording: Logger = {
  debug() {},
  info: (message) => void lines.push(String(message)),
  warn: (message) => void lines.push(String(message)),
  error: (message) => void lines.push(String(message))
}
const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }
const isWindows = process.platform === 'win32'

let mock: MockServer
let dir: string
let work: string
let paths: AgentPaths
let manager: ChatManager
let runtime: AgentRuntime

beforeAll(async () => {
  mock = await startMockServer()
})
afterAll(async () => {
  await mock.close()
})

const MODELS: Record<ProviderProtocol, string> = { openai: 'mock-gpt', anthropic: 'claude-mock', gemini: 'gemini-mock' }
const STARTED_AT = new Date(2026, 10, 1, 12).getTime()

beforeEach(async () => {
  lines.length = 0
  dir = await mkdtemp(join(tmpdir(), 'roar-agent-context-'))
  work = await mkdtemp(join(tmpdir(), 'roar-agent-context-work-'))
  paths = { outputs: join(dir, 'agent', 'outputs'), memory: join(dir, 'agent', 'memory') }
  const config = new ConfigStore(dir, vault, recording)
  await config.load()
  runtime = new AgentRuntime(recording, globalThis.fetch, undefined, {}, paths)
  manager = new ChatManager(config, new AttachmentStore(join(dir, 'attachments')), globalThis.fetch, recording, runtime)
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
  // A small-window model, so context management can be exercised with small inputs.
  await config.saveProvider({
    id: 'p-small',
    name: 'small',
    protocol: 'openai',
    baseUrl: mock.urls.openai,
    enabled: true,
    headers: {},
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [{ id: 'mock-gpt', contextWindow: 20_000 }],
    createdAt: 1,
    apiKey: KEYS.openai
  })
})
afterEach(async () => {
  runtime.dispose()
  await rm(dir, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
})

function agentRequest(protocol: ProviderProtocol, messages: ChatRequestMessage[], overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: `p-${protocol}`,
    modelId: MODELS[protocol],
    system: 'Project rules here.',
    messages,
    params: { ...DEFAULT_PARAMS },
    agent: { cwd: work, conversationId: 'conv1', projectId: null, startedAt: STARTED_AT },
    ...overrides
  }
}

async function run(request: ChatRequest): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  await manager.run(request, (event) => events.push(event))
  return events
}

const textOf = (events: ChatEvent[]): string => events.map((event) => (event.type === 'text' ? event.delta : '')).join('')
const lastBody = (protocol: ProviderProtocol) => mock.log.filter((entry) => entry.protocol === protocol).at(-1)!.body
const agentPrompt = (calls: unknown[]): string => `agent: ${JSON.stringify(calls)}`

function only<Type extends ChatEvent['type']>(events: ChatEvent[], type: Type): Array<Extract<ChatEvent, { type: Type }>> {
  return events.filter((event): event is Extract<ChatEvent, { type: Type }> => event.type === type)
}

/** The conversation as the renderer persists it after the first run, followed by a new prompt. */
function persisted(prompt: string, events: ChatEvent[], next: string): ChatRequestMessage[] {
  const round = only(events, 'round')[0]!
  const results = only(events, 'tool_result')
  const done = only(events, 'done')[0]!
  return [
    { id: 'u1', role: 'user', content: prompt },
    {
      id: 'a1',
      role: 'assistant',
      content: textOf(events),
      rounds: [
        {
          text: '',
          calls: round.calls.map((call) => {
            const result = results.find((item) => item.id === call.id)!
            return { ...call, output: result.output, isError: result.isError }
          }),
          ...(round.native ? { native: round.native } : {})
        }
      ],
      ...(done.native ? { native: done.native } : {})
    },
    { id: 'u2', role: 'user', content: next }
  ]
}

type AnthropicBlock = { type: string; [key: string]: unknown }
const thinkingIn = (message: { content: unknown }): number =>
  Array.isArray(message.content)
    ? (message.content as AnthropicBlock[]).filter((block) => block.type === 'thinking' || block.type === 'redacted_thinking').length
    : 0

/* ───────────── Provider-native state across turns ───────────── */

describe('provider-native reasoning across turns', () => {
  it('keeps Anthropic thinking blocks, with their signatures, on the next user turn', async () => {
    const prompt = agentPrompt([{ name: 'list_directory', input: {} }])
    const params = { ...DEFAULT_PARAMS, reasoningEffort: 'high' as const }
    const first = await run(agentRequest('anthropic', [{ id: 'u1', role: 'user', content: prompt }], { params }))

    const round = only(first, 'round')[0]!
    expect(round.native).toMatchObject({ protocol: 'anthropic', providerId: 'p-anthropic', modelId: 'claude-mock' })
    expect(round.native?.prefix).toMatch(/^[0-9a-f]{64}$/)
    const done = only(first, 'done')[0]!
    // A finished answer that thought keeps its thinking too.
    expect(done.native?.data).toEqual([
      { type: 'thinking', thinking: 'Considering the request. ', signature: 'c2lnbmF0dXJl' },
      { type: 'text', text: expect.stringContaining('Tool said:') }
    ])

    await run(agentRequest('anthropic', persisted(prompt, first, 'and next?'), { params }))
    const body = lastBody('anthropic')
    expect(body.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    expect(body.messages[1].content[0]).toEqual({ type: 'thinking', thinking: 'Considering the request. ', signature: 'c2lnbmF0dXJl' })
    expect(body.messages[1].content[1]).toMatchObject({ type: 'tool_use', name: 'list_directory' })
    expect(thinkingIn(body.messages[3])).toBe(1)
    expect(lines.some((line) => line.includes('left out'))).toBe(false)
  })

  it('leaves the thinking out once the prefix it was produced under has changed', async () => {
    const prompt = agentPrompt([{ name: 'list_directory', input: {} }])
    const params = { ...DEFAULT_PARAMS, reasoningEffort: 'high' as const }
    const first = await run(agentRequest('anthropic', [{ id: 'u1', role: 'user', content: prompt }], { params }))

    // A different system prompt: every block was bound to the old one.
    await run(agentRequest('anthropic', persisted(prompt, first, 'and next?'), { params, system: 'New project rules.' }))
    const body = lastBody('anthropic')
    expect(body.messages.map((message: { content: string | AnthropicBlock[] }) => thinkingIn(message))).toEqual([0, 0, 0, 0, 0])
    // The turns themselves stay: tool use, results and text.
    expect(body.messages[1].content).toEqual([{ type: 'tool_use', id: 'toolu_0', name: 'list_directory', input: {} }])
    expect(body.messages[3].content).toEqual([{ type: 'text', text: expect.stringContaining('Tool said:') }])
    expect(lines.some((line) => line.includes('left out 2'))).toBe(true)
  })

  it('sends turns from another model in the canonical form', async () => {
    const prompt = agentPrompt([{ name: 'list_directory', input: {} }])
    const params = { ...DEFAULT_PARAMS, reasoningEffort: 'high' as const }
    const first = await run(agentRequest('anthropic', [{ id: 'u1', role: 'user', content: prompt }], { params }))
    await run(agentRequest('anthropic', persisted(prompt, first, 'and next?'), { params, modelId: 'claude-mock-2' }))
    const body = lastBody('anthropic')
    expect(body.messages.map((message: { content: string | AnthropicBlock[] }) => thinkingIn(message))).toEqual([0, 0, 0, 0, 0])
    expect(body.messages[3]).toEqual({ role: 'assistant', content: expect.stringContaining('Tool said:') })
  })

  it('replays Gemini thought signatures on later turns for the same model only', async () => {
    const prompt = agentPrompt([{ name: 'list_directory', input: {} }])
    const first = await run(agentRequest('gemini', [{ id: 'u1', role: 'user', content: prompt }]))
    expect(only(first, 'round')[0]!.native).toMatchObject({ protocol: 'gemini', providerId: 'p-gemini', modelId: 'gemini-mock' })

    await run(agentRequest('gemini', persisted(prompt, first, 'and next?')))
    expect(lastBody('gemini').contents[1].parts[0]).toEqual({
      functionCall: { name: 'list_directory', args: {} },
      thoughtSignature: 'Z2VtaW5pLXNpZw=='
    })

    await run(agentRequest('gemini', persisted(prompt, first, 'and next?'), { modelId: 'gemini-other' }))
    expect(lastBody('gemini').contents[1].parts[0]).toEqual({ functionCall: { name: 'list_directory', args: {} } })
  })

  it('echoes OpenAI-style reasoning_content within the current turn only', () => {
    const context: AdapterContext = { provider: resolved('openai'), fetch: globalThis.fetch, signal: new AbortController().signal }
    const native = (call: string): NativeTurnRecord => ({
      protocol: 'openai',
      providerId: 'p-openai',
      modelId: 'mock-gpt',
      data: { role: 'assistant', content: null, tool_calls: [{ id: call, type: 'function', function: { name: 'glob', arguments: '{}' } }], reasoning_content: `thought ${call}` }
    })
    const assistant = (call: string): ChatTurn => ({
      role: 'assistant',
      content: '',
      attachments: [],
      toolCalls: [{ id: call, name: 'glob', input: {} }],
      native: native(call)
    })
    const body = buildOpenAiBody(context, {
      modelId: 'mock-gpt',
      model: undefined,
      system: '',
      params: { ...DEFAULT_PARAMS },
      messages: [
        { role: 'user', content: 'first', attachments: [] },
        assistant('c1'),
        { role: 'tool', results: [{ id: 'c1', name: 'glob', output: 'a', isError: false }] },
        { role: 'user', content: 'second', attachments: [] },
        assistant('c2'),
        { role: 'tool', results: [{ id: 'c2', name: 'glob', output: 'b', isError: false }] }
      ]
    }) as { messages: Array<Record<string, unknown>> }
    expect(body.messages[1]!['reasoning_content']).toBeUndefined()
    expect(body.messages[4]!['reasoning_content']).toBe('thought c2')
  })
})

/* ───────────── The Anthropic prefix check ───────────── */

function resolved(protocol: ProviderProtocol, overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  return {
    id: `p-${protocol}`,
    name: protocol,
    protocol,
    baseUrl: mock.urls[protocol],
    enabled: true,
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [],
    createdAt: 0,
    apiKey: KEYS[protocol],
    headers: {},
    ...overrides
  }
}

describe('Anthropic thinking-block binding', () => {
  const tools: ToolDefinition[] = [
    { name: 'read_file', description: 'Read.', parameters: { type: 'object', properties: {} } },
    { name: 'grep', description: 'Search.', parameters: { type: 'object', properties: {} } }
  ]
  const context = (): AdapterContext => ({ provider: resolved('anthropic'), fetch: globalThis.fetch, signal: new AbortController().signal })
  const request = (messages: NormalizedMessage[], system = 'System.', toolset = tools, model?: ModelInfo): StreamRequest => ({
    modelId: 'claude-mock',
    model,
    system,
    messages,
    tools: toolset,
    params: { ...DEFAULT_PARAMS, reasoningEffort: 'high' }
  })
  const user = (content: string): NormalizedMessage => ({ role: 'user', content, attachments: [] })
  const answer = (text: string, prefix: string | undefined): ChatTurn => ({
    role: 'assistant',
    content: text,
    attachments: [],
    native: {
      protocol: 'anthropic',
      providerId: 'p-anthropic',
      modelId: 'claude-mock',
      ...(prefix ? { prefix } : {}),
      data: [
        { type: 'thinking', thinking: `about ${text}`, signature: `sig-${text}` },
        { type: 'text', text }
      ]
    }
  })
  const thinkingPerMessage = (params: { messages: ReadonlyArray<{ content: unknown }> }): number[] => params.messages.map(thinkingIn)

  /** Two answered turns, each bound to the request that produced it. */
  function history(): { u1: NormalizedMessage; a1: ChatTurn; u2: NormalizedMessage; a2: ChatTurn } {
    const u1 = user('first question')
    const a1 = answer('one', anthropicPrefix(buildAnthropicParams(context(), request([u1]))))
    const u2 = user('second question')
    const a2 = answer('two', anthropicPrefix(buildAnthropicParams(context(), request([u1, a1, u2]))))
    return { u1, a1, u2, a2 }
  }

  it('sends every block while the history is unchanged', () => {
    const { u1, a1, u2, a2 } = history()
    expect(thinkingPerMessage(buildAnthropicParams(context(), request([u1, a1, u2, a2, user('third')])))).toEqual([0, 1, 0, 1, 0])
  })

  it('drops the blocks after an edited message, and keeps the ones before it', () => {
    const { u1, a1, a2 } = history()
    const params = buildAnthropicParams(context(), request([u1, a1, user('second question, edited'), a2, user('third')]))
    expect(thinkingPerMessage(params)).toEqual([0, 1, 0, 0, 0])
    // The turn keeps its text.
    expect(params.messages[3]!.content).toEqual([{ type: 'text', text: 'two' }])
  })

  it('drops every block when the system prompt or the tool set changes, but not when tools are only reordered', () => {
    const { u1, a1, u2, a2 } = history()
    const messages = [u1, a1, u2, a2, user('third')]
    expect(thinkingPerMessage(buildAnthropicParams(context(), request(messages, 'Another system.')))).toEqual([0, 0, 0, 0, 0])
    const more = [...tools, { name: 'glob', description: 'Find.', parameters: { type: 'object', properties: {} } }]
    expect(thinkingPerMessage(buildAnthropicParams(context(), request(messages, 'System.', more)))).toEqual([0, 0, 0, 0, 0])
    expect(thinkingPerMessage(buildAnthropicParams(context(), request(messages, 'System.', [...tools].reverse())))).toEqual([0, 1, 0, 1, 0])
  })

  it('treats a block without a recorded prefix as unverifiable, from there on', () => {
    const { u1, a1, u2 } = history()
    const a2 = answer('two', undefined)
    expect(thinkingPerMessage(buildAnthropicParams(context(), request([u1, a1, u2, a2, user('third')])))).toEqual([0, 1, 0, 0, 0])
  })

  it('builds the same body every time, so later requests keep one prefix', () => {
    const { u1, a1, a2 } = history()
    const messages = [u1, a1, user('edited'), a2, user('third')]
    expect(JSON.stringify(buildAnthropicParams(context(), request(messages)))).toBe(JSON.stringify(buildAnthropicParams(context(), request(messages))))
  })

  it('caches automatically on the official API only', () => {
    const official = { ...context(), provider: resolved('anthropic', { baseUrl: 'https://api.anthropic.com' }) }
    expect(buildAnthropicParams(official, request([user('hi')])).cache_control).toEqual({ type: 'ephemeral' })
    expect(buildAnthropicParams(context(), request([user('hi')])).cache_control).toBeUndefined()
  })
})

/* ───────────── Faithful results ───────────── */

describe('long results are kept whole', () => {
  const never = new AbortController().signal
  let counter = 0
  const call = (name: string, input: Record<string, unknown>, extra: { outputDir?: string; resultLimit?: number } = {}) =>
    runtime.execute({ id: `c${++counter}`, name, input }, { cwd: work, signal: never, ...extra })

  it('saves a long command output to a file and shows its beginning and end', async () => {
    const outputDir = join(dir, 'out')
    const command = isWindows ? '1..3000 | ForEach-Object { "line $_" }' : 'for i in $(seq 1 3000); do echo "line $i"; done'
    const outcome = await call('run_command', { command }, { outputDir, resultLimit: 4_000 })
    expect(outcome.isError).toBe(false)
    expect(outcome.outputPath).toBeDefined()
    expect(outcome.output.length).toBeLessThanOrEqual(4_000)
    expect(outcome.output).toContain('line 1\n')
    expect(outcome.output).toContain('line 3000')
    expect(outcome.output).toMatch(/exit code 0/)
    expect(outcome.output).toContain(outcome.outputPath!)
    const saved = await readFile(outcome.outputPath!, 'utf8')
    for (const sample of ['line 1\n', 'line 1500\n', 'line 3000']) expect(saved).toContain(sample)
  }, 60_000)

  it('clips in the middle only when there is nowhere to save the whole result', async () => {
    const outcome = await call('run_command', { command: isWindows ? "'y' * 9000" : "printf 'y%.0s' $(seq 1 9000)" }, { resultLimit: 4_000 })
    expect(outcome.outputPath).toBeUndefined()
    expect(outcome.output.length).toBeLessThan(4_200)
    expect(outcome.output).toContain('characters omitted')
  }, 60_000)

  it('pages read_file within the character budget', async () => {
    const body = Array.from({ length: 100 }, (_, index) => `${index + 1}`.padEnd(100, '.')).join('\n')
    await writeFile(join(work, 'wide.txt'), body)
    const page = await call('read_file', { path: 'wide.txt' }, { resultLimit: 1_000 })
    // The page and its note fit the budget, so nothing is clipped out of the middle.
    expect(page.output.length).toBeLessThanOrEqual(1_000)
    expect(page.output).not.toContain('omitted')
    const next = Number(/This page stopped at 1000 characters; the file is 9\.\d KB\. Read again with offset=(\d+) to continue\./.exec(page.output)?.[1])
    const shown = page.output.split('\n').filter((line) => /^\s+\d+\t/.test(line))
    expect(shown.map((line) => Number(line.split('\t')[0]))).toEqual(Array.from({ length: next - 1 }, (_, index) => index + 1))
    const following = await call('read_file', { path: 'wide.txt', offset: next, limit: 2 }, { resultLimit: 1_000 })
    expect(following.output.split('\n')[0]).toBe(`${String(next).padStart(6)}\t${`${next}`.padEnd(100, '.')}`)
  })

  it('pages grep and glob results with offset', async () => {
    for (let index = 0; index < 5; index++) await writeFile(join(work, `f${index}.txt`), `needle ${index}\n`)
    const first = await call('grep', { pattern: 'needle', output_mode: 'content', head_limit: 2 })
    expect(first.output.split('\n').slice(0, 2)).toHaveLength(2)
    expect(first.output).toContain('Continue with offset=2')
    const rest = await call('grep', { pattern: 'needle', output_mode: 'content', head_limit: 2, offset: 4 })
    expect(rest.output).toContain('needle 4')
    expect(rest.output).toContain('Results 5–5; nothing follows.')
    const past = await call('grep', { pattern: 'needle', output_mode: 'content', offset: 50 })
    expect(past.output).toContain('offset 50 is past the end')

    const globbed = await call('glob', { pattern: '*.txt', offset: 3 })
    expect(globbed.output.split('\n')).toHaveLength(2)
    expect((await call('glob', { pattern: '*.txt', offset: 9 })).output).toContain('past the end')
  })

  it('saves the previous version of a file before write_file or edit_file changes it', async () => {
    const outputDir = join(dir, 'out')
    await writeFile(join(work, 'keep.txt'), 'version one\n')
    const edited = await call('edit_file', { path: 'keep.txt', old_string: 'one', new_string: 'two' }, { outputDir })
    const editBackup = /Previous version saved at (.+?)\.\n/.exec(edited.output)?.[1]
    expect(editBackup).toBeDefined()
    expect(await readFile(editBackup!, 'utf8')).toBe('version one\n')

    const written = await call('write_file', { path: 'keep.txt', content: 'version three\n' }, { outputDir })
    const writeBackup = /Previous version saved at (.+)\.$/.exec(written.output)?.[1]
    expect(await readFile(writeBackup!, 'utf8')).toBe('version two\n')
    expect(await readFile(join(work, 'keep.txt'), 'utf8')).toBe('version three\n')
    // A new file has no previous version.
    expect((await call('write_file', { path: 'fresh.txt', content: 'x' }, { outputDir })).output).not.toContain('Previous version')
  })
})

/* ───────────── Concurrency ───────────── */

describe('tool calls of one turn', () => {
  it('classifies reads as concurrent and every change as a barrier', () => {
    const safe = (name: string, input: Record<string, unknown> = {}) => runtime.isConcurrencySafe({ id: 'x', name, input })
    for (const name of ['read_file', 'grep', 'glob', 'list_directory', 'web_search', 'command_output', 'search_context']) expect(safe(name)).toBe(true)
    for (const name of ['write_file', 'edit_file', 'run_command', 'stop_command']) expect(safe(name)).toBe(false)
    expect(safe('web_fetch', { url: 'https://example.com' })).toBe(true)
    expect(safe('web_fetch', { url: 'https://example.com', save_to: 'x.bin' })).toBe(false)
    expect(safe('web_crawl', { url: 'https://example.com', save_dir: 'site' })).toBe(false)
  })

  it('runs the reads of one turn at the same time', async () => {
    const started = await runtime.execute(
      { id: 'bg', name: 'run_command', input: { command: isWindows ? 'Start-Sleep -Seconds 30' : 'sleep 30', background: true } },
      { cwd: work, signal: new AbortController().signal }
    )
    const id = /as (bg\d+)/.exec(started.output)![1]!
    try {
      const calls = [
        { name: 'command_output', input: { id, wait_ms: 1_500 } },
        { name: 'command_output', input: { id, wait_ms: 1_500 } }
      ]
      const begin = Date.now()
      const events = await run(agentRequest('openai', [{ role: 'user', content: agentPrompt(calls) }]))
      const elapsed = Date.now() - begin
      expect(only(events, 'tool_result')).toHaveLength(2)
      // One after the other would take at least 3 s.
      expect(elapsed).toBeLessThan(2_900)
    } finally {
      await runtime.execute({ id: 'stop', name: 'stop_command', input: { id } }, { cwd: work, signal: new AbortController().signal })
    }
  }, 30_000)

  it('keeps a change between reads in order', async () => {
    const calls = [
      { name: 'read_file', input: { path: 'seq.txt' } },
      { name: 'write_file', input: { path: 'seq.txt', content: 'v1' } },
      { name: 'read_file', input: { path: 'seq.txt' } }
    ]
    const events = await run(agentRequest('openai', [{ role: 'user', content: agentPrompt(calls) }]))
    const results = only(events, 'tool_result')
    expect(results.map((result) => result.isError)).toEqual([true, false, false])
    expect(results[2]!.output).toBe('     1\tv1')
    // Results go back in call order whatever order they finished in.
    const tail = lastBody('openai').messages.slice(-3)
    expect(tail.map((message: { tool_call_id: string }) => message.tool_call_id)).toEqual(['call_0', 'call_1', 'call_2'])
  })
})

/* ───────────── Clearing near the limit ───────────── */

describe('tool-result clearing', () => {
  /** A finished reply with eight rounds of large results: past the small model's threshold. */
  function bigHistory(cleared: Record<number, string> = {}): ChatRequestMessage[] {
    const rounds = Array.from({ length: 8 }, (_, index) => ({
      text: '',
      calls: [
        {
          id: `call_r${index}`,
          name: 'read_file',
          input: { path: `part${index}.txt` },
          output: `round ${index}: ${'x'.repeat(6_500)}`,
          isError: false,
          ...(cleared[index] ? { outputPath: cleared[index], cleared: true } : {})
        }
      ]
    }))
    return [
      { id: 'u1', role: 'user', content: 'read every part' },
      { id: 'a1', role: 'assistant', content: 'Read them all.', rounds }
    ]
  }

  const small = (messages: ChatRequestMessage[]): ChatRequest => agentRequest('openai', messages, { providerId: 'p-small' })
  type WireMessage = { role: string; tool_call_id?: string; content: string }
  const toolContents = (body: Record<string, unknown>): Record<string, string> =>
    Object.fromEntries(
      (body['messages'] as WireMessage[]).filter((message) => message.role === 'tool').map((message) => [message.tool_call_id, message.content])
    )

  it('replaces the oldest results with a note naming the file that holds each', async () => {
    const prompt = agentPrompt([{ name: 'list_directory', input: {} }])
    const events = await run(small([...bigHistory(), { id: 'u2', role: 'user', content: prompt }]))
    const context = only(events, 'context')
    // A long reply may clear more than once, as each new round pushes the request back over the threshold.
    const cleared = context.flatMap((event) => event.cleared)
    // The oldest first, never skipping one; the newest three rounds are never cleared.
    expect(cleared.map((entry) => entry.round)).toEqual(Array.from({ length: cleared.length }, (_, index) => index))
    expect(cleared.length).toBeGreaterThanOrEqual(5)
    expect(cleared.every((entry) => entry.messageId === 'a1' && entry.call === 0)).toBe(true)
    const kept = [5, 6, 7, 8].filter((round) => !cleared.some((entry) => entry.round === round))
    expect(kept.length).toBeGreaterThanOrEqual(3)
    expect(context[0]!.tokensAfter).toBeLessThan(context[0]!.tokensBefore)

    // Every earlier request carried the notes once they were made.
    const contents = toolContents(lastBody('openai'))
    for (const entry of cleared) {
      expect(contents[`call_r${entry.round}`]).toBe(clearedToolOutput(entry.outputPath))
      // The full result is in the file the note names.
      expect(await readFile(entry.outputPath, 'utf8')).toBe(`round ${entry.round}: ${'x'.repeat(6_500)}`)
      expect(entry.outputPath.startsWith(join(paths.outputs, 'conv1'))).toBe(true)
    }
    for (const round of [6, 7]) expect(contents[`call_r${round}`]).toContain(`round ${round}: xxx`)
    expect(lines.filter((line) => line.includes('tool result(s) from context'))).toHaveLength(context.length)

    // Recorded in the conversation, the next request sends the same notes and clears nothing more.
    const recorded = Object.fromEntries(cleared.map((entry) => [entry.round, entry.outputPath]))
    const again = await run(small([...bigHistory(recorded), { id: 'u2', role: 'user', content: 'thanks' }]))
    expect(only(again, 'context')).toHaveLength(0)
    const replayed = toolContents(lastBody('openai'))
    for (const entry of cleared) expect(replayed[`call_r${entry.round}`]).toBe(contents[`call_r${entry.round}`])
  })

  it('leaves the context alone when context management is off', async () => {
    const events = await run({ ...small([...bigHistory(), { id: 'u2', role: 'user', content: 'thanks' }]), agent: { cwd: work, conversationId: 'conv1', manageContext: false } })
    expect(only(events, 'context')).toHaveLength(0)
    expect(toolContents(lastBody('openai'))['call_r0']).toContain('round 0: xxx')
  })

  it('estimates a cleared call at the size of its note', () => {
    const output = 'z'.repeat(20_000)
    const full = estimateMessageTokens({ role: 'assistant', content: '', rounds: [{ text: '', calls: [{ name: 'read_file', input: {}, output }] }] })
    const note = estimateMessageTokens({
      role: 'assistant',
      content: '',
      rounds: [{ text: '', calls: [{ name: 'read_file', input: {}, output, outputPath: '/tmp/x.txt', cleared: true }] }]
    })
    expect(note).toBeLessThan(full / 20)
    expect(estimateRequestTokens({ modelId: 'm', model: undefined, system: 'x'.repeat(350), messages: [], params: { ...DEFAULT_PARAMS } })).toBe(100)
  })

  it('scales the per-result budget to small windows', () => {
    expect(resultLimit(undefined)).toBe(40_000)
    expect(resultLimit(1_000_000)).toBe(40_000)
    expect(resultLimit(20_000)).toBe(7_000)
    expect(resultLimit(4_096)).toBe(4_000)
  })
})

/* ───────────── Sessions, memory and cleanup ───────────── */

describe('agent session', () => {
  it('states a fixed date, the output folder and the project memory folder in a stable prompt', async () => {
    const session = await runtime.session({ cwd: work, conversationId: 'conv9', projectId: 'proj1', startedAt: STARTED_AT }, 'req1')
    expect(session.outputDir).toBe(join(paths.outputs, 'conv9'))
    expect(session.memoryDir).toBe(join(paths.memory, 'project-proj1'))
    expect(existsSync(session.memoryDir!)).toBe(true)
    const facts = { contextWindow: 200_000, clearAt: 160_000, resultLimit: 40_000 }
    const prompt = await runtime.systemPrompt(session.cwd, session, facts)
    expect(prompt).toContain('Date: 2026-11-01 (the day this conversation started')
    expect(prompt).toContain(session.outputDir)
    expect(prompt).toContain(`Your memory folder is ${session.memoryDir}. It persists across conversations in this project`)
    expect(prompt).toContain('about 160,000 tokens')
    expect(prompt).toContain('200,000 tokens')
    expect(await runtime.systemPrompt(session.cwd, session, facts)).toBe(prompt)

    const general = await runtime.session({ cwd: null, conversationId: 'conv9' }, 'req2')
    expect(general.memoryDir).toBe(join(paths.memory, 'general'))
    expect(await runtime.systemPrompt(general.cwd, general, facts)).toContain('outside projects')
  })

  it('removes a conversation’s agent files with the conversation', async () => {
    const store = new ConversationStore(join(dir, 'conversations'), new AttachmentStore(join(dir, 'attachments')), recording, undefined, (id) =>
      removeConversationFiles(paths.outputs, id)
    )
    await store.load()
    await store.save({
      id: 'conv5',
      title: 't',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      model: null,
      systemPrompt: '',
      personaId: null,
      projectId: null,
      params: { ...DEFAULT_PARAMS },
      agent: true,
      folds: [],
      messages: {},
      leafId: null
    })
    const files = join(paths.outputs, 'conv5')
    await runtime.execute({ id: 'w', name: 'run_command', input: { command: isWindows ? "'q' * 50000" : "printf 'q%.0s' $(seq 1 50000)" } }, {
      cwd: work,
      signal: new AbortController().signal,
      outputDir: files
    })
    expect((await readdir(files)).length).toBe(1)
    await store.remove('conv5')
    expect(existsSync(files)).toBe(false)
  }, 60_000)
})
