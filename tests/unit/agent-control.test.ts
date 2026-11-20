import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type ApprovalRequest, type ChatEvent, type ChatRequest, type ProviderProtocol } from '../../src/shared/schemas'
import { AgentRuntime } from '../../src/main/agent'
import { ChatManager } from '../../src/main/chat'
import type { Logger } from '../../src/main/logger'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }
const MODELS: Record<ProviderProtocol, string> = { openai: 'mock-gpt', anthropic: 'claude-mock', gemini: 'gemini-mock' }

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

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-control-'))
  work = await mkdtemp(join(tmpdir(), 'roar-control-work-'))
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

function agentRequest(prompt: string, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: 'p-openai',
    modelId: MODELS.openai,
    system: '',
    messages: [{ role: 'user', content: prompt }],
    params: { ...DEFAULT_PARAMS },
    agent: { cwd: work, verify: false },
    ...overrides
  }
}

async function run(request: ChatRequest, onEvent?: (event: ChatEvent) => void): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  await manager.run(request, (event) => {
    events.push(event)
    onEvent?.(event)
  })
  return events
}

const textOf = (events: ChatEvent[]): string => events.map((event) => (event.type === 'text' ? event.delta : '')).join('')

describe('destructive command approval', () => {
  it('holds a destructive command until the user approves it, then runs it', async () => {
    const request = agentRequest(`agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'git reset --hard' } }])}`)
    // `git reset --hard` is destructive; in a plain temp folder git refuses before touching anything.
    const events = await run(request, (event) => {
      if (event.type !== 'approval') return
      expect(event.request).toMatchObject({ tool: 'run_command', cwd: work })
      expect(event.request.risks).toContain('discards uncommitted work')
      expect(event.request.expiresAt).toBeGreaterThan(Date.now())
      expect(manager.approve(event.requestId, event.request.id, true)).toBe(true)
    })
    expect(events.some((event) => event.type === 'approval')).toBe(true)
    expect(events.find((event) => event.type === 'approval_done')).toMatchObject({ type: 'approval_done', approved: true })
    // The approved command really ran: git's own error proves the shell executed it.
    const result = events.find((event) => event.type === 'tool_result')
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/not a git repository|git reset/)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('refuses the command when the user denies it, and tells the model why', async () => {
    const request = agentRequest(`agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'rm -rf build' } }])}`)
    const events = await run(request, (event) => {
      if (event.type !== 'approval') return
      expect(manager.approve(event.requestId, event.request.id, false)).toBe(true)
    })
    expect(events.find((event) => event.type === 'approval_done')).toMatchObject({ type: 'approval_done', approved: false, reason: 'the user denied it' })
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/was not run: the user denied it/)
    expect(textOf(events)).toContain('was not run')
  })

  it('denies an unanswered request when the reply is stopped', async () => {
    const events = await new Promise<ChatEvent[]>((resolve) => {
      const collected: ChatEvent[] = []
      const request = agentRequest(`agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'git clean -fd' } }])}`)
      void manager.run(request, (event) => {
        collected.push(event)
        if (event.type === 'approval') manager.stop(event.requestId)
        if (event.type === 'done' || event.type === 'error') resolve(collected)
      })
    })
    expect(events.find((event) => event.type === 'approval_done')).toMatchObject({ type: 'approval_done', approved: false })
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'aborted' })
    // The command was refused, not run: the only tool result is the refusal itself.
    const results = events.filter((event) => event.type === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ type: 'tool_result', isError: true })
    expect(results[0] && results[0].type === 'tool_result' ? results[0].output : '').toMatch(/was not run: the run was stopped/)
  })

  it('ignores an approval answer for an unknown or mismatched request', async () => {
    let asked: ApprovalRequest | null = null
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'git reset --hard' } }])}`), (event) => {
      if (event.type !== 'approval') return
      asked = event.request
      expect(manager.approve('another-request', event.request.id, true)).toBe(false)
      expect(manager.approve(event.requestId, 'approval-does-not-exist', true)).toBe(false)
      expect(manager.approve(event.requestId, event.request.id, true)).toBe(true)
      // A second answer for the same request is ignored, not applied twice.
      expect(manager.approve(event.requestId, event.request.id, false)).toBe(false)
    })
    expect(asked).not.toBeNull()
    expect(events.filter((event) => event.type === 'approval_done')).toHaveLength(1)
    expect(events.find((event) => event.type === 'approval_done')).toMatchObject({ approved: true })
  })

  it('does not hold ordinary commands, and can be turned off in settings', async () => {
    const ordinary = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'echo hello' } }])}`))
    expect(ordinary.some((event) => event.type === 'approval')).toBe(false)
    const hello = ordinary.find((event) => event.type === 'tool_result')
    expect(hello && hello.type === 'tool_result' ? hello.output : '').toContain('hello')
    expect(hello && hello.type === 'tool_result' ? hello.isError : true).toBe(false)

    const config = new ConfigStore(dir, vault, silent)
    await config.load()
    await config.updateSettings({ confirmDestructive: false })
    const runtime2 = new AgentRuntime(silent, globalThis.fetch)
    const manager2 = new ChatManager(config, new AttachmentStore(join(dir, 'attachments')), globalThis.fetch, silent, runtime2)
    const request = agentRequest(`agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'echo still-runs' } }])}`)
    const events: ChatEvent[] = []
    await manager2.run(request, (event) => events.push(event))
    runtime2.dispose()
    expect(events.some((event) => event.type === 'approval')).toBe(false)
    const result = events.find((event) => event.type === 'tool_result')
    expect(result && result.type === 'tool_result' ? result.isError : true).toBe(false)
    expect(result && result.type === 'tool_result' ? result.output : '').toContain('still-runs')
  })

  it('holds a destructive command the verify tool defines, rather than running it unapproved', async () => {
    const input = { commands: [{ name: 'clean up', command: 'git reset --hard', kind: 'run' }] }
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'verify', input }])}`), (event) => {
      if (event.type === 'approval') expect(manager.approve(event.requestId, event.request.id, false)).toBe(true)
    })
    expect(events.find((event) => event.type === 'approval')?.request).toMatchObject({ tool: 'run_command', command: 'git reset --hard' })
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/was not run/)
  })

  it('refuses a verify command whose working directory leaves the workspace', async () => {
    const input = { commands: [{ name: 'elsewhere', command: 'echo hello', cwd: dir }] }
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'verify', input }])}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/cannot run in/)
  })

  it('resolves a verify command\'s cwd against the project it verifies, not the chat folder', async () => {
    // The project being verified is outside the workspace, where reads are
    // allowed. A command's `.` therefore runs in that outside project, which
    // the workspace scope forbids. Resolved against the chat folder instead,
    // `.` would look like the workspace itself and pass the check, so the
    // directory that is approved must be the directory that runs.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'outside', private: true }))
    const input = { path: dir, checks: [], commands: [{ name: 'outside', command: 'echo hello', cwd: '.' }] }
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'verify', input }])}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/cannot run in/)
  })

  it('holds a verify command in the folder the session resolves, even when path is a subfolder', async () => {
    // The project root is the workspace itself (package.json at `work`), while
    // `path` names a subfolder. The session resolves the command's `..` against
    // the project root, so the command would run in the workspace's parent —
    // outside the workspace. Resolved against `path` instead, `..` would name
    // the workspace itself, and the check would approve a directory the model
    // did not ask for.
    await writeFile(join(work, 'package.json'), JSON.stringify({ name: 'inside', private: true }))
    const sub = join(work, 'sub')
    await mkdir(sub)
    const input = { path: sub, checks: [], commands: [{ name: 'above', command: 'echo hello', cwd: '..' }] }
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'verify', input }])}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/cannot run in/)
  })

  it('refuses a verify command in a folder that does not exist outside the workspace', async () => {
    // A later check could create it, so the missing folder is still refused
    // rather than let through on the expectation that nothing will run.
    const input = { commands: [{ name: 'missing', command: 'echo hello', cwd: join(dir, 'missing') }] }
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'verify', input }])}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/cannot run in/)
  })
})

describe('workspace scope', () => {
  it('refuses a write outside the workspace and tells the model where to change it', async () => {
    const outside = join(dir, 'elsewhere.txt')
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'write_file', input: { path: outside, content: 'nope' } }])}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result).toMatchObject({ type: 'tool_result', isError: true })
    expect(result && result.type === 'tool_result' ? result.output : '').toMatch(/outside the chat's workspace/)
    await expect(access(outside)).rejects.toThrow()
  })

  it('allows a write anywhere when the setting says so', async () => {
    const config = new ConfigStore(dir, vault, silent)
    await config.load()
    await config.updateSettings({ agentScope: 'unrestricted' })
    const runtime2 = new AgentRuntime(silent, globalThis.fetch)
    const manager2 = new ChatManager(config, new AttachmentStore(join(dir, 'attachments')), globalThis.fetch, silent, runtime2)
    const outside = join(dir, 'anywhere.txt')
    const request = agentRequest(`agent: ${JSON.stringify([{ name: 'write_file', input: { path: outside, content: 'written' } }])}`)
    const events: ChatEvent[] = []
    await manager2.run(request, (event) => events.push(event))
    runtime2.dispose()
    expect(await readFile(outside, 'utf8')).toBe('written')
  })
})

describe('plan and context search tools', () => {
  it('records a plan and shows the checklist back to the model', async () => {
    const calls = [
      {
        name: 'update_plan',
        input: {
          steps: [
            { step: 'Read the failing test', status: 'done' },
            { step: 'Fix the parser', status: 'in_progress' },
            { step: 'Run the suite', status: 'pending' }
          ]
        }
      }
    ]
    const events = await run(agentRequest(`agent: ${JSON.stringify(calls)}`))
    const result = events.find((event) => event.type === 'tool_result')
    const output = result && result.type === 'tool_result' ? result.output : ''
    expect(output).toContain('Plan updated: 1 of 3 done.')
    expect(output).toContain('[x] Read the failing test')
    expect(output).toContain('[~] Fix the parser  (in progress)')
    expect(output).toContain('The user sees this plan at the top of your reply.')
  })

  it('finds relevant files with search_repo through the whole loop', async () => {
    await writeFile(join(work, 'parser.ts'), 'export function parseInvoiceLine() {}\n')
    const events = await run(agentRequest(`agent: ${JSON.stringify([{ name: 'search_repo', input: { query: 'invoice parser' } }])}`))
    const result = events.find((event) => event.type === 'tool_result')
    expect(result && result.type === 'tool_result' ? result.output : '').toContain('parser.ts')
  })
})

describe('reply review and undo', () => {
  it('records each changed file in the reply\'s verification summary and undoes it on request', async () => {
    await writeFile(join(work, 'notes.txt'), 'original\n')
    const calls = [
      { name: 'write_file', input: { path: 'notes.txt', content: 'changed by the agent\n' } },
      { name: 'write_file', input: { path: 'created.txt', content: 'new file\n' } }
    ]
    const request = agentRequest(`agent: ${JSON.stringify(calls)}`)
    const events = await run(request)
    const done = events.at(-1)
    expect(done?.type).toBe('done')
    const verification = done && done.type === 'done' ? done.verification : undefined
    expect(verification?.review?.id).toBe(request.requestId)
    expect(verification?.review?.files.map((file) => file.path.split(/[\\/]/).pop()).sort()).toEqual(['created.txt', 'notes.txt'])
    const diff = await manager.changeDiff(request.requestId, join(work, 'notes.txt'))
    expect(diff).toMatchObject({ before: 'original\n', after: 'changed by the agent\n', tooLarge: false })
    expect(await manager.undoChange(request.requestId, join(work, 'notes.txt'))).toBe('restored')
    expect(await readFile(join(work, 'notes.txt'), 'utf8')).toBe('original\n')
    expect(await manager.undoChange(request.requestId, join(work, 'created.txt'))).toBe('removed')
    await expect(access(join(work, 'created.txt'))).rejects.toThrow()
  })

  it('refuses review controls for paths the reply did not change', async () => {
    await writeFile(join(work, 'untouched.txt'), 'still here\n')
    const request = agentRequest(`agent: ${JSON.stringify([{ name: 'read_file', input: { path: 'untouched.txt' } }])}`)
    await run(request)
    await expect(manager.changeDiff(request.requestId, join(work, 'untouched.txt'))).rejects.toThrow(/no longer open for review/)
    await expect(manager.undoChange(request.requestId, join(work, 'untouched.txt'))).rejects.toThrow()
  })
})
