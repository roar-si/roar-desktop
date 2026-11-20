import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { DirListing, FileContent, FileEntry, WorkspaceRoot, WorkspaceSearchHit } from '@shared/schemas'
import type { Logger } from './logger'
import { writeFileAtomic } from './store/atomic'

/** A file-access failure whose message is safe to show to the user. */
export class WorkspaceError extends Error {}

/** A write refused because the file on disk is not the version the user was editing. */
export class WorkspaceConflictError extends WorkspaceError {
  /** Recognized by the renderer through the IPC error message, which carries no class. */
  static readonly PREFIX = 'Conflict: '
  constructor(message: string) {
    super(`${WorkspaceConflictError.PREFIX}${message}`)
  }
}

const READ_LIMIT = 1_500_000
const WRITE_LIMIT = 8_000_000
const SEARCH_MAX_FILES = 6000
const SEARCH_MAX_HITS = 200
const SEARCH_MAX_FILE_BYTES = 2_000_000

/** Directories never shown or searched: heavy, generated, or version-control internals. */
export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  'target',
  'bin',
  'obj',
  '.idea',
  '.gradle'
])

const caseFold = process.platform === 'win32'

function sameOrInside(rootReal: string, candidate: string): boolean {
  const a = caseFold ? rootReal.toLowerCase() : rootReal
  const b = caseFold ? candidate.toLowerCase() : candidate
  if (a === b) return true
  const rel = relative(a, b)
  return rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith('/') && rel[1] !== ':'
}

function toNativeRelative(rel: string): string {
  // The renderer always speaks POSIX-style relative paths.
  const cleaned = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  if (cleaned.split('/').some((part) => part === '..')) throw new WorkspaceError('Path escapes the workspace.')
  return cleaned.split('/').join(sep)
}

function toPosix(rel: string): string {
  return rel.split(sep).join('/')
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** A file is treated as text when it has no NUL byte and few control characters. */
export function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 8192)
  let control = 0
  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i]!
    if (byte === 0) return true
    if (byte < 9 || (byte > 13 && byte < 32)) control++
  }
  return sample.length > 0 && control / sample.length > 0.3
}

/**
 * Grants the UI read and write access to folders the user chooses, and performs
 * every file operation under a strict containment check: a resolved real path
 * must stay inside a granted root, so neither `..` segments nor symlinks can
 * reach the rest of the disk. Nothing here executes files.
 */
export class WorkspaceManager {
  private readonly roots = new Map<string, WorkspaceRoot>()

  constructor(private readonly log: Logger) {}

  private static idFor(absolute: string): string {
    const key = caseFold ? absolute.toLowerCase() : absolute
    return `ws${createHash('sha1').update(key).digest('hex').slice(0, 20)}`
  }

  /** Registers a folder as accessible. Safe to call repeatedly; returns null if it is gone. */
  async grant(absolute: string): Promise<WorkspaceRoot | null> {
    try {
      const real = await realpath(resolve(absolute))
      const info = await stat(real)
      if (!info.isDirectory()) return null
      const root: WorkspaceRoot = { id: WorkspaceManager.idFor(real), path: real, name: basename(real) || real }
      this.roots.set(root.id, root)
      return root
    } catch {
      return null
    }
  }

  list(): WorkspaceRoot[] {
    return [...this.roots.values()]
  }

  /** The granted root for an id, or throws if it is no longer open. */
  root(rootId: string): WorkspaceRoot {
    return this.requireRoot(rootId)
  }

  private requireRoot(rootId: string): WorkspaceRoot {
    const root = this.roots.get(rootId)
    if (!root) throw new WorkspaceError('This folder is no longer open. Re-open it to continue.')
    return root
  }

