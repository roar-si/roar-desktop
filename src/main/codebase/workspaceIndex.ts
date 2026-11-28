import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import picomatch from 'picomatch'
import type { CodebaseIndexState, CodebaseSearchHit, CodebaseSearchResponse, CodebaseStatus } from '@shared/schemas'
import type { Logger } from '../logger'
import { privateDir } from '../agent/output'
import { leavesBase } from '../agent/verify/paths'
import { chunkFile, parserFailure, type Chunk } from './chunker'
import { EmbeddingError, type Embedder } from './embeddings'
import { EXCLUSION_LABELS, ExclusionRules, MAX_INDEXED_FILE_BYTES, contentExclusion, indexableText, isIgnoreFile, type ExclusionReason } from './exclusions'
import { languageOf } from './languages'
import { sha256 } from './merkle'
import { diversify, fuseRankings, pathMatches, queryStyle, termCoverage, type Signal } from './ranking'
import { scanWorkspace } from './scanner'
import { IndexStore, type ChunkInput, type StoredChunk, type StoredSymbol } from './store'
import { ftsQuery, indexTerms, queryTerms } from './text'
import { VectorIndex, quantize } from './vectors'
import type { WatchEvent } from './watcher'

/** Files a workspace index holds at most; beyond this the status says the index is limited. */
const MAX_INDEXED_FILES = 100_000
/** Chunks embedded per model run. */
const EMBED_BATCH = 32
/** How long file changes settle before they are indexed. */
const CHANGE_DEBOUNCE_MS = 400
/** After a retryable embedding failure, semantic indexing waits this long, doubling with each failure in a row. */
const SEMANTIC_RETRY_MS = 60_000
const SEMANTIC_RETRY_MAX_MS = 30 * 60_000
/** Files of search results that are re-read before answering, at most, when they changed. */
const MAX_REFRESH_ON_QUERY = 25
/** Status updates during long work, at most this often. */
const STATUS_INTERVAL_MS = 250

export interface IndexSettings {
  /** Extra exclusions in .gitignore syntax. */
  exclusions: string
}

export interface EmbedderChoice {
  embedder: Embedder | null
  /** Why there is no embedder (semantic search is off, the model is missing, …). */
  reason: string | null
}

export interface WorkspaceIndexOptions {
  root: string
  /** Folder for this index's database. */
  dir: string
  log: Logger
  settings: () => IndexSettings
  embedder: () => Promise<EmbedderChoice>
  onStatus: (status: CodebaseStatus) => void
  maxFiles?: number
}

export interface SearchOptions {
  limit?: number
  /** Only results under this folder (relative to the workspace). */
  under?: string
  /** Only results whose path matches this glob. */
  glob?: string
  signal?: AbortSignal
}

export interface SymbolResult {
  definitions: StoredSymbol[]
  /** Definitions whose names start with the query, when none matched exactly. */
  similar: StoredSymbol[]
  references: Array<{ path: string; line: number; text: string }>
  /** More references exist than were returned. */
  moreReferences: boolean
  refreshed: number
}

/** The text that is embedded for a chunk: its file and container name give the model context. */
function embeddingInput(path: string, chunk: Pick<Chunk, 'container' | 'text'>): string {
  return `${path}\n${chunk.container ? `${chunk.container}\n` : ''}${chunk.text}`
}

