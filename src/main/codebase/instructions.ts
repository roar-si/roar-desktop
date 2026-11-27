import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import picomatch from 'picomatch'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import type { InstructionCreateRequest } from '@shared/ipc'
import type { AppliedInstruction, ChatRequestMessage, InstructionActivation, InstructionExplanation, InstructionReport, InstructionSourceInfo } from '@shared/schemas'
import { resolvePath } from '../agent/files'
import { leavesBase } from '../agent/verify/paths'
import type { Logger } from '../logger'
import { ExclusionRules } from './exclusions'
import { sha256 } from './merkle'

/**
 * Project instructions: files in the workspace that tell agents how to work
 * there. Two kinds are read:
 *
 * - `AGENTS.md` (the open format many agents read). The one at the workspace
 *   root always applies; one in a subfolder applies to work inside that folder.
 * - `.roar/rules/**\/*.md`, Roar's scoped rules, with optional YAML frontmatter:
 *   `alwaysApply: true` (always), `globs` (when matching files are worked on),
 *   or only a `description` (loaded when the agent asks for it). A rule with no
 *   frontmatter always applies; one whose frontmatter sets none of the three
 *   is manual. A `.roar/rules` folder inside a subfolder scopes its rules to
 *   that subfolder.
 *
 * Files are read from disk for every request (re-read when their size or time
 * stamp changes), so the agent never works from a stale copy, and their text is
 * never stored in the chat. Precedence is deterministic: general before
 * specific (by folder depth, then AGENTS.md before always-on rules before
 * glob rules before requested rules, then by path); the later one wins.
 */

const PRECEDENCE =
  'Instructions apply from general to specific: a file in a deeper folder comes after one above it, and within a folder AGENTS.md comes first, then always-on rules, rules for matching files, and rules loaded on request (each group by path). Where two conflict, the later one wins. The user\'s own messages in a conversation, and the chat\'s system prompt, take precedence over every file.'

/** Characters of one file given to the model; the rest is left out with a note. */
const MAX_FILE_CHARS = 32_000
/** Characters of all applied files together; the most specific are kept first. */
export const MAX_TOTAL_CHARS = 96_000
/** Folders searched for instruction files, and files listed, at most. */
const MAX_DIRECTORIES = 20_000
const MAX_FILES = 200
/** A full rediscovery runs at least this often even without file events. */
const REDISCOVER_MS = 5 * 60_000

export interface InstructionFile {
  /** Relative to the workspace, with forward slashes. */
  path: string
  kind: 'agents' | 'rule'
  activation: InstructionActivation
  /** The folder the file's scope is relative to ('' is the workspace root). */
  scope: string
  globs: string[]
  description: string | null
  /** Text given to the model (without frontmatter), cut at MAX_FILE_CHARS. */
  body: string
  bytes: number
  truncated: boolean
  hash: string
  mtimeMs: number
  error: string | null
  /** 1-based position in precedence order. */
  order: number
}

/** What the conversation has touched, which decides the scoped files that apply. */
export interface InstructionContext {
  /** Workspace-relative paths the agent read, changed, listed or searched, and paths named in user messages. */
  touched: string[]
  /** Workspace-relative instruction paths the agent loaded with load_instructions. */
  requested: string[]
}

export interface AppliedFile {
  file: InstructionFile
  reason: string
  /** Not given to the model because the budget was spent on more specific files. */
  omitted: boolean
}

const KIND_RANK: Record<InstructionActivation, number> = { always: 1, directory: 1, glob: 2, requested: 3, manual: 4 }

function depth(scope: string): number {
  return scope === '' ? 0 : scope.split('/').length
}

function inside(path: string, scope: string): boolean {
  return scope === '' || path === scope || path.startsWith(`${scope}/`)
}

function toRelative(root: string, absolute: string): string | null {
  const rel = relative(root, absolute)
  if (rel === '') return ''
  if (leavesBase(rel)) return null
  return rel.split(sep).join('/')
}

interface Frontmatter {
  description: string | null
  globs: string[]
  alwaysApply: boolean | null
  present: boolean
}

