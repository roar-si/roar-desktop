import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodebaseStatus } from '@shared/schemas'
import { EmbeddingError, LocalEmbedder, normalize, type Embedder } from '../../src/main/codebase/embeddings'
import { IndexStore } from '../../src/main/codebase/store'
import { WorkspaceIndex, type EmbedderChoice } from '../../src/main/codebase/workspaceIndex'
import type { Logger } from '../../src/main/logger'

/** The absolute path whose readdir should fail for the unreadable-folder tests, or null for a normal file system. */
const readdirFailure = vi.hoisted(() => ({ path: null as string | null }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readdir: (path: Parameters<typeof actual.readdir>[0], options: Parameters<typeof actual.readdir>[1]) => {
      if (readdirFailure.path !== null && String(path) === readdirFailure.path) {
        const denied = new Error(`EACCES: permission denied, scandir '${String(path)}'`) as NodeJS.ErrnoException
        denied.code = 'EACCES'
        denied.errno = -13
        return Promise.reject(denied)
      }
      return actual.readdir(path, options)
    }
  }
})

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} }

/** A deterministic embedder: hashed bag of words, so related texts share dimensions. */
class HashEmbedder implements Embedder {
  readonly id: string
  readonly label = 'hash test model'
  calls = 0
  embedded = 0
  failWith: EmbeddingError | null = null
  /** While set, query embeddings wait for it: a search can be held mid-flight. */
  gate: Promise<void> | null = null
  constructor(
    id = 'hash-1',
    private readonly dims = 64
  ) {
    this.id = id
  }
  async embed(texts: string[], kind: 'document' | 'query' = 'document'): Promise<Float32Array[]> {
    this.calls++
    if (kind === 'query' && this.gate) await this.gate
    if (this.failWith) throw this.failWith
    this.embedded += texts.length
    return texts.map((text) => {
      const vector = new Float32Array(this.dims)
      for (const word of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
        let hash = 0
        for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
        vector[hash % this.dims]! += 1
      }
      return normalize(vector)
    })
  }
  async dispose(): Promise<void> {}
}

let root: string
let data: string
let index: WorkspaceIndex | null
const statuses: CodebaseStatus[] = []

async function put(rel: string, content: string): Promise<void> {
  const path = join(root, ...rel.split('/'))
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
}

function open(choice: () => Promise<EmbedderChoice>, extra: { exclusions?: string; maxFiles?: number; settings?: () => { exclusions: string } } = {}): WorkspaceIndex {
  index = new WorkspaceIndex({
    root,
    dir: data,
    log,
    settings: extra.settings ?? (() => ({ exclusions: extra.exclusions ?? '' })),
    embedder: choice,
    onStatus: (status) => statuses.push(status),
    ...(extra.maxFiles ? { maxFiles: extra.maxFiles } : {})
  })
  return index
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'roar-index-root-'))
  data = await mkdtemp(join(tmpdir(), 'roar-index-data-'))
  statuses.length = 0
  index = null
  await put('src/billing/invoice.ts', 'export function createInvoice(customer: string) {\n  return { customer, total: computeTotal(customer) }\n}\n\nexport function computeTotal(customer: string): number {\n  return customer.length\n}\n')
  await put('src/auth/session.ts', 'export class SessionStore {\n  signIn(user: string) {\n    return user\n  }\n}\n')
  await put('src/util.ts', "import { createInvoice } from './billing/invoice'\nexport const first = createInvoice('a')\n")
  await put('docs/guide.md', '# Guide\n\nHow invoices are billed to a customer every month.\n')
  await put('.gitignore', 'generated/\n*.log\n')
  await put('generated/out.ts', 'export const createInvoiceGenerated = 1\n')
  await put('debug.log', 'createInvoice failed\n')
  await put('node_modules/pkg/index.js', 'export function createInvoice() {}\n')
  await put('.env', 'API_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz\n')
  await put('config/keys.pem', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n')
  await put('package-lock.json', '{"lockfileVersion": 3}\n')
  await put('assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]).toString('binary'))
  await put('dist.min.js', 'var a=1;'.repeat(2000))
  await put('src/settings.ts', "export const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'\nexport const loadSettings = () => token\n")
})

