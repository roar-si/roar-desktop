import { createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ChangedFile, CheckKind, CheckResult, Criterion, VerificationRun, VerificationStatus, VerificationSummary } from '@shared/schemas'
import type { Logger } from '../../logger'
import type { ToolCallRequest } from '../../providers/types'
import { ToolError, resolvePath } from '../files'
import { findOnPath, type ShellRegistry } from '../shells'
import { findClaims, supportingKinds, type Claim } from './claims'
import { DEFAULT_TIMEOUTS, KIND_ORDER, detectProject, type PlannedCheck, type ProjectPlan } from './detect'
import { failureKeys, parseOutput } from './parse'
import { ProjectLocator, classifyFile, displayPath, isInside, isTooBroad, needsVerification, pathKey } from './paths'
import { runProbe, type PageInspector, type ProbeSpec } from './probes'
import * as report from './report'
import { checkId, excerptOf, gradeOutcome, runCheck, saveLog } from './runner'
import { diffSnapshots, takeSnapshot, type Snapshot, type SnapshotOptions } from './snapshot'
import type { VerificationStore } from './store'
import type { VerifyInput } from './tool'

/**
 * Verification for one agent reply. It answers, from evidence rather than
 * from what the model says: what changed, which checks establish the changed
 * projects, whether those checks passed on the state the reply ends in, and
 * whether failures are new or were already there.
 *
 * Evidence is keyed to the exact state of a project's working tree (see
 * snapshot.ts). A result recorded on one state says nothing about a later
 * one: any change afterwards — by a tool, a command, or anything else — makes
 * it stale, and the reply is only marked verified by results on its final
 * state.
 */

export interface VerificationDeps {
  shells: ShellRegistry
  fetch: typeof fetch
  pages?: PageInspector
  store?: VerificationStore
  log: Logger
}

export interface VerificationOptions {
  /** The agent's working directory. */
  cwd: string
  /** Where logs and screenshots are kept (the conversation's agent folder). */
  outputDir?: string
  /** Run the checks and send failures back to the model when its turn ends. */
  enforce: boolean
  /** Times the model is sent back in one reply. */
  maxGateCycles?: number
  /** Identifies the reply in the log. */
  label?: string
}

export type Progress = (text: string | null) => void

export type GateDecision =
  | { action: 'finish' }
  | { action: 'continue'; message: string; cycle: number; run?: VerificationRun }

export const DEFAULT_GATE_CYCLES = 3

interface RootState {
  root: string
  gitTop: string | null
  /** git: status snapshots; scan: folder scans; files: only what the file tools wrote (a folder outside any project). */
  tracking: 'git' | 'scan' | 'files'
  /** The project as it was when this reply first touched it. */
  begin?: Snapshot
  notes: string[]
}

interface Evidence {
  result: CheckResult
  /** The state digest the result describes. */
  state: string
}

interface Baseline {
  status: CheckResult['status']
  keys: Set<string>
  source: 'run' | 'previous'
}

interface ToolChange {
  path: string
  calls: Set<string>
  /** The file did not exist before the first change in this reply. */
  created: boolean
}

interface ScopeItem {
  state: RootState
  plan: ProjectPlan
  checks: PlannedCheck[]
  probes: ProbeSpec[]
  /** Results that come from the plan itself (a broken .roar/verify.json). */
  fixed: CheckResult[]
}

/**
 * Commands whose exit code may not belong to the check they run: pipes (the
 * last stage's status), sequences and multi-line scripts (the last
 * statement's), background jobs, and explicit exit-code handling.
 */
const UNRELIABLE_COMMAND = /\||;|\r|\n|&\s*$|\bexit\b|\$\?|\$LASTEXITCODE/
/** A leading change of folder: `cd dir && …` or `cd dir; …`. */
const CD_PREFIX = /^\s*(?:cd|Set-Location|pushd)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)\s*([\s\S]+)$/i
const RECOGNIZED: Array<[CheckKind, RegExp]> = [
  ['test', /\b(?:vitest|jest|mocha|ava|pytest|unittest|rspec|phpunit|go\s+test|cargo\s+test|dotnet\s+test|deno\s+test|bun\s+test|swift\s+test|mix\s+test|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w-]+)?|(?:mvnw?|\.[\\/]mvnw(?:\.cmd)?)\b.*\btest|(?:gradlew?|\.[\\/]gradlew(?:\.bat)?)\b.*\btest)\b/],
  ['typecheck', /\b(?:tsc|vue-tsc|svelte-check|mypy|pyright|cargo\s+check|(?:npm|pnpm|yarn|bun)\s+run\s+(?:typecheck|type-check|check-types|check:types|tsc))\b/],
  ['lint', /\b(?:eslint|ruff\s+check|flake8|pylint|clippy|go\s+vet|biome\s+(?:check|lint)|(?:npm|pnpm|yarn|bun)\s+run\s+lint(?::[\w-]+)?)\b/],
  ['build', /\b(?:cargo\s+build|go\s+build|dotnet\s+build|swift\s+build|(?:npm|pnpm|yarn|bun)\s+run\s+(?:build|compile))\b/]
]

/** Spellings of the same command made equal: `npm test`, `npm t` and `npm run test` run the same script. */
export function normalizeCommand(command: string): string {
  return command
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^(npm|pnpm|yarn|bun) run-script\b/, '$1 run')
    .replace(/^(npm|pnpm|yarn|bun) (?:t|test)(?=\s|$)/, '$1 run test')
    .replace(/^npx --no(?:-install)? /, 'npx ')
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32)
}

async function signature(path: string): Promise<string> {
  try {
    const info = await lstat(path)
    return `${info.size}:${Math.round(info.mtimeMs * 1000)}`
  } catch {
    return 'gone'
  }
}

