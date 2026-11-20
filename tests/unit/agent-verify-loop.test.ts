import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, agentRoundSchema, messageSchema, type ChatEvent, type ChatRequest, type ProviderProtocol } from '../../src/shared/schemas'
import { estimateMessageTokens, messageBody } from '../../src/shared/context'
import { AgentRuntime } from '../../src/main/agent'
import { ChatManager } from '../../src/main/chat'
import { toMarkdown } from '../../src/main/export'
import type { Logger } from '../../src/main/logger'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }
const MODELS: Record<ProviderProtocol, string> = { openai: 'mock-gpt', anthropic: 'claude-mock', gemini: 'gemini-mock' }

/** The project the agent works on: `test` fails while src/app.js contains BUG. */
const CHECK_SCRIPT = `const src = require('fs').readFileSync('src/app.js', 'utf8')
if (process.argv[2] === 'slow') setTimeout(() => {}, 60000)
else if (src.includes('BUG')) { console.log(' FAIL  app > adds'); console.log('      Tests  1 failed | 2 passed (3)'); process.exit(1) }
else console.log('      Tests  3 passed (3)')
`

let mock: MockServer
let dir: string
let project: string
let manager: ChatManager
let runtime: AgentRuntime

beforeAll(async () => {
  mock = await startMockServer()
})
afterAll(async () => {
  await mock.close()
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-verify-loop-'))
  project = await mkdtemp(join(tmpdir(), 'roar-verify-loop-project-'))
  await mkdir(join(project, 'src'))
  await mkdir(join(project, '.roar'))
  await writeFile(join(project, 'check.js'), CHECK_SCRIPT)
  await writeFile(join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a + b\n')
  await writeFile(join(project, '.roar', 'verify.json'), JSON.stringify({ checks: [{ name: 'test', kind: 'test', command: 'node check.js' }] }))
  const config = new ConfigStore(dir, vault, silent)
  await config.load()
  runtime = new AgentRuntime(silent, globalThis.fetch, undefined, {}, { outputs: join(dir, 'outputs'), memory: join(dir, 'memory'), verification: join(dir, 'verification') })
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
  await rm(project, { recursive: true, force: true })
})

function request(protocol: ProviderProtocol, prompt: string, overrides: Partial<ChatRequest> = {}, agent: Partial<NonNullable<ChatRequest['agent']>> = {}): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: `p-${protocol}`,
    modelId: MODELS[protocol],
    system: '',
    messages: [{ role: 'user', content: prompt }],
    params: { ...DEFAULT_PARAMS },
    agent: { cwd: project, conversationId: `c${Math.random().toString(36).slice(2, 10)}`, ...agent },
    ...overrides
  }
}

async function run(chat: ChatRequest, onEvent?: (event: ChatEvent) => void): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  await manager.run(chat, (event) => {
    events.push(event)
    onEvent?.(event)
  })
  return events
}

const write = (content: string) => ({ name: 'write_file', input: { path: 'src/app.js', content } })
const BROKEN = write('module.exports.add = (a, b) => a - b // BUG\n')
const FIXED = write('module.exports.add = (a, b) => a + b\n')
const last = <T extends ChatEvent['type']>(events: ChatEvent[], type: T): Extract<ChatEvent, { type: T }> | undefined =>
  events.filter((event): event is Extract<ChatEvent, { type: T }> => event.type === type).at(-1)