  /** Resolves an existing path and proves it is inside the root even through symlinks. */
  private async resolveExisting(rootId: string, rel: string): Promise<{ root: WorkspaceRoot; real: string }> {
    const root = this.requireRoot(rootId)
    const candidate = resolve(root.path, toNativeRelative(rel))
    if (!sameOrInside(root.path, candidate) && candidate !== root.path) {
      throw new WorkspaceError('Path escapes the workspace.')
    }
    let real: string
    try {
      real = await realpath(candidate)
    } catch {
      throw new WorkspaceError('That file no longer exists.')
    }
    const rootReal = await realpath(root.path)
    if (real !== rootReal && !sameOrInside(rootReal, real)) {
      throw new WorkspaceError('That path points outside the workspace.')
    }
    return { root, real }
  }

  /** Resolves a path for writing, allowing new files and intermediate folders inside the root. */
  private async resolveForWrite(rootId: string, rel: string): Promise<string> {
    const root = this.requireRoot(rootId)
    const native = toNativeRelative(rel)
    if (native.length === 0) throw new WorkspaceError('A file name is required.')
    const candidate = resolve(root.path, native)
    if (!sameOrInside(root.path, candidate)) throw new WorkspaceError('Path escapes the workspace.')

    // Walk up to the nearest folder that already exists and verify it is the root
    // or inside it, then re-attach the missing segments to the real path.
    const missing: string[] = []
    let ancestor = dirname(candidate)
    while (!(await exists(ancestor))) {
      missing.unshift(basename(ancestor))
      const parent = dirname(ancestor)
      if (parent === ancestor) throw new WorkspaceError('Path escapes the workspace.')
      ancestor = parent
    }
    const ancestorReal = await realpath(ancestor)
    const rootReal = await realpath(root.path)
    if (ancestorReal !== rootReal && !sameOrInside(rootReal, ancestorReal)) {
      throw new WorkspaceError('That path points outside the workspace.')
    }
    const finalReal = join(ancestorReal, ...missing, basename(candidate))
    if (!sameOrInside(rootReal, finalReal)) throw new WorkspaceError('Path escapes the workspace.')
    return finalReal
  }