function runId(): string {
  return `v${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

export class VerificationSession {
  private readonly locator = new ProjectLocator()
  private readonly roots = new Map<string, RootState>()
  private readonly toolChanges = new Map<string, ToolChange>()
  private readonly commandChanges = new Map<string, { path: string; calls: Set<string> }>()
  private readonly verificationChanges = new Set<string>()
  private readonly evidence = new Map<string, Evidence>()
  private readonly baselines = new Map<string, Baseline>()
  private readonly pendingCommands = new Map<string, { state: RootState; snapshot: Snapshot }>()
  private readonly prompted = new Set<string>()
  private readonly runs: VerificationRun[] = []
  private criteria: Array<{ text: string; checks: string[] }> = []
  private cycles = 0
  private budgetSpent = false
  private snapshotOptionsCache: Promise<SnapshotOptions> | null = null

  constructor(
    private readonly deps: VerificationDeps,
    private readonly options: VerificationOptions
  ) {}

  get gateCycles(): number {
    return this.cycles
  }

  private get maxCycles(): number {
    return this.options.maxGateCycles ?? DEFAULT_GATE_CYCLES
  }

  private async snapshotOptions(signal?: AbortSignal): Promise<SnapshotOptions> {
    this.snapshotOptionsCache ??= (async () => {
      const env = await this.deps.shells.environment()
      const pathValue = env[Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH']
      return { env, git: findOnPath('git', pathValue) }
    })()
    const base = await this.snapshotOptionsCache
    return signal ? { ...base, signal } : base
  }

  /* ───────────── Roots and state ───────────── */

  /**
   * The project a path belongs to, tracked from now on. Its first snapshot
   * records the state before this reply changed it. Paths outside any project
   * are tracked by the files the tools wrote there.
   */
  private async ensureRoot(path: string, options: { loose: boolean }): Promise<RootState | null> {
    const located = this.locator.locate(path)
    let root: string
    let gitTop: string | null = null
    if (located) {
      root = located.root
      gitTop = located.gitTop ?? null
    } else {
      if (!options.loose) return null
      let dir = path
      try {
        if (!statSync(path).isDirectory()) dir = dirname(path)
      } catch {
        dir = dirname(path)
      }
      root = dir
    }
    const key = pathKey(root)
    const existing = this.roots.get(key)
    if (existing) return existing
    const snapshotOptions = await this.snapshotOptions()
    const state: RootState = { root, gitTop, tracking: located ? (gitTop && snapshotOptions.git ? 'git' : 'scan') : 'files', notes: [] }
    this.roots.set(key, state)
    if (state.tracking !== 'files') {
      try {
        state.begin = await takeSnapshot(root, gitTop, snapshotOptions)
        state.tracking = state.begin.tracking
        if (state.begin.partial) state.notes.push(`${root} is large; changes are tracked for the first ${state.begin.entries.size} files only.`)
        await this.loadBaseline(state)
      } catch (error) {
        this.deps.log.warn(`verification: could not snapshot a project`, error)
        state.tracking = 'files'
      }
    }
    return state
  }

  private async loadBaseline(state: RootState): Promise<void> {
    if (!this.deps.store || !state.begin) return
    const stored = await this.deps.store.load(state.root)
    if (!stored || stored.digest !== state.begin.digest) return
    for (const check of Object.values(stored.checks)) {
      const id = checkId(state.root, check.name)
      if (!this.baselines.has(id)) this.baselines.set(id, { status: check.status, keys: new Set(check.keys), source: 'previous' })
    }
  }

  /** The digest of a project's current state, and the snapshot it came from. */
  private async observe(state: RootState, signal?: AbortSignal): Promise<{ digest: string; snapshot?: Snapshot }> {
    let snapshot: Snapshot | undefined
    if (state.tracking !== 'files') {
      try {
        snapshot = await takeSnapshot(state.root, state.gitTop, await this.snapshotOptions(signal))
      } catch (error) {
        this.deps.log.warn('verification: snapshot failed', error)
      }
    }
    // Files the tools wrote that the snapshot does not list (ignored by git, or outside any project) still count.
    const extras: string[] = []
    for (const [key, change] of this.toolChanges) {
      if (snapshot?.entries.has(key) || !isInside(change.path, state.root)) continue
      extras.push(`${key}=${await signature(change.path)}`)
    }
    return { digest: digest(snapshot?.digest ?? '-', ...extras.sort()), ...(snapshot ? { snapshot } : {}) }
  }

  /** Starts tracking the working directory's project, so changes made by commands there are seen. */
  async begin(): Promise<void> {
    try {
      if (!isTooBroad(this.options.cwd)) await this.ensureRoot(this.options.cwd, { loose: false })
    } catch (error) {
      this.deps.log.warn('verification: could not inspect the working directory', error)
    }
  }

  /* ───────────── Observing tool calls ───────────── */

  /** Called before a tool runs: a project is snapshotted before the reply first changes it. */
  async beforeTool(call: ToolCallRequest): Promise<void> {
    try {
      if (call.name === 'write_file' || call.name === 'edit_file') {
        if (typeof call.input['path'] !== 'string') return
        const path = resolvePath(call.input['path'], this.options.cwd)
        await this.ensureRoot(path, { loose: true })
      } else if (call.name === 'run_command') {
        if (call.input['background'] === true || call.input['shell'] === 'azure-cloud-shell') return
        const dir = typeof call.input['cwd'] === 'string' ? resolvePath(call.input['cwd'], this.options.cwd) : this.options.cwd
        if (isTooBroad(dir)) return
        const state = await this.ensureRoot(dir, { loose: false })
        // git status is cheap enough to bracket every command; a folder scan is not.
        if (state?.tracking === 'git') {
          const before = await this.observe(state)
          if (before.snapshot) this.pendingCommands.set(call.id, { state, snapshot: before.snapshot })
        }
      }
    } catch (error) {
      this.deps.log.warn(`verification: could not observe ${call.name} before it ran`, error)
    }
  }

  /** Called after a tool ran: records what it changed, and any check it ran. Returns evidence it produced. */
  async afterTool(
    call: ToolCallRequest,
    outcome: { isError: boolean; output: string; command?: CommandRecord }
  ): Promise<VerificationRun | undefined> {
    try {
      if ((call.name === 'write_file' || call.name === 'edit_file') && !outcome.isError && typeof call.input['path'] === 'string') {
        const path = resolvePath(call.input['path'], this.options.cwd)
        const key = pathKey(path)
        const existing = this.toolChanges.get(key)
        const created = /^Created\b|^Wrote the new content into the empty file/.test(outcome.output)
        if (existing) existing.calls.add(call.id)
        else this.toolChanges.set(key, { path, calls: new Set([call.id]), created })
        return undefined
      }
      if (call.name === 'run_command') {
        const pending = this.pendingCommands.get(call.id)
        this.pendingCommands.delete(call.id)
        if (pending) {
          const after = await this.observe(pending.state)
          if (after.snapshot) {
            for (const change of await diffSnapshots(pending.snapshot, after.snapshot, await this.snapshotOptions(), pending.state.gitTop)) {
              const key = pathKey(change.path)
              const entry = this.commandChanges.get(key)
              if (entry) entry.calls.add(call.id)
              else this.commandChanges.set(key, { path: change.path, calls: new Set([call.id]) })
            }
          }
        }
        if (outcome.command) return await this.recognize(call, outcome.command)
      }
    } catch (error) {
      this.deps.log.warn(`verification: could not observe ${call.name} after it ran`, error)
    }
    return undefined
  }

  /**
   * A check the agent ran itself with run_command is evidence too: the same
   * command as a planned check counts as that check; another known test, type
   * checker, linter or build counts as partial evidence of its kind. Commands
   * whose exit code may belong to something else (pipes, sequences) do not count.
   */
  private async recognize(_call: ToolCallRequest, record: CommandRecord): Promise<VerificationRun | undefined> {
    // A run the agent stopped or limited to a shorter time than the check needs says nothing either way.
    if (record.aborted || record.timedOut) return undefined
    let command = record.command.trim()
    let cwd = record.cwd
    const prefix = CD_PREFIX.exec(command)
    if (prefix) {
      cwd = resolvePath(prefix[1] ?? prefix[2] ?? prefix[3]!, record.cwd)
      command = prefix[4]!.trim()
    }
    if (UNRELIABLE_COMMAND.test(command)) return undefined
    if (isTooBroad(cwd) || !this.locator.locate(cwd)) return undefined
    const state = await this.ensureRoot(cwd, { loose: false })
    if (!state) return undefined
    await this.prepareDetection()
    const plan = this.plan(state, [])
    const normalized = normalizeCommand(command)
    const planned = plan.checks.find((check) => !check.partial && normalizeCommand(check.command) === normalized && pathKey(check.cwd) === pathKey(cwd))
    const kind = planned?.kind ?? RECOGNIZED.find(([, pattern]) => pattern.test(command))?.[0]
    if (!kind) return undefined
    const check: PlannedCheck = planned
      ? { ...planned }
      : { name: `${kind} (command)`, kind, command, cwd, timeoutMs: DEFAULT_TIMEOUTS[kind], source: 'agent', why: 'run by the agent', partial: true }
    const text = record.output
    const parsed = parseOutput(text, { exitCode: record.exitCode, root: state.root, command: record.command })
    const { status, summary } = gradeOutcome(check, record, parsed, text)
    let outputPath: string | undefined
    try {
      outputPath = await saveLog(this.options.outputDir, check.name, [`check: ${check.name} (${check.kind}), run by the agent`, `command: ${record.command}`, `cwd: ${cwd}`, `shell: ${record.shell}`, `status: ${status} — ${summary}`], text)
    } catch {
      // The excerpt still carries the essentials.
    }
    const result: CheckResult = {
      id: checkId(state.root, check.name),
      name: check.name,
      kind: check.kind,
      source: 'command',
      root: state.root,
      command: record.command,
      cwd,
      shell: record.shell,
      ...(check.partial ? { partial: true } : {}),
      status,
      exitCode: record.exitCode,
      startedAt: Date.now() - record.durationMs,
      durationMs: record.durationMs,
      summary,
      ...(parsed.tests ? { tests: parsed.tests } : {}),
      ...(parsed.diagnostics.length > 0 ? { diagnostics: parsed.diagnostics } : {}),
      ...(parsed.failures.length > 0 ? { failures: parsed.failures } : {}),
      ...(status !== 'passed' && text.trim() ? { excerpt: excerptOf(text) } : {}),
      ...(outputPath ? { outputPath } : {})
    }
    // The command already ran; its state is the one observed right after it.
    const after = await this.observe(state)
    this.recordResult(state, result, after.digest, this.baselineEligible(state, after.snapshot))
    const run: VerificationRun = {
      id: runId(),
      trigger: 'command',
      startedAt: result.startedAt,
      durationMs: result.durationMs,
      roots: [{ root: state.root, tracking: state.tracking, changedFiles: [] }],
      checks: [result],
      status: report.statusOf([result])
    }
    this.runs.push(run)
    this.deps.log.info(`verification ${this.options.label ?? ''}: recognized ${check.kind} in a command (${status})`)
    return run
  }

  /* ───────────── Planning ───────────── */

  private plan(state: RootState, changed: string[], scope: 'full' | 'related' = 'full'): ProjectPlan {
    if (state.tracking === 'files' && !this.locator.locate(state.root)) {
      return { root: state.root, ecosystems: [], checks: [], notes: [`${state.root} is not inside a project (no manifest such as package.json, pyproject.toml, Cargo.toml or go.mod, and no git repository).`] }
    }
    return detectProject(state.root, {
      platform: process.platform,
      shell: this.defaultShellId,
      pathValue: this.pathValue,
      ...(state.gitTop ? { boundary: state.gitTop } : {}),
      changed,
      scope
    })
  }

  private defaultShellId = process.platform === 'win32' ? 'powershell' : 'bash'
  private pathValue: string | undefined

  private async prepareDetection(): Promise<void> {
    const options = await this.snapshotOptions()
    this.pathValue = options.env[Object.keys(options.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH']
    try {
      this.defaultShellId = (await this.deps.shells.defaultShell()).id
    } catch {
      // Keeps the platform default.
    }
  }

  /* ───────────── Changes ───────────── */

  /** Every file this reply changed, from the projects' actual state plus what the file tools wrote. */
  async changes(signal?: AbortSignal): Promise<ChangedFile[]> {
    const files = new Map<string, ChangedFile>()
    const via = (key: string): ChangedFile['via'] =>
      this.toolChanges.has(key) ? 'file_tool' : this.commandChanges.has(key) ? 'command' : this.verificationChanges.has(key) ? 'verification' : 'unknown'
    const calls = (key: string): string[] => [...(this.toolChanges.get(key)?.calls ?? []), ...(this.commandChanges.get(key)?.calls ?? [])].slice(0, 20)
    for (const state of this.roots.values()) {
      if (!state.begin) continue
      const now = await this.observe(state, signal)
      if (!now.snapshot) continue
      for (const change of await diffSnapshots(state.begin, now.snapshot, await this.snapshotOptions(signal), state.gitTop)) {
        const key = pathKey(change.path)
        const callIds = calls(key)
        files.set(key, { path: change.path, root: state.root, via: via(key), kind: classifyFile(change.path), change: change.change, ...(callIds.length ? { calls: callIds } : {}) })
      }
    }
    for (const [key, change] of this.toolChanges) {
      if (files.has(key)) continue
      const exists = existsSync(change.path)
      if (!exists && change.created) continue // Created and removed again: no net change.
      const state = this.rootOf(change.path)
      files.set(key, {
        path: change.path,
        ...(state ? { root: state.root } : {}),
        via: 'file_tool',
        kind: classifyFile(change.path),
        change: !exists ? 'deleted' : change.created ? 'added' : 'modified',
        calls: [...change.calls].slice(0, 20)
      })
    }
    return [...files.values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  /** The most specific tracked project containing a path. */
  private rootOf(path: string): RootState | undefined {
    let best: RootState | undefined
    for (const state of this.roots.values()) {
      if (isInside(path, state.root) && (!best || state.root.length > best.root.length)) best = state
    }
    return best
  }

  /** Changed code and configuration (not documentation, not what the checks themselves wrote), grouped by project. */
  private async relevantByRoot(signal?: AbortSignal): Promise<Map<RootState, string[]>> {
    const grouped = new Map<RootState, string[]>()
    for (const file of await this.changes(signal)) {
      if (file.via === 'verification' || !needsVerification(file.kind)) continue
      const state = (await this.ensureRoot(file.path, { loose: true })) ?? undefined
      if (!state) continue
      const list = grouped.get(state) ?? []
      list.push(file.path)
      grouped.set(state, list)
    }
    return grouped
  }

  /* ───────────── Running checks ───────────── */

  /** Whether the project is still exactly as it was before this reply changed it. */
  private baselineEligible(state: RootState, snapshot: Snapshot | undefined): boolean {
    if (!state.begin || !snapshot || snapshot.digest !== state.begin.digest) return false
    for (const change of this.toolChanges.values()) if (isInside(change.path, state.root)) return false
    return true
  }

  private recordResult(state: RootState, result: CheckResult, stateDigest: string, eligible: boolean): void {
    const baseline = this.baselines.get(result.id)
    const graded = result.status === 'passed' || result.status === 'failed' || result.status === 'no_tests'
    if (eligible && graded && !result.partial) {
      // A result on the untouched state is the baseline for everything after it.
      if (baseline?.source !== 'run') this.baselines.set(result.id, { status: result.status, keys: new Set(failureKeys(result)), source: 'run' })
    } else if (baseline && graded) {
      const current = failureKeys(result)
      const before = baseline.keys
      result.comparison = {
        baseline: baseline.source,
        baselineStatus: baseline.status,
        newFailures: current.filter((key) => !before.has(key)).slice(0, 50),
        fixed: [...before].filter((key) => !current.includes(key)).slice(0, 50),
        persisting: current.filter((key) => before.has(key)).slice(0, 50)
      }
    }
    this.evidence.set(result.id, { result, state: stateDigest })
  }

  private async execute(items: ScopeItem[], trigger: 'agent' | 'gate', signal: AbortSignal, progress?: Progress): Promise<VerificationRun> {
    const startedAt = Date.now()
    const results: CheckResult[] = []
    const roots: VerificationRun['roots'] = []
    const total = items.reduce((sum, item) => sum + item.checks.length + item.probes.length, 0)
    let index = 0
    const relevant = await this.relevantByRoot(signal)
    for (const item of items) {
      const { state } = item
      const before = await this.observe(state, signal)
      const eligible = this.baselineEligible(state, before.snapshot)
      const own: CheckResult[] = [...item.fixed]
      for (const check of item.checks) {
        if (signal.aborted) break
        index++
        progress?.(`Verifying ${displayPath(state.root, this.options.cwd)} — ${check.name}: ${check.command} (${index}/${total})`)
        own.push(await runCheck(check, state.root, { shells: this.deps.shells, signal, ...(this.options.outputDir ? { outputDir: this.options.outputDir } : {}) }))
      }
      for (const probe of item.probes) {
        if (signal.aborted) break
        index++
        progress?.(`Verifying ${probe.name}: ${probe.url} (${index}/${total})`)
        own.push(await runProbe(probe, state.root, { fetch: this.deps.fetch, ...(this.deps.pages ? { pages: this.deps.pages } : {}), ...(this.options.outputDir ? { outputDir: this.options.outputDir } : {}), signal }))
      }
      const after = await this.observe(state, signal)
      if (before.snapshot && after.snapshot) {
        for (const change of await diffSnapshots(before.snapshot, after.snapshot, await this.snapshotOptions(signal), state.gitTop)) this.verificationChanges.add(pathKey(change.path))
      }
      for (const result of own) this.recordResult(state, result, after.digest, eligible)
      results.push(...own)
      const changed = (relevant.get(state) ?? []).map((file) => displayPath(file, state.root))
      roots.push({ root: state.root, tracking: state.tracking, changedFiles: changed.slice(0, 500), ...(item.plan.notes.length || state.notes.length ? { note: [...state.notes, ...item.plan.notes].join(' ').slice(0, 2000) } : {}) })
      if (this.deps.store && after.snapshot && own.length > 0) {
        await this.deps.store.save(state.root, after.snapshot.digest, own).catch((error) => this.deps.log.warn('verification: could not save results', error))
      }
    }
    progress?.(null)
    const run: VerificationRun = { id: runId(), trigger, startedAt, durationMs: Date.now() - startedAt, roots: roots.slice(0, 20), checks: results.slice(0, 100), status: report.statusOf(results) }
    this.runs.push(run)
    const counts = results.reduce<Record<string, number>>((all, result) => ({ ...all, [result.status]: (all[result.status] ?? 0) + 1 }), {})
    this.deps.log.info(
      `verification ${this.options.label ?? ''}: ${trigger} run, ${results.length} checks (${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(', ') || 'none'}) in ${run.durationMs}ms → ${run.status}`
    )
    return run
  }

  /* ───────────── The verify tool ───────────── */

  /**
   * Plans and runs the verify tool's work. `authorize` is called for each
   * command the agent defined, just before any of them runs and with the
   * command already resolved to the absolute folder it will run in — so the
   * directory the caller approves is exactly the directory that is used.
   */
  async runTool(
    input: VerifyInput,
    signal: AbortSignal,
    progress?: Progress,
    authorize?: (check: PlannedCheck) => Promise<void>
  ): Promise<{ output: string; isError: boolean; verification?: VerificationRun }> {
    this.locator.clear()
    await this.prepareDetection()
    const relevant = await this.relevantByRoot(signal)
    const states: RootState[] = []
    if (input.path) {
      const target = resolvePath(input.path, this.options.cwd)
      if (!existsSync(target)) throw new ToolError(`${target} does not exist.`)
      if (isTooBroad(target)) throw new ToolError(`${target} is too broad to verify as one project. Pass a project folder.`)
      const state = await this.ensureRoot(target, { loose: true })
      if (state) states.push(state)
    } else if (relevant.size > 0) {
      states.push(...[...relevant.keys()].sort((a, b) => a.root.localeCompare(b.root)))
    } else {
      const state = isTooBroad(this.options.cwd) ? null : await this.ensureRoot(this.options.cwd, { loose: false })
      if (state) states.push(state)
    }
    const hasOwnChecks = (input.commands?.length ?? 0) > 0 || (input.probes?.length ?? 0) > 0
    if (states.length === 0) {
      if (!hasOwnChecks) {
        throw new ToolError(`Nothing to verify: no files changed in this reply and ${this.options.cwd} is not a project folder. Pass path, or commands or probes to run.`)
      }
      const state = await this.ensureRoot(this.options.cwd, { loose: true })
      if (state) states.push(state)
    }

    const notes: string[] = []
    const items: ScopeItem[] = []
    const wanted = (input.checks ?? []).map((value) => value.trim().toLowerCase())
    const matchedNames = new Set<string>()
    for (const state of states) {
      const changed = relevant.get(state) ?? []
      const plan = this.plan(state, changed, input.scope ?? 'full')
      const fixed: CheckResult[] = []
      if (plan.configError) fixed.push(this.configErrorResult(state.root, plan.configError))
      let checks = plan.checks
      // An explicit list filters the plan; an empty one runs none of it (only the agent's own commands and probes).
      if (input.checks !== undefined) {
        checks = checks.filter((check) => {
          const hit = wanted.includes(check.name.toLowerCase()) || wanted.includes(check.kind)
          if (hit) matchedNames.add(wanted.includes(check.name.toLowerCase()) ? check.name.toLowerCase() : check.kind)
          return hit
        })
      }
      items.push({ state, plan, checks: checks.map((check) => (input.timeout_ms ? { ...check, timeoutMs: input.timeout_ms } : check)), probes: [], fixed })
    }
    for (const name of wanted) if (!matchedNames.has(name)) notes.push(`No check named "${name}" was found; available: ${items.flatMap((item) => item.plan.checks.map((check) => check.name)).join(', ') || 'none'}.`)

    // The agent's own commands and probes belong to the project being verified (the first, when there are several).
    const primary = items[0]
    if (primary && hasOwnChecks) {
      if (items.length > 1) notes.push(`The commands and probes are recorded for ${primary.state.root}; pass path to choose another project.`)
      const used = new Set(primary.plan.checks.map((check) => check.name))
      for (const command of input.commands ?? []) {
        const name = used.has(command.name) ? `${command.name} (agent)` : command.name
        used.add(name)
        const kind = command.kind ?? 'run'
        primary.checks.push({
          name,
          kind,
          command: command.command,
          cwd: command.cwd ? resolvePath(command.cwd, primary.state.root) : this.options.cwd,
          ...(command.shell ? { shell: command.shell } : {}),
          timeoutMs: command.timeout_ms ?? input.timeout_ms ?? DEFAULT_TIMEOUTS[kind],
          source: 'agent',
          why: 'defined by the agent',
          ...(command.expect ? { expect: command.expect } : {})
        })
      }
      for (const [position, probe] of (input.probes ?? []).entries()) {
        const name = probe.name && !used.has(probe.name) ? probe.name : `${probe.browser ? 'page' : 'http'} ${position + 1}`
        used.add(name)
        primary.probes.push({
          name,
          url: probe.url,
          ...(probe.status !== undefined ? { status: probe.status } : {}),
          ...(probe.contains !== undefined ? { contains: probe.contains } : {}),
          waitMs: probe.wait_ms ?? 0,
          browser: probe.browser ?? false,
          ...(probe.selector ? { selector: probe.selector } : {}),
          allowConsoleErrors: probe.allow_console_errors ?? false
        })
      }
      primary.checks.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    }

    if (input.criteria) this.criteria = input.criteria.map((criterion) => ({ text: criterion.text, checks: criterion.checks }))

    if (input.plan_only) {
      return {
        output: report.describePlan(
          items.map((item) => ({ plan: { ...item.plan, checks: item.checks }, tracking: item.state.tracking, changed: relevant.get(item.state) ?? [] })),
          [...items.flatMap((item) => item.probes.map((probe) => `  - probe ${probe.name}: ${probe.browser ? 'browser page' : 'HTTP'} ${probe.url}`)), ...notes.map((note) => `Note: ${note}`)]
        ),
        isError: false
      }
    }
    if (items.every((item) => item.checks.length === 0 && item.probes.length === 0 && item.fixed.length === 0)) {
      const explain = items.map((item) => [item.plan.root, ...item.plan.notes].join(': ')).join('\n')
      return {
        output: `No checks were found to run.\n${explain}\n${notes.join('\n')}\nPass commands (a command whose exit code shows the change works) or probes, or list the project's checks in .roar/verify.json.`.trim(),
        isError: true
      }
    }
    // Hold the agent's own commands until each one is approved, using the
    // absolute `cwd` recorded above rather than re-deriving it from the input.
    if (authorize) {
      for (const check of items[0]?.checks ?? []) {
        if (check.source !== 'agent') continue
        if (signal.aborted) throw new ToolError('The run was stopped.')
        await authorize(check)
      }
    }
    const run = await this.execute(items, 'agent', signal, progress)
    const criteria = this.evaluateCriteria(new Map(items.map((item) => [pathKey(item.state.root), undefined])))
    if (criteria.length > 0) run.criteria = criteria
    return { output: report.describeRun(run, notes, criteria), isError: run.status === 'failed' || run.status === 'blocked', verification: run }
  }

  private configErrorResult(root: string, message: string): CheckResult {
    return { id: checkId(root, '.roar/verify.json'), name: '.roar/verify.json', kind: 'run', source: 'project', root, status: 'error', exitCode: null, startedAt: Date.now(), durationMs: 0, summary: `could not run: ${message}` }
  }

  /* ───────────── Evaluating evidence ───────────── */

  private freshResult(id: string, digests: Map<string, string>, root: string): CheckResult | undefined {
    const entry = this.evidence.get(id)
    const current = digests.get(pathKey(root))
    return entry && current !== undefined && entry.state === current ? entry.result : undefined
  }

  /**
   * The verdict on one project's final state. `missing`: required checks with
   * no result on that state. `rerun`: ones whose result on it says nothing
   * about the code — the check could not run (a missing tool or dependency,
   * which the agent can install without changing a tracked file) or was
   * stopped — so they run again when the turn ends.
   */
  private judge(
    state: RootState,
    plan: ProjectPlan,
    digests: Map<string, string>
  ): { status: VerificationStatus; results: CheckResult[]; missing: PlannedCheck[]; rerun: PlannedCheck[] } {
    const required = plan.checks.filter((check) => !check.partial)
    const requiredIds = new Set(required.map((check) => checkId(state.root, check.name)))
    const fresh: CheckResult[] = []
    const missing: PlannedCheck[] = []
    const rerun: PlannedCheck[] = []
    for (const check of required) {
      const result = this.freshResult(checkId(state.root, check.name), digests, state.root)
      if (result) {
        fresh.push(result)
        if (result.status === 'error' || result.status === 'cancelled') rerun.push(check)
      } else missing.push(check)
    }
    for (const entry of this.evidence.values()) {
      if (requiredIds.has(entry.result.id) || pathKey(entry.result.root) !== pathKey(state.root)) continue
      if (entry.state === digests.get(pathKey(state.root))) fresh.push(entry.result)
    }
    if (plan.configError) return { status: 'blocked', results: fresh, missing, rerun }
    let status = report.statusOf(fresh)
    if (status === 'verified' && missing.length > 0) status = 'partial'
    return { status, results: fresh, missing, rerun }
  }

  private async digests(states: Iterable<RootState>, signal?: AbortSignal): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    for (const state of states) map.set(pathKey(state.root), (await this.observe(state, signal)).digest)
    return map
  }

  private evaluateCriteria(digests: Map<string, string | undefined>): Criterion[] {
    return this.criteria.map((criterion) => {
      const linked = criterion.checks.map((name) => {
        const entries = [...this.evidence.values()].filter((entry) => entry.result.name.toLowerCase() === name.toLowerCase() || entry.result.kind === name.toLowerCase())
        // The newest result for that name, fresh or not; freshness is judged below.
        return entries.sort((a, b) => b.result.startedAt - a.result.startedAt)[0]
      })
      let status: Criterion['status'] = 'unverified'
      if (linked.length > 0 && linked.every((entry) => entry !== undefined)) {
        const isFresh = (entry: Evidence): boolean => {
          const current = digests.get(pathKey(entry.result.root))
          return current === undefined || entry.state === current
        }
        if (linked.some((entry) => isFresh(entry!) && (entry!.result.status === 'failed' || entry!.result.status === 'timed_out'))) status = 'failed'
        else if (linked.every((entry) => isFresh(entry!) && entry!.result.status === 'passed')) status = 'verified'
      }
      return { text: criterion.text, checks: criterion.checks, status }
    })
  }

  /** Claims in the text that no passing check on the final state supports. */
  private unsupported(claims: Claim[], digests: Map<string, string>): string[] {
    const fresh = [...this.evidence.values()].filter((entry) => entry.state === digests.get(pathKey(entry.result.root))).map((entry) => entry.result)
    return claims
      .filter((claim) => {
        const kinds = supportingKinds(claim.kind)
        const relevant = fresh.filter((result) => kinds.includes(result.kind))
        // Supported only when a check of that kind passed and none of that kind failed.
        return !(relevant.some((result) => result.status === 'passed') && !relevant.some((result) => (result.status === 'failed' || result.status === 'timed_out') && !report.isPreExisting(result)))
      })
      .map((claim) => claim.quote)
  }

  /* ───────────── The completion gate ───────────── */

  /**
   * Called when the model ends its turn. Runs the checks that have no evidence
   * on the final state, and decides whether to send the model back: failures,
   * checks that could not run, changes no check covers, or success claims the
   * evidence does not support. Each state is sent back at most once, and at
   * most `maxGateCycles` times per reply.
   */
  async gate(text: string, signal: AbortSignal, progress?: Progress): Promise<GateDecision> {
    if (!this.options.enforce) return { action: 'finish' }
    this.locator.clear()
    await this.prepareDetection()
    const relevant = await this.relevantByRoot(signal)
    const claims = findClaims(text)
    if (relevant.size === 0 && claims.length === 0) return { action: 'finish' }

    const plans = new Map<RootState, ProjectPlan>()
    for (const [state, files] of relevant) plans.set(state, this.plan(state, files))
    let digests = await this.digests(relevant.keys(), signal)

    // Run what has no evidence on the final state — even with no cycles left, so the reply's status rests on evidence.
    const items: ScopeItem[] = []
    for (const [state, plan] of plans) {
      const { missing, rerun } = this.judge(state, plan, digests)
      const fixed = plan.configError && !this.freshResult(checkId(state.root, '.roar/verify.json'), digests, state.root) ? [this.configErrorResult(state.root, plan.configError)] : []
      const checks = [...missing, ...rerun].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
      if (checks.length > 0 || fixed.length > 0) items.push({ state, plan, checks, probes: [], fixed })
    }
    let run: VerificationRun | undefined
    if (items.length > 0) {
      run = await this.execute(items, 'gate', signal, progress)
      if (signal.aborted) return { action: 'finish' }
      digests = await this.digests(relevant.keys(), signal)
    }

    // What to send back.
    const problems: report.GateProblem[] = []
    const stateParts: string[] = []
    for (const [state, plan] of plans) {
      const verdict = this.judge(state, plan, digests)
      stateParts.push(`${pathKey(state.root)}=${digests.get(pathKey(state.root))}`)
      const failing = verdict.results.filter((result) => (result.status === 'failed' || result.status === 'timed_out') && !report.isPreExisting(result))
      const blocked = verdict.results.filter((result) => result.status === 'error')
      for (const result of [...failing, ...blocked]) stateParts.push(`${result.id}:${result.status}:${failureKeys(result).sort().join(',')}`)
      if (failing.length > 0) {
        problems.push({
          root: state.root,
          lines: [`In ${state.root}, ${failing.length === 1 ? 'a check fails' : `${failing.length} checks fail`} on the final state:`, ...failing.flatMap((result) => [report.checkLine(result), ...report.checkDetails(result)])]
        })
      }
      if (blocked.length > 0) {
        problems.push({
          root: state.root,
          lines: [`In ${state.root}, ${blocked.length === 1 ? 'a check' : `${blocked.length} checks`} could not run, so the change is not established:`, ...blocked.flatMap((result) => [report.checkLine(result), ...report.checkDetails(result)])]
        })
      }
      if (plan.checks.length === 0 && !plan.configError && verdict.results.length === 0) {
        const key = `nochecks:${pathKey(state.root)}`
        if (!this.prompted.has(key)) {
          this.prompted.add(key)
          problems.push({
            root: state.root,
            lines: [
              `No build, type-check, lint or test command was found for ${state.root}${plan.notes.length ? ` (${plan.notes.join(' ')})` : ''}, so nothing establishes that the change works.`,
              'If it can be exercised — run the program, call it with sample input, run a test you write — call verify with commands (or probes for a server or page) that do so. Otherwise say plainly that the change is unverified.'
            ]
          })
        }
      }
    }
    const unsupportedClaims = this.unsupported(claims, await this.digests(this.roots.values(), signal))
    if (problems.length === 0 && unsupportedClaims.length === 0) return { action: 'finish' }
    if (this.cycles >= this.maxCycles) {
      this.budgetSpent = true
      return { action: 'finish' }
    }
    // The same state with the same problems (and claims) is sent back once:
    // ending again without changing anything is the model's answer.
    const key = `state:${stateParts.sort().join('|')}|claims:${unsupportedClaims.join('|')}`
    if (this.prompted.has(key)) return { action: 'finish' }
    this.prompted.add(key)
    this.cycles++
    const changed = [...relevant].map(([state, files]) => ({ root: state.root, files: files.map((file) => displayPath(file, state.root)) }))
    const message = report.gateMessage({ cycle: this.cycles, maxCycles: this.maxCycles, changed, ran: run?.checks ?? [], problems, claims: unsupportedClaims })
    this.deps.log.info(`verification ${this.options.label ?? ''}: gate sent the model back (cycle ${this.cycles}; ${problems.length} problem(s), ${unsupportedClaims.length} unsupported claim(s))`)
    return { action: 'continue', message, cycle: this.cycles, ...(run ? { run } : {}) }
  }

  /* ───────────── The reply's verification status ───────────── */

  /**
   * What the evidence establishes about the reply, computed when it ends
   * (finished, stopped or failed). Returns undefined when the reply changed
   * nothing, verified nothing and claims no success.
   */
  async summary(text: string, context: { stopped?: boolean; failed?: boolean } = {}): Promise<VerificationSummary | undefined> {
    this.locator.clear()
    await this.prepareDetection()
    const changes = await this.changes()
    const claims = findClaims(text)
    if (changes.length === 0 && this.evidence.size === 0 && claims.length === 0) return undefined
    const relevant = await this.relevantByRoot()
    const digests = await this.digests(this.roots.values())
    const unsupportedClaims = this.unsupported(claims, digests)
    if (changes.length === 0 && this.evidence.size === 0 && unsupportedClaims.length === 0) return undefined
    const notes: string[] = []
    const verdicts: VerificationStatus[] = []
    for (const [state, files] of relevant) {
      const plan = this.plan(state, files)
      const verdict = this.judge(state, plan, digests)
      verdicts.push(verdict.status)
      if (plan.configError) notes.push(plan.configError)
      else if (plan.checks.length === 0 && verdict.results.length === 0) notes.push(`No checks were found for ${state.root}, and none were run on its final state.`)
      else if (verdict.missing.length > 0 && verdict.status !== 'failed') {
        const stale = verdict.missing.filter((check) => this.evidence.has(checkId(state.root, check.name)))
        notes.push(
          stale.length > 0
            ? `${stale.map((check) => check.name).join(', ')} last ran before the final changes in ${state.root}.`
            : `${verdict.missing.map((check) => check.name).join(', ')} did not run on the final state of ${state.root}.`
        )
      }
      notes.push(...state.notes)
    }
    let status: VerificationStatus
    if (relevant.size === 0) {
      const fresh = [...this.evidence.values()].filter((entry) => entry.state === digests.get(pathKey(entry.result.root))).map((entry) => entry.result)
      // Nothing changed: the status is what the recorded checks show; a success claim with no check behind it is unverified.
      status = this.evidence.size === 0 ? (unsupportedClaims.length > 0 ? 'unverified' : 'not_applicable') : fresh.length > 0 ? report.statusOf(fresh) : 'unverified'
    } else if (verdicts.includes('failed')) status = 'failed'
    else if (verdicts.every((verdict) => verdict === 'verified')) status = 'verified'
    else if (verdicts.every((verdict) => verdict === 'blocked')) status = 'blocked'
    else if (verdicts.every((verdict) => verdict === 'unverified')) status = 'unverified'
    else status = 'partial'

    if (relevant.size > 0 && !this.options.enforce && status === 'unverified') notes.push('Automatic verification is off (Settings → General → Verify agent changes).')
    if (this.budgetSpent) notes.push(`The model was sent back ${this.cycles} times, the most for one reply; what remains is reported as it is.`)
    if (context.stopped) notes.push('The reply was stopped before it finished.')
    if (context.failed) notes.push('The reply ended with an error.')

    const checks = [...this.evidence.values()]
      .map((entry) => ({ ...entry.result, fresh: entry.state === digests.get(pathKey(entry.result.root)) }))
      .sort((a, b) => a.root.localeCompare(b.root) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name))
    const criteria = this.evaluateCriteria(digests)
    const changedCode = changes.filter((file) => file.via !== 'verification' && needsVerification(file.kind)).length
    const summary: VerificationSummary = {
      status,
      headline:
        status === 'unverified' && changedCode === 0 && this.evidence.size === 0
          ? 'Unverified: the reply states a success that no check supports.'
          : headline(status, checks, relevant.size, changedCode),
      changedFiles: changes.slice(0, 500),
      changedCount: changes.length,
      checks: checks.slice(0, 100),
      ...(criteria.length > 0 ? { criteria: criteria.slice(0, 50) } : {}),
      gateCycles: this.cycles,
      runs: this.runs.length,
      ...(unsupportedClaims.length > 0 ? { unsupportedClaims: unsupportedClaims.slice(0, 10).map((claim) => claim.slice(0, 300)) } : {}),
      ...(notes.length > 0 ? { notes: [...new Set(notes)].slice(0, 20).map((note) => note.slice(0, 1000)) } : {})
    }
    this.deps.log.info(`verification ${this.options.label ?? ''}: reply ${status} (${changes.length} changed files, ${checks.length} checks, ${this.runs.length} runs, ${this.cycles} gate cycles)`)
    return summary
  }
}