afterEach(async () => {
  await index?.close()
  await rm(root, { recursive: true, force: true })
  await rm(data, { recursive: true, force: true })
})

describe('WorkspaceIndex: what is indexed', () => {
  it('indexes source files and excludes ignored, vendor, secret, binary, lock and minified files', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const store = new IndexStore(join(data, 'index.db'))
    const paths = [...store.files().keys()].sort()
    store.close()
    expect(paths).toEqual(['.gitignore', 'docs/guide.md', 'src/auth/session.ts', 'src/billing/invoice.ts', 'src/settings.ts', 'src/util.ts'])
    const status = await workspace.status()
    expect(status.state).toBe('ready')
    expect(status.excluded).toMatchObject({ '.gitignore': 2, 'credential files': 2, lockfiles: 1, 'binary files': 1, 'generated or minified files': 1, 'dependency, build or VCS folders': 1 })
    expect(status.embedded).toBe(status.chunks)
    expect(status.snapshot).toMatch(/^[0-9a-f]{64}$/)
  })

  it('never stores a credential value found in source', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    const db = await readFile(join(data, 'index.db'))
    expect(db.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe(false)
    expect(db.includes('sk-ant-abcdefghijklmnopqrstuvwxyz')).toBe(false)
    const result = await workspace.search('loadSettings token')
    expect(result.hits[0]?.snippet).toContain('[REDACTED GITHUB TOKEN]')
  })

  it('applies exclusions from Settings and .roarignore', async () => {
    await put('.roarignore', 'docs/\n')
    const workspace = open(async () => ({ embedder: null, reason: 'off' }), { exclusions: 'src/auth/**\n# a comment\n' })
    await workspace.open()
    await workspace.sync()
    const status = await workspace.status()
    expect(status.excluded).toMatchObject({ '.roarignore': 1, 'Settings exclusions': 1 })
    const result = await workspace.search('SessionStore signIn')
    expect(result.hits.some((hit) => hit.path.startsWith('src/auth/'))).toBe(false)
  })

  it('stops at the file limit and says so', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }), { maxFiles: 3 })
    await workspace.open()
    await workspace.sync()
    const status = await workspace.status()
    expect(status.limited).toBe(true)
    expect(status.files.indexed).toBe(3)
  })
})