/** Splits YAML frontmatter from a rule's body; throws with a readable message when it is malformed. */
export function parseFrontmatter(text: string): { frontmatter: Frontmatter; body: string } {
  const normalized = text.replace(/^﻿/, '')
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized)
  if (!match) return { frontmatter: { description: null, globs: [], alwaysApply: null, present: false }, body: normalized }
  let data: unknown
  try {
    data = parseYaml(match[1]!) ?? {}
  } catch (error) {
    throw new Error(`the frontmatter is not valid YAML (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`)
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new Error('the frontmatter must be a set of key: value pairs')
  const record = data as Record<string, unknown>
  const description = record['description']
  if (description !== undefined && description !== null && typeof description !== 'string') throw new Error('description must be text')
  const alwaysApply = record['alwaysApply']
  if (alwaysApply !== undefined && alwaysApply !== null && typeof alwaysApply !== 'boolean') throw new Error('alwaysApply must be true or false')
  const rawGlobs = record['globs']
  let globs: string[] = []
  if (typeof rawGlobs === 'string') globs = rawGlobs.split(',')
  else if (Array.isArray(rawGlobs)) {
    if (rawGlobs.some((item) => typeof item !== 'string')) throw new Error('globs must be text or a list of text')
    globs = rawGlobs as string[]
  } else if (rawGlobs !== undefined && rawGlobs !== null) throw new Error('globs must be text or a list of text')
  globs = globs.map((glob) => glob.trim()).filter((glob) => glob.length > 0)
  for (const glob of globs) {
    try {
      picomatch(glob)
    } catch {
      throw new Error(`the glob "${glob}" is not valid`)
    }
  }
  return {
    frontmatter: { description: typeof description === 'string' && description.trim() !== '' ? description.trim() : null, globs, alwaysApply: typeof alwaysApply === 'boolean' ? alwaysApply : null, present: true },
    body: normalized.slice(match[0].length)
  }
}

function matcher(glob: string): (path: string) => boolean {
  return picomatch(glob, { dot: true, nocase: process.platform !== 'linux', basename: !glob.includes('/') })
}

/** When a file applies, in a sentence for the user and the model. */
function describeWhen(file: Pick<InstructionFile, 'activation' | 'scope' | 'globs' | 'description' | 'error'>): string {
  if (file.error) return `Not used: ${file.error}.`
  const where = file.scope === '' ? '' : ` inside ${file.scope}/`
  switch (file.activation) {
    case 'always':
      return 'Always applies.'
    case 'directory':
      return `Applies when the agent works${where}.`
    case 'glob':
      return `Applies when the agent works on files${where} matching ${file.globs.join(', ')}.`
    case 'requested':
      return `Loaded when the agent asks for it: ${file.description ?? ''}`.trim()
    case 'manual':
      return 'Manual: loaded only when the agent is asked to load it.'
  }
}

/**
 * The instruction files of one workspace. Discovery (a walk for AGENTS.md and
 * `.roar/rules`) is cached until a file event says it is stale; every `load`
 * re-checks each known file on disk and re-reads the ones that changed.
 */
export class InstructionSet {
  private discovered: string[] | null = null
  private discoveredAt = 0
  /** Counts invalidations, so a load that an invalidation overtook does not keep its stale discovery. */
  private generation = 0
  private readonly cache = new Map<string, InstructionFile>()
  private files: InstructionFile[] = []
  private note: string | null = null

  constructor(
    readonly root: string,
    private readonly log: Logger
  ) {}

  /** Marks discovery stale after a file event that may add or remove an instruction file. */
  invalidate(): void {
    this.discovered = null
    this.generation += 1
  }

  /** Whether a changed workspace path can affect the instruction files. */
  static affects(rel: string, type: 'create' | 'update' | 'delete'): boolean {
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    if (name === 'AGENTS.md' || rel.includes('.roar/rules') || name === '.roar' || name === '.gitignore') return true
    // A folder that appears or disappears may hold instruction files; edits to known files are seen by their time stamps.
    return type !== 'update' && !name.includes('.')
  }

