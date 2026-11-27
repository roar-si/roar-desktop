import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, DEFAULT_SETTINGS, type AppSettings, type ChatEvent, type ChatRequest } from '../../src/shared/schemas'
import { AgentRuntime } from '../../src/main/agent'
import { ChatManager } from '../../src/main/chat'
import {
  InstructionSet,
  MAX_TOTAL_CHARS,
  appliedRecord,
  callPaths,
  conversationContext,
  instructionsBlock,
  mentionedPaths,
  newInstructionFile,
  parseFrontmatter
} from '../../src/main/codebase/instructions'
import { CodebaseService } from '../../src/main/codebase/service'
import type { Logger } from '../../src/main/logger'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { WorkspaceConflictError, WorkspaceManager } from '../../src/main/workspace'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
let root: string

async function put(rel: string, content: string): Promise<void> {
  const path = join(root, ...rel.split('/'))
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'roar-instructions-'))
  await put('AGENTS.md', '# Repo\n\nUse two-space indentation.\n')
  await put('src/api/AGENTS.md', 'API handlers return JSON errors.\n')
  await put('src/api/v2/AGENTS.md', 'Version 2 handlers validate with zod.\n')
  await put('.roar/rules/style.md', 'Prefer early returns.\n')
  await put('.roar/rules/testing.md', '---\nglobs: "**/*.test.ts, **/*.spec.ts"\n---\nTests use vitest.\n')
  await put('.roar/rules/release.md', '---\ndescription: How to cut a release\n---\nTag with vX.Y.Z.\n')
  await put('.roar/rules/legacy.md', '---\nalwaysApply: false\n---\nOnly when asked.\n')
  await put('.roar/rules/broken.md', '---\nglobs: [unclosed\n---\nBroken.\n')
  await put('.roar/rules/notes.md', '<!-- just a note for people -->\n')
  await put('web/.roar/rules/components.md', '---\nglobs: components/**\n---\nComponents are function components.\n')
  await put('node_modules/pkg/AGENTS.md', 'Vendored instructions.\n')
  await put('.gitignore', 'build-output/\n')
  await put('build-output/AGENTS.md', 'Generated instructions.\n')
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('InstructionSet', () => {
  it('finds AGENTS.md and rules, skipping dependency and git-ignored folders, in precedence order', async () => {
    const set = new InstructionSet(root, silent)
    const files = await set.load()
    expect(files.map((file) => `${file.order}:${file.path}:${file.activation}`)).toEqual([
      '1:AGENTS.md:always',
      '2:.roar/rules/notes.md:always',
      '3:.roar/rules/style.md:always',
      '4:.roar/rules/testing.md:glob',
      '5:.roar/rules/release.md:requested',
      '6:.roar/rules/broken.md:manual',
      '7:.roar/rules/legacy.md:manual',
      '8:web/.roar/rules/components.md:glob',
      '9:src/api/AGENTS.md:directory',
      '10:src/api/v2/AGENTS.md:directory'
    ])
    const broken = files.find((file) => file.path === '.roar/rules/broken.md')!
    expect(broken.error).toContain('not valid YAML')
    expect(files.find((file) => file.path === '.roar/rules/notes.md')!.error).toBe('it has no instructions yet')
    expect(files.find((file) => file.path === '.roar/rules/testing.md')!.globs).toEqual(['**/*.test.ts', '**/*.spec.ts'])
  })

  it('applies always-on files, and scoped ones only for paths the conversation touched, with reasons', async () => {
    const set = new InstructionSet(root, silent)
    const files = await set.load()
    const none = set.applicable(files, { touched: [], requested: [] })
    expect(none.map((entry) => entry.file.path)).toEqual(['AGENTS.md', '.roar/rules/style.md'])
    expect(none[0]!.reason).toBe('applies to the whole workspace')

    const applied = set.applicable(files, { touched: ['src/api/v2/users.ts', 'src/util.test.ts', 'web/components/Button.tsx'], requested: ['.roar/rules/release.md'] })
    expect(applied.map((entry) => `${entry.file.path} — ${entry.reason}`)).toEqual([
      'AGENTS.md — applies to the whole workspace',
      '.roar/rules/style.md — applies to the whole workspace',
      '.roar/rules/testing.md — src/util.test.ts matches **/*.test.ts',
      '.roar/rules/release.md — loaded by the agent',
      'web/.roar/rules/components.md — web/components/Button.tsx matches components/**',
      'src/api/AGENTS.md — applies inside src/api/ (src/api/v2/users.ts was worked on)',
      'src/api/v2/AGENTS.md — applies inside src/api/v2/ (src/api/v2/users.ts was worked on)'
    ])
    // A glob of a nested rule is relative to its folder: the same file name at the root does not match.
    expect(set.applicable(files, { touched: ['components/Button.tsx'], requested: [] }).some((entry) => entry.file.path === 'web/.roar/rules/components.md')).toBe(false)
    // An invalid file never applies, even when asked for.
    expect(set.applicable(files, { touched: [], requested: ['.roar/rules/broken.md'] }).some((entry) => entry.file.path === '.roar/rules/broken.md')).toBe(false)
  })

  it('re-reads a changed file and finds new files, so no request uses a stale copy', async () => {
    const set = new InstructionSet(root, silent)
    await set.load()
    await put('AGENTS.md', 'Use tabs.\n')
    const later = new Date(Date.now() + 5000)
    await utimes(join(root, 'AGENTS.md'), later, later)
    expect((await set.load()).find((file) => file.path === 'AGENTS.md')!.body).toBe('Use tabs.')

    // A new rule at the root is found without any file event.
    await put('.roar/rules/security.md', 'Never log tokens.\n')
    expect((await set.load()).some((file) => file.path === '.roar/rules/security.md')).toBe(true)

    // A new nested file is found after the watcher reports a change.
    await put('docs/AGENTS.md', 'Docs use sentence case.\n')
    expect((await set.load()).some((file) => file.path === 'docs/AGENTS.md')).toBe(false)
    set.invalidate()
    expect((await set.load()).some((file) => file.path === 'docs/AGENTS.md')).toBe(true)

    // A deleted file disappears.
    await rm(join(root, 'src', 'api', 'v2', 'AGENTS.md'))
    expect((await set.load()).some((file) => file.path === 'src/api/v2/AGENTS.md')).toBe(false)
  })

  it('explains which files apply to a path and why the others do not', async () => {
    const set = new InstructionSet(root, silent)
    const explanation = set.explain(await set.load(), 'src/api/users.test.ts')
    expect(explanation.applies.map((item) => item.path)).toEqual(['AGENTS.md', '.roar/rules/style.md', '.roar/rules/testing.md', 'src/api/AGENTS.md'])
    const reasons = Object.fromEntries(explanation.notApplied.map((item) => [item.path, item.reason]))
    expect(reasons['src/api/v2/AGENTS.md']).toBe('src/api/users.test.ts is outside src/api/v2/')
    expect(reasons['.roar/rules/release.md']).toBe('loaded only when the agent asks for it')
    expect(reasons['.roar/rules/broken.md']).toContain('not used')
  })

  it('gives the budget to the most specific files and names the ones left out', async () => {
    await put('AGENTS.md', 'x'.repeat(30_000))
    await put('src/AGENTS.md', 'y'.repeat(30_000))
    await put('src/api/AGENTS.md', 'z'.repeat(30_000))
    await put('src/api/v2/AGENTS.md', 'w'.repeat(30_000))
    const set = new InstructionSet(root, silent)
    const files = await set.load()
    const applied = set.applicable(files, { touched: ['src/api/v2/a.ts'], requested: [] })
    const omitted = applied.filter((entry) => entry.omitted).map((entry) => entry.file.path)
    expect(omitted).toEqual(['AGENTS.md'])
    const block = instructionsBlock(files, applied)
    expect(block.length).toBeLessThan(MAX_TOTAL_CHARS + 5000)
    expect(block).toContain('## AGENTS.md — applies to the whole workspace\n(Not included')
  })

  it('lists the files that do not apply yet, so the agent knows when they will', async () => {
    const set = new InstructionSet(root, silent)
    const files = await set.load()
    const block = instructionsBlock(files, set.applicable(files, { touched: [], requested: [] }))
    expect(block).toContain('# Project instructions')
    expect(block).toContain('Use two-space indentation.')
    expect(block).toContain('- src/api/AGENTS.md — applies once you work inside src/api/')
    expect(block).toContain('- .roar/rules/release.md — load it with load_instructions when relevant: How to cut a release')
    expect(block).toContain('- .roar/rules/legacy.md — manual')
    expect(block).not.toContain('Broken.')
    expect(block).not.toContain('just a note')
  })
})