  async readDir(rootId: string, rel: string): Promise<DirListing> {
    const { root, real } = rel === '' ? { root: this.requireRoot(rootId), real: this.requireRoot(rootId).path } : await this.resolveExisting(rootId, rel)
    const info = await stat(real)
    if (!info.isDirectory()) throw new WorkspaceError('That path is not a folder.')

    const dirents = await readdir(real, { withFileTypes: true })
    const entries: FileEntry[] = []
    for (const dirent of dirents) {
      const isDir = dirent.isDirectory()
      if (isDir && IGNORED_DIRS.has(dirent.name)) continue
      if (!isDir && !dirent.isFile() && !dirent.isSymbolicLink()) continue
      const childRel = rel === '' ? dirent.name : `${rel.replace(/\/+$/, '')}/${dirent.name}`
      let size = 0
      let resolvedDir = isDir
      try {
        const childInfo = await stat(join(real, dirent.name))
        size = childInfo.isFile() ? childInfo.size : 0
        resolvedDir = childInfo.isDirectory()
      } catch {
        continue // Broken symlink or unreadable entry.
      }
      if (resolvedDir && IGNORED_DIRS.has(dirent.name)) continue
      entries.push({
        name: dirent.name,
        path: toPosix(childRel),
        type: resolvedDir ? 'dir' : 'file',
        size,
        ext: resolvedDir ? '' : extensionOf(dirent.name)
      })
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
    return { root, dir: rel, entries }
  }

  async readFile(rootId: string, rel: string): Promise<FileContent> {
    const { real } = await this.resolveExisting(rootId, rel)
    const info = await stat(real)
    if (!info.isFile()) throw new WorkspaceError('That path is not a file.')
    const buffer = await readFile(real)
    const hash = createHash('sha256').update(buffer).digest('hex')
    const truncated = buffer.length > READ_LIMIT
    const slice = truncated ? buffer.subarray(0, READ_LIMIT) : buffer
    if (looksBinary(slice)) {
      return { path: toPosix(toNativeRelative(rel)), content: '', truncated: false, size: info.size, text: false, hash }
    }
    return {
      path: toPosix(toNativeRelative(rel)),
      content: new TextDecoder('utf-8').decode(slice),
      truncated,
      size: info.size,
      text: true,
      hash
    }
  }

  /**
   * Writes text to a file inside the root. The UI is responsible for user
   * confirmation. `expectedHash` is the hash of the content the user was
   * editing (null for a file they expect not to exist yet): when the file on
   * disk is no longer that, nothing is written and a `WorkspaceConflictError`
   * says so, so a change made elsewhere is never overwritten silently.
   */
  async writeFile(rootId: string, rel: string, content: string, expectedHash?: string | null): Promise<FileContent> {
    if (content.length > WRITE_LIMIT) throw new WorkspaceError('That file is too large to save from the editor.')
    const finalReal = await this.resolveForWrite(rootId, rel)
    const existed = await exists(finalReal)
    if (existed) {
      const info = await stat(finalReal)
      if (!info.isFile()) throw new WorkspaceError('That path is not a writable file.')
    }
    if (expectedHash !== undefined) {
      const current = existed ? createHash('sha256').update(await readFile(finalReal)).digest('hex') : null
      if (current !== expectedHash) {
        throw new WorkspaceConflictError(
          current === null ? `${toPosix(toNativeRelative(rel))} was deleted on disk since it was opened.` : expectedHash === null ? `${toPosix(toNativeRelative(rel))} already exists.` : `${toPosix(toNativeRelative(rel))} changed on disk since it was opened.`
        )
      }
    }
    await writeFileAtomic(finalReal, content)
    this.log.info(`workspace ${existed ? 'updated' : 'created'} ${toPosix(toNativeRelative(rel))}`)
    return this.readFile(rootId, rel)
  }

  /** Creates a new file; fails without touching anything when the path already exists. */
  async createFile(rootId: string, rel: string, content: string): Promise<FileContent> {
    const finalReal = await this.resolveForWrite(rootId, rel)
    await mkdir(dirname(finalReal), { recursive: true })
    try {
      await writeFile(finalReal, content, { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new WorkspaceConflictError(`${toPosix(toNativeRelative(rel))} already exists.`)
      throw error
    }
    this.log.info(`workspace created ${toPosix(toNativeRelative(rel))}`)
    return this.readFile(rootId, rel)
  }

  async search(rootId: string, query: string): Promise<WorkspaceSearchHit[]> {
    const needle = query.trim()
    if (needle.length < 2) return []
    const root = this.requireRoot(rootId)
    const lowered = needle.toLowerCase()
    const hits: WorkspaceSearchHit[] = []
    let scanned = 0

    const walk = async (dir: string, relDir: string): Promise<void> => {
      if (hits.length >= SEARCH_MAX_HITS || scanned >= SEARCH_MAX_FILES) return
      let dirents
      try {
        dirents = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const dirent of dirents) {
        if (hits.length >= SEARCH_MAX_HITS || scanned >= SEARCH_MAX_FILES) return
        if (dirent.isDirectory()) {
          if (IGNORED_DIRS.has(dirent.name)) continue
          await walk(join(dir, dirent.name), relDir === '' ? dirent.name : `${relDir}/${dirent.name}`)
          continue
        }
        if (!dirent.isFile()) continue
        const full = join(dir, dirent.name)
        let info
        try {
          info = await stat(full)
        } catch {
          continue
        }
        if (info.size > SEARCH_MAX_FILE_BYTES) continue
        scanned++
        let buffer
        try {
          buffer = await readFile(full)
        } catch {
          continue
        }
        if (looksBinary(buffer)) continue
        const text = new TextDecoder('utf-8').decode(buffer)
        const lines = text.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]!.toLowerCase().includes(lowered)) {
            hits.push({
              path: relDir === '' ? dirent.name : `${relDir}/${dirent.name}`,
              line: i + 1,
              preview: lines[i]!.trim().slice(0, 200)
            })
            if (hits.length >= SEARCH_MAX_HITS) return
          }
        }
      }
    }

    await walk(root.path, '')
    return hits
  }

  /** The absolute path of a file, for tools that take a path (static analysis). */
  async absolutePath(rootId: string, rel: string): Promise<string> {
    return (await this.resolveExisting(rootId, rel)).real
  }
}