  /** The current instruction files in precedence order, checked against disk now. */
  async load(force = false): Promise<InstructionFile[]> {
    if (force) {
      this.discovered = null
      this.cache.clear()
    }
    // The discovery is read into a local once: a file event can invalidate it
    // while this load awaits the disk, and reading the field again afterwards
    // found null.
    const generation = this.generation
    let discovered = this.discovered
    if (discovered === null || Date.now() - this.discoveredAt > REDISCOVER_MS) {
      discovered = await this.discover()
      this.discoveredAt = Date.now()
    } else {
      // Files created at the root are found at once, even without file events.
      discovered = [...discovered]
      for (const path of await this.rootCandidates()) if (!discovered.includes(path)) discovered.push(path)
    }
    const files: InstructionFile[] = []
    for (const path of discovered) {
      const file = await this.read(path)
      if (file) files.push(file)
    }
    // An invalidation during this load means the discovery may already miss a
    // new file: keeping it would overwrite the invalidation, so the next load
    // rediscovers instead.
    if (this.generation === generation) this.discovered = files.map((file) => file.path)
    files.sort((a, b) => depth(a.scope) - depth(b.scope) || (a.kind === b.kind ? 0 : a.kind === 'agents' ? -1 : 1) || KIND_RANK[a.activation] - KIND_RANK[b.activation] || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    files.forEach((file, index) => (file.order = index + 1))
    this.files = files
    return files
  }

  private async rootCandidates(): Promise<string[]> {
    const found: string[] = []
    if (existsSync(join(this.root, 'AGENTS.md'))) found.push('AGENTS.md')
    found.push(...(await this.rulesUnder('')))
    return found
  }

  /** Every `.md` file under `<dir>/.roar/rules`, recursively. */
  private async rulesUnder(dir: string): Promise<string[]> {
    const base = dir === '' ? '.roar/rules' : `${dir}/.roar/rules`
    const found: string[] = []
    const pending = [base]
    while (pending.length > 0 && found.length < MAX_FILES) {
      const current = pending.pop()!
      let entries
      try {
        entries = await readdir(join(this.root, ...current.split('/')), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const rel = `${current}/${entry.name}`
        if (entry.isDirectory()) pending.push(rel)
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(rel)
      }
    }
    return found.sort()
  }

  /** Walks the workspace for instruction files, skipping dependency, build and git-ignored folders. */
  private async discover(): Promise<string[]> {
    const rules = new ExclusionRules(this.root, '')
    await rules.load()
    const found: string[] = []
    const pending = ['']
    let directories = 0
    this.note = null
    while (pending.length > 0) {
      if (++directories > MAX_DIRECTORIES) {
        this.note = `Only the first ${MAX_DIRECTORIES.toLocaleString('en-US')} folders were searched for instruction files.`
        break
      }
      const dir = pending.pop()!
      await rules.enterDirectory(dir)
      let entries
      try {
        entries = await readdir(dir === '' ? this.root : join(this.root, ...dir.split('/')), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const rel = dir === '' ? entry.name : `${dir}/${entry.name}`
        if (entry.isFile() && entry.name === 'AGENTS.md') found.push(rel)
        else if (entry.isDirectory()) {
          if (entry.name === '.roar') found.push(...(await this.rulesUnder(dir)))
          else {
            const reason = rules.directory(rel)
            // Index-only exclusions (.roarignore, Settings) do not hide instructions.
            if (reason === null || reason === 'roarignore' || reason === 'settings') pending.push(rel)
          }
        }
      }
      if (found.length >= MAX_FILES) {
        this.note = `Only the first ${MAX_FILES} instruction files are used.`
        break
      }
    }
    return found
  }

  /** Reads one file, or returns the cached copy when its size and time stamp are unchanged. */
  private async read(path: string): Promise<InstructionFile | null> {
    const absolute = join(this.root, ...path.split('/'))
    let info
    try {
      info = await stat(absolute)
    } catch {
      this.cache.delete(path)
      return null
    }
    if (!info.isFile()) return null
    const cached = this.cache.get(path)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.bytes === info.size) return { ...cached }
    let text: string
    try {
      text = await readFile(absolute, 'utf8')
    } catch (error) {
      this.log.warn(`instructions: could not read ${path}`, error instanceof Error ? error.message : String(error))
      return null
    }
    const isRule = path.startsWith('.roar/rules/') || path.includes('/.roar/rules/')
    const scope = isRule ? (path.startsWith('.roar/rules/') ? '' : path.slice(0, path.indexOf('/.roar/rules/'))) : path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    let activation: InstructionActivation = isRule ? (scope === '' ? 'always' : 'directory') : scope === '' ? 'always' : 'directory'
    let body = text.replace(/^﻿/, '')
    let globs: string[] = []
    let description: string | null = null
    let error: string | null = null
    if (isRule) {
      try {
        const parsed = parseFrontmatter(text)
        body = parsed.body
        globs = parsed.frontmatter.globs
        description = parsed.frontmatter.description
        if (parsed.frontmatter.alwaysApply === true) activation = scope === '' ? 'always' : 'directory'
        else if (globs.length > 0) activation = 'glob'
        else if (description) activation = 'requested'
        else if (parsed.frontmatter.present) activation = 'manual'
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure)
        activation = 'manual'
      }
    }
    // HTML comments are notes to the people editing the file (and Markdown never shows them), not instructions.
    body = body.replace(/<!--[\s\S]*?-->/g, '').trim()
    const truncated = body.length > MAX_FILE_CHARS
    if (error === null && body.length === 0) error = 'it has no instructions yet'
    const file: InstructionFile = {
      path,
      kind: isRule ? 'rule' : 'agents',
      activation,
      scope,
      globs,
      description,
      body: truncated ? body.slice(0, MAX_FILE_CHARS) : body,
      bytes: info.size,
      truncated,
      hash: sha256(text).slice(0, 16),
      mtimeMs: info.mtimeMs,
      error,
      order: 0
    }
    this.cache.set(path, file)
    return { ...file }
  }

  /** Which files apply in this context, in precedence order, with the reason for each. */
  applicable(files: InstructionFile[], context: InstructionContext): AppliedFile[] {
    const applied: Array<{ file: InstructionFile; reason: string }> = []
    const requested = new Set(context.requested)
    for (const file of files) {
      if (file.error) continue
      let reason: string | null = null
      if (requested.has(file.path)) reason = 'loaded by the agent'
      else if (file.activation === 'always') reason = file.scope === '' ? 'applies to the whole workspace' : `applies inside ${file.scope}/`
      else if (file.activation === 'directory') {
        const hit = context.touched.find((path) => inside(path, file.scope))
        if (hit !== undefined) reason = `applies inside ${file.scope}/ (${hit === file.scope ? 'the folder' : hit} was worked on)`
      } else if (file.activation === 'glob') {
        const tests = file.globs.map((glob) => ({ glob, test: matcher(glob) }))
        for (const path of context.touched) {
          if (!inside(path, file.scope)) continue
          const local = file.scope === '' ? path : path.slice(file.scope.length + 1)
          const match = tests.find((item) => item.test(local))
          if (match) {
            reason = `${path} matches ${match.glob}`
            break
          }
        }
      }
      if (reason) applied.push({ file, reason })
    }
    // The budget goes to the most specific files first; general ones that do not fit are named instead.
    let budget = MAX_TOTAL_CHARS
    const omitted = new Set<string>()
    for (const entry of [...applied].reverse()) {
      if (entry.file.body.length <= budget) budget -= entry.file.body.length
      else omitted.add(entry.file.path)
    }
    return applied.map((entry) => ({ ...entry, omitted: omitted.has(entry.file.path) }))
  }

  /** Which files apply to one path, and why the others do not. */
  explain(files: InstructionFile[], path: string): InstructionExplanation {
    const rel = normalizeInstructionPath(path)
    const applies: InstructionExplanation['applies'] = []
    const notApplied: InstructionExplanation['notApplied'] = []
    const result = new Map(this.applicable(files, { touched: [rel], requested: [] }).map((entry) => [entry.file.path, entry.reason]))
    for (const file of files) {
      const reason = result.get(file.path)
      if (reason) applies.push({ path: file.path, activation: file.activation, reason })
      else if (file.error) notApplied.push({ path: file.path, reason: `not used: ${file.error}` })
      else if (file.activation === 'requested') notApplied.push({ path: file.path, reason: 'loaded only when the agent asks for it' })
      else if (file.activation === 'manual') notApplied.push({ path: file.path, reason: 'manual: loaded only on request' })
      else if (!inside(rel, file.scope)) notApplied.push({ path: file.path, reason: `${rel} is outside ${file.scope}/` })
      else notApplied.push({ path: file.path, reason: `${rel} does not match ${file.globs.join(', ')}` })
    }
    return { path: rel, applies, notApplied }
  }

  /** The files as the instructions view shows them. */
  report(files = this.files): InstructionReport {
    return {
      root: this.root,
      sources: files.map(
        (file): InstructionSourceInfo => ({
          path: file.path,
          kind: file.kind,
          activation: file.activation,
          scope: file.scope,
          globs: file.globs,
          description: file.description,
          order: file.order,
          bytes: file.bytes,
          truncated: file.truncated,
          modifiedAt: file.mtimeMs,
          hash: file.hash,
          error: file.error,
          when: describeWhen(file)
        })
      ),
      precedence: this.note ? `${PRECEDENCE} ${this.note}` : PRECEDENCE,
      scannedAt: Date.now()
    }
  }
}

/* ───────────── New files ───────────── */

/** Where a new instruction file goes, and what it starts with. Paths are workspace-relative. */
export function newInstructionFile(request: InstructionCreateRequest, workspaceName: string): { path: string; content: string } {
  const dir = request.dir.replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '')
  if (dir.split('/').some((part) => part === '..')) throw new Error('The folder must be inside the workspace.')
  const prefix = dir === '' ? '' : `${dir}/`
  if (request.kind === 'agents') {
    return {
      path: `${prefix}AGENTS.md`,
      content: `# Agent instructions for ${dir === '' ? workspaceName : dir}\n\n<!-- Write what an agent working ${dir === '' ? 'in this workspace' : `in ${dir}/`} should know: how to build and test, conventions to follow, things to avoid. This comment is not sent to the model. -->\n`
    }
  }
  const slug = request.name.trim().toLowerCase().replace(/\.md$/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug === '') throw new Error('Give the rule a name (letters, digits, - and _).')
  const frontmatter: Record<string, unknown> = {}
  if (request.activation === 'glob') {
    const globs = (request.globs ?? '').split(',').map((glob) => glob.trim()).filter((glob) => glob.length > 0)
    if (globs.length === 0) throw new Error('A rule for matching files needs at least one glob, such as **/*.test.ts.')
    frontmatter['globs'] = globs
  }
  if (request.activation === 'requested') {
    const description = request.description?.trim() ?? ''
    if (description === '') throw new Error('A rule loaded on request needs a description: the agent decides from it.')
    frontmatter['description'] = description
  } else if (request.description?.trim()) frontmatter['description'] = request.description.trim()
  frontmatter['alwaysApply'] = request.activation === 'always'
  return {
    path: `${prefix}.roar/rules/${slug}.md`,
    content: `---\n${stringifyYaml(frontmatter).trimEnd()}\n---\n\n<!-- Write the rule here. This comment is not sent to the model. -->\n`
  }
}

