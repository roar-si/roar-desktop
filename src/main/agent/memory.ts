import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type { ToolDefinition } from '../providers/types'
import { applyExactEdit, formatSize, readFileTool, savePreviousVersion, snippetAround, ToolError } from './files'
import { escapesThroughSymlink } from './policy'
import type { ToolChange } from './review'
import { bool, int, object, str, strings } from './toolSchema'

/**
 * The agent's memory: notes that outlive a conversation, kept in the app data
 * folder rather than in the workspace. It is the one place the workspace
 * boundary does not reach, and it is bounded instead by this module: every name
 * is a plain Markdown path relative to one memory folder, `..` and absolute
 * names are refused, symbolic links may not lead out, and the folder is
 * size-limited. The agent reaches it through the memory tools only — the file
 * tools refuse the folder, so the exception is exactly as wide as the
 * capability needs.
 *
 * A memory folder holds topic files and one generated index, `MEMORY.md`, which
 * lists each file with its description. The index is rewritten after every
 * change and only when its content actually differs, so it is never stale.
 */

export const MEMORY_INDEX = 'MEMORY.md'
const ARCHIVE = 'archive'
const MAX_NAME_CHARS = 200
const MAX_SEGMENTS = 4
const MAX_FILE_BYTES = 256 * 1024
const MAX_FILES = 500
const MAX_TOTAL_BYTES = 4 * 1024 * 1024
/** Archived files are a safety net, not a store: past this, the oldest are pruned. */
const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024
/** Enough of a file to read its frontmatter and first heading. */
const META_READ_BYTES = 64 * 1024
const MAX_LINE_CHARS = 500
const DEFAULT_SEARCH_LIMIT = 100

/** A path segment the agent may name: no separators, no leading dot, no `..`. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const DESCRIPTION_KEY = 'description'
const TAGS_KEY = 'tags'

/** Where one conversation's memory lives, and whose it is. */
export interface MemoryScope {
  /** The folder itself (the app data folder's agent/memory/project-<id> or general). */
  root: string
  /** The project's own memory, or the one shared by chats outside projects. */
  scope: 'project' | 'general'
}

export interface MemoryEntry {
  /** Relative to the memory folder, with forward slashes. */
  name: string
  description?: string
  tags: string[]
  bytes: number
  lines: number
  updated: number
}

interface Frontmatter {
  /** Raw frontmatter lines, without their delimiters. */
  lines: string[]
  /** Everything after the closing delimiter (or the whole text). */
  body: string
}

/**
 * Splits an optional leading `---` block from the body. Only a block at the
 * very start counts, and an unterminated one is ordinary text.
 */
function parseFrontmatter(content: string): Frontmatter {
  const text = content.replace(/^\uFEFF/, '')
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) return { lines: [], body: text }
  return { lines: (match[1] ?? '').split(/\r?\n/), body: text.slice(match[0].length) }
}

/** A double-quoted scalar: `JSON.stringify` output is valid YAML and unambiguous. */
function quoted(value: string): string {
  return JSON.stringify(value)
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return String(JSON.parse(value))
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1)
  return value
}

function splitTags(value: string): string[] {
  const inner = value.trim().replace(/^\[|\]$/g, '')
  return inner
    .split(',')
    .map((tag) => unquote(tag.trim()))
    .filter((tag) => tag.length > 0)
}

/** The description and tags a frontmatter block holds. */
function metadataOf(lines: string[]): { description?: string; tags: string[] } {
  let description: string | undefined
  const tags: string[] = []
  for (const line of lines) {
    const match = /^([A-Za-z][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line.trim())
    if (!match) continue
    const key = (match[1] ?? '').toLowerCase()
    const value = (match[2] ?? '').trim()
    if (key === DESCRIPTION_KEY) {
      const text = unquote(value)
      description = text.length > 0 ? text : undefined
    } else if (key === TAGS_KEY) {
      tags.push(...splitTags(value))
    }
  }
  return { description, tags }
}

/** Replaces the description and tags of a frontmatter block, keeping every other line. */
function patchMetadata(lines: string[], patch: { description?: string; tags?: string[] }): string[] {
  const wanted = new Set<string>()
  if (patch.description !== undefined) wanted.add(DESCRIPTION_KEY)
  if (patch.tags !== undefined) wanted.add(TAGS_KEY)
  if (wanted.size === 0) return lines
  const kept = lines.filter((line) => {
    const match = /^([A-Za-z][\w-]*)[ \t]*:/.exec(line.trim())
    return !(match && wanted.has((match[1] ?? '').toLowerCase()))
  })
  const added: string[] = []
  if (patch.tags !== undefined) added.push(`${TAGS_KEY}: [${patch.tags.map((tag) => quoted(tag)).join(', ')}]`)
  if (patch.description !== undefined) added.push(`${DESCRIPTION_KEY}: ${quoted(patch.description)}`)
  return [...added, ...kept]
}

/**
 * A body with no surrounding blank space and exactly one trailing newline, so
 * an append joins at one blank line and repeated appends never accumulate
 * them. `parseFrontmatter` leaves the line break after the closing `---` in
 * the body, which this removes too.
 */
function normalizedBody(text: string): string {
  const trimmed = text.replace(/\r\n?/g, '\n').trim()
  return trimmed.length > 0 ? `${trimmed}\n` : ''
}

function joinFrontmatter(lines: string[], body: string): string {
  return lines.length > 0 ? `---\n${lines.join('\n')}\n---\n\n${body}` : body
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  const count = text.split('\n').length
  return text.endsWith('\n') ? count - 1 : count
}

function localDate(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** The first heading or text line of a body, as a fallback description. */
function firstLineSummary(body: string): string | undefined {
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    const text = line.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '')
    if (text.length === 0) continue
    return text.length > 160 ? `${text.slice(0, 157)}…` : text
  }
  return undefined
}