const aborted = (signal: AbortSignal): never => {
  throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === 'AbortError'

/** Whether a filesystem error says the path is gone, rather than unreadable right now. */
const pathMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * The index of one workspace: keeps itself in step with the files on disk
 * (incrementally, from the manifest and file events), embeds chunks in the
 * background, and answers hybrid and symbol searches with file and line
 * provenance. Work runs one job at a time and can be stopped at any point;
 * whatever was committed stays usable.
 */
export class WorkspaceIndex {
  readonly root: string
  private store: IndexStore | null = null
  private rules: ExclusionRules
  private readonly vectors = new VectorIndex()
  private vectorModel: string | null = null
  /** Whether file events reach this index, and why not when they do not. */
  private watching = false
  private watchNote: string | null = null

  private state: CodebaseIndexState = 'idle'
  private phase: string | null = null
  private progress: { done: number; total: number } | null = null
  private error: string | null = null
  private excluded: Partial<Record<ExclusionReason, number>> = {}
  private limited = false
  private lastSyncAt: number | null = null
  private snapshot: string | null = null
  private semanticReason: string | null = null
  private semanticModel: string | null = null
  private semanticRetryAt = 0
  /** Retryable failures in a row; a quota that does not clear backs off up to SEMANTIC_RETRY_MAX_MS. */
  private semanticFailures = 0
  private retryTimer: NodeJS.Timeout | null = null
  private paused = false

  /** Relative paths changed on disk and not indexed yet. */
  private readonly changed = new Set<string>()
  private changeTimer: NodeJS.Timeout | null = null
  private fullSyncWanted = false
  private jobs: Promise<void> = Promise.resolve()
  private controller = new AbortController()
  private statusTimer: NodeJS.Timeout | null = null
  private lastStatusAt = 0
  /** Numbers each status request, so a slower, older one is never delivered after a newer one. */
  private statusSequence = 0
  private closed = false
  /** Indexed paths, for path matching; dropped whenever the set of files changes. */
  private pathCache: string[] | null = null
  /** Searches in progress: closing or rebuilding waits for them, so none runs on a closed database. */
  private readonly queries = new Set<Promise<unknown>>()
  /** Set while the database is being replaced; searches wait for the new one. */
  private swapping: Promise<void> | null = null

  constructor(private readonly options: WorkspaceIndexOptions) {
    this.root = options.root
    this.rules = new ExclusionRules(options.root, options.settings().exclusions)
  }

  private get databasePath(): string {
    return join(this.options.dir, 'index.db')
  }

  /**
   * Opens the database, starting a fresh one when the file is unreadable (the
   * index is derived from the files, so nothing is lost). Call `sync` to bring
   * it up to date; file events arrive through `handleEvents`.
   */
  async open(): Promise<void> {
    await privateDir(this.options.dir)
    await writeFile(join(this.options.dir, 'root.json'), JSON.stringify({ root: this.root }), { mode: 0o600 })
    try {
      this.store = new IndexStore(this.databasePath)
    } catch (error) {
      this.options.log.warn(`codebase: the index of ${this.root} could not be read; starting a new one`, error instanceof Error ? error.message : String(error))
      await removeDatabase(this.databasePath)
      this.store = new IndexStore(this.databasePath)
    }
    this.snapshot = this.store.meta('snapshot')
    const last = this.store.meta('lastSyncAt')
    this.lastSyncAt = last ? Number(last) : null
    await this.rules.load()
    this.emit(true)
  }

  /** Records whether file events are being delivered (the service owns the watcher). */
  setWatching(watching: boolean, note: string | null): void {
    this.watching = watching
    this.watchNote = note
    this.emit(true)
  }

  private get db(): IndexStore {
    if (!this.store) throw new Error('The index is not open.')
    return this.store
  }

  /* ───────────── Jobs ───────────── */

  /** Runs jobs one at a time; a stopped job ends quietly and leaves what it committed. */
  private enqueue(name: string, job: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const run = this.jobs.then(async () => {
      if (this.closed) return
      const signal = this.controller.signal
      if (signal.aborted) return
      let failed = false
      try {
        await job(signal)
        this.error = null
      } catch (error) {
        if (!isAbort(error) && !signal.aborted) {
          failed = true
          this.error = error instanceof Error ? error.message : String(error)
          this.state = 'error'
          this.options.log.warn(`codebase: ${name} failed for ${this.root}`, error)
        }
      } finally {
        // Only a failure leaves the error state; a job that finished (even one with nothing
        // to do) or was stopped settles it, whatever an earlier job left behind.
        if (!failed) this.settle()
        this.emit(true)
      }
    })
    this.jobs = run.catch(() => undefined)
    return run
  }

  /** The state after a job, from what is left to do. */
  private settle(): void {
    this.phase = null
    this.progress = null
    this.state = this.paused ? 'paused' : 'ready'
  }

  /** Brings the index up to date with the folder: scan, compare with the manifest, index what changed, embed. */
  sync(): Promise<void> {
    this.paused = false
    if (this.controller.signal.aborted) this.controller = new AbortController()
    this.fullSyncWanted = false
    return this.enqueue('sync', (signal) => this.fullSync(signal))
  }

  /** Stops the current work. The index stays usable; changes are picked up by the next sync. */
  stop(): void {
    this.paused = true
    this.controller.abort(new DOMException('Stopped', 'AbortError'))
    this.controller = new AbortController()
    // New jobs wait for an explicit sync while paused.
    this.controller.abort(new DOMException('Paused', 'AbortError'))
    if (this.changeTimer) clearTimeout(this.changeTimer)
    this.changeTimer = null
    this.state = 'paused'
    this.phase = null
    this.progress = null
    this.emit(true)
  }

  /** Replaces the database with an empty one and indexes the folder from scratch (also repairs a damaged index). */
  async rebuild(): Promise<void> {
    this.stop()
    await this.jobs
    this.paused = false
    this.controller = new AbortController()
    // New searches wait for the new database; the ones running finish on the old one first.
    let release = (): void => {}
    this.swapping = new Promise<void>((resolve) => (release = resolve))
    try {
      await this.settleQueries()
      this.store?.close()
      this.store = null
      await removeDatabase(this.databasePath)
      this.store = new IndexStore(this.databasePath)
    } finally {
      this.swapping = null
      release()
    }
    this.vectors.clear()
    this.vectorModel = null
    this.snapshot = null
    this.lastSyncAt = null
    this.pathCache = null
    this.error = null
    await this.sync()
  }

  private async fullSync(signal: AbortSignal): Promise<void> {
    const started = Date.now()
    this.state = 'scanning'
    this.phase = 'Scanning files'
    this.progress = null
    this.emit(true)
    this.rules = new ExclusionRules(this.root, this.options.settings().exclusions)
    await this.rules.load()
    const scan = await scanWorkspace(this.root, this.rules, {
      signal,
      maxFiles: this.options.maxFiles ?? MAX_INDEXED_FILES,
      onProgress: (found) => {
        this.phase = `Scanning files (${found.toLocaleString('en-US')} found)`
        this.emit()
      }
    })
    this.excluded = scan.excluded
    this.limited = scan.limited
    if (scan.unverified.includes('')) {
      // The workspace folder itself could not be read (an unmounted or locked
      // volume, say): keep the whole index and report the failure instead of
      // treating every indexed file as deleted.
      throw new Error(`the workspace folder could not be read (${this.root})`)
    }
    const store = this.db
    const manifest = store.files()
    const onDisk = new Set(scan.files.map((file) => file.rel))
    // What the scan could not look at keeps its indexed copy; only files a
    // healthy enumeration no longer sees are deleted.
    const preserved = (path: string): boolean => scan.unverified.some((unreadable) => path === unreadable || path.startsWith(`${unreadable}/`))
    const deleted = [...manifest.keys()].filter((path) => !onDisk.has(path) && !preserved(path))
    this.forgetFiles(deleted)
    // A file changed in the same instant it was indexed can keep its size and
    // time stamp; such files are re-hashed rather than trusted ("racy" files).
    const racySince = (this.lastSyncAt ?? 0) - 2000
    const candidates = scan.files.filter((file) => {
      const known = manifest.get(file.rel)
      return !known || known.state !== 'indexed' || known.size !== file.size || known.mtime !== file.mtimeMs || file.mtimeMs >= racySince
    })
    this.state = 'indexing'
    this.progress = { done: 0, total: candidates.length }
    let reindexed = 0
    for (const file of candidates) {
      if (signal.aborted) aborted(signal)
      this.phase = `Indexing ${file.rel}`
      if (await this.indexFile(file.rel)) reindexed++
      this.changed.delete(file.rel)
      this.progress = { done: this.progress.done + 1, total: candidates.length }
      this.emit()
      // Let other work (IPC, streaming replies) run between files.
      if (this.progress.done % 8 === 0) await new Promise((resolve) => setImmediate(resolve))
    }
    this.snapshot = store.snapshot()
    this.lastSyncAt = Date.now()
    store.setMeta('snapshot', this.snapshot)
    store.setMeta('lastSyncAt', String(this.lastSyncAt))
    this.options.log.info(
      `codebase: synced ${this.root} in ${Date.now() - started} ms (${scan.files.length} files, ${reindexed} re-indexed, ${deleted.length} removed${scan.limited ? ', file limit reached' : ''})`
    )
    await this.embedMissing(signal)
  }

  private indexedPaths(): string[] {
    this.pathCache ??= this.db.paths()
    return this.pathCache
  }

  /** Removes files from the index and their chunks from the vector index. */
  private forgetFiles(paths: string[]): void {
    if (paths.length === 0) return
    this.pathCache = null
    const store = this.db
    for (const path of paths) for (const id of store.chunkIds(path)) this.vectors.remove(id)
    store.removeFiles(paths)
  }

  /** Why a folder is left out: itself or any folder above it. Loads the ignore files on the way. */
  private async folderExclusion(dir: string): Promise<ExclusionReason | null> {
    if (dir === '') return null
    const parts = dir.split('/')
    for (let depth = 1; depth <= parts.length; depth++) {
      await this.rules.enterDirectory(parts.slice(0, depth - 1).join('/'))
      const reason = this.rules.directory(parts.slice(0, depth).join('/'))
      if (reason) return reason
    }
    return null
  }

  /** Why a file is left out by its path: a folder on the way (as a scan would never enter it), or its own name. */
  private async fileExclusion(rel: string, size: number): Promise<ExclusionReason | null> {
    const slash = rel.lastIndexOf('/')
    const dir = slash === -1 ? '' : rel.slice(0, slash)
    const reason = await this.folderExclusion(dir)
    if (reason) return reason
    await this.rules.enterDirectory(dir)
    return this.rules.file(rel, size)
  }

  /**
   * Indexes one file from disk. Returns whether its content was (re)indexed;
   * an unchanged hash only refreshes the manifest. Files that turn out to be
   * excluded by content are removed from the index.
   */
  private async indexFile(rel: string): Promise<boolean> {
    const store = this.db
    const absolute = join(this.root, ...rel.split('/'))
    let info
    try {
      info = await lstat(absolute)
    } catch (error) {
      // A path that is really gone is removed; one that cannot be read right
      // now keeps its indexed copy until the next pass can look at it.
      if (pathMissing(error)) this.forgetFiles([rel])
      else this.options.log.warn(`codebase: could not read ${rel} in ${this.root}; keeping the indexed copy`, error instanceof Error ? error.message : String(error))
      return false
    }
    if (!info.isFile()) {
      this.forgetFiles([rel])
      return false
    }
    // Every way into the index (a scan, a file event, a search re-checking its results) passes here.
    const byPath = await this.fileExclusion(rel, info.size)
    if (byPath) {
      this.forgetFiles([rel])
      return false
    }
    let data: Buffer
    try {
      data = await readFile(absolute)
    } catch (error) {
      store.failFile({ path: rel, hash: '', size: info.size, mtime: info.mtimeMs }, error instanceof Error ? error.message : String(error))
      return false
    }
    if (data.length > MAX_INDEXED_FILE_BYTES || contentExclusion(data)) {
      this.forgetFiles([rel])
      return false
    }
    const hash = sha256(data)
    const known = store.file(rel)
    if (known && known.state === 'indexed' && known.hash === hash) {
      store.touch(rel, info.size, info.mtimeMs)
      return false
    }
    try {
      const text = indexableText(data.toString('utf8').replace(/^﻿/, ''))
      const chunked = await chunkFile(rel, text)
      const inputs: ChunkInput[] = chunked.chunks.map((chunk) => ({
        ...chunk,
        terms: indexTerms(`${chunk.symbol ?? ''} ${chunk.container ?? ''} ${chunk.text}`),
        embedKey: sha256(embeddingInput(rel, chunk)).slice(0, 32)
      }))
      const previous = store.chunkIds(rel)
      const ids = store.writeFile({ path: rel, hash, size: info.size, mtime: info.mtimeMs, language: languageOf(rel) }, inputs, chunked.symbols)
      if (!known || known.state !== 'indexed') this.pathCache = null
      for (const id of previous) this.vectors.remove(id)
      // Chunks whose content was embedded before (unchanged parts of the file) reuse their vectors.
      if (this.vectorModel) for (const entry of store.vectors(this.vectorModel, ids)) this.vectors.add(entry.chunkId, entry.vector, entry.scale)
      return true
    } catch (error) {
      store.failFile({ path: rel, hash, size: info.size, mtime: info.mtimeMs }, error instanceof Error ? error.message : String(error))
      this.options.log.warn(`codebase: could not index ${rel} in ${this.root}`, error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /* ───────────── Embeddings ───────────── */

  /** Makes the in-memory vectors those of the current model, loading them from disk when it changed. */
  private async currentEmbedder(): Promise<Embedder | null> {
    const choice = await this.options.embedder()
    if (!choice.embedder) {
      this.semanticModel = null
      this.semanticReason = choice.reason ?? 'Semantic search is off.'
      if (this.vectorModel !== null) {
        this.vectors.clear()
        this.vectorModel = null
      }
      return null
    }
    const embedder = choice.embedder
    if (this.semanticModel !== embedder.label) {
      this.semanticModel = embedder.label
      this.semanticReason = null
      this.semanticRetryAt = 0
    }
    if (this.vectorModel !== embedder.id) {
      this.vectors.clear()
      for (const entry of this.db.vectors(embedder.id)) this.vectors.add(entry.chunkId, entry.vector, entry.scale)
      this.vectorModel = embedder.id
    }
    return embedder
  }

  /** Embeds every chunk whose content has no vector from the current model yet. */
  private async embedMissing(signal: AbortSignal): Promise<void> {
    const embedder = await this.currentEmbedder()
    if (!embedder) return
    if (this.semanticRetryAt > Date.now()) return
    const store = this.db
    const total = store.counts(embedder.id)
    let done = total.embedded
    this.state = 'embedding'
    this.phase = `Embedding with ${embedder.label}`
    this.progress = { done, total: total.chunks }
    this.emit(true)
    for (;;) {
      if (signal.aborted) aborted(signal)
      const jobs = store.missingEmbeddings(embedder.id, 256)
      if (jobs.length === 0) break
      const chunks = store.chunks(jobs.map((job) => job.chunkId))
      for (let start = 0; start < jobs.length; start += EMBED_BATCH) {
        if (signal.aborted) aborted(signal)
        const batch = jobs.slice(start, start + EMBED_BATCH).filter((job) => chunks.has(job.chunkId))
        const texts = batch.map((job) => {
          const chunk = chunks.get(job.chunkId)!
          return embeddingInput(chunk.path, chunk)
        })
        let vectors: Float32Array[]
        try {
          vectors = await embedder.embed(texts, 'document', signal)
          const held = this.vectors.dimensions
          if (held !== 0 && vectors[0] && vectors[0].length !== held) {
            throw new EmbeddingError(`${embedder.label} now returns ${vectors[0].length}-dimension embeddings, but this index holds ${held}-dimension ones. Rebuild the index to embed it again.`, false)
          }
        } catch (error) {
          if (isAbort(error) || signal.aborted) throw error
          // Unknown errors are treated as transient: they are retried, with a growing pause.
          const retryable = error instanceof EmbeddingError ? error.retryable : true
          const message = error instanceof Error ? error.message : String(error)
          if (retryable) {
            const delay = Math.min(SEMANTIC_RETRY_MAX_MS, SEMANTIC_RETRY_MS * 2 ** this.semanticFailures)
            this.semanticFailures++
            this.semanticRetryAt = Date.now() + delay
            this.semanticReason = `${message} Semantic indexing tries again in ${Math.round(delay / 60_000)} min; search uses keywords, symbols and paths meanwhile.`
            this.scheduleRetry(delay)
          } else {
            this.semanticRetryAt = Number.POSITIVE_INFINITY
            this.semanticReason = `${message} Search uses keywords, symbols and paths.`
          }
          this.options.log.warn(`codebase: embedding failed for ${this.root} (${retryable ? `retry ${this.semanticFailures}` : 'stopped until settings change or a sync'})`, message)
          return
        }
        const entries = batch.map((job, index) => ({ embedKey: job.embedKey, ...quantize(vectors[index]!) }))
        store.putVectors(embedder.id, entries)
        const keyed = new Map(entries.map((entry) => [entry.embedKey, entry]))
        const users = store.chunkIdsForKeys(entries.map((entry) => entry.embedKey))
        for (const { id, key } of users) {
          const entry = keyed.get(key)
          if (entry) this.vectors.add(id, entry.vector, entry.scale)
        }
        done += users.length
        this.semanticFailures = 0
        this.progress = { done: Math.min(done, total.chunks), total: total.chunks }
        this.emit()
      }
    }
    this.semanticReason = null
    store.collectGarbage()
  }

  /** Embeds again after a retryable failure, once the pause is over, unless something else ran it first. */
  private scheduleRetry(delay: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.closed || this.paused) return
      void this.enqueue('embed', (signal) => this.embedMissing(signal))
    }, delay)
    this.retryTimer.unref?.()
  }

  /** Clears a semantic failure (after settings change or a manual retry) so embedding is tried again. */
  resetSemantic(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.semanticRetryAt = 0
    this.semanticFailures = 0
    this.semanticReason = null
    this.semanticModel = null
  }

  /* ───────────── File changes ───────────── */

  /** File events from the workspace watcher: changed files are indexed after a short pause. */
  handleEvents(events: WatchEvent[]): void {
    if (this.closed) return
    for (const event of events) {
      const raw = relative(this.root, event.path)
      if (raw === '' || leavesBase(raw)) continue
      const rel = raw.split(sep).join('/')
      if (isIgnoreFile(rel)) this.fullSyncWanted = true
      this.changed.add(rel)
    }
    if (this.paused) {
      this.emit()
      return
    }
    if (this.changeTimer) clearTimeout(this.changeTimer)
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null
      void this.applyChanges()
    }, CHANGE_DEBOUNCE_MS)
    this.emit()
  }

  /** Indexes the files that changed since the last pass (or rescans when ignore rules changed). */
  private applyChanges(): Promise<void> {
    if (this.fullSyncWanted) return this.sync()
    return this.enqueue('update', async (signal) => {
      const paths = [...this.changed]
      if (paths.length === 0) return
      this.state = 'indexing'
      this.progress = { done: 0, total: paths.length }
      for (const rel of paths) {
        if (signal.aborted) aborted(signal)
        this.phase = `Indexing ${rel}`
        await this.applyChange(rel)
        this.changed.delete(rel)
        this.progress = { done: this.progress.done + 1, total: paths.length }
        this.emit()
      }
      this.snapshot = this.db.snapshot()
      this.db.setMeta('snapshot', this.snapshot)
      await this.embedMissing(signal)
    })
  }

  /** One changed path: a file is re-indexed, a removed path is forgotten (with everything under it), a new folder is scanned. */
  private async applyChange(rel: string): Promise<void> {
    let info
    try {
      info = await lstat(join(this.root, ...rel.split('/')))
    } catch (error) {
      // A path that is really gone is removed; one that cannot be read right now keeps its indexed copy.
      if (pathMissing(error)) this.forgetFiles([rel, ...this.db.pathsUnder(rel)])
      else this.options.log.warn(`codebase: could not read ${rel} in ${this.root}; keeping the indexed copy`, error instanceof Error ? error.message : String(error))
      return
    }
    if (info.isDirectory()) {
      // A folder the scan would not enter (itself or one above it) adds nothing.
      if (await this.folderExclusion(rel)) return
      // A folder appeared (or was renamed into place): the manifest comparison finds its files.
      this.fullSyncWanted = true
      queueMicrotask(() => void this.sync())
      return
    }
    if (info.isFile()) await this.indexFile(rel)
  }

  /**
   * Indexes now any of `paths` whose size or time stamp on disk no longer
   * matches the manifest, so an answer never rests on stale content. Returns
   * how many were re-read.
   */
  private async refresh(paths: string[]): Promise<number> {
    let refreshed = 0
    for (const rel of paths.slice(0, MAX_REFRESH_ON_QUERY)) {
      const known = this.db.file(rel)
      let info
      try {
        info = await lstat(join(this.root, ...rel.split('/')))
      } catch (error) {
        // A path that cannot be read right now keeps its indexed copy; only a really missing one counts as deleted.
        if (known && pathMissing(error)) {
          this.forgetFiles([rel])
          refreshed++
        }
        continue
      }
      if (!info.isFile()) {
        if (known) {
          this.forgetFiles([rel])
          refreshed++
        }
        continue
      }
      if (known && known.size === info.size && known.mtime === info.mtimeMs) continue
      await this.indexFile(rel)
      this.changed.delete(rel)
      refreshed++
    }
    return refreshed
  }

  /* ───────────── Search ───────────── */

  private filterFor(options: SearchOptions): (path: string) => boolean {
    const under = options.under?.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '') ?? ''
    const glob = options.glob ? picomatch(options.glob, { dot: true, nocase: process.platform !== 'linux', basename: !options.glob.includes('/') }) : null
    return (path) => (under === '' || path === under || path.startsWith(`${under}/`)) && (!glob || glob(path))
  }

  /**
   * Runs a search so that closing or rebuilding the index waits for it: it
   * never reads or writes a database that is being closed or replaced.
   */
  private async track<T>(work: () => Promise<T>): Promise<T> {
    if (this.swapping) await this.swapping
    if (this.closed || !this.store) throw new Error('The index was closed while searching; search again.')
    const running = work()
    this.queries.add(running)
    try {
      return await running
    } finally {
      this.queries.delete(running)
    }
  }

  private async settleQueries(): Promise<void> {
    while (this.queries.size > 0) await Promise.allSettled([...this.queries])
  }

  /** Hybrid search: semantic similarity, BM25 keywords, symbol names and paths, fused; results re-checked against disk. */
  search(query: string, options: SearchOptions = {}): Promise<CodebaseSearchResponse> {
    return this.track(() => this.runSearch(query, options))
  }

  private async runSearch(query: string, options: SearchOptions): Promise<CodebaseSearchResponse> {
    const started = Date.now()
    const limit = options.limit ?? 10
    let refreshed = 0
    let result = await this.rank(query, options, limit)
    // Results from files that changed since they were indexed are re-read and the query runs again once.
    const stale = [...new Set(result.hits.map((hit) => hit.path))].concat([...this.changed].filter((path) => !result.hits.some((hit) => hit.path === path)).slice(0, 10))
    refreshed = await this.refresh(stale)
    if (refreshed > 0) result = await this.rank(query, options, limit)
    const building =
      this.state === 'scanning' || this.state === 'indexing'
        ? `The index is still being built${this.progress ? ` (${this.progress.done.toLocaleString('en-US')} of ${this.progress.total.toLocaleString('en-US')} files)` : ''}; results may be incomplete.`
        : null
    const note = [building, result.note].filter((part): part is string => part !== null).join(' ') || null
    return { root: this.root, query, mode: result.mode, note, hits: result.hits, refreshed, elapsedMs: Date.now() - started }
  }

  private async rank(query: string, options: SearchOptions, limit: number): Promise<{ mode: 'hybrid' | 'lexical'; note: string | null; hits: CodebaseSearchHit[] }> {
    const store = this.db
    const accept = this.filterFor(options)
    const { terms, groups, identifiers, plain } = queryTerms(query)
    const style = queryStyle(query)
    const rankings: Partial<Record<Signal, number[]>> = {}
    const strength: Partial<Record<Signal, Map<number, number>>> = {}
    const pool = 200

    const match = ftsQuery(terms)
    if (match) {
      const found = store.keyword(match, pool * 2)
      const chunks = store.chunks(found.map((row) => row.id))
      const coverage = new Map<number, number>()
      const keywordIds: number[] = []
      for (const row of found) {
        const chunk = chunks.get(row.id)
        if (!chunk || !accept(chunk.path)) continue
        keywordIds.push(row.id)
        // A match on one word of a longer query counts for less than one on all of them.
        coverage.set(row.id, termCoverage(`${chunk.path} ${chunk.symbol ?? ''} ${chunk.text}`, groups))
      }
      rankings.keyword = keywordIds.slice(0, pool)
      strength.keyword = coverage
    }

    const symbolIds: number[] = []
    // Code-shaped words are looked up by name, then by prefix; plain words only by exact name, and only in short queries.
    const lookups = [...identifiers.map((name) => ({ name, prefix: name.length >= 4 })), ...(style === 'natural' ? [] : plain.map((name) => ({ name, prefix: false })))]
    for (const { name, prefix } of lookups) {
      const exact = store.symbols(name, { limit: 20 })
      const symbols = exact.length > 0 ? exact : prefix ? store.symbols(name, { prefix: true, limit: 10 }) : []
      for (const symbol of symbols) {
        if (!accept(symbol.path)) continue
        const chunk = store.chunkAt(symbol.path, symbol.line)
        if (chunk && !symbolIds.includes(chunk.id)) symbolIds.push(chunk.id)
      }
    }
    if (symbolIds.length > 0) rankings.symbol = symbolIds

    let mode: 'hybrid' | 'lexical' = 'lexical'
    let note: string | null = null
    const similarity = new Map<number, number>()
    const embedder = await this.currentEmbedder()
    if (!embedder) note = this.semanticReason
    else if (this.vectors.size === 0) note = this.semanticReason ?? 'Semantic search is not ready yet: no chunk has been embedded.'
    else {
      try {
        const [vector] = await embedder.embed([query], 'query', options.signal ?? new AbortController().signal)
        const held = this.vectors.dimensions
        if (held !== 0 && vector!.length !== held) {
          throw new EmbeddingError(`${embedder.label} returns ${vector!.length}-dimension embeddings, but this index holds ${held}-dimension ones; rebuild the index to embed it again`, false)
        }
        const filtered = Boolean(options.under || options.glob)
        const found = this.vectors.search(
          vector!,
          pool,
          filtered
            ? (id) => {
                const chunk = store.chunks([id]).get(id)
                return chunk !== undefined && accept(chunk.path)
              }
            : undefined
        )
        rankings.semantic = found.map((item) => item.chunkId)
        for (const item of found) similarity.set(item.chunkId, item.similarity)
        mode = 'hybrid'
        // The in-memory vectors are exactly the chunks embedded by the current model.
        const chunks = store.chunkCount()
        if (this.vectors.size < chunks) note = `Semantic search covers ${this.vectors.size.toLocaleString('en-US')} of ${chunks.toLocaleString('en-US')} chunks so far; the rest are found by keywords, symbols and paths.`
      } catch (error) {
        if (isAbort(error)) throw error
        note = `Semantic search failed (${error instanceof Error ? error.message : String(error)}); results use keywords, symbols and paths.`
      }
    }

    // Paths: files named after the query words. Each contributes its best chunk found so far, else its first.
    const pathFiles = terms.length > 0
      ? this.indexedPaths()
          .filter(accept)
          .map((path) => ({ path, score: pathMatches(path, terms) }))
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
          .slice(0, 30)
      : []
    if (pathFiles.length > 0) {
      const preliminary = fuseRankings(rankings, style, strength)
      const known = store.chunks(preliminary.slice(0, pool).map((item) => item.chunkId))
      const best = new Map<string, number>()
      for (const item of preliminary) {
        const chunk = known.get(item.chunkId)
        if (chunk && !best.has(chunk.path)) best.set(chunk.path, chunk.id)
      }
      const pathIds: number[] = []
      for (const file of pathFiles) {
        const id = best.get(file.path) ?? store.firstChunk(file.path)?.id
        if (id !== undefined) pathIds.push(id)
      }
      rankings.path = pathIds
    }

    const fused = fuseRankings(rankings, style, strength)
    const chunks = store.chunks(fused.slice(0, pool).map((item) => item.chunkId))
    const ranked = fused
      .map((item) => ({ item, chunk: chunks.get(item.chunkId) }))
      .filter((entry): entry is { item: (typeof fused)[number]; chunk: StoredChunk } => entry.chunk !== undefined)
      .map((entry) => ({ ...entry, path: entry.chunk.path }))
    const hits = diversify(ranked, limit).map(({ item, chunk }): CodebaseSearchHit => ({
      path: chunk.path,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      symbol: chunk.symbol,
      kind: chunk.kind,
      ...excerpt(chunk, terms),
      score: Math.round(item.score * 10_000) / 10_000,
      signals: item.ranks,
      ...(similarity.has(chunk.id) ? { similarity: Math.round(similarity.get(chunk.id)! * 1000) / 1000 } : {})
    }))
    return { mode, note, hits }
  }

  /** Definitions of a symbol and, optionally, the lines that mention it (identifier occurrences, not type-aware references). */
  findSymbol(name: string, options: { references: boolean; limit: number; offset: number; under?: string; glob?: string }): Promise<SymbolResult> {
    return this.track(() => this.runFindSymbol(name, options))
  }

  private async runFindSymbol(name: string, options: { references: boolean; limit: number; offset: number; under?: string; glob?: string }): Promise<SymbolResult> {
    const accept = this.filterFor(options)
    const collect = (): Omit<SymbolResult, 'refreshed'> => {
      const store = this.db
      const definitions = store.symbols(name, { limit: 200 }).filter((symbol) => accept(symbol.path))
      const similar = definitions.length === 0 && name.length >= 3 ? store.symbols(name, { prefix: true, limit: 20 }).filter((symbol) => accept(symbol.path)) : []
      const references: SymbolResult['references'] = []
      let more = false
      if (options.references) {
        const definitionLines = new Set(definitions.map((symbol) => `${symbol.path}:${symbol.line}`))
        const word = new RegExp(`(?<![A-Za-z0-9_$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_$])`)
        let skipped = 0
        outer: for (const chunk of store.chunksWithTerm(name.toLowerCase(), 5000)) {
          if (!accept(chunk.path)) continue
          const lines = chunk.text.split('\n')
          for (let index = 0; index < lines.length; index++) {
            const line = chunk.startLine + index
            if (!word.test(lines[index]!) || definitionLines.has(`${chunk.path}:${line}`)) continue
            if (skipped < options.offset) {
              skipped++
              continue
            }
            if (references.length >= options.limit) {
              more = true
              break outer
            }
            references.push({ path: chunk.path, line, text: lines[index]!.trim().slice(0, 240) })
          }
        }
      }
      return { definitions, similar, references, moreReferences: more }
    }
    let result = collect()
    const paths = [...new Set([...result.definitions, ...result.references].map((item) => item.path))]
    const refreshed = await this.refresh(paths)
    if (refreshed > 0) result = collect()
    return { ...result, refreshed }
  }

  /* ───────────── Status ───────────── */

  /** Whether the index can answer: a sync has finished (even one that found nothing to index), or files are indexed already. */
  get searchable(): boolean {
    return this.store !== null && (this.lastSyncAt !== null || this.db.counts(null).indexed > 0)
  }

  async status(): Promise<CodebaseStatus> {
    const store = this.store
    const counts = store ? store.counts(null) : { indexed: 0, failed: 0, chunks: 0, symbols: 0, embedded: 0 }
    const excluded: Record<string, number> = {}
    for (const [reason, count] of Object.entries(this.excluded)) if (count) excluded[EXCLUSION_LABELS[reason as ExclusionReason]] = count
    return {
      root: this.root,
      state: this.state,
      phase: this.phase,
      progress: this.progress,
      files: { indexed: counts.indexed, pending: this.state === 'indexing' && this.progress ? this.progress.total - this.progress.done : 0, failed: counts.failed, skipped: Object.values(this.excluded).reduce((sum, count) => sum + (count ?? 0), 0) },
      excluded,
      chunks: counts.chunks,
      symbols: counts.symbols,
      embedded: this.vectorModel ? this.vectors.size : 0,
      semantic: { available: this.semanticReason === null && this.semanticModel !== null, model: this.semanticModel, reason: this.semanticReason },
      watching: this.watching,
      stale: this.changed.size,
      snapshot: this.snapshot,
      lastSyncAt: this.lastSyncAt,
      limited: this.limited,
      error:
        this.error ??
        (this.watchNote ? `Changes are checked when you search, not as they happen: ${this.watchNote}.` : null) ??
        (parserFailure() ? `Code is split by lines, not by syntax: the parser could not be loaded (${parserFailure()}).` : null),
      bytes: store ? await store.bytes() : 0
    }
  }

  /** Reports status now (`force`) or at most every STATUS_INTERVAL_MS during long work. */
  private emit(force = false): void {
    if (this.closed) return
    const now = Date.now()
    const send = (): void => {
      this.lastStatusAt = Date.now()
      // Building a status is asynchronous, so two can finish out of order: only the
      // newest one requested is delivered, never an older one after it.
      const sequence = ++this.statusSequence
      void this.status().then(
        (status) => {
          if (sequence === this.statusSequence && !this.closed) this.options.onStatus(status)
        },
        () => undefined
      )
    }
    if (force || now - this.lastStatusAt >= STATUS_INTERVAL_MS) {
      if (this.statusTimer) clearTimeout(this.statusTimer)
      this.statusTimer = null
      send()
      return
    }
    this.statusTimer ??= setTimeout(() => {
      this.statusTimer = null
      send()
    }, STATUS_INTERVAL_MS)
  }

  /** Stops work and closes the database. The index stays on disk. */
  async close(): Promise<void> {
    this.closed = true
    this.controller.abort(new DOMException('Closed', 'AbortError'))
    if (this.changeTimer) clearTimeout(this.changeTimer)
    if (this.statusTimer) clearTimeout(this.statusTimer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    await this.jobs
    // Searches that started before closing finish first; new ones are refused.
    await this.settleQueries()
    this.store?.close()
    this.store = null
  }
}

/** Deletes a database file with its write-ahead log. */
async function removeDatabase(path: string): Promise<void> {
  for (const suffix of ['', '-wal', '-shm']) await rm(`${path}${suffix}`, { force: true })
}

/** A few lines of a chunk around its first query match, for result previews, and the line they start at. */
function excerpt(chunk: StoredChunk, terms: string[], maxLines = 6): { snippet: string; snippetLine: number } {
  const lines = chunk.text.split('\n')
  let start = 0
  if (terms.length > 0) {
    const found = lines.findIndex((line) => {
      const lower = line.toLowerCase()
      return terms.some((term) => lower.includes(term))
    })
    if (found > 1) start = Math.min(found - 1, Math.max(0, lines.length - maxLines))
  }
  const snippet = lines
    .slice(start, start + maxLines)
    .map((line) => (line.length > 200 ? `${line.slice(0, 200)}…` : line))
    .join('\n')
  return { snippet, snippetLine: chunk.startLine + start }
}
