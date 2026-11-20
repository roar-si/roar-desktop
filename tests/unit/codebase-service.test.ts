import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings, type CodebaseStatus } from '../../src/shared/schemas'
import { AgentRuntime } from '../../src/main/agent'
import { EmbeddingError, ProviderEmbedder } from '../../src/main/codebase/embeddings'
import { CodebaseService, indexKey } from '../../src/main/codebase/service'
import type { Logger } from '../../src/main/logger'
import type { ResolvedProvider } from '../../src/main/store/config'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const never = new AbortController().signal

let root: string
let data: string
let settings: AppSettings
let statuses: CodebaseStatus[]
let service: CodebaseService

async function put(rel: string, content: string): Promise<void> {
  const path = join(root, ...rel.split('/'))
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
}

async function waitFor<T>(check: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const ready = (): Promise<CodebaseStatus> => waitFor(() => statuses.findLast((status) => status.root === root && status.state === 'ready'))

function provider(protocol: ResolvedProvider['protocol']): ResolvedProvider {
  return {
    id: 'emb',
    name: 'Embeddings Co',
    protocol,
    baseUrl: 'http://127.0.0.1:9/v1',
    enabled: true,
    headers: {},
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [],
    createdAt: 1,
    apiKey: 'key'
  }
}

function makeService(watch: boolean, providerProtocol: ResolvedProvider['protocol'] = 'openai'): CodebaseService {
  return new CodebaseService({
    dataDir: join(data, 'index'),
    bundleDir: join(data, 'no-bundle'),
    log: silent,
    fetch: globalThis.fetch,
    settings: () => settings,
    provider: (id) => (id === 'emb' ? provider(providerProtocol) : null),
    workspaceRoots: () => [root],
    onStatus: (status) => statuses.push(status),
    watch
  })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'roar-service-root-'))
  data = await mkdtemp(join(tmpdir(), 'roar-service-data-'))
  settings = { ...DEFAULT_SETTINGS, embeddingSource: 'off' }
  statuses = []
  await put('src/billing/invoice.ts', 'export function createInvoice(customer: string) {\n  return customer\n}\n')
  await put('src/util.ts', "import { createInvoice } from './billing/invoice'\nexport const first = createInvoice('a')\n")
  await put('AGENTS.md', 'Run npm test before finishing.\n')
})
afterEach(async () => {
  await service?.dispose()
  await rm(root, { recursive: true, force: true })
  await rm(data, { recursive: true, force: true })
})