/** What a command run by run_command reported, for recognizing checks in it. */
export interface CommandRecord {
  command: string
  cwd: string
  shell: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
  /** The complete output. */
  output: string
}

function headline(status: VerificationStatus, checks: Array<CheckResult & { fresh: boolean }>, projects: number, changed: number): string {
  const fresh = checks.filter((check) => check.fresh)
  const names = (list: CheckResult[]): string => {
    const unique = [...new Set(list.map((check) => check.name))]
    return unique.length <= 4 ? unique.join(', ') : `${unique.slice(0, 3).join(', ')} and ${unique.length - 3} more`
  }
  const passed = fresh.filter((check) => check.status === 'passed')
  const failed = fresh.filter((check) => (check.status === 'failed' || check.status === 'timed_out') && !report.isPreExisting(check))
  const blocked = fresh.filter((check) => check.status === 'error')
  const where = projects > 1 ? ` in ${projects} projects` : ''
  switch (status) {
    case 'verified':
      return `Verified: ${names(passed)} passed on the final state${where}.`
    case 'failed':
      return `Failed: ${names(failed)} ${failed.length === 1 ? 'fails' : 'fail'} on the final state${passed.length ? `; ${names(passed)} passed` : ''}.`
    case 'partial': {
      const parts = [passed.length ? `${names(passed)} passed` : '', blocked.length ? `${names(blocked)} could not run` : '']
      const preexisting = fresh.filter((check) => report.isPreExisting(check))
      if (preexisting.length) parts.push(`${names(preexisting)} only has failures that were there before`)
      return `Partially verified: ${parts.filter(Boolean).join('; ') || 'some changes have no passing check on their final state'}.`
    }
    case 'blocked':
      return `Blocked: ${blocked.length ? `${names(blocked)} could not run` : 'the checks could not run'}, so the changes are not established.`
    case 'unverified':
      return changed > 0
        ? `Unverified: ${changed} changed file${changed === 1 ? ' has' : 's have'} no passing check on ${changed === 1 ? 'its' : 'their'} final state.`
        : 'Unverified: the recorded checks do not describe the final state.'
    case 'not_applicable':
      return 'No code or build configuration changed.'
  }
}