/**
 * The names the agent may use, as path segments. Memory is Markdown because it
 * is read back as text, and a plain relative path because it is what the model
 * can reliably produce: no drive letters, no leading slash, no `..`.
 */
function memorySegments(raw: string, options: { markdown: boolean; allowIndex: boolean }): string[] {
  const name = raw.trim().replace(/\\/g, '/')
  if (name.length === 0) throw new ToolError('Give a memory file name, such as "commit-style.md" or "notes/deploys.md".')
  if (name.length > MAX_NAME_CHARS) throw new ToolError(`A memory name is at most ${MAX_NAME_CHARS} characters; this one is ${name.length}.`)
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ToolError(`Memory is named relative to its folder, not by an absolute path: "${raw}". Use "commit-style.md" or "notes/deploys.md".`)
  }
  const segments = name.split('/')
  if (segments.length > MAX_SEGMENTS) throw new ToolError(`A memory file is at most ${MAX_SEGMENTS} folders deep; "${raw}" has ${segments.length}.`)
  for (const segment of segments) {
    if (segment.length === 0) throw new ToolError(`"${raw}" has an empty folder name. Use single slashes.`)
    if (segment === '.' || segment === '..') throw new ToolError(`"${raw}" may not contain "." or ".." segments; memory names are relative to its folder and cannot leave it.`)
    if (!SEGMENT.test(segment)) {
      throw new ToolError(`"${segment}" in "${raw}" is not a valid name. Use letters, digits, dots, dashes and underscores, and start with a letter or digit.`)
    }
  }
  if (options.markdown && !/\.md$/i.test(name)) throw new ToolError(`Memory files are Markdown, so "${raw}" needs a .md ending.`)
  if ((segments[0] ?? '').toLowerCase() === ARCHIVE) throw new ToolError(`"${ARCHIVE}/" holds files the memory tools archived. Name a file in the memory folder itself, such as "notes/deploys.md".`)
  const index = segments.length === 1 && name.toLowerCase() === MEMORY_INDEX.toLowerCase()
  if (index && !options.allowIndex) {
    throw new ToolError(`${MEMORY_INDEX} is the index the memory tools generate from the other files. Write a topic file with a short description (memory_write) and the index will list it.`)
  }
  return segments
}

function describeWriteError(error: unknown, path: string): never {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') throw new ToolError(`The operating system denied access to ${path} (${code}).`)
  if (code === 'ENOSPC') throw new ToolError(`There is no space left on the disk to write ${path}.`)
  if (code === 'ENOTDIR' || code === 'EISDIR') throw new ToolError(`${path} is not a file the memory tools can write.`)
  throw new ToolError(error instanceof Error ? error.message : String(error))
}

/**
 * One memory folder. All operations are serialized, so a write and the index
 * refresh it triggers cannot interleave with another write, and every file is
 * replaced atomically so a crash never leaves half a note behind.
 */
export class MemoryStore {
  readonly root: string
  readonly scope: 'project' | 'general'
  private readonly cache = new Map<string, MemoryEntry>()
  private writing: Promise<unknown> = Promise.resolve()

  constructor(scope: MemoryScope) {
    this.root = scope.root
    this.scope = scope.scope
  }

  private serialize<Type>(task: () => Promise<Type>): Promise<Type> {
    const run = this.writing.then(task)
    this.writing = run.catch(() => undefined)
    return run
  }

  private get indexPath(): string {
    return join(this.root, MEMORY_INDEX)
  }

