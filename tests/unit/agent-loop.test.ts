import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type ChatEvent, type ChatRequest, type ProviderProtocol } from '../../src/shared/schemas'
import { AgentRuntime } from '../../src/main/agent'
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
  dir = await mkdtemp(join(tmpdir(), 'roar-agent-loop-'))
  work = await mkdtemp(join(tmpdir(), 'roar-agent-work-'))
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

function agentRequest(protocol: ProviderProtocol, prompt: string, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: `p-${protocol}`,
    modelId: MODELS[protocol],
    system: 'Project rules here.',
    messages: [{ role: 'user', content: prompt }],
    params: { ...DEFAULT_PARAMS },
    agent: { cwd: work },
    ...overrides
  }
}

async function run(request: ChatRequest): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  await manager.run(request, (event) => events.push(event))
  return events
}

const textOf = (events: ChatEvent[]): string => events.map((event) => (event.type === 'text' ? event.delta : '')).join('')

describe.each(['openai', 'anthropic', 'gemini'] as const)('agent loop over %s', (protocol) => {
  it('runs the requested tool, feeds the result back, and finishes with the model reply', async () => {
    await writeFile(join(work, 'notes.txt'), 'alpha\nbeta\n')
    const calls = [{ name: 'read_file', input: { path: 'notes.txt' } }]
    const events = await run(agentRequest(protocol, `agent: ${JSON.stringify(calls)}`))

    const round = events.find((event) => event.type === 'round')
    expect(round && round.type === 'round' ? round.calls.map((call) => [call.name, call.input]) : null).toEqual([['read_file', { path: 'notes.txt' }]])
    const result = events.find((event) => event.type === 'tool_result')
    expect(result && result.type === 'tool_result' ? result : null).toMatchObject({ isError: false, output: '     1\talpha\n     2\tbeta' })
    expect(textOf(events)).toContain('Tool said:')
    expect(textOf(events)).toContain('alpha')
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    // The order a UI relies on: round, then its result, then the final text.
    const order = events.filter((event) => event.type !== 'usage').map((event) => event.type)
    expect(order.indexOf('round')).toBeLessThan(order.indexOf('tool_result'))
    expect(order.indexOf('tool_result')).toBeLessThan(order.indexOf('text'))

    const requests = mock.log.filter((entry) => entry.protocol === protocol).slice(-2)
    expect(requests).toHaveLength(2)
    const [first, second] = requests as [(typeof requests)[number], (typeof requests)[number]]
    if (protocol === 'openai') {
      expect(first.body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain('run_command')
      expect(first.body.messages[0].content).toContain('Project rules here.')
      expect(first.body.messages[0].content).toContain(`Working directory: ${work}`)
      const tail = second.body.messages.slice(-2)
      expect(tail[0]).toMatchObject({ role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read_file' } }] })
      expect(JSON.parse(tail[0].tool_calls[0].function.arguments)).toEqual({ path: 'notes.txt' })
      expect(tail[1]).toMatchObject({ role: 'tool', tool_call_id: 'call_0' })
    } else if (protocol === 'anthropic') {
      expect(first.body.tools.map((tool: { name: string }) => tool.name)).toContain('grep')
      expect(first.body.tools[0].input_schema.type).toBe('object')
      const tail = second.body.messages.slice(-2)
      expect(tail[0]).toEqual({ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'read_file', input: { path: 'notes.txt' } }] })
      expect(tail[1].role).toBe('user')
      expect(tail[1].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_0' })
    } else {
      expect(first.body.tools[0].functionDeclarations.map((tool: { name: string }) => tool.name)).toContain('edit_file')
      const tail = second.body.contents.slice(-2)
      // The thought signature goes back exactly as Gemini sent it.
      expect(tail[0]).toEqual({
        role: 'model',
        parts: [{ functionCall: { name: 'read_file', args: { path: 'notes.txt' } }, thoughtSignature: 'Z2VtaW5pLXNpZw==' }]
      })
      expect(tail[1].parts[0].functionResponse.name).toBe('read_file')
      expect(tail[1].parts[0].functionResponse.id).toBeUndefined()
    }
  })

  it('runs several calls of one turn in order and reports failures to the model', async () => {
    const calls = [
      { name: 'write_file', input: { path: 'out/made.txt', content: 'written by agent' } },
      { name: 'read_file', input: { path: 'missing.txt' } }
    ]
    const events = await run(agentRequest(protocol, `agent: ${JSON.stringify(calls)}`))
    const results = events.filter((event) => event.type === 'tool_result')
    expect(results.map((event) => (event.type === 'tool_result' ? event.isError : null))).toEqual([false, true])
    expect(await readFile(join(work, 'out', 'made.txt'), 'utf8')).toBe('written by agent')
    expect(textOf(events)).toContain('does not exist')
  })
}, 30_000)

describe('memory through the agent loop', () => {
  it('writes memory in one conversation and reads it in the next, while the file tools still refuse it', async () => {
    const withPaths = new AgentRuntime(silent, globalThis.fetch, undefined, {}, { outputs: join(dir, 'agent', 'outputs'), memory: join(dir, 'agent', 'memory') })
    // The providers the outer beforeEach saved, read back from the same data folder.
    const configuration = new ConfigStore(dir, vault, silent)
    await configuration.load()
    const memoryManager = new ChatManager(configuration, new AttachmentStore(join(dir, 'attachments')), globalThis.fetch, silent, withPaths)
    const runMemory = async (prompt: string, conversationId: string, projectId = 'proj1'): Promise<{ text: string; results: Array<{ name: string; output: string; isError: boolean }> }> => {
      const events: ChatEvent[] = []
      const request = agentRequest('openai', prompt, { agent: { cwd: work, conversationId, projectId } })
      await memoryManager.run(request, (event) => events.push(event))
      // A result names only its call id; the round holds the tool's name.
      const names = new Map(events.flatMap((event) => (event.type === 'round' ? event.calls.map((call): [string, string] => [call.id, call.name]) : [])))
      return {
        text: textOf(events),
        results: events
          .filter((event): event is Extract<ChatEvent, { type: 'tool_result' }> => event.type === 'tool_result')
          .map((event) => ({ name: names.get(event.id) ?? '', output: event.output, isError: event.isError }))
      }
    }

    try {
      const wrote = await runMemory(
        `agent: ${JSON.stringify([{ name: 'memory_write', input: { path: 'prefs.md', content: 'Use pnpm, never npm.', description: 'Package manager' } }])}`,
        'conv-a'
      )
      expect(wrote.results[0]).toMatchObject({ name: 'memory_write', isError: false })
      expect(wrote.results[0]!.output).toContain('Created prefs.md')

      // Another conversation in the same project: the index lists what the first one learned.
      const read = await runMemory(`agent: ${JSON.stringify([{ name: 'memory_read', input: {} }])}`, 'conv-b')
      expect(read.results[0]).toMatchObject({ name: 'memory_read', isError: false })
      expect(read.results[0]!.output).toContain('- prefs.md — Package manager')
      expect(read.text).toContain('prefs.md')

      // A different project sees none of it.
      const elsewhere = await runMemory(`agent: ${JSON.stringify([{ name: 'memory_list', input: {} }])}`, 'conv-c', 'proj2')
      expect(elsewhere.results[0]!.output).toContain('is empty')

      // The workspace boundary still refuses the folder to the file tools, and the
      // refusal names the memory tools.
      const direct = await runMemory(`agent: ${JSON.stringify([{ name: 'write_file', input: { path: join(dir, 'agent', 'memory', 'project-proj1', 'sneak.md'), content: 'x' } }])}`, 'conv-d')
      expect(direct.results[0]).toMatchObject({ name: 'write_file', isError: true, output: expect.stringContaining('memory tools') })
    } finally {
      withPaths.dispose()
    }
  }, 60_000)
})

describe('agent loop details', () => {
  it('passes Anthropic thinking blocks with their signatures back within the run', async () => {
    const calls = [{ name: 'list_directory', input: {} }]
    await run(agentRequest('anthropic', `agent: ${JSON.stringify(calls)}`, { params: { ...DEFAULT_PARAMS, reasoningEffort: 'high' } }))
    const second = mock.log.filter((entry) => entry.protocol === 'anthropic').at(-1)!
    const assistant = second.body.messages.at(-2)
    expect(assistant.content[0]).toEqual({ type: 'thinking', thinking: 'Considering the request. ', signature: 'c2lnbmF0dXJl' })
    expect(assistant.content[1]).toMatchObject({ type: 'tool_use', name: 'list_directory' })
  })

  it('runs a real shell command end to end', async () => {
    const calls = [{ name: 'run_command', input: { command: 'echo roar-agent-shell' } }]
    const events = await run(agentRequest('openai', `agent: ${JSON.stringify(calls)}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/^roar-agent-shell\n\n\[\w+ · exit code 0 · /)
    expect(result && result.type === 'tool_result' ? result.isError : true).toBe(false)
  })

  it('adds usage up across agent turns', async () => {
    const calls = [{ name: 'list_directory', input: {} }]
    const events = await run(agentRequest('gemini', `agent: ${JSON.stringify(calls)}`))
    const usage = events.filter((event) => event.type === 'usage').at(-1)
    // Only the final Gemini turn reports usage (12 in, 25 out); the call turn reports none.
    expect(usage && usage.type === 'usage' ? usage.usage.inputTokens : undefined).toBe(12)
  })

  it('replays persisted rounds as tool calls and results on the next request', async () => {
    const request = agentRequest('openai', 'plain follow-up', {
      messages: [
        { role: 'user', content: 'first question' },
        {
          role: 'assistant',
          content: 'All done.',
          rounds: [
            { text: 'Looking.', calls: [{ id: 'call_9', name: 'list_directory', input: {}, output: 'a.txt', isError: false }] },
            { text: '', calls: [{ id: 'call_10', name: 'read_file', input: { path: 'a.txt' } }] }
          ]
        },
        { role: 'user', content: 'plain follow-up' }
      ]
    })
    await run(request)
    const body = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body
    const roles = body.messages.map((message: { role: string }) => message.role)
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'user'])
    expect(body.messages[2]).toMatchObject({ content: 'Looking.', tool_calls: [{ id: 'call_9' }] })
    expect(body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_9', content: 'a.txt' })
    // A call that never finished is reported as interrupted, keeping the transcript valid.
    expect(body.messages[5].content).toContain('did not finish')
    expect(body.messages[6]).toEqual({ role: 'assistant', content: 'All done.' })
  })

  it('merges tool results and a following user prompt into one Anthropic user turn', async () => {
    const request = agentRequest('anthropic', 'next', {
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', rounds: [{ text: '', calls: [{ id: 'toolu_x', name: 'list_directory', input: {}, output: 'x' }] }] },
        { role: 'user', content: 'next' }
      ]
    })
    await run(request)
    const body = mock.log.filter((entry) => entry.protocol === 'anthropic').at(-1)!.body
    expect(body.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_x', content: 'x' },
      { type: 'text', text: 'next' }
    ])
  })

  it('leaves ordinary consecutive user turns unmerged (no tool results involved)', async () => {
    const messages = [
      { role: 'user' as const, content: 'first prompt' },
      { role: 'user' as const, content: 'second prompt' }
    ]
    await run(agentRequest('gemini', 'second prompt', { messages, agent: undefined }))
    expect(mock.log.filter((entry) => entry.protocol === 'gemini').at(-1)!.body.contents).toHaveLength(2)
    await run(agentRequest('anthropic', 'second prompt', { messages, agent: undefined }))
    expect(mock.log.filter((entry) => entry.protocol === 'anthropic').at(-1)!.body.messages).toHaveLength(2)
  })

  it('stops a running command and reports the run as aborted', async () => {
    const command = process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30'
    const request = agentRequest('openai', `agent: ${JSON.stringify([{ name: 'run_command', input: { command } }])}`)
    const events: ChatEvent[] = []
    const started = Date.now()
    const running = manager.run(request, (event) => {
      events.push(event)
      if (event.type === 'round') setTimeout(() => manager.stop(request.requestId), 800)
    })
    await running
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'aborted' })
  })

  it('explains a rejection from a model without tool support', async () => {
    const events = await run(agentRequest('openai', 'no tool support here'))
    const failure = events.at(-1)
    expect(failure).toMatchObject({ type: 'error', status: 400 })
    expect(failure && failure.type === 'error' ? failure.message : '').toMatch(/does not support tools — .*Turn off Agent/)
    // The same prompt without agent mode works.
    expect((await run(agentRequest('openai', 'no tool support here', { agent: undefined }))).at(-1)).toMatchObject({ type: 'done' })
  })

  it('sends no tools when agent mode is off', async () => {
    await run(agentRequest('openai', 'agent: [{"name":"list_directory","input":{}}]', { agent: undefined }))
    const body = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body
    expect(body.tools).toBeUndefined()
  })
})