describe('WorkspaceIndex: incremental updates', () => {
  it('re-indexes only changed files, removes deleted ones, and changes the snapshot', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const first = await workspace.status()
    const embeddedFirst = embedder.embedded

    await workspace.sync()
    expect(embedder.embedded).toBe(embeddedFirst) // Nothing changed: nothing embedded again.
    expect((await workspace.status()).snapshot).toBe(first.snapshot)

    await put('src/billing/invoice.ts', 'export function createInvoice(customer: string) {\n  return { customer, total: 0, currency: "EUR" }\n}\n')
    await rm(join(root, 'src', 'util.ts'))
    await put('src/payments/refund.ts', 'export function issueRefund(invoiceId: string) {\n  return invoiceId\n}\n')
    await workspace.sync()
    const after = await workspace.status()
    expect(after.snapshot).not.toBe(first.snapshot)
    expect(after.files.indexed).toBe(first.files.indexed)
    // Only the new and changed chunks were embedded.
    expect(embedder.embedded - embeddedFirst).toBeLessThanOrEqual(3)

    const refund = await workspace.search('issue a refund for an invoice')
    expect(refund.hits[0]?.path).toBe('src/payments/refund.ts')
    const deleted = await workspace.search('first createInvoice util')
    expect(deleted.hits.some((hit) => hit.path === 'src/util.ts')).toBe(false)
    const symbols = await workspace.findSymbol('computeTotal', { references: true, limit: 50, offset: 0 })
    expect(symbols.definitions).toEqual([]) // computeTotal was removed from invoice.ts.
  })

  it('does not re-embed a touched file whose content is unchanged', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const before = embedder.embedded
    const later = new Date(Date.now() + 60_000)
    await utimes(join(root, 'src', 'auth', 'session.ts'), later, later)
    await workspace.sync()
    expect(embedder.embedded).toBe(before)
  })

  it('recovers after a restart: the new run continues from the manifest', async () => {
    const embedder = new HashEmbedder()
    let workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const snapshot = (await workspace.status()).snapshot
    await workspace.close()

    // Changes while the app was closed.
    await put('src/auth/session.ts', 'export class SessionStore {\n  signOut(user: string) {\n    return user\n  }\n}\n')
    await rm(join(root, 'docs', 'guide.md'))
    workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    expect((await workspace.status()).snapshot).toBe(snapshot)
    await workspace.sync()
    const result = await workspace.findSymbol('signOut', { references: false, limit: 10, offset: 0 })
    expect(result.definitions.map((symbol) => `${symbol.path}:${symbol.line}`)).toEqual(['src/auth/session.ts:2'])
    expect((await workspace.search('invoices billed every month')).hits.some((hit) => hit.path === 'docs/guide.md')).toBe(false)
  })

  it('re-reads a changed result file before answering, even without a sync', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    await put('src/auth/session.ts', 'export class SessionStore {\n  rotateSessionKey(user: string) {\n    return user\n  }\n}\n')
    const result = await workspace.search('SessionStore')
    expect(result.refreshed).toBe(1)
    expect(result.hits[0]?.snippet).toContain('rotateSessionKey')
  })

  it('can be stopped mid-sync and resumed', async () => {
    for (let i = 0; i < 300; i++) await put(`src/many/file${i}.ts`, `export function handler${i}() {\n  return ${i}\n}\n`)
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    const running = workspace.sync()
    await new Promise((resolve) => setTimeout(resolve, 30))
    workspace.stop()
    await running
    const paused = await workspace.status()
    expect(paused.state).toBe('paused')
    expect(paused.files.indexed).toBeLessThan(306)
    await workspace.sync()
    const done = await workspace.status()
    expect(done.state).toBe('ready')
    expect(done.files.indexed).toBe(306)
  })

  it('rebuilds from scratch on request', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const before = embedder.embedded
    await workspace.rebuild()
    expect(embedder.embedded).toBeGreaterThan(before)
    expect((await workspace.status()).files.indexed).toBe(6)
  })
})