  /** The absolute path of a validated name, refused when a symbolic link would lead out of the folder. */
  async resolve(raw: string, options: { markdown?: boolean; allowIndex?: boolean } = {}): Promise<string> {
    const segments = memorySegments(raw, { markdown: options.markdown ?? true, allowIndex: options.allowIndex ?? false })
    const target = join(this.root, ...segments)
    if (await escapesThroughSymlink(target, this.root)) {
      throw new ToolError(`${raw} leaves the memory folder through a symbolic link, so it is refused.`)
    }
    return target
  }

  /** The name as it is shown in results, relative to the memory folder. */
  relative(path: string): string {
    return relative(this.root, path).split(sep).join('/')
  }

  private async ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
  }

  /** Creates or replaces a file in one step, so a reader never sees a partial write. */
  private async writeAtomic(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString('hex')}.tmp`)
    try {
      await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
      await chmod(temp, 0o600).catch(() => undefined)
      await rename(temp, path)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      describeWriteError(error, path)
    }
  }

  private async readIfExists(path: string): Promise<string | null> {
    try {
      const info = await stat(path)
      if (info.isDirectory()) throw new ToolError(`${this.relative(path)} is a folder, not a memory file.`)
      return await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      if (error instanceof ToolError) throw error
      describeWriteError(error, path)
    }
  }

  /* ───────────── Reading ───────────── */

  /**
   * Reads a page of one memory file, line-numbered like read_file; without a
   * name, the index. Reading never writes: a folder with no index yet is shown
   * the one it will hold, and the index is written with the first change.
   */
  async read(raw: string | undefined, offset: number | undefined, limit: number | undefined, maxChars: number): Promise<string> {
    const index = raw === undefined || raw.trim().toLowerCase() === MEMORY_INDEX.toLowerCase()
    const path = index ? this.indexPath : await this.resolve(raw, { allowIndex: true })
    if (!index) return readFileTool(path, offset, limit, maxChars)
    if ((await this.readIfExists(this.indexPath)) !== null) return readFileTool(path, offset, limit, maxChars)
    return `(${MEMORY_INDEX} has not been written yet; this is what it will hold)\n\n${await this.renderIndex()}`
  }

  /** The frontmatter description and tags of a file, for listings and the index. */
  private async entry(path: string): Promise<MemoryEntry> {
    const info = await stat(path)
    const name = this.relative(path)
    const cached = this.cache.get(name)
    if (cached && cached.updated === info.mtimeMs && cached.bytes === info.size) return cached
    const raw = await readFile(path)
    const text = raw.toString('utf8')
    const parsed = parseFrontmatter(text.slice(0, META_READ_BYTES))
    const { description, tags } = metadataOf(parsed.lines)
    const summary = description ?? firstLineSummary(parsed.body)
    const entry: MemoryEntry = {
      name,
      ...(summary !== undefined ? { description: summary } : {}),
      tags,
      bytes: info.size,
      lines: countLines(text),
      updated: info.mtimeMs
    }
    this.cache.set(name, entry)
    return entry
  }

  /** Every location the folder holds, without reading contents. */
  private async scan(includeArchive: boolean): Promise<string[]> {
    await this.ensureRoot()
    const found: string[] = []
    const walk = async (dir: string, depth: number): Promise<void> => {
      let items
      try {
        items = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      items.sort((a, b) => a.name.localeCompare(b.name))
      for (const item of items) {
        if (found.length >= MAX_FILES * 2) return
        const full = join(dir, item.name)
        // Symbolic links are never followed: the folder is a boundary, not a gateway.
        if (item.isSymbolicLink()) continue
        if (item.isDirectory()) {
          if (depth < MAX_SEGMENTS) await walk(full, depth + 1)
          continue
        }
        if (!item.isFile() || !/\.md$/i.test(item.name)) continue
        const name = this.relative(full)
        if (name.toLowerCase() === MEMORY_INDEX.toLowerCase()) continue
        if (!includeArchive && name.toLowerCase().startsWith(`${ARCHIVE}/`)) continue
        found.push(full)
      }
    }
    await walk(this.root, 0)
    return found
  }

  /** Every Markdown file in the folder, sorted by name, skipping symbolic links. */
  private async entries(includeArchive: boolean): Promise<MemoryEntry[]> {
    const entries: MemoryEntry[] = []
    for (const path of await this.scan(includeArchive)) {
      try {
        entries.push(await this.entry(path))
      } catch {
        // A file that vanished or cannot be read is left out rather than failing the whole listing.
      }
    }
    return entries
  }

  /** Whether a name (relative to the folder) is inside the archive. A file named `archive2.md` is not. */
  private inArchive(name: string): boolean {
    const slash = name.indexOf('/')
    return slash !== -1 && name.slice(0, slash).toLowerCase() === ARCHIVE
  }

  /** File count and bytes of the active memory (or the archive), from sizes alone. */
  private async sizes(archive: boolean): Promise<{ files: number; bytes: number }> {
    const paths = (await this.scan(true)).filter((path) => this.inArchive(this.relative(path)) === archive)
    let bytes = 0
    let files = 0
    for (const path of paths) {
      try {
        const info = await stat(path)
        bytes += info.size
        files++
      } catch {
        // Counted as gone.
      }
    }
    return { files, bytes }
  }

  /* ───────────── Writing ───────────── */

  async write(
    raw: string,
    content: string,
    options: { mode: 'replace' | 'append'; description?: string; tags?: string[]; backups?: string }
  ): Promise<{ output: string; change: ToolChange }> {
    return this.serialize(async () => {
      const path = await this.resolve(raw)
      const existing = await this.readIfExists(path)
      const previous = existing === null ? null : parseFrontmatter(existing)

      let body: string
      if (options.mode === 'append' && existing !== null) {
        const before = normalizedBody(previous?.body ?? '')
        const addition = normalizedBody(content)
        body = `${before}${before.length > 0 && addition.length > 0 ? '\n' : ''}${addition}`
      } else {
        body = normalizedBody(content)
      }
      const patched = options.description !== undefined || options.tags !== undefined
      const lines = patched
        ? patchMetadata(previous?.lines ?? [], { ...(options.description !== undefined ? { description: options.description } : {}), ...(options.tags !== undefined ? { tags: options.tags } : {}) })
        : (previous?.lines ?? [])
      const next = joinFrontmatter(lines, body)

      const bytes = Buffer.byteLength(next, 'utf8')
      if (bytes > MAX_FILE_BYTES) {
        throw new ToolError(`${raw} would be ${formatSize(bytes)}; a memory file holds at most ${formatSize(MAX_FILE_BYTES)}. Split it into topic files, or shorten it.`)
      }
      const totals = await this.sizes(false)
      if (existing === null && totals.files + 1 > MAX_FILES) {
        throw new ToolError(`This memory folder already holds ${totals.files} files (the limit is ${MAX_FILES}). Consolidate or archive some with memory_delete first.`)
      }
      const replacing = existing === null ? 0 : Buffer.byteLength(existing, 'utf8')
      if (totals.bytes - replacing + bytes > MAX_TOTAL_BYTES) {
        throw new ToolError(`This memory folder would pass ${formatSize(MAX_TOTAL_BYTES)}; it holds ${formatSize(totals.bytes)} now. Consolidate or archive some files first.`)
      }

      const saved = await savePreviousVersion(path, options.backups)
      await this.writeAtomic(path, next)
      this.cache.delete(this.relative(path))
      const indexChanged = await this.writeIndex()
      const verb = existing === null ? 'Created' : options.mode === 'append' ? 'Appended to' : 'Replaced'
      const shape = `${countLines(next)} line${countLines(next) === 1 ? '' : 's'}, ${formatSize(bytes)}`
      return {
        output: `${verb} ${this.relative(path)} (${shape}, ${this.scopeName()}).${indexChanged ? ' Index updated.' : ''}${saved.note}`,
        change: { path, created: existing === null, ...(saved.path ? { backupPath: saved.path } : {}) }
      }
    })
  }

  async edit(
    raw: string,
    oldString: string,
    newString: string,
    replaceAll: boolean,
    backups?: string
  ): Promise<{ output: string; change: ToolChange }> {
    return this.serialize(async () => {
      const path = await this.resolve(raw)
      const content = await this.readIfExists(path)
      if (content === null) throw new ToolError(`${raw} does not exist in this memory folder. Create it with memory_write, or list what is there with memory_list.`)
      const name = this.relative(path)
      const edit = applyExactEdit(content, oldString, newString, replaceAll, name)
      const bytes = Buffer.byteLength(edit.updated, 'utf8')
      if (bytes > MAX_FILE_BYTES) throw new ToolError(`${name} would be ${formatSize(bytes)}; a memory file holds at most ${formatSize(MAX_FILE_BYTES)}.`)

      const saved = await savePreviousVersion(path, backups)
      await this.writeAtomic(path, edit.updated)
      this.cache.delete(name)
      const indexChanged = await this.writeIndex()
      return {
        output: `Edited ${name}: replaced ${edit.count} occurrence${edit.count === 1 ? '' : 's'}.${indexChanged ? ' Index updated.' : ''}${saved.note}\n\n${snippetAround(edit.updated, edit.index, newString.length)}`,
        change: { path, created: false, ...(saved.path ? { backupPath: saved.path } : {}) }
      }
    })
  }

  /** Renames a file, which is how memory is organized into folders and better names. */
  async move(from: string, to: string): Promise<string> {
    return this.serialize(async () => {
      const source = await this.resolve(from)
      const target = await this.resolve(to)
      if (source === target) throw new ToolError(`"${from}" and "${to}" are the same file.`)
      if (await this.readIfExists(source) === null) throw new ToolError(`${from} does not exist in this memory folder. memory_list shows what is there.`)
      if (await this.readIfExists(target) !== null) throw new ToolError(`${to} already exists; memory_move never replaces a file. Pick another name, or edit the existing one.`)
      const totals = await this.sizes(false)
      if (totals.files + 1 > MAX_FILES) throw new ToolError(`This memory folder already holds ${totals.files} files (the limit is ${MAX_FILES}).`)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      try {
        await rename(source, target)
      } catch (error) {
        describeWriteError(error, target)
      }
      this.cache.delete(this.relative(source))
      this.cache.delete(this.relative(target))
      const indexChanged = await this.writeIndex()
      return `Moved ${from} to ${to}.${indexChanged ? ' Index updated.' : ''}`
    })
  }

  /**
   * Takes a file out of the active memory by moving it into `archive/<date>-<id>/`,
   * where it stays readable and can be moved back. Nothing is deleted outright;
   * the archive itself is pruned oldest-first past its own size limit.
   */
  async remove(raw: string): Promise<string> {
    return this.serialize(async () => {
      const source = await this.resolve(raw)
      if (await this.readIfExists(source) === null) throw new ToolError(`${raw} does not exist in this memory folder. memory_list shows what is there.`)
      const target = join(this.root, ARCHIVE, `${localDate(Date.now())}-${randomBytes(3).toString('hex')}`, ...memorySegments(raw, { markdown: true, allowIndex: false }))
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      try {
        await rename(source, target)
      } catch (error) {
        describeWriteError(error, target)
      }
      this.cache.delete(this.relative(source))
      const pruned = await this.pruneArchive()
      const indexChanged = await this.writeIndex()
      return `Archived ${raw} at ${this.relative(target)}. It no longer appears in the index; memory_list with include_archive shows it, and memory_move can bring it back.${pruned.length > 0 ? ` Pruned the oldest archived files to stay within ${formatSize(MAX_ARCHIVE_BYTES)}: ${pruned.join(', ')}.` : ''}${indexChanged ? ' Index updated.' : ''}`
    })
  }

  /**
   * Removes the oldest archive batches until the archive fits its limit. Batch
   * names sort chronologically (`<date>-<random>`), so the first is the oldest.
   */
  private async pruneArchive(): Promise<string[]> {
    const sizesPerBatch = new Map<string, number>()
    let total = 0
    for (const path of await this.scan(true)) {
      const name = this.relative(path)
      if (!this.inArchive(name)) continue
      const batch = name.split('/')[1] ?? ''
      const bytes = await stat(path).then((info) => info.size, () => 0)
      sizesPerBatch.set(batch, (sizesPerBatch.get(batch) ?? 0) + bytes)
      total += bytes
    }
    const removed: string[] = []
    for (const batch of [...sizesPerBatch.keys()].sort()) {
      if (total <= MAX_ARCHIVE_BYTES) break
      await rm(join(this.root, ARCHIVE, batch), { recursive: true, force: true })
      total -= sizesPerBatch.get(batch) ?? 0
      removed.push(batch)
    }
    return removed
  }

  /* ───────────── The index ───────────── */

  private scopeName(): string {
    return this.scope === 'project' ? 'Project memory' : 'Memory for chats outside projects'
  }

  /** `MEMORY.md` as it should read for the files that are there now. */
  async renderIndex(): Promise<string> {
    const entries = await this.entries(false)
    const bytes = entries.reduce((total, entry) => total + entry.bytes, 0)
    const header = [
      '# Memory',
      '',
      `${this.scope === 'project' ? 'Project memory' : 'Memory for chats outside projects'} · ${entries.length === 0 ? 'no files yet' : `${entries.length} file${entries.length === 1 ? '' : 's'} · ${formatSize(bytes)}`}`,
      ''
    ]
    if (entries.length === 0) {
      return [...header, 'Nothing is remembered yet. Write a topic file with a short description (memory_write), and it appears here.', ''].join('\n')
    }
    const lines = entries.map((entry) => {
      const parts = [`- ${entry.name}`, entry.description ? ` — ${entry.description}` : '', entry.tags.length > 0 ? ` [${entry.tags.join(', ')}]` : '', ` · ${formatSize(entry.bytes)} · ${localDate(entry.updated)}`]
      return parts.join('')
    })
    return [...header, 'Generated from the files below, each with the description it carries. Edit the files, not this index.', '', ...lines, ''].join('\n')
  }

  /**
   * Writes the index when it differs; reports whether it changed. Serialized
   * like every other write, so a rebuild cannot interleave with a file change.
   * The writes above already hold the lock and call `writeIndex` directly —
   * taking it again here would wait on themselves.
   */
  async refreshIndex(): Promise<boolean> {
    return this.serialize(() => this.writeIndex())
  }

  /** The unlocked form, for callers that already hold the lock. */
  private async writeIndex(): Promise<boolean> {
    const wanted = await this.renderIndex()
    const current = await this.readIfExists(this.indexPath)
    if (current === wanted) return false
    await this.writeAtomic(this.indexPath, wanted)
    return true
  }

  /** Whether the index exists and still matches the files. */
  async indexState(): Promise<{ exists: boolean; current: boolean }> {
    const current = await this.readIfExists(this.indexPath)
    return { exists: current !== null, current: current === await this.renderIndex() }
  }

  /* ───────────── Listing and search ───────────── */

  async list(includeArchive: boolean): Promise<{ output: string; files: number }> {
    const entries = await this.entries(includeArchive)
    const bytes = entries.reduce((total, entry) => total + entry.bytes, 0)
    if (entries.length === 0) {
      return {
        output: `${this.scopeName()} ${includeArchive ? 'is empty, archive included' : 'is empty'}. Write a topic file with memory_write; a few organized files serve better than one log.`,
        files: 0
      }
    }
    const width = Math.max(...entries.map((entry) => entry.name.length))
    const lines = entries.map((entry) => {
      const detail = [entry.description ?? '(no description)', entry.tags.length > 0 ? `[${entry.tags.join(', ')}]` : '', `${entry.lines} line${entry.lines === 1 ? '' : 's'}`, formatSize(entry.bytes), localDate(entry.updated)]
        .filter((part) => part.length > 0)
        .join(' · ')
      return `${entry.name.padEnd(width)}  ${detail}`
    })
    return {
      output: `${this.scopeName()} — ${entries.length} file${entries.length === 1 ? '' : 's'}, ${formatSize(bytes)}${includeArchive ? ', archive included' : ''}\n${lines.join('\n')}`,
      files: entries.length
    }
  }

  async search(pattern: string, caseInsensitive: boolean, under: string | undefined, limit = DEFAULT_SEARCH_LIMIT): Promise<string> {
    let regex: RegExp
    try {
      regex = new RegExp(pattern, caseInsensitive ? 'i' : '')
    } catch (error) {
      throw new ToolError(`The pattern is not a valid JavaScript regular expression: ${error instanceof Error ? error.message : String(error)}`)
    }
    const target = under === undefined ? undefined : await this.resolve(under, { markdown: false, allowIndex: true })
    const prefix = target === undefined ? undefined : this.relative(target)
    const entries = await this.entries(true)
    const results: string[] = []
    let files = 0
    let truncated = false
    for (const entry of entries) {
      if (prefix !== undefined && entry.name !== prefix && !entry.name.startsWith(`${prefix}/`)) continue
      let content: string
      try {
        content = await readFile(join(this.root, ...entry.name.split('/')), 'utf8')
      } catch {
        continue
      }
      const lines = content.replace(/\r\n?/g, '\n').split('\n')
      let matched = false
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? ''
        if (!regex.test(line)) continue
        if (!matched) {
          matched = true
          files++
        }
        if (results.length >= limit) {
          truncated = true
          break
        }
        results.push(`${entry.name}:${index + 1}:${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line}`)
      }
      if (truncated) break
    }
    const where = under === undefined ? 'this memory folder' : `"${under}"`
    if (results.length === 0) return `No matches for /${pattern}/ in ${where}.`
    const note = truncated ? `\n\n(Stopped at ${limit} matches. Narrow the pattern or raise limit.)` : ''
    return `${files} file${files === 1 ? '' : 's'} in ${where}\n${results.join('\n')}${note}`
  }

  /* ───────────── Status ───────────── */

  async status(): Promise<string> {
    const entries = await this.entries(false)
    const archive = await this.sizes(true)
    const active = await this.sizes(false)
    const index = await this.indexState()
    const missing = entries.filter((entry) => entry.description === undefined)
    const oldest = entries.reduce<MemoryEntry | undefined>((best, entry) => (best === undefined || entry.updated < best.updated ? entry : best), undefined)
    const share = (value: number, limit: number): string => `${Math.round((value / limit) * 100)}%`
    const lines = [
      `Memory: ${this.scope === 'project' ? 'this project' : 'chats outside projects'}`,
      `Files: ${active.files} of ${MAX_FILES} (${share(active.files, MAX_FILES)}), ${formatSize(active.bytes)} of ${formatSize(MAX_TOTAL_BYTES)} (${share(active.bytes, MAX_TOTAL_BYTES)})`,
      `Index: ${MEMORY_INDEX} ${index.exists ? (index.current ? 'is current' : 'is out of date — call memory_index with action "rebuild"') : 'has not been built yet; the first write builds it'}`,
      `Archive: ${archive.files} file${archive.files === 1 ? '' : 's'}, ${formatSize(archive.bytes)} of ${formatSize(MAX_ARCHIVE_BYTES)}`
    ]
    if (oldest) lines.push(`Oldest: ${oldest.name} (${localDate(oldest.updated)})`)
    if (missing.length > 0) {
      const shown = missing.slice(0, 10).map((entry) => entry.name).join(', ')
      lines.push(`Without a description (the index falls back to their first heading): ${shown}${missing.length > 10 ? `, and ${missing.length - 10} more` : ''}`)
    }
    if (entries.length === 0) lines.push('Nothing is remembered yet. Write a topic file with a short description; later conversations in this scope see it.')
    return lines.join('\n')
  }
}

/* ───────────── Tool inputs ───────────── */

const name = z
  .string()
  .trim()
  .min(1)
  .max(MAX_NAME_CHARS)
const tagList = z.array(z.string().trim().min(1).max(50)).max(20)

export const memoryInputs = {
  memory_status: z.object({}),
  memory_read: z.object({
    path: name.optional(),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).optional()
  }),
  memory_write: z.object({
    path: name,
    content: z.string().max(MAX_FILE_BYTES),
    mode: z.enum(['replace', 'append']).optional(),
    description: z.string().trim().max(500).optional(),
    tags: tagList.optional()
  }),
  memory_edit: z.object({
    path: name,
    old_string: z.string(),
    new_string: z.string(),
    replace_all: z.boolean().optional()
  }),
  memory_list: z.object({ include_archive: z.boolean().optional() }),
  memory_search: z.object({
    pattern: z.string().min(1),
    path: z.string().trim().min(1).optional(),
    case_insensitive: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional()
  }),
  memory_move: z.object({ from: name, to: name }),
  memory_delete: z.object({ path: name }),
  memory_index: z.object({ action: z.enum(['rebuild', 'read']) })
} as const

export type MemoryToolName = keyof typeof memoryInputs

export interface MemoryToolContext {
  /** The memory folder of this reply, absent when the runtime has no memory paths. */
  scope: MemoryScope
  /** Where a replaced file's previous version is saved, for the reply's review. */
  backups?: string
  /** Characters one page may use, as the result budget allows. */
  pageChars: number
}

export interface MemoryToolOutcome {
  output: string
  isError: boolean
  change?: ToolChange
}

/** The tools that only read memory, so they can run with the other reads of their turn. */
export function memoryCallReadsOnly(nameValue: MemoryToolName, input: Record<string, unknown>): boolean {
  if (nameValue === 'memory_status' || nameValue === 'memory_read' || nameValue === 'memory_list' || nameValue === 'memory_search') return true
  return nameValue === 'memory_index' && input['action'] === 'read'
}

/** The tools' schemas, described the way the model chooses between them. */
export function memoryDefinitions(): ToolDefinition[] {
  return [
    {
      name: 'memory_status',
      description:
        "What this conversation's memory holds: its folder, how full it is of the file and size limits, whether the generated index (MEMORY.md) is current, and which files carry no description. Start here when you are unsure what is remembered; memory_list shows the files themselves.",
      parameters: object({}, [])
    },
    {
      name: 'memory_read',
      description:
        'Read a memory file, line-numbered like read_file; without a path, the index (MEMORY.md) that lists every file with its description. Memory persists across conversations in this scope and is where later work finds what it should know. Use memory_search to find something without reading whole files, and memory_list to see what is there.',
      parameters: object(
        {
          path: str(`The file to read, such as "commit-style.md". Default ${MEMORY_INDEX}, the generated index.`),
          offset: int('1-based line to start from.'),
          limit: int('Number of lines to read.')
        },
        []
      )
    },
    {
      name: 'memory_write',
      description:
        'Create or replace a memory file, or append to it. Give a short description, which the generated index shows, so a later conversation can tell what the file is for without reading it. Files are Markdown; folders are created as needed. The previous version is saved whenever a file is replaced or appended to.',
      parameters: object(
        {
          path: str('The file to write, such as "commit-style.md" or "notes/deploys.md".'),
          content: str('The text to store (Markdown). With mode "append" it is added after the current content.'),
          mode: { type: 'string', enum: ['replace', 'append'], description: 'Replace the file (the default) or append to it.' },
          description: str('One sentence saying what the file holds and when it applies. It appears in the index.'),
          tags: strings('A few short tags for grouping, such as ["deploy", "ci"].')
        },
        ['path', 'content']
      )
    },
    {
      name: 'memory_edit',
      description:
        'Replace exact text in a memory file. old_string must match the current content exactly, including whitespace, and be unique unless replace_all is true. Read the file first with memory_read. The previous version is saved.',
      parameters: object(
        {
          path: str('The file to edit.'),
          old_string: str('The exact text to replace.'),
          new_string: str('The replacement text.'),
          replace_all: bool('Replace every occurrence instead of exactly one.')
        },
        ['path', 'old_string', 'new_string']
      )
    },
    {
      name: 'memory_list',
      description:
        'List the memory files with their description, tags, size and when each last changed, so you can decide what to read. Archived files are left out unless include_archive is true.',
      parameters: object({ include_archive: bool('Also list files in the archive (default false).') }, [])
    },
    {
      name: 'memory_search',
      description:
        'Search memory with a JavaScript regular expression and get matching lines as file:line:text. Use it to find what is remembered about a topic without reading every file.',
      parameters: object(
        {
          pattern: str('Regular expression (JavaScript syntax).'),
          path: str('Only search this file or folder inside the memory folder.'),
          case_insensitive: bool('Ignore case.'),
          limit: int('Maximum matches to return (default 100).')
        },
        ['pattern']
      )
    },
    {
      name: 'memory_move',
      description: 'Move or rename a memory file, which is how memory is organized into folders. It never replaces an existing file, and the index follows the move.',
      parameters: object({ from: str('The file to move.'), to: str('Its new name.') }, ['from', 'to'])
    },
    {
      name: 'memory_delete',
      description:
        "Take a memory file out of the active memory. It is moved into the memory folder's archive rather than deleted, so it can still be read and moved back; the index stops listing it.",
      parameters: object({ path: str('The file to archive.') }, ['path'])
    },
    {
      name: 'memory_index',
      description: `Read or rebuild ${MEMORY_INDEX}, the index the memory tools generate from the other files: each file with its description, tags, size and date. It is rewritten after every change, so rebuilding matters only when the index is reported out of date or was edited by hand.`,
      parameters: object({ action: { type: 'string', enum: ['rebuild', 'read'], description: 'Rebuild the index, or read it.' } }, ['action'])
    }
  ]
}

/**
 * Runs the memory tools against the reply's memory folder. One store per
 * folder per runtime, so writes serialize against each other and a write, its
 * index refresh and a later read all see one consistent folder.
 */
export class MemoryTools {
  private readonly stores = new Map<string, MemoryStore>()

  store(scope: MemoryScope): MemoryStore {
    const existing = this.stores.get(scope.root)
    if (existing) return existing
    const created = new MemoryStore(scope)
    this.stores.set(scope.root, created)
    return created
  }

  async run<Name extends MemoryToolName>(name: Name, input: Record<string, unknown>, context: MemoryToolContext): Promise<MemoryToolOutcome> {
    const store = this.store(context.scope)
    const backups = context.backups
    switch (name) {
      case 'memory_status':
        return { output: await store.status(), isError: false }
      case 'memory_read': {
        const args = input as z.infer<typeof memoryInputs.memory_read>
        return { output: await store.read(args.path, args.offset, args.limit, context.pageChars), isError: false }
      }
      case 'memory_write': {
        const args = input as z.infer<typeof memoryInputs.memory_write>
        const result = await store.write(args.path, args.content, { mode: args.mode ?? 'replace', description: args.description, tags: args.tags, backups })
        return { output: result.output, isError: false, change: result.change }
      }
      case 'memory_edit': {
        const args = input as z.infer<typeof memoryInputs.memory_edit>
        const result = await store.edit(args.path, args.old_string, args.new_string, args.replace_all ?? false, backups)
        return { output: result.output, isError: false, change: result.change }
      }
      case 'memory_list': {
        const args = input as z.infer<typeof memoryInputs.memory_list>
        return { output: (await store.list(args.include_archive ?? false)).output, isError: false }
      }
      case 'memory_search': {
        const args = input as z.infer<typeof memoryInputs.memory_search>
        return { output: await store.search(args.pattern, args.case_insensitive ?? false, args.path, args.limit), isError: false }
      }
      case 'memory_move': {
        const args = input as z.infer<typeof memoryInputs.memory_move>
        return { output: await store.move(args.from, args.to), isError: false }
      }
      case 'memory_delete': {
        const args = input as z.infer<typeof memoryInputs.memory_delete>
        return { output: await store.remove(args.path), isError: false }
      }
      case 'memory_index': {
        const args = input as z.infer<typeof memoryInputs.memory_index>
        if (args.action === 'rebuild') {
          const changed = await store.refreshIndex()
          const listing = await store.list(false)
          return { output: `${changed ? 'Rebuilt' : 'Already current:'} ${MEMORY_INDEX} lists ${listing.files} file${listing.files === 1 ? '' : 's'}.\n\n${await store.read(MEMORY_INDEX, undefined, undefined, context.pageChars)}`, isError: false }
        }
        return { output: await store.read(MEMORY_INDEX, undefined, undefined, context.pageChars), isError: false }
      }
    }
    throw new ToolError(`Unknown memory tool ${String(name)}`)
  }
}