describe('InstructionSet under file events', () => {
  it('survives an invalidation in the middle of a load, and the next load finds the new file', async () => {
    const set = new InstructionSet(root, silent)
    await set.load()
    // A load that reuses its discovery awaits the disk for root candidates; a
    // file event arriving then invalidates the discovery under it.
    await put('src/web/AGENTS.md', 'Web handlers render HTML.\n')
    const during = set.load()
    set.invalidate()
    await expect(during).resolves.toBeDefined()
    // The invalidation was not overwritten by the load it overtook.
    expect((await set.load()).map((file) => file.path)).toContain('src/web/AGENTS.md')
  })
})

describe('records and file events', () => {
  it('keeps what a reply records within the chat file limits', async () => {
    const deep = `${'very-long-folder-name/'.repeat(60)}x`
    await put(`${deep}/AGENTS.md`, 'Deep rule.\n')
    const set = new InstructionSet(root, silent)
    const files = await set.load()
    const record = appliedRecord(set.applicable(files, { touched: [`${deep}/file.ts`], requested: [] }))
    const entry = record.find((item) => item.path.endsWith('/AGENTS.md') && item.path.startsWith('very-long'))!
    expect(entry.reason.length).toBeLessThanOrEqual(1000)
    expect(entry.reason.endsWith('…')).toBe(true)
  })

  it('asks for rediscovery only for events that can add or remove instruction files', () => {
    expect(InstructionSet.affects('src/api/AGENTS.md', 'update')).toBe(true)
    expect(InstructionSet.affects('.roar/rules/new.md', 'create')).toBe(true)
    expect(InstructionSet.affects('docs', 'create')).toBe(true)
    expect(InstructionSet.affects('Makefile', 'update')).toBe(false)
    expect(InstructionSet.affects('src/app.ts', 'create')).toBe(false)
  })
})