describe('WorkspaceIndex: retrieval', () => {
  it('ranks with provenance from every signal', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const result = await workspace.search('createInvoice customer total')
    expect(result.mode).toBe('hybrid')
    const top = result.hits[0]!
    expect(top).toMatchObject({ path: 'src/billing/invoice.ts', startLine: 1 })
    expect(top.signals.keyword).toBeDefined()
    expect(top.signals.symbol).toBe(1)
    expect(top.signals.semantic).toBeDefined()
    expect(top.signals.path).toBeDefined()
    expect(top.snippet.split('\n')[0]).toContain('createInvoice')
    expect(top.snippetLine).toBe(1)
  })

  it('filters by folder and glob', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    expect((await workspace.search('createInvoice', { under: 'src/billing' })).hits.every((hit) => hit.path.startsWith('src/billing/'))).toBe(true)
    expect((await workspace.search('invoice customer', { glob: '*.md' })).hits.map((hit) => hit.path)).toEqual(['docs/guide.md'])
  })

  it('finds definitions and references with lines', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    const result = await workspace.findSymbol('createInvoice', { references: true, limit: 50, offset: 0 })
    expect(result.definitions.map((symbol) => `${symbol.kind}:${symbol.path}:${symbol.line}`)).toEqual(['function:src/billing/invoice.ts:1'])
    expect(result.references.map((ref) => `${ref.path}:${ref.line}`)).toEqual(['src/util.ts:1', 'src/util.ts:2'])
    const paged = await workspace.findSymbol('createInvoice', { references: true, limit: 1, offset: 1 })
    expect(paged.references.map((ref) => ref.line)).toEqual([2])
    const similar = await workspace.findSymbol('Session', { references: false, limit: 10, offset: 0 })
    expect(similar.similar.map((symbol) => symbol.name)).toEqual(['SessionStore'])
  })

  it('falls back to lexical search when the embedder fails, and says why', async () => {
    const embedder = new HashEmbedder()
    embedder.failWith = new EmbeddingError('the provider refused the key', false)
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    const status = await workspace.status()
    expect(status.state).toBe('ready')
    expect(status.semantic.available).toBe(false)
    expect(status.semantic.reason).toContain('the provider refused the key')
    const result = await workspace.search('createInvoice')
    expect(result.mode).toBe('lexical')
    expect(result.note).toContain('the provider refused the key')
    expect(result.hits[0]?.path).toBe('src/billing/invoice.ts')
  })

  it('keeps embeddings per model, so switching back reuses them', async () => {
    const first = new HashEmbedder('model-a')
    const second = new HashEmbedder('model-b')
    let current: Embedder = first
    const workspace = open(async () => ({ embedder: current, reason: null }))
    await workspace.open()
    await workspace.sync()
    current = second
    await workspace.sync()
    expect(second.embedded).toBeGreaterThan(0)
    const before = first.embedded
    current = first
    await workspace.sync()
    expect(first.embedded).toBe(before)
    expect((await workspace.search('createInvoice')).mode).toBe('hybrid')
  })
})

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('WorkspaceIndex: fixes from review', () => {
  it('never indexes a file in an excluded folder, even when a search re-checks recent changes', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    await put('vendor/acme/Widget.php', '<?php\nfunction vendoredWidget() {}\n')
    await put('tool.egg-info/helper.py', 'def vendoredWidget():\n    pass\n')
    workspace.handleEvents([
      { path: join(root, 'vendor', 'acme', 'Widget.php'), type: 'create' },
      { path: join(root, 'tool.egg-info', 'helper.py'), type: 'create' }
    ])
    // Within the event pause, the search re-checks queued changes itself.
    const result = await workspace.search('vendoredWidget')
    expect(result.hits).toEqual([])
    await pause(700)
    expect((await workspace.status()).files.indexed).toBe(6)
    expect((await workspace.findSymbol('vendoredWidget', { references: false, limit: 5, offset: 0 })).definitions).toEqual([])
  })

  it('lets a running search finish before the index closes, and refuses later ones', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    let release = (): void => {}
    embedder.gate = new Promise<void>((resolve) => (release = resolve))
    const searching = workspace.search('createInvoice customer')
    await pause(30)
    const closing = workspace.close()
    await pause(30)
    release()
    expect((await searching).hits[0]?.path).toBe('src/billing/invoice.ts')
    await closing
    await expect(workspace.search('createInvoice')).rejects.toThrow('closed')
  })

  it('lets running searches finish on the old database during a rebuild, and later ones wait for the new one', async () => {
    const embedder = new HashEmbedder()
    const workspace = open(async () => ({ embedder, reason: null }))
    await workspace.open()
    await workspace.sync()
    let release = (): void => {}
    embedder.gate = new Promise<void>((resolve) => (release = resolve))
    const before = workspace.search('createInvoice customer')
    await pause(30)
    const rebuilding = workspace.rebuild()
    await pause(30)
    const during = workspace.findSymbol('createInvoice', { references: false, limit: 5, offset: 0 })
    release()
    embedder.gate = null
    expect((await before).hits[0]?.path).toBe('src/billing/invoice.ts')
    await expect(during).resolves.toBeDefined()
    await rebuilding
    expect((await workspace.status()).files.indexed).toBe(6)
    expect((await workspace.findSymbol('createInvoice', { references: false, limit: 5, offset: 0 })).definitions).toHaveLength(1)
  })

  it('does not mix embeddings of another size: search says so and stays lexical', async () => {
    let current: Embedder = new HashEmbedder('same-model', 64)
    const workspace = open(async () => ({ embedder: current, reason: null }))
    await workspace.open()
    await workspace.sync()
    current = new HashEmbedder('same-model', 32)
    const result = await workspace.search('createInvoice customer')
    expect(result.mode).toBe('lexical')
    expect(result.note).toContain('32-dimension')
    expect(result.note).toContain('rebuild')
    expect(result.hits[0]?.path).toBe('src/billing/invoice.ts')
  })

  it('leaves the error state when a later job finishes, even one with nothing to do', async () => {
    let fail = false
    const workspace = open(async () => ({ embedder: null, reason: 'off' }), {
      settings: () => {
        if (fail) throw new Error('settings unavailable')
        return { exclusions: '' }
      }
    })
    await workspace.open()
    fail = true
    await workspace.sync()
    expect((await workspace.status()).state).toBe('error')
    fail = false
    await put('src/fresh.ts', 'export const freshlyAdded = 1\n')
    workspace.handleEvents([{ path: join(root, 'src', 'fresh.ts'), type: 'create' }])
    // The search indexes the change itself, so the queued update finds nothing left to do.
    expect((await workspace.search('freshlyAdded')).hits[0]?.path).toBe('src/fresh.ts')
    await pause(700)
    const status = await workspace.status()
    expect(status.state).toBe('ready')
    expect(status.error).toBeNull()
  })

  it('delivers the newest status last even when building statuses finishes out of order, and none after closing', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await pause(50)
    statuses.length = 0
    let calls = 0
    // The first status built is the slowest, as when the disk is briefly busy.
    const bytes = vi.spyOn(IndexStore.prototype, 'bytes').mockImplementation(async () => {
      await pause(++calls === 1 ? 150 : 0)
      return 1
    })
    try {
      workspace.setWatching(false, 'file events were interrupted')
      workspace.setWatching(true, null)
      await pause(300)
      expect(statuses.at(-1)?.watching).toBe(true)
      expect(statuses.filter((status) => status.watching === false)).toEqual([])

      calls = 0
      const delivered = statuses.length
      workspace.setWatching(false, 'still building when the index closes')
      await workspace.close()
      await pause(300)
      expect(statuses.length).toBe(delivered)
    } finally {
      bytes.mockRestore()
    }
  })

  it('treats a folder named like ..cache as inside the workspace', async () => {
    await put('..cache/tool.ts', 'export function cachedTool() {}\n')
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    await put('..cache/tool.ts', 'export function cachedTool() {}\nexport function renamedTool() {}\n')
    workspace.handleEvents([{ path: join(root, '..cache', 'tool.ts'), type: 'update' }])
    await pause(700)
    expect((await workspace.findSymbol('renamedTool', { references: false, limit: 5, offset: 0 })).definitions.map((symbol) => symbol.path)).toEqual(['..cache/tool.ts'])
  })
})

