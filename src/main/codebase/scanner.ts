import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ExclusionReason, ExclusionRules } from './exclusions'

/** A file the index may hold, with what a change check needs. */
export interface ScannedFile {
  /** Relative to the workspace, with forward slashes. */
  rel: string
  size: number
  mtimeMs: number
}

export interface ScanResult {
  files: ScannedFile[]
  /** Files and folders left out, by reason. A folder counts once, not per file in it. */
  excluded: Partial<Record<ExclusionReason, number>>
  /** The scan stopped at `maxFiles`. */
  limited: boolean
  /** Directories that could not be read ('' is the root) and listed files that could not be stat'ed. The index keeps what it holds there instead of calling it deleted. */
  unverified: string[]
}

export interface ScanOptions {
  signal: AbortSignal
  maxFiles: number
  /** Called every few hundred entries with the number of files found so far. */
  onProgress?: (found: number) => void
}

/** Lets other work run between folders of a long scan. */
const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/**
 * Walks a workspace in name order, entering only folders the rules allow and
 * never following symbolic links, so nothing outside the workspace is read.
 * Nested ignore files are loaded as their folders are entered.
 */
export async function scanWorkspace(root: string, rules: ExclusionRules, options: ScanOptions): Promise<ScanResult> {
  const files: ScannedFile[] = []
  const excluded: ScanResult['excluded'] = {}
  const count = (reason: ExclusionReason): void => {
    excluded[reason] = (excluded[reason] ?? 0) + 1
  }
  let limited = false
  let visited = 0
  const unverified: string[] = []
  const pending: string[] = ['']
  while (pending.length > 0) {
    if (options.signal.aborted) throw options.signal.reason ?? new Error('aborted')
    const relDir = pending.pop()!
    await rules.enterDirectory(relDir)
    let entries
    try {
      entries = await readdir(relDir === '' ? root : join(root, ...relDir.split('/')), { withFileTypes: true })
    } catch {
      count('unreadable')
      unverified.push(relDir)
      continue
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const subdirs: string[] = []
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const reason = rules.directory(rel)
        if (reason) count(reason)
        else subdirs.push(rel)
        continue
      }
      if (!entry.isFile()) continue
      if (files.length >= options.maxFiles) {
        limited = true
        break
      }
      let info
      try {
        info = await lstat(join(root, ...rel.split('/')))
      } catch {
        count('unreadable')
        unverified.push(rel)
        continue
      }
      const reason = rules.file(rel, info.size)
      if (reason) {
        count(reason)
        continue
      }
      files.push({ rel, size: info.size, mtimeMs: info.mtimeMs })
      if (++visited % 500 === 0) {
        options.onProgress?.(files.length)
        await yieldToLoop()
      }
    }
    if (limited) break
    for (const sub of subdirs.reverse()) pending.push(sub)
  }
  options.onProgress?.(files.length)
  return { files, excluded, limited, unverified }
}
