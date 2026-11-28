import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, glob, lstat, mkdir, open, readFile, readdir, readlink, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { MAX_RESULT_CHARS } from './output'
import { secretFileReason, secretPathReason } from './policy'

/** A failure the model should see as the tool's result. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}

/** Directories that are noise for recursive search; a search rooted inside one still works. */
const NOISE_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn'])
const DEFAULT_READ_LINES = 2000
const MAX_LINE_CHARS = 2000
const MAX_LIST_ENTRIES = 2000
const MAX_GLOB_RESULTS = 1000
const DEFAULT_GREP_LIMIT = 500
const GREP_MAX_FILE_BYTES = 64 * 1024 * 1024
const GREP_LINE_CHARS = 500
/** Files up to this size get their previous version saved before an agent write changes them. */
const MAX_BACKUP_BYTES = 50 * 1024 * 1024

/**
 * Resolves a path the model gave: `~` is the home folder, relative paths are
 * relative to the working directory, and on Windows the `/c/…` (Git Bash) and
 * `/mnt/c/…` (WSL) spellings map to `C:\…`.
 */
export function resolvePath(input: string, cwd: string): string {
  let path = input.trim()
  if (path.length === 0) throw new ToolError('The path is empty.')
  if (path.length >= 2 && ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'")))) path = path.slice(1, -1)
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) path = join(homedir(), path.slice(1))
  if (process.platform === 'win32') {
    const posixDrive = /^\/(?:mnt\/)?([a-zA-Z])(?=\/|$)/.exec(path)
    if (posixDrive) path = `${posixDrive[1]!.toUpperCase()}:\\${path.slice(posixDrive[0].length + 1)}`
  }
  return resolve(cwd, path)
}

function isBinary(sample: Buffer): boolean {
  return sample.includes(0)
}