describe('frontmatter, templates and context', () => {
  it('parses frontmatter and rejects malformed values with a readable reason', () => {
    expect(parseFrontmatter('---\nglobs:\n  - a/**\n  - "*.md"\nalwaysApply: false\n---\nBody').frontmatter).toMatchObject({ globs: ['a/**', '*.md'], alwaysApply: false, present: true })
    expect(parseFrontmatter('No frontmatter').frontmatter.present).toBe(false)
    expect(() => parseFrontmatter('---\nalwaysApply: yes please\n---\n')).toThrow('alwaysApply must be true or false')
    expect(() => parseFrontmatter('---\nglobs: 3\n---\n')).toThrow('globs must be text')
  })

  it('creates templates whose frontmatter matches the chosen activation', () => {
    expect(newInstructionFile({ kind: 'agents', dir: 'src/api/' }, 'repo')).toMatchObject({ path: 'src/api/AGENTS.md' })
    const glob = newInstructionFile({ kind: 'rule', dir: '', name: 'My Tests', activation: 'glob', globs: '**/*.test.ts, e2e/**' }, 'repo')
    expect(glob.path).toBe('.roar/rules/my-tests.md')
    expect(parseFrontmatter(glob.content).frontmatter).toMatchObject({ globs: ['**/*.test.ts', 'e2e/**'], alwaysApply: false })
    const requested = newInstructionFile({ kind: 'rule', dir: 'web', name: 'deploy', activation: 'requested', description: 'Deploy: staging, then prod' }, 'repo')
    expect(requested.path).toBe('web/.roar/rules/deploy.md')
    expect(parseFrontmatter(requested.content).frontmatter.description).toBe('Deploy: staging, then prod')
    expect(() => newInstructionFile({ kind: 'rule', dir: '', name: 'x', activation: 'glob' }, 'repo')).toThrow('needs at least one glob')
    expect(() => newInstructionFile({ kind: 'agents', dir: '../outside' }, 'repo')).toThrow('inside the workspace')
  })

  it('collects the paths a conversation worked on, from tool calls and user messages', async () => {
    await put('src/billing/invoice.ts', 'export {}\n')
    expect(mentionedPaths('Please fix src/billing/invoice.ts and README.md, not src/nope.ts.', root)).toEqual(['src/billing/invoice.ts'])
    const context = conversationContext(
      [
        { role: 'user', content: 'Look at src/billing/invoice.ts' },
        {
          role: 'assistant',
          content: '',
          rounds: [
            {
              text: '',
              calls: [
                { id: '1', name: 'read_file', input: { path: join(root, 'src', 'api', 'a.ts') }, output: 'ok' },
                { id: '2', name: 'grep', input: { pattern: 'x', path: 'web' }, output: 'ok' },
                { id: '3', name: 'read_file', input: { path: join(tmpdir(), 'elsewhere.txt') }, output: 'ok' },
                { id: '4', name: 'load_instructions', input: { paths: ['./.roar/rules/release.md'] }, output: 'ok' }
              ]
            }
          ]
        }
      ],
      root,
      root
    )
    expect(context).toEqual({ touched: ['src/billing/invoice.ts', 'src/api/a.ts', 'web'], requested: ['.roar/rules/release.md'] })
    // A folder named like ..cache is inside the workspace; ../ is not.
    await put('..cache/notes.md', 'x\n')
    expect(mentionedPaths('see ..cache/notes.md and ../outside.md', root)).toEqual(['..cache/notes.md'])
    expect(callPaths('read_file', { path: join(root, '..cache', 'notes.md') }, root, root)).toEqual(['..cache/notes.md'])
    expect(callPaths('read_file', { path: join(root, '..', 'outside.md') }, root, root)).toEqual([])
  })
})

