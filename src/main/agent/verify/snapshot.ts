import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathKey } from './paths'

/**
 * Snapshots of a project's working tree, for telling what changed and whether
 * evidence still describes the current state. This is what the project looks
 * like on disk, not what the transcript says was done: a change made by a
 * shell command, a code generator or another program is seen the same way as
 * one made with a file tool.
 *
 * In a git repository the snapshot is `git status` (every modified, added,
 * deleted and untracked file, with its size and modification time) plus HEAD,
 * so ignored build output never counts as a change. Elsewhere a bounded scan
 * of the folder stands in.
 */

export interface Snapshot {
  root: string
  tracking: 'git' | 'scan'
  /** HEAD commit, for git. */
  head?: string
  /** pathKey(absolute path) → signature. */
  entries: Map<string, { path: string; signature: string; status?: string }>
  /** The scan stopped early (too many files or too long); changes beyond it are not seen. */
  partial: boolean
  /** A digest of the whole snapshot: equal digests mean the same state. */
  digest: string
  takenAt: number
}

export interface FileChange {
  path: string
  change: 'added' | 'modified' | 'deleted'
}

/** Most files a snapshot records; beyond this it is partial. */
const MAX_ENTRIES = 20_000
/** Longest a folder scan may take. */
const SCAN_BUDGET_MS = 3_000
/** Folders that hold dependencies, caches and generated output, never sources. */
const SCAN_SKIP = new Set([
  '.git', '.hg', '.svn', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.venv', 'venv',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache', '.gradle', '.idea', '.vs', '.vscode-test', 'target', 'obj', 'coverage', '.nyc_output', '.roar'
])

interface GitResult {
  stdout: Buffer
  code: number
}

function git(gitPath: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      gitPath,
      args,
      // Optional locks off: a snapshot must never take the index lock from the user's own git commands.
      { cwd, env: { ...env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 60_000, windowsHide: true, signal },
      (error, stdout) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? Number((error as { code: number }).code) : -1) : 0
        resolve({ stdout: stdout ?? Buffer.alloc(0), code })
      }
    )
  })
}

function digestOf(head: string | undefined, entries: Snapshot['entries']): string {
  const hash = createHash('sha256')
  hash.update(head ?? '-')
  for (const key of [...entries.keys()].sort()) hash.update(`\0${key}\0${entries.get(key)!.signature}`)
  return hash.digest('hex').slice(0, 32)
}

async function signature(path: string): Promise<string> {
  try {
    const info = await lstat(path)
    return `${info.size}:${Math.round(info.mtimeMs * 1000)}`
  } catch {
    return 'gone'
  }
}

export interface SnapshotOptions {
  /** git executable, when installed. */
  git?: string | null
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
}

/** The repository top-level of `dir`, or null when it is not in a git work tree. */
export async function gitTopLevel(dir: string, options: SnapshotOptions): Promise<string | null> {
  if (!options.git) return null
  const result = await git(options.git, ['rev-parse', '--show-toplevel'], dir, options.env, options.signal)
  if (result.code !== 0) return null
  const top = result.stdout.toString('utf8').trim()
  return top.length > 0 ? join(top) : null
}

async function gitSnapshot(root: string, top: string, options: SnapshotOptions): Promise<Snapshot | null> {
  const gitPath = options.git!
  const [headResult, statusResult] = await Promise.all([
    git(gitPath, ['rev-parse', '-q', '--verify', 'HEAD'], root, options.env, options.signal),
    git(gitPath, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', '.'], root, options.env, options.signal)
  ])
  if (statusResult.code !== 0) return null
  const head = headResult.code === 0 ? headResult.stdout.toString('utf8').trim() : undefined
  const entries: Snapshot['entries'] = new Map()
  let partial = false
  let records = statusResult.stdout.toString('utf8').split('\0').filter((record) => record.length > 3)
  if (records.length > MAX_ENTRIES) {
    partial = true
    records = records.slice(0, MAX_ENTRIES)
  }
  // Signatures are read in parallel batches; a long status list is slow one file at a time.
  for (let start = 0; start < records.length; start += 64) {
    const batch = records.slice(start, start + 64).map(async (record) => {
      const status = record.slice(0, 2)
      // Porcelain paths are relative to the repository top, whatever the cwd.
      const path = join(top, record.slice(3))
      return { key: pathKey(path), path, status, signature: `${status}|${await signature(path)}` }
    })
    for (const entry of await Promise.all(batch)) entries.set(entry.key, { path: entry.path, status: entry.status, signature: entry.signature })
  }
  return { root, tracking: 'git', head, entries, partial, digest: digestOf(head, entries), takenAt: Date.now() }
}

async function scanSnapshot(root: string, signal?: AbortSignal): Promise<Snapshot> {
  const entries: Snapshot['entries'] = new Map()
  const deadline = Date.now() + SCAN_BUDGET_MS
  let partial = false
  const pending = [root]
  while (pending.length > 0) {
    if (signal?.aborted || Date.now() > deadline || entries.size >= MAX_ENTRIES) {
      partial = true
      break
    }
    const dir = pending.pop()!
    let names
    try {
      names = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of names) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SCAN_SKIP.has(entry.name)) pending.push(path)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          const info = await stat(path)
          entries.set(pathKey(path), { path, signature: `${info.size}:${Math.round(info.mtimeMs * 1000)}` })
        } catch {
          // Removed while scanning.
        }
      }
    }
  }
  return { root, tracking: 'scan', entries, partial, digest: digestOf(undefined, entries), takenAt: Date.now() }
}

/** A snapshot of `root`: git status when it is in a repository, otherwise a bounded scan. */
export async function takeSnapshot(root: string, gitTop: string | null, options: SnapshotOptions): Promise<Snapshot> {
  if (gitTop && options.git) {
    const snapshot = await gitSnapshot(root, gitTop, options)
    if (snapshot) return snapshot
  }
  return scanSnapshot(root, options.signal)
}

/**
 * Files whose state differs between two snapshots of the same project. For
 * git, a commit made in between also contributes the files it changed.
 */
export async function diffSnapshots(before: Snapshot, after: Snapshot, options: SnapshotOptions, gitTop?: string | null): Promise<FileChange[]> {
  const changes = new Map<string, FileChange>()
  const keys = new Set([...before.entries.keys(), ...after.entries.keys()])
  for (const key of keys) {
    const a = before.entries.get(key)
    const b = after.entries.get(key)
    if (a && b && a.signature === b.signature) continue
    const path = (b ?? a)!.path
    let change: FileChange['change']
    if (before.tracking === 'git') {
      const status = b?.status ?? ''
      // A file that went back to its committed content (or was committed) leaves the status list.
      if (!b) change = 'modified'
      else if (status.includes('D') || b.signature.endsWith('|gone')) change = 'deleted'
      else if (!a && (status === '??' || status.startsWith('A'))) change = 'added'
      else change = 'modified'
    } else {
      change = !a ? 'added' : !b ? 'deleted' : 'modified'
    }
    changes.set(key, { path, change })
  }
  if (before.tracking === 'git' && after.tracking === 'git' && before.head && after.head && before.head !== after.head && options.git && gitTop) {
    const result = await git(options.git, ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', before.head, after.head, '--', '.'], before.root, options.env, options.signal)
    if (result.code === 0) {
      for (const rel of result.stdout.toString('utf8').split('\0').filter(Boolean)) {
        const path = join(gitTop, rel)
        const key = pathKey(path)
        if (!changes.has(key)) changes.set(key, { path, change: 'modified' })
      }
    }
  }
  return [...changes.values()]
}