describe('WorkspaceIndex: unreadable folders keep the index', () => {
  it('keeps the whole index and reports an error when the workspace folder cannot be read', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    const away = `${root}-away`
    await rename(root, away)
    try {
      // As when the volume the workspace lives on is unmounted or locked.
      await workspace.sync()
      const store = new IndexStore(join(data, 'index.db'))
      const kept = [...store.files().keys()].sort()
      store.close()
      expect(kept).toEqual(['.gitignore', 'docs/guide.md', 'src/auth/session.ts', 'src/billing/invoice.ts', 'src/settings.ts', 'src/util.ts'])
      const status = await workspace.status()
      expect(status.state).toBe('error')
      expect(status.error).toContain('could not be read')
    } finally {
      await rename(away, root)
    }
    await workspace.sync()
    expect((await workspace.status()).state).toBe('ready')
  })

  it('keeps the indexed files of a folder it cannot read and still updates the rest', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    readdirFailure.path = join(root, 'src', 'billing')
    try {
      await put('src/util.ts', "import { createInvoice } from './billing/invoice'\nexport const second = createInvoice('b')\n")
      await workspace.sync()
      const store = new IndexStore(join(data, 'index.db'))
      const invoice = store.file('src/billing/invoice.ts')
      const paths = [...store.files().keys()]
      store.close()
      expect(invoice?.state).toBe('indexed')
      expect(paths).toContain('src/billing/invoice.ts')
      const status = await workspace.status()
      expect(status.state).toBe('ready')
      expect(status.excluded).toMatchObject({ 'unreadable files': 1 })
      const result = await workspace.search('second createInvoice')
      expect(result.hits.some((hit) => hit.path === 'src/util.ts')).toBe(true)
      expect(result.hits.some((hit) => hit.path === 'src/billing/invoice.ts')).toBe(true)
    } finally {
      readdirFailure.path = null
    }
    await workspace.sync()
    expect((await workspace.status()).state).toBe('ready')
  })

  it('still removes genuinely deleted files when the scan is healthy', async () => {
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    await workspace.sync()
    await rm(join(root, 'src', 'util.ts'))
    await workspace.sync()
    const store = new IndexStore(join(data, 'index.db'))
    const paths = [...store.files().keys()]
    store.close()
    expect(paths).not.toContain('src/util.ts')
    expect(paths).toContain('src/billing/invoice.ts')
    expect((await workspace.status()).state).toBe('ready')
  })
})

