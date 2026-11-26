import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRuntime, type AgentPaths, type ToolOutcome } from '../../src/main/agent'
import { MEMORY_INDEX, MemoryStore } from '../../src/main/agent/memory'
import type { Logger } from '../../src/main/logger'

/**
 * Memory is the agent's own folder in the app data directory: the one place
 * the workspace boundary does not reach. These tests hold it to what makes
 * that exception safe and useful — a memory folder per scope that never
 * leaves itself, a generated index that is always current, an archive instead
 * of a delete, and file tools that still refuse it.
 */

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const never = new AbortController().signal

let dir: string
let work: string
let outside: string
let paths: AgentPaths
let runtime: AgentRuntime
let counter = 0

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-memory-'))
  work = await mkdtemp(join(tmpdir(), 'roar-memory-work-'))
  outside = await mkdtemp(join(tmpdir(), 'roar-memory-outside-'))
  paths = { outputs: join(dir, 'agent', 'outputs'), memory: join(dir, 'agent', 'memory') }
  runtime = new AgentRuntime(silent, globalThis.fetch, undefined, {}, paths)
})
afterEach(async () => {
  runtime.dispose()
  await rm(dir, { recursive: true, force: true })
  await rm(work, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

/** A reply in a project (or outside one), with the memory folder the runtime resolved for it. */
async function session(projectId: string | null = 'proj1'): Promise<{ call: (name: string, input: Record<string, unknown>) => Promise<ToolOutcome>; root: string }> {
  const resolved = await runtime.session({ cwd: work, conversationId: 'conv1', projectId }, `req${++counter}`)
  const root = resolved.memory!.root
  const call = (name: string, input: Record<string, unknown>): Promise<ToolOutcome> =>
    runtime.execute({ id: `m${++counter}`, name, input }, { cwd: work, signal: never, memory: resolved.memory })
  return { call, root }
}

describe('memory files', () => {
  it('creates, reads and appends topic files, and builds the index from their descriptions', async () => {
    const { call, root } = await session()
    expect((await call('memory_status', {})).output).toContain('Nothing is remembered yet')

    const created = await call('memory_write', {
      path: 'commit-style.md',
      content: '# Commit style\n\nShort subject, imperative mood.\n',
      description: 'How commits are written in this repository',
      tags: ['git']
    })
    expect(created.isError).toBe(false)
    expect(created.output).toContain('Created commit-style.md')
    expect(created.output).toContain('Index updated.')
    // The file carries its description as frontmatter, which is what the index lists.
    const stored = await readFile(join(root, 'commit-style.md'), 'utf8')
    expect(stored).toContain('description: "How commits are written in this repository"')
    expect(stored).toContain('tags: ["git"]')

    await call('memory_write', { path: 'deploys.md', content: '# Deploys\n\nNever on Fridays.', description: 'How releases go out' })
    const index = await call('memory_read', {})
    expect(index.output).toContain('- commit-style.md — How commits are written in this repository [git]')
    expect(index.output).toContain('- deploys.md — How releases go out')

    // Appending keeps one trailing newline at the join and leaves the frontmatter alone.
    const appended = await call('memory_write', { path: 'deploys.md', content: 'Roll back with the previous tag.', mode: 'append' })
    expect(appended.output).toContain('Appended to deploys.md')
    expect(await readFile(join(root, 'deploys.md'), 'utf8')).toBe('---\ndescription: "How releases go out"\n---\n\n# Deploys\n\nNever on Fridays.\n\nRoll back with the previous tag.\n')
    // Line numbers in a search are the file's own, frontmatter included, as read_file's are.
    expect((await call('memory_search', { pattern: 'Fridays' })).output).toContain('deploys.md:7:Never on Fridays.')

    // A description can be set later, without touching the body.
    await call('memory_write', { path: 'deploys.md', content: '# Deploys\n\nNever on Fridays.\n\nRoll back with the previous tag.\n', description: 'Release checklist' })
    expect(await readFile(join(root, 'deploys.md'), 'utf8')).toContain('description: "Release checklist"')
    expect(existsSync(join(root, MEMORY_INDEX))).toBe(true)
  })

  it('edits exactly, and reports what it does not find', async () => {
    const { call } = await session()
    await call('memory_write', { path: 'prefs.md', content: 'Use pnpm.\nPrefer functional style.\n' })
    const edited = await call('memory_edit', { path: 'prefs.md', old_string: 'pnpm', new_string: 'npm' })
    expect(edited.output).toContain('replaced 1 occurrence')
    expect((await call('memory_read', { path: 'prefs.md' })).output).toContain('Use npm.')
    expect(await call('memory_edit', { path: 'prefs.md', old_string: 'absent', new_string: 'x' })).toMatchObject({ isError: true })
    expect(await call('memory_edit', { path: 'missing.md', old_string: 'a', new_string: 'b' })).toMatchObject({ isError: true, output: expect.stringContaining('does not exist') })
    expect(await call('memory_read', { path: 'missing.md' })).toMatchObject({ isError: true })
  })

  it('lists, searches and reports its own use', async () => {
    const { call, root } = await session()
    await call('memory_write', { path: 'stack.md', content: 'Node 22. Electron.\nUse vitest.\n', description: 'The toolchain' })
    await call('memory_write', { path: 'notes/ci.md', content: 'CI runs on Linux.\n', description: 'CI facts', tags: ['ci'] })
    await call('memory_write', { path: 'notes/db.md', content: 'Postgres 16.\n', description: 'Database' })

    const listed = await call('memory_list', {})
    expect(listed.output).toContain('Project memory')
    expect(listed.output).toContain('stack.md')
    expect(listed.output).toContain('notes/ci.md')
    expect(listed.output).toContain('3 files')

    const found = await call('memory_search', { pattern: 'vitest|Postgres' })
    expect(found.output).toContain('stack.md:6:Use vitest.')
    expect(found.output).toContain('notes/db.md:5:Postgres 16.')
    expect(found.output).toContain('2 files')
    // A folder restricts the search, and a bad regular expression is reported.
    expect((await call('memory_search', { pattern: 'CI runs', path: 'notes' })).output).toContain('notes/ci.md:6:CI runs on Linux.')
    expect(await call('memory_search', { pattern: '(unclosed' })).toMatchObject({ isError: true })

    const status = await call('memory_status', {})
    expect(status.output).toContain('Memory: this project')
    expect(status.output).toContain('3 of 500')
    expect(status.output).toContain(`${MEMORY_INDEX} is current`)
    expect(status.output).not.toContain('Without a description')
  })
})

describe('organizing memory', () => {
  it('moves a file into a folder and follows it in the index', async () => {
    const { call, root } = await session()
    await call('memory_write', { path: 'deploys.md', content: 'Never on Fridays.', description: 'Releases' })
    expect((await call('memory_move', { from: 'deploys.md', to: 'ops/deploys.md' })).output).toContain('Moved deploys.md to ops/deploys.md')
    expect(existsSync(join(root, 'deploys.md'))).toBe(false)
    expect(await readFile(join(root, 'ops', 'deploys.md'), 'utf8')).toContain('Never on Fridays.')
    expect((await call('memory_read', {})).output).toContain('- ops/deploys.md — Releases')
    // It never replaces a file.
    await call('memory_write', { path: 'other.md', content: 'x' })
    expect(await call('memory_move', { from: 'other.md', to: 'ops/deploys.md' })).toMatchObject({ isError: true, output: expect.stringContaining('already exists') })
  })

  it('archives instead of deleting, so a removed file can be read and brought back', async () => {
    const { call, root } = await session()
    await call('memory_write', { path: 'stale.md', content: 'Old fact.', description: 'Will be archived' })
    const removed = await call('memory_delete', { path: 'stale.md' })
    expect(removed.output).toContain('Archived stale.md at archive/')
    expect(removed.output).toContain('Index updated.')
    // Gone from the active memory and the index.
    expect((await call('memory_read', {})).output).not.toContain('stale.md')
    expect((await call('memory_list', {})).output).toContain('is empty')
    // Still there, readable, and listed on request.
    const archived = await call('memory_list', { include_archive: true })
    expect(archived.output).toContain('archive/')
    expect(archived.output).toContain('stale.md')
    const entries = await readdir(join(root, 'archive'))
    const batch = entries[0]!
    expect(await readFile(join(root, 'archive', batch, 'stale.md'), 'utf8')).toContain('Old fact.')
    expect((await call('memory_status', {})).output).toContain('Archive: 1 file')

    // A top-level file whose name merely starts with "archive" is ordinary memory, not archived.
    await call('memory_write', { path: 'archive2.md', content: 'Still active.', description: 'Not archived' })
    const status = await call('memory_status', {})
    expect(status.output).toContain('Archive: 1 file')
    expect(status.output).toContain('Files: 1 of 500')
    expect((await call('memory_list', {})).output).toContain('archive2.md')
  })
})

describe('memory boundaries', () => {
  it('refuses names that would leave the memory folder', async () => {
    const { call, root } = await session()
    for (const path of ['../escape.md', 'notes/../../escape.md', '/etc/passwd.md', 'C:\\Windows\\evil.md', '.hidden.md', 'notes//x.md', 'no-extension']) {
      expect(await call('memory_write', { path, content: 'x' })).toMatchObject({ isError: true })
    }
    expect(await call('memory_write', { path: 'archive/x.md', content: 'x' })).toMatchObject({ isError: true, output: expect.stringContaining('archive/') })
    expect(await call('memory_write', { path: MEMORY_INDEX, content: 'x' })).toMatchObject({ isError: true, output: expect.stringContaining('generate from the other files') })
    expect(existsSync(join(dirname(root), 'escape.md'))).toBe(false)

    // A symbolic link out of the folder is refused, even though the path is plain.
    const linked = join(root, 'linked')
    try {
      await symlink(outside, linked, 'junction')
    } catch {
      return // Junction creation can be refused; the lexical rules above still hold.
    }
    expect(await call('memory_write', { path: 'linked/escape.md', content: 'x' })).toMatchObject({ isError: true, output: expect.stringContaining('symbolic link') })
    expect(existsSync(join(outside, 'escape.md'))).toBe(false)
  })

  it('keeps the file tools out of the memory folder, and points at the memory tools', async () => {
    const { call, root } = await session()
    await call('memory_write', { path: 'a.md', content: 'x' })
    const direct = await runtime.execute(
      { id: 'direct', name: 'write_file', input: { path: join(root, 'b.md'), content: 'x' } },
      { cwd: work, signal: never, memory: { root, scope: 'project' } }
    )
    expect(direct).toMatchObject({ isError: true, output: expect.stringContaining('memory tools') })
    // The same write through the memory tool is allowed.
    expect((await call('memory_write', { path: 'b.md', content: 'x' })).isError).toBe(false)
  })

  it('keeps each scope separate, and reports a write outside the workspace as memory work', async () => {
    const project = await session('proj1')
    const general = await session(null)
    expect(project.root).not.toBe(general.root)
    await project.call('memory_write', { path: 'only-project.md', content: 'x', description: 'Project fact' })
    expect((await project.call('memory_list', {})).output).toContain('only-project.md')
    expect((await general.call('memory_list', {})).output).toContain('is empty')
    expect(general.root.endsWith('general')).toBe(true)

    // A note written into the workspace's sibling folder is refused, and the
    // message says where notes belong instead of only that writes are bounded.
    const elsewhere = await runtime.execute(
      { id: 'w', name: 'write_file', input: { path: join(outside, 'note.md'), content: 'x' } },
      { cwd: work, signal: never, memory: { root: project.root, scope: 'project' } }
    )
    expect(elsewhere).toMatchObject({ isError: true, output: expect.stringContaining('memory_write') })
  })

  it('offers the memory tools only when there is a memory folder', async () => {
    const without = new AgentRuntime(silent, globalThis.fetch)
    try {
      expect((await without.definitions()).some((tool) => tool.name.startsWith('memory_'))).toBe(false)
      expect(await without.execute({ id: 'x', name: 'memory_status', input: {} }, { cwd: work, signal: never })).toMatchObject({
        isError: true,
        output: expect.stringContaining('no memory folder')
      })
    } finally {
      without.dispose()
    }
    expect((await runtime.definitions()).filter((tool) => tool.name.startsWith('memory_'))).toHaveLength(9)
  })

  it('runs its reads together and its writes alone', () => {
    const safe = (name: string, input: Record<string, unknown> = {}) => runtime.isConcurrencySafe({ id: 'x', name, input })
    for (const name of ['memory_status', 'memory_read', 'memory_list', 'memory_search']) expect(safe(name)).toBe(true)
    expect(safe('memory_index', { action: 'read' })).toBe(true)
    expect(safe('memory_index', { action: 'rebuild' })).toBe(false)
    for (const name of ['memory_write', 'memory_edit', 'memory_move', 'memory_delete']) expect(safe(name)).toBe(false)
  })
})

describe('the generated index', () => {
  it('is rewritten only when its content differs, and can be rebuilt on request', async () => {
    const { call, root } = await session()
    await call('memory_write', { path: 'a.md', content: 'A', description: 'First' })
    const before = await readFile(join(root, MEMORY_INDEX), 'utf8')
    // A write that changes nothing but the file's date does not churn the index.
    expect((await call('memory_index', { action: 'rebuild' })).output).toContain('Already current:')
    expect(await readFile(join(root, MEMORY_INDEX), 'utf8')).toBe(before)

    // A hand-edited index is reported out of date and rebuilt from the files.
    await writeFile(join(root, MEMORY_INDEX), '# Memory\n\nhand written\n')
    expect((await call('memory_status', {})).output).toContain('is out of date')
    const rebuilt = await call('memory_index', { action: 'rebuild' })
    expect(rebuilt.output).toContain('Rebuilt MEMORY.md lists 1 file')
    expect(rebuilt.output).toContain('- a.md — First')
    expect((await call('memory_status', {})).output).toContain(`${MEMORY_INDEX} is current`)
  })

  it('falls back to a file\'s first heading when it has no description', async () => {
    const { call, root } = await session()
    // A read never writes: before any change the index is shown as it will be.
    const empty = await call('memory_read', {})
    expect(empty.output).toContain(`${MEMORY_INDEX} has not been written yet`)
    expect(empty.output).toContain('Nothing is remembered yet')
    expect(existsSync(join(root, MEMORY_INDEX))).toBe(false)

    await call('memory_write', { path: 'raw.md', content: '# Raw notes\n\nSomething.' })
    expect((await call('memory_read', {})).output).toContain('- raw.md — Raw notes')
    expect((await call('memory_status', {})).output).not.toContain('Without a description')
    expect(existsSync(join(root, MEMORY_INDEX))).toBe(true)
  })
})

describe('limits', () => {
  it('refuses a file over the size limit and a folder over its budget', async () => {
    const { call, root } = await session()
    // The schema refuses an oversized argument before the store is reached, and the store refuses
    // one that only grows past the limit by appending.
    expect(await call('memory_write', { path: 'big.md', content: 'x'.repeat(300_000) })).toMatchObject({ isError: true })
    await call('memory_write', { path: 'grow.md', content: 'x'.repeat(200_000) })
    expect(await call('memory_write', { path: 'grow.md', content: 'x'.repeat(200_000), mode: 'append' })).toMatchObject({
      isError: true,
      output: expect.stringContaining('at most')
    })
    // A folder past its total budget says so, rather than filling the disk.
    const store = new MemoryStore({ root, scope: 'project' })
    await mkdir(root, { recursive: true })
    const filled: string[] = []
    let refused: unknown
    for (let index = 0; index < 40; index++) {
      try {
        await store.write(`part-${String(index).padStart(2, '0')}.md`, 'y'.repeat(250_000), { mode: 'replace' })
        filled.push(`part-${index}.md`)
      } catch (error) {
        refused = error
        break
      }
    }
    // 4 MB of files fit; the next one is refused with what to do about it.
    expect(filled.length).toBeGreaterThan(10)
    expect(String(refused)).toContain('Consolidate or archive')
    // grow.md from earlier in this test is still there, so it counts too.
    expect(await store.list(false)).toMatchObject({ files: filled.length + 1 })
  })
})
