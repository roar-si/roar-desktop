import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile, readdir, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { AppSettings, CodebaseStatus } from '@shared/schemas'
import { isInside, isTooBroad, pathKey } from '../agent/verify/paths'
import type { Logger } from '../logger'
import type { ResolvedProvider } from '../store/config'
import { EmbeddingError, LocalEmbedder, ProviderEmbedder } from './embeddings'
import { InstructionSet } from './instructions'
import { watchWorkspace, type WatchEvent, type WorkspaceWatch } from './watcher'
import { WorkspaceIndex, type EmbedderChoice } from './workspaceIndex'

/**
 * Owns the codebase intelligence of every open workspace: its index (when
 * indexing is on), its project instructions, and one file watcher that feeds
 * both. Indexes live in the app data folder, one private folder per
 * workspace, and outlast restarts; nothing leaves the computer unless the user
 * chose a provider for embeddings.
 */

export interface CodebaseServiceOptions {
  /** `<userData>/index`. */
  dataDir: string
  /** The bundled embedding model (`resources/embeddings`). */
  bundleDir: string
  log: Logger
  fetch: typeof fetch
  settings: () => AppSettings
  provider: (id: string) => ResolvedProvider | null
  /** Folders the user opened (project folders and folders opened in the Explorer). */
  workspaceRoots: () => string[]
  onStatus: (status: CodebaseStatus) => void
  /** Start file watchers (default true; tests can drive events directly). */
  watch?: boolean
}

interface Workspace {
  root: string
  index: WorkspaceIndex | null
  instructions: InstructionSet
  watch: WorkspaceWatch | null
  watchNote: string | null
  watching: Promise<void> | null
}

/**
 * The bundled embedding model: `resources/embeddings` in the packaged app or
 * the repository, or `ROAR_EMBEDDINGS_HOME` (tests, portable installs).
 */
export function embeddingBundleRoot(location: { appPath: string; resourcesPath: string; isPackaged: boolean; env: NodeJS.ProcessEnv }): string {
  const override = location.env['ROAR_EMBEDDINGS_HOME']
  if (override) return override
  return location.isPackaged ? join(location.resourcesPath, 'embeddings') : join(location.appPath, 'resources', 'embeddings')
}

/** A stable folder name for a workspace's index. */
export function indexKey(root: string): string {
  return createHash('sha256').update(pathKey(root)).digest('hex').slice(0, 20)
}

/** Why a folder cannot be indexed, or null when it can. */
function ineligible(root: string): string | null {
  if (isTooBroad(root)) return 'The home folder and drive roots are not indexed. Open a project folder instead.'
  try {
    if (!statSync(root).isDirectory()) return 'It is not a folder.'
  } catch {
    return 'The folder does not exist.'
  }
  return null
}

export class CodebaseService {
  private readonly workspaces = new Map<string, Workspace>()
  private embedderKey: string | null = null
  private embedderChoice: Promise<EmbedderChoice> | null = null
  private local: LocalEmbedder | null = null

  constructor(private readonly options: CodebaseServiceOptions) {}

  /* ───────────── Embeddings ───────────── */

  /**
   * What the embedder depends on. For a provider that includes its current
   * endpoint, protocol, enabled state and credentials, so editing the provider
   * (not only the Codebase settings) takes effect at once.
   */
  private choiceKey(settings: AppSettings): string {
    if (settings.embeddingSource !== 'provider') return settings.embeddingSource
    const chosen = settings.embeddingProvider
    const provider = chosen ? this.options.provider(chosen.providerId) : null
    const details = provider ? createHash('sha256').update(JSON.stringify([provider.baseUrl, provider.protocol, provider.enabled, provider.apiKey, provider.headers])).digest('hex') : 'missing'
    return `provider:${chosen?.providerId ?? ''}:${chosen?.model ?? ''}:${details}`
  }

  /** The embedder the settings call for, or the reason there is none. Shared by every workspace. */
  embedder(): Promise<EmbedderChoice> {
    const settings = this.options.settings()
    const key = this.choiceKey(settings)
    if (this.embedderChoice && this.embedderKey === key) return this.embedderChoice
    this.embedderKey = key
    this.embedderChoice = this.chooseEmbedder(settings)
    return this.embedderChoice
  }