/* ───────────── The agent's view ───────────── */

/** The system-prompt section: applied files in precedence order, then the others the agent can still use. */
export function instructionsBlock(files: InstructionFile[], applied: AppliedFile[]): string {
  if (files.length === 0) return ''
  const lines = [
    '# Project instructions',
    `These come from instruction files in the workspace (AGENTS.md and .roar/rules), read from disk for this request. ${PRECEDENCE}`
  ]
  for (const entry of applied) {
    lines.push('', `## ${entry.file.path} — ${entry.reason}`)
    if (entry.omitted) lines.push(`(Not included: the instruction budget of ${MAX_TOTAL_CHARS.toLocaleString('en-US')} characters went to more specific files. Read it with read_file.)`)
    else {
      lines.push(entry.file.body)
      if (entry.file.truncated) lines.push(`(The file is longer than ${MAX_FILE_CHARS.toLocaleString('en-US')} characters; read the rest with read_file.)`)
    }
  }
  const appliedPaths = new Set(applied.map((entry) => entry.file.path))
  const others = files.filter((file) => !appliedPaths.has(file.path) && !file.error).slice(0, 50)
  if (others.length > 0) {
    lines.push('', 'Other instruction files here, not applied yet:')
    for (const file of others) {
      const when =
        file.activation === 'directory'
          ? `applies once you work inside ${file.scope}/`
          : file.activation === 'glob'
            ? `applies once you work on files${file.scope === '' ? '' : ` inside ${file.scope}/`} matching ${file.globs.join(', ')}`
            : file.activation === 'requested'
              ? `load it with load_instructions when relevant: ${file.description ?? ''}`
              : 'manual: load it with load_instructions only when the user asks for it'
      lines.push(`- ${file.path} — ${when}`)
    }
  }
  return lines.join('\n')
}