describe('WorkspaceIndex: a large repository', () => {
  it('indexes thousands of files without blocking the event loop, and re-syncs quickly', async () => {
    const { monitorEventLoopDelay } = await import('node:perf_hooks')
    for (let pkg = 0; pkg < 50; pkg++) {
      await mkdir(join(root, 'packages', `pkg${pkg}`), { recursive: true })
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          writeFile(
            join(root, 'packages', `pkg${pkg}`, `module${i}.ts`),
            `/** Handles request ${i} of package ${pkg}. */\nexport function handleRequest${pkg}x${i}(input: string): string {\n  return input.slice(0, ${i})\n}\n\nexport class Worker${pkg}x${i} {\n  run(): number {\n    return ${pkg * i}\n  }\n}\n`
          )
        )
      )
    }
    const workspace = open(async () => ({ embedder: null, reason: 'off' }))
    await workspace.open()
    const delay = monitorEventLoopDelay({ resolution: 10 })
    delay.enable()
    await workspace.sync()
    delay.disable()
    const status = await workspace.status()
    expect(status.files.indexed).toBe(5006)
    expect(status.symbols).toBeGreaterThanOrEqual(15_000)
    // Other work (IPC, streaming replies) keeps running while the index is built.
    // The 99th percentile is the measure of that: the single worst sample on a
    // shared CI runner is dominated by scheduler preemption and GC, which made
    // a max-based bound fail at 638 ms on a runner where nothing else changed.
    // The max still has a ceiling, so one long synchronous chunk fails the test.
    expect(delay.percentile(99) / 1e6).toBeLessThan(250)
    expect(delay.max / 1e6).toBeLessThan(1_000)
    const started = Date.now()
    await workspace.sync()
    expect(Date.now() - started).toBeLessThan(15_000)
    const found = await workspace.findSymbol('handleRequest42x7', { references: false, limit: 5, offset: 0 })
    expect(found.definitions.map((symbol) => symbol.path)).toEqual(['packages/pkg42/module7.ts'])
  }, 180_000)
})

describe.skipIf(!existsSync(join(import.meta.dirname, '..', '..', 'resources', 'embeddings', 'manifest.json')))('WorkspaceIndex with the bundled model', () => {
  it('embeds locally and finds code by meaning', async () => {
    const embedder = await LocalEmbedder.open(join(import.meta.dirname, '..', '..', 'resources', 'embeddings'))
    try {
      const workspace = open(async () => ({ embedder, reason: null }))
      await workspace.open()
      await workspace.sync()
      const status = await workspace.status()
      expect(status.semantic.available).toBe(true)
      expect(status.embedded).toBe(status.chunks)
      const result = await workspace.search('where do users log in')
      expect(result.mode).toBe('hybrid')
      expect(result.hits[0]?.path).toBe('src/auth/session.ts')
      expect(result.hits[0]?.similarity).toBeGreaterThan(0.3)
    } finally {
      await embedder.dispose()
    }
  }, 60_000)
})