describe.each(['openai', 'anthropic', 'gemini'] as const)('the completion gate over %s', (protocol) => {
  it('sends a failing change back with the evidence, and finishes verified after the repair', async () => {
    const events = await run(request(protocol, `repair: ${JSON.stringify([FIXED])}\nagent: ${JSON.stringify([BROKEN])}`))
    const gate = last(events, 'gate')
    expect(gate).toMatchObject({ cycle: 1 })
    expect(gate?.run?.trigger).toBe('gate')
    expect(gate?.run?.checks.map((check) => [check.name, check.status])).toEqual([['test', 'failed']])
    expect(gate?.message).toContain('✗ app > adds')
    // The order a UI relies on: the gate comes after the first tool result and before the repair's call.
    const order = events.map((event) => event.type).filter((type) => type === 'round' || type === 'tool_result' || type === 'gate')
    expect(order).toEqual(['round', 'tool_result', 'gate', 'round', 'tool_result'])
    const done = last(events, 'done')
    expect(done?.finishReason).toBe('stop')
    expect(done?.verification).toMatchObject({ status: 'verified', gateCycles: 1, headline: 'Verified: test passed on the final state.' })
    expect(done?.verification?.changedFiles).toEqual([expect.objectContaining({ path: join(project, 'src', 'app.js'), via: 'file_tool', kind: 'code' })])
    expect(await readFile(join(project, 'src', 'app.js'), 'utf8')).toBe('module.exports.add = (a, b) => a + b\n')
    // The model got the evidence as a user turn after its own reply.
    const afterGate = mock.log.filter((entry) => entry.protocol === protocol).find((entry) => JSON.stringify(entry.body).includes('[Roar verification'))
    expect(afterGate).toBeDefined()
    const body = afterGate!.body
    if (protocol === 'openai') {
      expect(body.messages.slice(-2).map((message: { role: string }) => message.role)).toEqual(['assistant', 'user'])
      expect(body.messages.at(-1).content).toContain('[Roar verification')
    } else if (protocol === 'anthropic') {
      expect(body.messages.slice(-2).map((message: { role: string }) => message.role)).toEqual(['assistant', 'user'])
      expect(JSON.stringify(body.messages.at(-1).content)).toContain('[Roar verification')
    } else {
      expect(body.contents.slice(-2).map((content: { role: string }) => content.role)).toEqual(['model', 'user'])
      expect(body.contents.at(-1).parts[0].text).toContain('[Roar verification')
    }
  })
}, 60_000)

describe('verification in the agent loop', () => {
  it('reports failure plainly when the model ends again without fixing it', async () => {
    const events = await run(request('openai', `agent: ${JSON.stringify([BROKEN])}`))
    expect(events.filter((event) => event.type === 'gate')).toHaveLength(1)
    const done = last(events, 'done')
    expect(done?.verification).toMatchObject({ status: 'failed', gateCycles: 1, headline: 'Failed: test fails on the final state.' })
    expect(done?.verification?.checks[0]).toMatchObject({ name: 'test', status: 'failed', fresh: true, failures: ['app > adds'] })
  })

  it('offers the verify tool and describes verification in the system prompt', async () => {
    await run(request('openai', 'just talk'))
    const body = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body
    expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toContain('verify')
    const system = body.messages[0].content as string
    expect(system).toContain('# Verification')
    expect(system).toContain('When your turn ends with changed code or build configuration, Roar checks the final state')
    await run(request('openai', 'just talk', {}, { verify: false }))
    const off = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body.messages[0].content as string
    expect(off).toContain('# Verification')
    expect(off).not.toContain('When your turn ends with changed code')
  })

  it('runs no gate when verification is off, and still marks the reply unverified', async () => {
    const events = await run(request('anthropic', `agent: ${JSON.stringify([BROKEN])}`, {}, { verify: false }))
    expect(events.some((event) => event.type === 'gate')).toBe(false)
    expect(last(events, 'done')?.verification).toMatchObject({ status: 'unverified', runs: 0, gateCycles: 0 })
  })

  it('carries verify tool evidence on the tool result, and needs no gate when it covers the final state', async () => {
    const events = await run(request('gemini', `agent: ${JSON.stringify([FIXED, { name: 'verify', input: {} }])}`))
    const results = events.filter((event): event is Extract<ChatEvent, { type: 'tool_result' }> => event.type === 'tool_result')
    expect(results[1]?.verification).toMatchObject({ trigger: 'agent', status: 'verified' })
    expect(results[1]?.output).toContain('Status: verified.')
    expect(events.some((event) => event.type === 'gate')).toBe(false)
    expect(last(events, 'done')?.verification).toMatchObject({ status: 'verified', runs: 1 })
  })

  it('reports what verification is doing while it runs', async () => {
    const events = await run(request('openai', `agent: ${JSON.stringify([BROKEN])}`))
    const statuses = events.filter((event): event is Extract<ChatEvent, { type: 'verify_status' }> => event.type === 'verify_status').map((event) => event.text)
    expect(statuses[0]).toMatch(/^Verifying .* — test: node check\.js \(1\/1\)$/)
    expect(statuses).toContain(null)
  })

  it('stops a running check when the reply is stopped, and records that it was stopped', async () => {
    await writeFile(join(project, '.roar', 'verify.json'), JSON.stringify({ checks: [{ name: 'slow', kind: 'test', command: 'node check.js slow' }] }))
    const chat = request('openai', `agent: ${JSON.stringify([BROKEN])}`)
    const started = Date.now()
    const events = await run(chat, (event) => {
      if (event.type === 'verify_status' && event.text) setTimeout(() => manager.stop(chat.requestId), 500)
    })
    expect(Date.now() - started).toBeLessThan(20_000)
    const done = last(events, 'done')
    expect(done?.finishReason).toBe('aborted')
    expect(done?.verification?.status).toBe('unverified')
    expect(done?.verification?.notes).toContain('The reply was stopped before it finished.')
    expect(done?.verification?.checks[0]?.status).toBe('cancelled')
  }, 30_000)

  it('replays a gate round exactly: the reply it ended, then the message sent back', async () => {
    const gateMessage = '[Roar verification — an automatic message from the app, not from the user]\n\nFix it.'
    const history = request('openai', 'next question', {
      messages: [
        { role: 'user', content: 'do the work' },
        {
          role: 'assistant',
          content: 'Fixed for real.',
          rounds: [
            { text: 'Done, all good.', calls: [], gate: { cycle: 1, message: gateMessage } },
            { text: '', calls: [], gate: { cycle: 2, message: `${gateMessage} Again.` } },
            { text: 'Fixing.', calls: [{ id: 'call_7', name: 'list_directory', input: {}, output: 'src/', isError: false }] }
          ]
        },
        { role: 'user', content: 'next question' }
      ]
    })
    await run(history)
    const body = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body
    expect(body.messages.map((message: { role: string; content: unknown }) => [message.role, typeof message.content === 'string' ? message.content.slice(0, 20) : message.content])).toEqual([
      ['system', expect.any(String)],
      ['user', 'do the work'],
      ['assistant', 'Done, all good.'],
      ['user', gateMessage.slice(0, 20)],
      // A gate round without text sends no empty assistant turn.
      ['user', gateMessage.slice(0, 20)],
      ['assistant', 'Fixing.'],
      ['tool', 'src/'],
      ['assistant', 'Fixed for real.'],
      ['user', 'next question']
    ])
  })
})