describe('writes never silently overwrite', () => {
  it('refuses a write when the file changed on disk, and an exclusive create when it exists', async () => {
    const workspace = new WorkspaceManager(silent)
    const granted = (await workspace.grant(root))!
    const opened = await workspace.readFile(granted.id, 'AGENTS.md')
    await put('AGENTS.md', 'Changed by another editor.\n')
    await expect(workspace.writeFile(granted.id, 'AGENTS.md', 'Mine', opened.hash)).rejects.toThrow(WorkspaceConflictError)
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe('Changed by another editor.\n')
    const current = await workspace.readFile(granted.id, 'AGENTS.md')
    await workspace.writeFile(granted.id, 'AGENTS.md', 'Mine', current.hash)
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe('Mine')
    await expect(workspace.writeFile(granted.id, 'src/new.ts', 'x', 'a'.repeat(64))).rejects.toThrow('deleted on disk')
    await expect(workspace.writeFile(granted.id, 'AGENTS.md', 'x', null)).rejects.toThrow('already exists')
    await expect(workspace.createFile(granted.id, 'AGENTS.md', 'x')).rejects.toThrow('already exists')
    await workspace.createFile(granted.id, 'docs/AGENTS.md', '# Docs\n')
    expect(await readFile(join(root, 'docs', 'AGENTS.md'), 'utf8')).toBe('# Docs\n')
  })
})