describe('CodebaseService', () => {
  it('keeps the index fresh from file events, without a manual sync', async () => {
    service = makeService(true)
    await service.open(root)
    await ready()
    const found = await service.indexFor(join(root, 'src'))
    if (!found.index) throw new Error(found.reason)
    const status = await found.index.status()
    expect(status.watching).toBe(true)

    await put('src/payments/refund.ts', 'export function issueRefund(invoiceId: string) {\n  return invoiceId\n}\n')
    await waitFor(async () => (await found.index.findSymbol('issueRefund', { references: false, limit: 5, offset: 0 })).definitions.length === 1)
    await rm(join(root, 'src', 'payments'), { recursive: true })
    await waitFor(async () => (await found.index.status()).files.indexed === 3)
    expect((await found.index.findSymbol('issueRefund', { references: false, limit: 5, offset: 0 })).definitions).toEqual([])
  }, 30_000)

  it('picks up new instruction files from file events', async () => {
    service = makeService(true)
    await service.open(root)
    const set = (await service.instructionsFor(root))!
    expect((await set.load()).map((file) => file.path)).toEqual(['AGENTS.md'])
    await put('src/api/AGENTS.md', 'Return JSON errors.\n')
    await waitFor(async () => (await set.load()).some((file) => file.path === 'src/api/AGENTS.md'))
  }, 30_000)

  it('applies settings: exclusions re-index, turning indexing off closes the index', async () => {
    service = makeService(false)
    await service.open(root)
    await ready()
    statuses.length = 0
    settings = { ...settings, indexExclusions: 'src/billing/\n' }
    await service.settingsChanged({ indexExclusions: settings.indexExclusions })
    const after = await ready()
    expect(after.files.indexed).toBe(2)
    expect(after.excluded).toMatchObject({ 'Settings exclusions': 1 })

    settings = { ...settings, codebaseIndexing: false }
    await service.settingsChanged({ codebaseIndexing: false })
    expect((await service.status(root)).state).toBe('disabled')
    const unavailable = await service.indexFor(root)
    expect(unavailable.index).toBeNull()
    expect('reason' in unavailable && unavailable.reason).toContain('indexing is off')
  })

  it('explains why semantic search is unavailable', async () => {
    service = makeService(false)
    settings = { ...settings, embeddingSource: 'local' }
    expect((await service.embedder()).reason).toContain('not installed')
    settings = { ...settings, embeddingSource: 'provider', embeddingProvider: null }
    expect((await service.embedder()).reason).toContain('Choose a provider')
    settings = { ...settings, embeddingProvider: { providerId: 'gone', model: 'm' } }
    expect((await service.embedder()).reason).toContain('no longer exists')
    service = makeService(false, 'anthropic')
    settings = { ...settings, embeddingProvider: { providerId: 'emb', model: 'm' } }
    expect((await service.embedder()).reason).toContain('OpenAI-compatible')
    expect((await service.testEmbeddings()).ok).toBe(false)
  })

  it('does not index the home folder or folders outside the workspaces', async () => {
    service = makeService(false)
    expect((await service.open(homedir())).state).toBe('error')
    const outside = await service.indexFor(tmpdir())
    expect('reason' in outside && outside.reason).toContain('not inside a project folder')
    expect(await service.instructionsFor(homedir())).toBeNull()
  })

  it('starts a new index when the database file is damaged', async () => {
    await mkdir(join(data, 'index', indexKey(root)), { recursive: true })
    await writeFile(join(data, 'index', indexKey(root), 'index.db'), 'this is not a database'.repeat(200))
    service = makeService(false)
    await service.open(root)
    expect((await ready()).files.indexed).toBe(3)
  })

  it('starts indexing the workspace an agent works in', async () => {
    service = makeService(false)
    service.prepare(join(root, 'src'))
    expect((await ready()).files.indexed).toBe(3)
    // Outside any workspace, nothing is opened.
    service.prepare(tmpdir())
    expect(statuses.some((status) => status.root === tmpdir())).toBe(false)
  })

  it('never registers, watches or indexes a folder outside every workspace', async () => {
    service = makeService(true)
    const outside = await mkdtemp(join(tmpdir(), 'roar-outside-'))
    try {
      await writeFile(join(outside, 'AGENTS.md'), 'Not a project.\n')
      expect(await service.instructionsFor(outside)).toBeNull()
      service.prepare(outside)
      expect(service.rootFor(outside)).toBeNull()
      const found = await service.indexFor(outside)
      expect('reason' in found && found.reason).toContain('not inside a project folder')
      expect(statuses.some((status) => status.root === outside)).toBe(false)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('answers for a workspace with nothing to index instead of calling it still being built', async () => {
    await rm(join(root, 'src'), { recursive: true })
    await rm(join(root, 'AGENTS.md'))
    await writeFile(join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]))
    service = makeService(false)
    await service.open(root)
    expect((await ready()).files.indexed).toBe(0)
    const found = await service.indexFor(root)
    expect(found.index).not.toBeNull()
  })

  it('tries the embedder again on Sync, so a model installed later is used', async () => {
    service = makeService(false)
    settings = { ...settings, codebaseIndexing: false, embeddingSource: 'local' }
    expect((await service.embedder()).reason).toContain('not installed')
    await mkdir(join(data, 'no-bundle'), { recursive: true })
    await writeFile(join(data, 'no-bundle', 'manifest.json'), JSON.stringify({ model: { id: 'test-model', commit: '0123456789abcdef', dimensions: 384, onnx: 'model.onnx', pooling: 'cls' } }))
    await service.sync(root)
    expect((await service.embedder()).embedder?.id).toBe('local:test-model@0123456789ab')
  })

  it('follows edits to the embedding provider itself, not only to the Codebase settings', async () => {
    let current = provider('openai')
    service = new CodebaseService({
      dataDir: join(data, 'index'),
      bundleDir: join(data, 'no-bundle'),
      log: silent,
      fetch: globalThis.fetch,
      settings: () => settings,
      provider: () => current,
      workspaceRoots: () => [root],
      onStatus: () => {},
      watch: false
    })
    settings = { ...settings, embeddingSource: 'provider', embeddingProvider: { providerId: 'emb', model: 'nomic-embed-text' } }
    const first = (await service.embedder()).embedder!
    expect((await service.embedder()).embedder).toBe(first)
    current = { ...current, baseUrl: 'http://127.0.0.1:10/v1' }
    const moved = (await service.embedder()).embedder!
    // Another server is another model: its vectors are kept apart from the first one's.
    expect(moved.id).not.toBe(first.id)
    current = { ...current, apiKey: 'new-key' }
    const rekeyed = (await service.embedder()).embedder!
    expect(rekeyed).not.toBe(moved)
    expect(rekeyed.id).toBe(moved.id)
  })

  it('closes every index database when disposed', async () => {
    service = makeService(false)
    await service.open(root)
    await ready()
    const dir = join(data, 'index', indexKey(root))
    await service.dispose()
    expect(existsSync(join(dir, 'index.db'))).toBe(true)
    expect((await readdir(dir)).filter((name) => name.endsWith('-wal') || name.endsWith('-shm'))).toEqual([])
  })

  it('lists stored indexes and deletes one', async () => {
    service = makeService(false)
    await service.open(root)
    await ready()
    expect(await service.stored()).toEqual([{ root, exists: true, open: true }])
    statuses.length = 0
    await service.remove(root)
    expect(await service.stored()).toEqual([])
    expect(statuses.at(-1)).toMatchObject({ root, state: 'idle', files: { indexed: 0 } })
    // Syncing a deleted index builds it again.
    await service.sync(root)
    expect((await ready()).files.indexed).toBe(3)
  })
})

describe('the agent tools over the index', () => {
  let runtime: AgentRuntime

  beforeEach(async () => {
    service = makeService(false)
    runtime = new AgentRuntime(silent, globalThis.fetch, undefined, {}, undefined, undefined, service)
    await service.open(root)
    await ready()
  })
  afterEach(() => runtime.dispose())

  const call = (name: string, input: Record<string, unknown>, cwd = root) => runtime.execute({ id: 'c', name, input }, { cwd, signal: never })

  it('search_repo answers from the index with file, lines, symbol and signals', async () => {
    const result = await call('search_repo', { query: 'createInvoice' })
    expect(result.isError).toBe(false)
    expect(result.output).toContain('Lexical search (exact words, symbol names and file paths; no semantic signal)')
    expect(result.output).toContain('Semantic search is off')
    expect(result.output).toMatch(/1\. src\/billing\/invoice\.ts:1-3 {2}createInvoice \(function\) {2}\[.*symbol name #1/)
    expect(result.output).toContain('     1  export function createInvoice(customer: string) {')
  })

  it('search_repo scans directly outside any workspace, and says so', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'roar-elsewhere-'))
    try {
      await writeFile(join(elsewhere, 'notes.ts'), 'export const invoiceNotes = 1\n')
      const result = await call('search_repo', { query: 'invoice notes', path: elsewhere })
      expect(result.output).toMatch(/^No index was used \(.*not inside a project folder.*\); this is a direct lexical scan of the files\./)
      expect(result.output).toContain('notes.ts')
    } finally {
      await rm(elsewhere, { recursive: true, force: true })
    }
  })

  it('find_symbol lists definitions and references, and explains when there is no index', async () => {
    const result = await call('find_symbol', { name: 'createInvoice', references: true })
    expect(result.output).toContain('src/billing/invoice.ts:1-3  function createInvoice')
    expect(result.output).toContain('src/util.ts:1  import { createInvoice }')
    expect(result.output).toContain('src/util.ts:2  export const first')
    const missing = await call('find_symbol', { name: 'x' }, tmpdir())
    expect(missing.isError).toBe(true)
    expect(missing.output).toContain('Use grep instead')
  })

  it('search_repo keeps a folder named like ..tools as the search scope', async () => {
    await put('..tools/helper.ts', 'export function toolHelper() {\n  return 1\n}\n')
    statuses.length = 0
    await service.sync(root)
    await ready()
    const result = await call('search_repo', { query: 'createInvoice toolHelper', path: '..tools' })
    expect(result.output).toContain('..tools/helper.ts')
    expect(result.output).not.toContain('src/billing/invoice.ts')
  })

  it('load_instructions accepts known files and names the rest', async () => {
    const result = await call('load_instructions', { paths: ['./AGENTS.md', 'nope.md'] })
    expect(result.output).toContain('AGENTS.md: loaded.')
    expect(result.output).toContain('nope.md: there is no instruction file with this path. Known files: AGENTS.md.')
  })
})