/** What a reply records about the files that applied (never their text). */
export function appliedRecord(applied: AppliedFile[]): AppliedInstruction[] {
  // Within the limits the chat file is validated against, however long the paths in a reason are.
  return applied.map((entry) => ({
    path: entry.file.path.slice(0, 4096),
    activation: entry.file.activation,
    reason: entry.reason.length > 1000 ? `${entry.reason.slice(0, 999)}…` : entry.reason,
    ...(entry.omitted || entry.file.truncated ? { truncated: true } : {})
  }))
}

/** Tool input fields that name a path the agent works on. */
const PATH_FIELDS = ['path', 'save_to', 'save_dir', 'cwd'] as const

/** Workspace-relative paths one tool call works on. */
export function callPaths(name: string, input: Record<string, unknown>, root: string, cwd: string): string[] {
  if (name === 'load_instructions') return []
  const paths: string[] = []
  for (const field of PATH_FIELDS) {
    const value = input[field]
    if (typeof value !== 'string' || value.trim() === '') continue
    try {
      const rel = toRelative(root, resolvePath(value, cwd))
      if (rel !== null) paths.push(rel)
    } catch {
      // Not a usable path; it names nothing in the workspace.
    }
  }
  return paths
}

/** A workspace-relative path as a model or a person may write it (backslashes, a leading ./). */
export function normalizeInstructionPath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.?\/+/, '')
}