describe('instructions in the agent loop', () => {
  const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }
  let mock: MockServer
  let data: string
  let manager: ChatManager
  let runtime: AgentRuntime
  let service: CodebaseService

  beforeAll(async () => {
    mock = await startMockServer()
  })
  afterAll(async () => {
    await mock.close()
  })
  beforeEach(async () => {
    data = await mkdtemp(join(tmpdir(), 'roar-instructions-data-'))
    const config = new ConfigStore(data, vault, silent)
    await config.load()
    await config.saveProvider({
      id: 'p-openai',
      name: 'openai',
      protocol: 'openai',
      baseUrl: mock.urls.openai,
      enabled: true,
      headers: {},
      extraBody: '',
      maxTokensParam: 'max_tokens',
      includeUsage: true,
      models: [],
      createdAt: 1,
      apiKey: KEYS.openai
    })
    const settings: AppSettings = { ...DEFAULT_SETTINGS, codebaseIndexing: false, embeddingSource: 'off' }
    service = new CodebaseService({
      dataDir: join(data, 'index'),
      bundleDir: join(data, 'no-bundle'),
      log: silent,
      fetch: globalThis.fetch,
      settings: () => settings,
      provider: () => null,
      workspaceRoots: () => [root],
      onStatus: () => {},
      watch: false
    })
    runtime = new AgentRuntime(silent, globalThis.fetch, undefined, {}, undefined, undefined, service)
    manager = new ChatManager(config, new AttachmentStore(join(data, 'attachments')), globalThis.fetch, silent, runtime)
  })
  afterEach(async () => {
    runtime.dispose()
    await service.dispose()
    await rm(data, { recursive: true, force: true })
  })

  function request(prompt: string): ChatRequest {
    return {
      requestId: `r${Math.random().toString(36).slice(2)}`,
      providerId: 'p-openai',
      modelId: 'mock-gpt',
      system: 'The chat system prompt.',
      messages: [{ role: 'user', content: prompt }],
      params: { ...DEFAULT_PARAMS },
      agent: { cwd: root, verify: false }
    }
  }

  it('sends always-on files, adds scoped and requested ones as the agent works, and reports them', async () => {
    await put('src/api/handler.ts', 'export const handler = 1\n')
    const calls = [
      // An absolute path, so the scripted prompt itself does not name the file (a named path applies at once).
      { name: 'read_file', input: { path: join(root, 'src', 'api', 'handler.ts') } },
      { name: 'load_instructions', input: { paths: ['.roar/rules/release.md'] } },
      // The agent edits a root rule: the next request carries the new text.
      { name: 'write_file', input: { path: '.roar/rules/style.md', content: 'Prefer guard clauses.\n' } }
    ]
    const events: ChatEvent[] = []
    await manager.run(request(`agent: ${JSON.stringify(calls)}`), (event) => events.push(event))
    expect(events.at(-1)).toMatchObject({ type: 'done' })

    const [first, second] = mock.log.filter((entry) => entry.protocol === 'openai').slice(-2)
    const firstSystem: string = first!.body.messages[0].content
    const secondSystem: string = second!.body.messages[0].content
    // Agent prompt, then project instructions, then the chat's own system prompt.
    expect(firstSystem.indexOf('# Project instructions')).toBeLessThan(firstSystem.indexOf('The chat system prompt.'))
    expect(firstSystem).toContain('Use two-space indentation.')
    expect(firstSystem).toContain('Prefer early returns.')
    expect(firstSystem).not.toContain('API handlers return JSON errors.')
    expect(firstSystem).not.toContain('Tag with vX.Y.Z.')

    expect(secondSystem).toContain('## src/api/AGENTS.md — applies inside src/api/ (src/api/handler.ts was worked on)\nAPI handlers return JSON errors.')
    expect(secondSystem).toContain('## .roar/rules/release.md — loaded by the agent\nTag with vX.Y.Z.')
    expect(secondSystem).toContain('Prefer guard clauses.')
    expect(secondSystem).not.toContain('Prefer early returns.')
    expect(secondSystem).not.toContain('Version 2 handlers')

    const read = events.find((event) => event.type === 'tool_result' && event.output.includes('export const handler'))
    expect(read && read.type === 'tool_result' ? read.output : '').toContain('[Project instructions now apply: src/api/AGENTS.md (applies inside src/api/ (src/api/handler.ts was worked on))')
    const reported = events.filter((event) => event.type === 'instructions').map((event) => (event.type === 'instructions' ? event.applied.map((item) => item.path) : []))
    expect(reported[0]).toEqual(['AGENTS.md', '.roar/rules/style.md'])
    expect(reported.at(-1)).toEqual(['AGENTS.md', '.roar/rules/style.md', '.roar/rules/release.md', 'src/api/AGENTS.md'])
  })

  it('keeps applying what earlier turns worked on, from the conversation history', async () => {
    const history: ChatRequest['messages'] = [
      { role: 'user', content: 'Fix the v2 users handler.' },
      { role: 'assistant', content: 'Done.', rounds: [{ text: '', calls: [{ id: 'c1', name: 'read_file', input: { path: 'src/api/v2/users.ts' }, output: 'x' }] }] },
      { role: 'user', content: 'Thanks. Anything else?' }
    ]
    await manager.run({ ...request(''), messages: history }, () => {})
    const system: string = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body.messages[0].content
    expect(system).toContain('Version 2 handlers validate with zod.')
    expect(system).toContain('API handlers return JSON errors.')
  })

  it('adds nothing outside a workspace', async () => {
    await manager.run({ ...request('hello'), agent: { cwd: null, verify: false } }, () => {})
    const system: string = mock.log.filter((entry) => entry.protocol === 'openai').at(-1)!.body.messages[0].content
    expect(system).not.toContain('# Project instructions')
  })
})