describe('ProviderEmbedder', () => {
  const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  it('returns unit vectors in input order', async () => {
    const fetchStub = (async () => json({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 4] }] })) as typeof fetch
    const vectors = await new ProviderEmbedder(provider('openai'), 'm', fetchStub).embed(['a', 'b'], 'document', never)
    expect(Array.from(vectors[0]!)).toEqual([0.6000000238418579, 0.800000011920929])
    expect(Array.from(vectors[1]!)).toEqual([0, 1])
  })

  it('classifies failures: a rejected key is final, a server error and a timeout may clear', async () => {
    const unauthorized = (async () => json({ error: { message: 'bad key' } }, 401)) as typeof fetch
    const final = await new ProviderEmbedder(provider('openai'), 'm', unauthorized).embed(['a'], 'document', never).catch((error: unknown) => error)
    expect(final).toBeInstanceOf(EmbeddingError)
    expect(final).toMatchObject({ retryable: false })
    expect((final as Error).message).toContain('Authentication failed')

    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        // Like fetch: an aborted signal rejects at once, a later abort when it happens.
        if (init?.signal?.aborted) reject(new DOMException('Aborted', 'AbortError'))
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })) as typeof fetch
    const timedOut = await new ProviderEmbedder(provider('openai'), 'm', hanging, 200).embed(['a'], 'document', never).catch((error: unknown) => error)
    expect(timedOut).toMatchObject({ retryable: true })
    expect((timedOut as Error).message).toContain('did not answer')

    const stopped = new AbortController()
    stopped.abort()
    const aborted = await new ProviderEmbedder(provider('openai'), 'm', hanging, 5000).embed(['a'], 'document', stopped.signal).catch((error: unknown) => error)
    expect(aborted).not.toBeInstanceOf(EmbeddingError)
  })

  it('rejects responses that do not fit the request', async () => {
    const short = (async () => json({ data: [] })) as typeof fetch
    await expect(new ProviderEmbedder(provider('openai'), 'm', short).embed(['a'], 'document', never)).rejects.toMatchObject({ retryable: false })
    const base64 = (async () => json({ data: [{ index: 0, embedding: 'AAAA' }] })) as typeof fetch
    await expect(new ProviderEmbedder(provider('openai'), 'm', base64).embed(['a'], 'document', never)).rejects.toThrow('not a list of numbers')
  })
})