/** Instruction paths a load_instructions call asked for. */
export function requestedPaths(name: string, input: Record<string, unknown>): string[] {
  if (name !== 'load_instructions' || !Array.isArray(input['paths'])) return []
  return (input['paths'] as unknown[]).filter((item): item is string => typeof item === 'string').map(normalizeInstructionPath)
}

const MENTIONED_PATH = /(?:^|[\s`'"(<[])((?:\.{1,2}\/)?[\w@.+-]+(?:\/[\w@.+-]+)+\/?|[\w@+-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s`'")>\],:;!?]|\.(?:\s|$))/g

/** Workspace paths named in a user's message that exist on disk. */
export function mentionedPaths(text: string, root: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(MENTIONED_PATH)) {
    const candidate = match[1]!.replace(/^\.\//, '').replace(/\/+$/, '')
    if (leavesBase(candidate) || found.includes(candidate)) continue
    if (existsSync(join(root, ...candidate.split('/')))) found.push(candidate)
    if (found.length >= 50) break
  }
  return found
}

/** The touched and requested paths of a conversation so far, in the order they happened. */
export function conversationContext(messages: ChatRequestMessage[], root: string, cwd: string): InstructionContext {
  const touched: string[] = []
  const requested: string[] = []
  const add = (list: string[], items: string[]): void => {
    for (const item of items) if (!list.includes(item)) list.push(item)
  }
  for (const message of messages) {
    if (message.role === 'user') add(touched, mentionedPaths(message.content, root))
    for (const round of message.rounds ?? []) {
      for (const call of round.calls) {
        add(touched, callPaths(call.name, call.input, root, cwd))
        add(requested, requestedPaths(call.name, call.input))
      }
    }
  }
  return { touched, requested }
}