  private async chooseEmbedder(settings: AppSettings): Promise<EmbedderChoice> {
    if (settings.embeddingSource === 'off') return { embedder: null, reason: 'Semantic search is off (Settings → Codebase); search uses keywords, symbols and paths.' }
    if (settings.embeddingSource === 'provider') {
      const chosen = settings.embeddingProvider
      if (!chosen) return { embedder: null, reason: 'Choose a provider and model for embeddings in Settings → Codebase.' }
      const provider = this.options.provider(chosen.providerId)
      if (!provider) return { embedder: null, reason: 'The provider chosen for embeddings no longer exists (Settings → Codebase).' }
      if (!provider.enabled) return { embedder: null, reason: `${provider.name} is disabled, so it cannot embed code.` }
      if (provider.protocol !== 'openai') return { embedder: null, reason: `${provider.name} uses the ${provider.protocol} protocol; embeddings need an OpenAI-compatible /embeddings endpoint.` }
      return { embedder: new ProviderEmbedder(provider, chosen.model, this.options.fetch), reason: null }
    }
    try {
      this.local ??= await LocalEmbedder.open(this.options.bundleDir)
      return { embedder: this.local, reason: null }
    } catch (error) {
      return { embedder: null, reason: error instanceof EmbeddingError ? error.message : `The embedding model could not be opened: ${String(error)}` }
    }
  }