async function readSample(path: string, bytes = 8192): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function describeFsError(error: unknown, path: string): never {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT') throw new ToolError(`${path} does not exist.`)
  if (code === 'EACCES' || code === 'EPERM') throw new ToolError(`The operating system denied access to ${path} (${code}).`)
  if (code === 'EISDIR') throw new ToolError(`${path} is a directory.`)
  if (code === 'ENOTDIR') throw new ToolError(`A part of ${path} is not a directory.`)
  if (code === 'EBUSY') throw new ToolError(`${path} is locked by another process (EBUSY).`)
  throw new ToolError(error instanceof Error ? error.message : String(error))
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/* ───────────── read_file ───────────── */

/** Refuses a credential file before it is opened, following symbolic links to its real target. */
async function assertNotSecret(path: string): Promise<void> {
  const reason = await secretFileReason(path)
  if (reason) {
    throw new ToolError(
      `${path} is not available to the agent: ${reason}. Credential files are protected. If the user wants you to work with a value in it, ask them to describe what it holds, or read a template such as .env.example instead.`
    )
  }
}

/**
 * Reads a page of a text file. A page ends at `limit` lines or at `maxChars`
 * characters, whichever comes first, so one read always fits the context it
 * goes into; the result says where to continue.
 */
export async function readFileTool(path: string, offset: number | undefined, limit: number | undefined, maxChars = MAX_RESULT_CHARS): Promise<string> {
  await assertNotSecret(path)
  let info
  try {
    info = await stat(path)
  } catch (error) {
    describeFsError(error, path)
  }
  if (info.isDirectory()) throw new ToolError(`${path} is a directory. Use list_directory to see what it contains.`)
  if (info.size === 0) return `(${path} is empty)`
  const sample = await readSample(path).catch((error) => describeFsError(error, path))
  if (isBinary(sample)) {
    return `${path} is a binary file (${formatSize(info.size)}). Use run_command to inspect it (for example a hex dump, \`file\`, or a format-specific tool).`
  }

  const start = Math.max(1, offset ?? 1)
  const count = Math.max(1, limit ?? DEFAULT_READ_LINES)
  const lines: string[] = []
  let lineNumber = 0
  let more = false
  let chars = 0
  let budgetReached = false
  // Room is left for the closing note, so a page with its note fits `maxChars`.
  const budget = Math.max(200, maxChars - 200)
  const stream = createReadStream(path, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const raw of reader) {
      lineNumber++
      if (lineNumber < start) continue
      if (lines.length >= count) {
        more = true
        break
      }
      let line = lineNumber === 1 ? raw.replace(/^\uFEFF/, '') : raw
      if (line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS)}… [line truncated, ${line.length} characters]`
      const numbered = `${String(lineNumber).padStart(6)}\t${line}`
      if (lines.length > 0 && chars + numbered.length + 1 > budget) {
        more = true
        budgetReached = true
        break
      }
      lines.push(numbered)
      chars += numbered.length + 1
    }
  } catch (error) {
    describeFsError(error, path)
  } finally {
    reader.close()
    stream.destroy()
  }
  if (lines.length === 0) return `${path} has ${lineNumber} line${lineNumber === 1 ? '' : 's'}; offset ${start} is past the end.`
  const next = start + lines.length
  if (budgetReached) {
    return `${lines.join('\n')}\n\n(This page stopped at ${maxChars} characters; the file is ${formatSize(info.size)}. Read again with offset=${next} to continue.)`
  }
  return more ? `${lines.join('\n')}\n\n(More lines follow. Read again with offset=${next} to continue.)` : lines.join('\n')
}

/* ───────────── Previous versions ───────────── */

/**
 * Copies a file the agent is about to change into `backupDir`, so the change
 * can be undone by the user or by the agent itself. Returns the copy's path and
 * a sentence for the tool result naming it.
 */
export async function savePreviousVersion(path: string, backupDir: string | undefined): Promise<{ note: string; path?: string }> {
  if (!backupDir) return { note: '' }
  try {
    const info = await stat(path)
    if (!info.isFile()) return { note: '' }
    if (info.size > MAX_BACKUP_BYTES) return { note: ` The previous version (${formatSize(info.size)}) was not saved: larger than ${formatSize(MAX_BACKUP_BYTES)}.` }
    await mkdir(backupDir, { recursive: true, mode: 0o700 })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = join(backupDir, `${stamp}-${randomBytes(2).toString('hex')}-${basename(path)}`)
    await copyFile(path, target)
    return { note: ` Previous version saved at ${target}.`, path: target }
  } catch (error) {
    return { note: ` The previous version could not be saved (${error instanceof Error ? error.message : String(error)}).` }
  }
}

/* ───────────── write_file ───────────── */

/** What a write or edit did, beyond the text the model sees. */
export interface FileWriteResult {
  output: string
  /** The copy of the previous content, when one was kept. */
  backupPath?: string
  /** The file did not exist before this write. */
  created: boolean
}

export async function writeFileTool(path: string, content: string, backupDir?: string): Promise<FileWriteResult> {
  await assertNotSecret(path)
  let existed = false
  try {
    const info = await stat(path)
    if (info.isDirectory()) throw new ToolError(`${path} is a directory.`)
    existed = true
  } catch (error) {
    if (error instanceof ToolError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') describeFsError(error, path)
  }
  const saved = existed ? await savePreviousVersion(path, backupDir) : { note: '' }
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, 'utf8')
  } catch (error) {
    describeFsError(error, path)
  }
  const bytes = Buffer.byteLength(content, 'utf8')
  const lines = content.length === 0 ? 0 : content.split('\n').length
  return {
    output: `${existed ? 'Overwrote' : 'Created'} ${path} (${lines} line${lines === 1 ? '' : 's'}, ${formatSize(bytes)}).${saved.note}`,
    created: !existed,
    ...(saved.path ? { backupPath: saved.path } : {})
  }
}

/* ───────────── edit_file ───────────── */

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + needle.length)) count++
  return count
}

/** The result of an exact-text edit: the new content, how many occurrences were replaced, and where the first one was. */
export interface ExactEdit {
  updated: string
  count: number
  index: number
}

/**
 * Replaces exact text the way `edit_file` and the memory tools do: one unique
 * occurrence, or every occurrence with `replaceAll`, on an LF or CRLF file.
 */
export function applyExactEdit(content: string, oldString: string, newString: string, replaceAll: boolean, path: string): ExactEdit {
  if (oldString === newString) throw new ToolError('old_string and new_string are identical; there is nothing to change.')
  let target = oldString
  let replacement = newString
  let count = countOccurrences(content, target)
  // The model usually writes LF; match a CRLF file by converting both sides.
  if (count === 0 && content.includes('\r\n') && !oldString.includes('\r\n')) {
    target = oldString.replace(/\n/g, '\r\n')
    replacement = newString.replace(/\r?\n/g, '\r\n')
    count = countOccurrences(content, target)
  }
  if (count === 0) throw new ToolError(`old_string was not found in ${path}. Read the file again and copy the exact current text, including whitespace and indentation.`)
  if (count > 1 && !replaceAll) {
    throw new ToolError(`old_string occurs ${count} times in ${path}. Include more surrounding lines to make it unique, or set replace_all to true to change every occurrence.`)
  }
  const index = content.indexOf(target)
  // Slicing, not String.replace: replacement text containing `$&` or `$1` must stay literal.
  const updated = replaceAll ? content.split(target).join(replacement) : content.slice(0, index) + replacement + content.slice(index + target.length)
  return { updated, count, index }
}

/** A few numbered lines around an edit, so the model can confirm it landed as intended. */
export function snippetAround(content: string, index: number, length: number): string {
  const lines = content.split('\n')
  const firstLine = content.slice(0, index).split('\n').length
  const lastLine = content.slice(0, index + length).split('\n').length
  const from = Math.max(1, firstLine - 3)
  const to = Math.min(lines.length, lastLine + 3, from + 40)
  const shown: string[] = []
  for (let line = from; line <= to; line++) shown.push(`${String(line).padStart(6)}\t${(lines[line - 1] ?? '').replace(/\r$/, '')}`)
  return shown.join('\n')
}

export async function editFileTool(path: string, oldString: string, newString: string, replaceAll: boolean, backupDir?: string): Promise<FileWriteResult> {
  await assertNotSecret(path)
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && oldString === '') {
      const written = await writeFileTool(path, newString, backupDir)
      return { ...written, output: `Created ${path} with the new content.${written.backupPath ? ` Previous version saved at ${written.backupPath}.` : ''}` }
    }
    describeFsError(error, path)
  }
  if (oldString === '') {
    if (content.length > 0) throw new ToolError(`${path} already has content. Give the exact text to replace in old_string, or use write_file to replace the whole file.`)
    const written = await writeFileTool(path, newString, backupDir)
    return { ...written, output: `Wrote the new content into the empty file ${path}.${written.backupPath ? ` Previous version saved at ${written.backupPath}.` : ''}` }
  }

  const edit = applyExactEdit(content, oldString, newString, replaceAll, path)
  const saved = await savePreviousVersion(path, backupDir)
  try {
    await writeFile(path, edit.updated, 'utf8')
  } catch (error) {
    describeFsError(error, path)
  }
  const summary = `Edited ${path}: replaced ${edit.count} occurrence${edit.count === 1 ? '' : 's'}.${saved.note}`
  return {
    output: `${summary}\n\n${snippetAround(edit.updated, edit.index, newString.length)}`,
    created: false,
    ...(saved.path ? { backupPath: saved.path } : {})
  }
}

/* ───────────── list_directory ───────────── */

export async function listDirectoryTool(path: string): Promise<string> {
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') throw new ToolError(`${path} is a file, not a directory. Use read_file to read it.`)
    describeFsError(error, path)
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
  const lines: string[] = []
  for (const entry of entries.slice(0, MAX_LIST_ENTRIES)) {
    const full = join(path, entry.name)
    if (entry.isDirectory()) lines.push(`${entry.name}/`)
    else if (entry.isSymbolicLink()) {
      const target = await readlink(full).catch(() => '?')
      lines.push(`${entry.name} -> ${target}`)
    } else {
      const size = await lstat(full).then((info) => formatSize(info.size), () => '?')
      lines.push(`${entry.name}  (${size})`)
    }
  }
  if (entries.length === 0) return `${path} is empty.`
  const header = `${path} — ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`
  const more = entries.length > MAX_LIST_ENTRIES ? `\n… and ${entries.length - MAX_LIST_ENTRIES} more. Use glob or run_command to narrow the listing.` : ''
  return `${header}\n${lines.join('\n')}${more}`
}

/* ───────────── glob ───────────── */

const MAGIC = /[*?[\]{}()!]/

/** Splits an absolute pattern into the directory to search from and the rest of the pattern. */
function splitPattern(pattern: string, base: string): { cwd: string; pattern: string } {
  const normalized = process.platform === 'win32' ? pattern.replace(/\\/g, '/') : pattern
  if (!isAbsolute(normalized)) return { cwd: base, pattern: normalized }
  const segments = normalized.split('/')
  const fixed: string[] = []
  while (segments.length > 1 && !MAGIC.test(segments[0]!)) fixed.push(segments.shift()!)
  const root = fixed.join('/') || '/'
  return { cwd: process.platform === 'win32' && /^[a-zA-Z]:$/.test(root) ? `${root}/` : root, pattern: segments.join('/') }
}

export async function globTool(pattern: string, base: string, signal: AbortSignal, offset = 0): Promise<string> {
  const split = splitPattern(pattern, base)
  const wantsNoise = [...NOISE_DIRS].some((dir) => split.pattern.includes(dir))
  const matches: Array<{ path: string; mtime: number }> = []
  let total = 0
  try {
    for await (const match of glob(split.pattern, {
      cwd: split.cwd,
      exclude: wantsNoise ? undefined : (name: string) => NOISE_DIRS.has(basename(name))
    })) {
      if (signal.aborted) break
      const full = resolve(split.cwd, match)
      if (secretPathReason(full)) continue
      total++
      const mtime = await stat(full).then((info) => info.mtimeMs, () => 0)
      matches.push({ path: full, mtime })
    }
  } catch (error) {
    describeFsError(error, split.cwd)
  }
  if (matches.length === 0) return `No files match ${pattern} in ${split.cwd}.`
  if (offset >= total) return `${total} file${total === 1 ? '' : 's'} match ${pattern}; offset ${offset} is past the end.`
  matches.sort((a, b) => b.mtime - a.mtime)
  const shown = matches.slice(offset, offset + MAX_GLOB_RESULTS).map((match) => match.path)
  const rest = total - offset - shown.length
  const more = rest > 0 ? `\n… ${rest} more matches (${total} in total). Continue with offset=${offset + shown.length}, or use a narrower pattern.` : ''
  return `${shown.join('\n')}${more}`
}

/* ───────────── grep ───────────── */

export interface GrepOptions {
  pattern: string
  path: string
  glob?: string
  caseInsensitive: boolean
  outputMode: 'content' | 'files_with_matches' | 'count'
  context: number
  headLimit?: number
  /** Results to skip, for paging through a long result list. */
  offset?: number
  multiline: boolean
}

/** Every file under `root`, skipping noise folders, symbolic links and unreadable folders. */
export async function* walk(root: string, signal: AbortSignal): AsyncGenerator<string> {
  const pending = [root]
  while (pending.length > 0) {
    if (signal.aborted) return
    const dir = pending.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue // Unreadable folders are skipped, as grep -r does.
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const subdirs: string[] = []
    for (const entry of entries) {
      const full = join(dir, entry.name)
      // Symbolic links are not followed, so cycles cannot trap the walk.
      if (entry.isDirectory()) {
        if (!NOISE_DIRS.has(entry.name)) subdirs.push(full)
      } else if (entry.isFile()) {
        yield full
      }
    }
    // Reversed onto the stack so folders are visited in name order.
    for (const sub of subdirs.reverse()) pending.push(sub)
  }
}

function globMatches(file: string, root: string, pattern: string): boolean {
  const rel = relative(root, file).split(sep).join('/')
  return matchesGlob(rel, pattern) || matchesGlob(basename(file), pattern)
}

export async function grepTool(options: GrepOptions, signal: AbortSignal): Promise<string> {
  await assertNotSecret(options.path)
  let regex: RegExp
  try {
    regex = new RegExp(options.pattern, `${options.caseInsensitive ? 'i' : ''}${options.multiline ? 'gms' : ''}`)
  } catch (error) {
    throw new ToolError(`The pattern is not a valid JavaScript regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
  let rootInfo
  try {
    rootInfo = await stat(options.path)
  } catch (error) {
    describeFsError(error, options.path)
  }
  const files: AsyncIterable<string> | string[] = rootInfo.isFile() ? [options.path] : walk(options.path, signal)
  const root = rootInfo.isFile() ? dirname(options.path) : options.path
  const offset = options.offset ?? 0
  // Results are collected through the requested page; skipped ones are dropped after.
  const limit = offset + (options.headLimit ?? DEFAULT_GREP_LIMIT)
  const out: string[] = []
  let truncated = false
  let matchedFiles = 0

  for await (const file of files) {
    if (signal.aborted || truncated) break
    if (secretPathReason(file)) continue
    if (options.glob && !globMatches(file, root, options.glob)) continue
    let content: string
    try {
      const info = await stat(file)
      if (info.size > GREP_MAX_FILE_BYTES) continue
      const data = await readFile(file)
      if (isBinary(data.subarray(0, 8192))) continue
      content = data.toString('utf8')
    } catch {
      continue
    }

    if (options.multiline) {
      regex.lastIndex = 0
      const found = [...content.matchAll(regex)]
      if (found.length === 0) continue
      matchedFiles++
      if (options.outputMode === 'files_with_matches') out.push(file)
      else if (options.outputMode === 'count') out.push(`${file}:${found.length}`)
      else {
        for (const match of found) {
          const line = content.slice(0, match.index).split('\n').length
          out.push(`${file}:${line}:${match[0].slice(0, GREP_LINE_CHARS * 4)}`)
          if (out.length >= limit) break
        }
      }
    } else {
      const lines = content.split(/\r?\n/)
      // A final newline ends the last line; it does not start another one.
      if (lines.length > 1 && lines.at(-1) === '') lines.pop()
      const hits: number[] = []
      for (let index = 0; index < lines.length; index++) if (regex.test(lines[index]!)) hits.push(index)
      if (hits.length === 0) continue
      matchedFiles++
      if (options.outputMode === 'files_with_matches') out.push(file)
      else if (options.outputMode === 'count') out.push(`${file}:${hits.length}`)
      else {
        const shown = new Set<number>()
        let previous = -2
        for (const hit of hits) {
          for (let index = Math.max(0, hit - options.context); index <= Math.min(lines.length - 1, hit + options.context); index++) {
            if (shown.has(index)) continue
            if (options.context > 0 && previous >= 0 && index > previous + 1) out.push('--')
            shown.add(index)
            previous = index
            const text = lines[index]!.length > GREP_LINE_CHARS ? `${lines[index]!.slice(0, GREP_LINE_CHARS)}…` : lines[index]!
            out.push(`${file}${index === hit ? ':' : '-'}${index + 1}${index === hit ? ':' : '-'}${text}`)
          }
          if (out.length >= limit) break
        }
      }
    }
    if (out.length >= limit) truncated = true
  }

  if (out.length === 0) return `No matches for /${options.pattern}/ in ${options.path}.`
  if (offset >= out.length) return `${out.length} result${out.length === 1 ? '' : 's'} in total; offset ${offset} is past the end.`
  const shown = out.slice(offset, limit)
  const range = offset > 0 ? ` (results ${offset + 1}–${offset + shown.length})` : ''
  const note = truncated
    ? `\n\n(Stopped at ${limit} results${range}. Continue with offset=${limit}, narrow the search with path or glob, or raise head_limit.)`
    : offset > 0
      ? `\n\n(Results ${offset + 1}–${offset + shown.length}; nothing follows.)`
      : ''
  const header = options.outputMode === 'content' ? '' : `${matchedFiles} file${matchedFiles === 1 ? '' : 's'}${truncated ? ' so far' : ''}\n`
  return `${header}${shown.join('\n')}${note}`
}