describe('persisted verification data', () => {
  const gateRound = { text: 'Done.', calls: [], gate: { cycle: 1, message: '[Roar verification] fix it' } }

  it('accepts gate rounds, still accepts old rounds, and rejects a round with neither calls nor a gate', () => {
    expect(agentRoundSchema.safeParse(gateRound).success).toBe(true)
    expect(agentRoundSchema.safeParse({ text: 'x', calls: [{ id: 'a', name: 'read_file', input: {} }] }).success).toBe(true)
    expect(agentRoundSchema.safeParse({ text: 'x', calls: [] }).success).toBe(false)
    const message = {
      id: 'm1',
      parentId: null,
      role: 'assistant',
      content: 'ok',
      createdAt: 1,
      status: 'complete',
      rounds: [gateRound],
      verification: { status: 'verified', headline: 'Verified: test passed on the final state.', changedFiles: [], changedCount: 0, checks: [], gateCycles: 1, runs: 1 }
    }
    expect(messageSchema.safeParse(message).success).toBe(true)
    expect(messageSchema.safeParse({ ...message, verification: { ...message.verification, status: 'great' } }).success).toBe(false)
  })

  it('counts and archives the gate message as part of the model context, and exports it', () => {
    const message = { role: 'assistant' as const, content: 'ok', rounds: [gateRound] }
    expect(messageBody(message)).toContain('[verification]\n[Roar verification] fix it')
    expect(estimateMessageTokens(message)).toBeGreaterThan(estimateMessageTokens({ role: 'assistant', content: 'ok', rounds: [] }))
    const markdown = toMarkdown({
      id: 'c1',
      title: 'Chat',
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
      leafId: 'a',
      messages: {
        u: { id: 'u', parentId: null, role: 'user', content: 'go', createdAt: 1, status: 'complete' },
        a: {
          id: 'a',
          parentId: 'u',
          role: 'assistant',
          content: 'Done.',
          createdAt: 2,
          status: 'complete',
          rounds: [gateRound],
          verification: {
            status: 'failed',
            headline: 'Failed: test fails on the final state.',
            changedFiles: [],
            changedCount: 0,
            checks: [{ id: 'r::test', name: 'test', kind: 'test', source: 'project', root: 'r', command: 'npm test', status: 'failed', startedAt: 1, durationMs: 5, summary: 'exit code 1', fresh: true }],
            gateCycles: 1,
            runs: 1
          }
        }
      }
    })
    expect(markdown).toContain('**Verification (check 1)**')
    expect(markdown).toContain('> **Verification: failed** — Failed: test fails on the final state.')
    expect(markdown).toContain('> - test: failed — exit code 1 (`npm test`)')
  })
})