  /** Embeds one query, for testing a configuration from Settings. */
  async testEmbeddings(): Promise<{ ok: boolean; message: string; latencyMs: number }> {
    const started = Date.now()
    this.embedderChoice = null
    const choice = await this.embedder()
    if (!choice.embedder) return { ok: false, message: choice.reason ?? 'Semantic search is off.', latencyMs: Date.now() - started }
    try {
      const [vector] = await choice.embedder.embed(['test query: where is the main entry point'], 'query', AbortSignal.timeout(60_000))
      return { ok: true, message: `${choice.embedder.label} works (${vector!.length} dimensions).`, latencyMs: Date.now() - started }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error), latencyMs: Date.now() - started }
    }
  }

  /* ───────────── Workspaces ───────────── */

  private workspace(root: string): Workspace {
    const key = pathKey(root)
    let workspace = this.workspaces.get(key)
    if (!workspace) {
      workspace = { root, index: null, instructions: new InstructionSet(root, this.options.log), watch: null, watchNote: null, watching: null }
      this.workspaces.set(key, workspace)
    }
    return workspace
  }

  private startWatching(workspace: Workspace): Promise<void> {
    if (this.options.watch === false) return Promise.resolve()
    workspace.watching ??= watchWorkspace(
      workspace.root,
      (events) => this.deliver(workspace, events),
      (error) => {
        // The OS dropped events (an overflow, a removed folder). The status says so, every
        // query still re-checks its files, and discovery of instruction files runs again.
        this.options.log.warn(`codebase: watcher error in ${workspace.root}`, error)
        workspace.watchNote = `file events were interrupted (${error.message})`
        workspace.instructions.invalidate()
        workspace.index?.setWatching(false, workspace.watchNote)
      }
    ).then((started) => {
      workspace.watch = started.watch
      workspace.watchNote = started.watch ? null : started.reason
      if (!started.watch) this.options.log.warn(`codebase: not watching ${workspace.root}: ${started.reason}`)
      workspace.index?.setWatching(workspace.watch !== null, workspace.watchNote)
    })
    return workspace.watching
  }

  /** File events for one workspace go to its index and, when they may concern them, its instructions. */
  deliver(workspace: { root: string }, events: WatchEvent[]): void {
    const target = this.workspaces.get(pathKey(workspace.root))
    if (!target) return
    if (events.some((event) => InstructionSet.affects(relative(target.root, event.path).split(sep).join('/'), event.type))) target.instructions.invalidate()
    target.index?.handleEvents(events)
  }

  /**
   * Opens a workspace: watches it, and indexes it in the background when
   * indexing is on. Returns its status (or why it is not indexed).
   */
  async open(root: string): Promise<CodebaseStatus> {
    const reason = ineligible(root)
    if (reason) return this.unindexed(root, 'error', reason)
    const workspace = this.workspace(root)
    await this.startWatching(workspace)
    if (!this.options.settings().codebaseIndexing) return this.unindexed(root, 'disabled', null)
    if (!workspace.index) {
      const index = new WorkspaceIndex({
        root,
        dir: join(this.options.dataDir, indexKey(root)),
        log: this.options.log,
        settings: () => ({ exclusions: this.options.settings().indexExclusions }),
        embedder: () => this.embedder(),
        onStatus: (status) => this.options.onStatus(status)
      })
      workspace.index = index
      try {
        await index.open()
      } catch (error) {
        workspace.index = null
        this.options.log.warn(`codebase: could not open the index of ${root}`, error)
        return this.unindexed(root, 'error', `The index could not be opened: ${error instanceof Error ? error.message : String(error)}`)
      }
      index.setWatching(workspace.watch !== null || this.options.watch === false, workspace.watchNote)
      void index.sync()
    }
    return workspace.index.status()
  }

  private unindexed(root: string, state: 'idle' | 'disabled' | 'error', error: string | null): CodebaseStatus {
    const status: CodebaseStatus = {
      root,
      state,
      phase: null,
      progress: null,
      files: { indexed: 0, pending: 0, failed: 0, skipped: 0 },
      excluded: {},
      chunks: 0,
      symbols: 0,
      embedded: 0,
      semantic: { available: false, model: null, reason: state === 'disabled' ? 'Indexing is off (Settings → Codebase).' : state === 'idle' ? 'The folder is not indexed; sync to build its index.' : error },
      watching: false,
      stale: 0,
      snapshot: null,
      lastSyncAt: null,
      limited: false,
      error,
      bytes: 0
    }
    this.options.onStatus(status)
    return status
  }

  /** The opened or known workspace folder that contains `path` (the deepest one). */
  rootFor(path: string): string | null {
    const candidates = [...[...this.workspaces.values()].map((workspace) => workspace.root), ...this.options.workspaceRoots()]
    let best: string | null = null
    for (const root of candidates) if (isInside(path, root) && (!best || root.length > best.length)) best = root
    return best
  }

  /**
   * The index for a path the agent searches: the workspace that contains it,
   * opened on first use. Null with a reason when there is none to use.
   */
  async indexFor(path: string): Promise<{ index: WorkspaceIndex; root: string } | { index: null; reason: string }> {
    const root = this.rootFor(path)
    if (!root) return { index: null, reason: `${path} is not inside a project folder or a folder opened in Roar, so it has no index` }
    if (!this.options.settings().codebaseIndexing) return { index: null, reason: 'codebase indexing is off in Settings → Codebase' }
    const reason = ineligible(root)
    if (reason) return { index: null, reason }
    if (!this.workspaces.get(pathKey(root))?.index) await this.open(root)
    const index = this.workspaces.get(pathKey(root))?.index
    if (!index) return { index: null, reason: `the index of ${root} could not be opened` }
    if (!index.searchable) return { index: null, reason: `the index of ${root} is still being built` }
    return { index, root }
  }

  /** Starts (or resumes) indexing the workspace an agent works in, so its first search finds an index. */
  prepare(cwd: string): void {
    const root = this.rootFor(cwd)
    if (!root || !this.options.settings().codebaseIndexing || ineligible(root)) return
    if (this.workspaces.get(pathKey(root))?.index) return
    void this.open(root).catch((error) => this.options.log.warn(`codebase: could not open ${root}`, error))
  }

  /**
   * The project instructions of the workspace that contains `cwd`, or null
   * outside every workspace: a folder that is not a project folder or opened
   * in Roar is never registered, watched or indexed.
   */
  async instructionsFor(cwd: string): Promise<InstructionSet | null> {
    const root = this.rootFor(cwd)
    if (!root || ineligible(root)) return null
    const workspace = this.workspace(root)
    void this.startWatching(workspace)
    return workspace.instructions
  }

  async status(root: string): Promise<CodebaseStatus> {
    const workspace = this.workspaces.get(pathKey(root))
    if (workspace?.index) return workspace.index.status()
    const reason = ineligible(root)
    return this.unindexed(root, reason ? 'error' : 'disabled', reason)
  }

  private requireIndex(root: string): WorkspaceIndex {
    const index = this.workspaces.get(pathKey(root))?.index
    if (!index) throw new Error('This folder is not indexed. Turn on indexing in Settings → Codebase, or open the folder again.')
    return index
  }

  /** Brings an index up to date now (also resumes a stopped one, and builds a deleted one again). */
  async sync(root: string): Promise<CodebaseStatus> {
    // A sync also retries the embedder: the model may have been installed since it failed to open.
    this.embedderChoice = null
    if (!this.workspaces.get(pathKey(root))?.index) return this.open(root)
    const index = this.requireIndex(root)
    index.resetSemantic()
    void index.sync()
    return index.status()
  }

  async stop(root: string): Promise<CodebaseStatus> {
    const index = this.requireIndex(root)
    index.stop()
    return index.status()
  }

  async rebuild(root: string): Promise<CodebaseStatus> {
    this.embedderChoice = null
    if (!this.workspaces.get(pathKey(root))?.index) return this.open(root)
    const index = this.requireIndex(root)
    index.resetSemantic()
    void index.rebuild()
    return index.status()
  }

  /** Deletes a workspace's index from disk. Indexing starts again when the folder is next opened. */
  async remove(root: string): Promise<void> {
    const workspace = this.workspaces.get(pathKey(root))
    const index = workspace?.index
    if (workspace && index) {
      // Taken out of service before it closes, so no new search is handed an index that is closing.
      workspace.index = null
      await index.close()
    }
    await rm(join(this.options.dataDir, indexKey(root)), { recursive: true, force: true })
    // Not indexed until the folder is opened again or synced.
    this.unindexed(root, 'idle', null)
  }

  /** Indexes kept on disk, with their folders, for the settings screen. */
  async stored(): Promise<Array<{ root: string; exists: boolean; open: boolean }>> {
    let entries
    try {
      entries = await readdir(this.options.dataDir, { withFileTypes: true })
    } catch {
      return []
    }
    const result: Array<{ root: string; exists: boolean; open: boolean }> = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const { root } = JSON.parse(await readFile(join(this.options.dataDir, entry.name, 'root.json'), 'utf8')) as { root: string }
        if (typeof root === 'string') result.push({ root, exists: existsSync(root), open: Boolean(this.workspaces.get(pathKey(root))?.index) })
      } catch {
        // Not an index folder.
      }
    }
    return result.sort((a, b) => a.root.localeCompare(b.root))
  }

  /** Applies changed settings to every open workspace. */
  async settingsChanged(patch: Partial<AppSettings>): Promise<void> {
    if ('codebaseIndexing' in patch) {
      if (patch.codebaseIndexing === false) {
        for (const workspace of this.workspaces.values()) {
          const index = workspace.index
          if (!index) continue
          workspace.index = null
          await index.close()
          this.unindexed(workspace.root, 'disabled', null)
        }
      } else {
        for (const workspace of [...this.workspaces.values()]) void this.open(workspace.root)
      }
    }
    const embedding = 'embeddingSource' in patch || 'embeddingProvider' in patch
    if (embedding) this.embedderChoice = null
    if (embedding || 'indexExclusions' in patch) {
      for (const workspace of this.workspaces.values()) {
        if (!workspace.index) continue
        workspace.index.resetSemantic()
        void workspace.index.sync()
      }
    }
  }

  /** Stops watching and closes every index (each database is checkpointed and closed). */
  async dispose(): Promise<void> {
    const workspaces = [...this.workspaces.values()]
    this.workspaces.clear()
    await Promise.all(
      workspaces.map(async (workspace) => {
        const index = workspace.index
        workspace.index = null
        await workspace.watch?.close().catch(() => undefined)
        await index?.close().catch((error) => this.options.log.warn(`codebase: could not close the index of ${workspace.root}`, error))
      })
    )
    await this.local?.dispose()
  }
}
