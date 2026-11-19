import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Logger } from '../../src/main/logger'
import { WorkspaceError, WorkspaceManager, looksBinary } from '../../src/main/workspace'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

let base: string
let outside: string

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'roar-ws-'))
  outside = await mkdtemp(join(tmpdir(), 'roar-out-'))
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

async function seed(): Promise<{ manager: WorkspaceManager; rootId: string }> {
  await mkdir(join(base, 'src'), { recursive: true })
  await mkdir(join(base, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(join(base, 'README.md'), '# Title\nneedle lives here\n')
  await writeFile(join(base, 'src', 'index.ts'), 'export const x = 1\n')
  await writeFile(join(base, 'node_modules', 'pkg', 'junk.js'), 'ignored\n')
  await writeFile(join(base, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
  const manager = new WorkspaceManager(silent)
  const root = await manager.grant(base)
  if (!root) throw new Error('grant failed')
  return { manager, rootId: root.id }
}

describe('looksBinary', () => {
  it('detects NUL bytes and control-heavy data as binary, text as text', () => {
    expect(looksBinary(new Uint8Array([0x41, 0x00, 0x42]))).toBe(true)
    expect(looksBinary(new TextEncoder().encode('plain text file\nwith lines'))).toBe(false)
  })
})

describe('WorkspaceManager', () => {
  it('derives a stable id for the same folder', async () => {
    const manager = new WorkspaceManager(silent)
    const a = await manager.grant(base)
    const b = await manager.grant(base)
    expect(a?.id).toBe(b?.id)
  })

  it('lists entries with folders first and ignored folders hidden', async () => {
    const { manager, rootId } = await seed()
    const listing = await manager.readDir(rootId, '')
    const names = listing.entries.map((e) => e.name)
    expect(names).not.toContain('node_modules')
    expect(names.indexOf('src')).toBeLessThan(names.indexOf('README.md'))
    const srcEntry = listing.entries.find((e) => e.name === 'src')
    expect(srcEntry?.type).toBe('dir')
  })

  it('reads text files and flags binary files', async () => {
    const { manager, rootId } = await seed()
    const readme = await manager.readFile(rootId, 'README.md')
    expect(readme.text).toBe(true)
    expect(readme.content).toContain('needle lives here')
    const png = await manager.readFile(rootId, 'logo.png')
    expect(png.text).toBe(false)
    expect(png.content).toBe('')
  })

  it('creates files and intermediate folders, then reads them back', async () => {
    const { manager, rootId } = await seed()
    const written = await manager.writeFile(rootId, 'src/deep/new.txt', 'hello world')
    expect(written.content).toBe('hello world')
    const reread = await manager.readFile(rootId, 'src/deep/new.txt')
    expect(reread.content).toBe('hello world')
  })

  it('overwrites an existing file', async () => {
    const { manager, rootId } = await seed()
    await manager.writeFile(rootId, 'README.md', '# Replaced\n')
    const reread = await manager.readFile(rootId, 'README.md')
    expect(reread.content).toBe('# Replaced\n')
  })

  it('searches file contents', async () => {
    const { manager, rootId } = await seed()
    const hits = await manager.search(rootId, 'needle')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.path).toBe('README.md')
    expect(hits[0]?.line).toBe(2)
  })

  it('refuses paths that escape the root with .. segments', async () => {
    const { manager, rootId } = await seed()
    await expect(manager.readFile(rootId, '../escape.txt')).rejects.toBeInstanceOf(WorkspaceError)
    await expect(manager.writeFile(rootId, '../escape.txt', 'x')).rejects.toBeInstanceOf(WorkspaceError)
    await expect(manager.readDir(rootId, '..')).rejects.toBeInstanceOf(WorkspaceError)
  })

  it('refuses an unknown root id', async () => {
    const manager = new WorkspaceManager(silent)
    await expect(manager.readDir('wsdeadbeef', '')).rejects.toThrow(/no longer open/)
  })

  it('refuses to read through a symlink that points outside the root', async () => {
    const { manager, rootId } = await seed()
    await writeFile(join(outside, 'secret.txt'), 'top secret')
    try {
      await symlink(join(outside, 'secret.txt'), join(base, 'link.txt'))
    } catch {
      return // Symlink creation needs privilege on some systems; skip when unavailable.
    }
    await expect(manager.readFile(rootId, 'link.txt')).rejects.toBeInstanceOf(WorkspaceError)
  })
})
