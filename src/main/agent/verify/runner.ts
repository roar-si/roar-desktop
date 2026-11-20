import { randomBytes } from 'node:crypto'
import { chmod, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { CheckResult, CheckStatus } from '@shared/schemas'
import { privateDir } from '../output'
import { runProcess, type ProcessOutcome } from '../process'
import type { ShellId, ShellInfo, ShellRegistry } from '../shells'
import type { PlannedCheck } from './detect'
import { parseOutput, type ParsedOutput } from './parse'

/**
 * Runs one check as a real process and grades it by its exit code. Checks run
 * non-interactively (CI mode, stdin closed, no colour codes), so test runners
 * do not wait in watch mode, snapshot tests do not write new snapshots, and
 * nothing waits for an answer.
 */
export const CHECK_ENV: Record<string, string> = {
  CI: 'true',
  FORCE_COLOR: '0',
  NO_COLOR: '1',
  PYTHONDONTWRITEBYTECODE: '1',
  PYTHONUNBUFFERED: '1',
  DOTNET_NOLOGO: '1'
}

const MAX_EXCERPT = 4_000

export function checkId(root: string, name: string): string {
  return `${root}::${name}`
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 40) || 'check'
}

/** Writes a check's complete output, headed by what ran, owner-only. */
export async function saveLog(outputDir: string | undefined, name: string, header: string[], text: string): Promise<string | undefined> {
  if (!outputDir) return undefined
  const dir = await privateDir(join(outputDir, 'verification'))
  const path = join(dir, `${safeName(name)}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}.log`)
  await writeFile(path, `${header.join('\n')}\n${'─'.repeat(60)}\n${text}`, { encoding: 'utf8', mode: 0o600 })
  await chmod(path, 0o600).catch(() => undefined)
  return path
}

/**
 * The part of a long output a reader needs: from the first sign of failure,
 * plus the end (where the summary and exit status are).
 */
export function excerptOf(text: string, max = MAX_EXCERPT): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  const marker = /^.*(?:FAIL|✖|×|●|Error|error\b|Traceback|panicked|AssertionError|ERROR|Exception).*$/m.exec(trimmed)
  const tail = trimmed.slice(-Math.floor(max * 0.4))
  if (!marker || marker.index >= trimmed.length - tail.length) return `…\n${trimmed.slice(-max)}`
  const head = trimmed.slice(marker.index, marker.index + Math.floor(max * 0.6))
  return `…\n${head}\n…\n${tail}`
}

function countSummary(parsed: ParsedOutput): string | null {
  if (parsed.tests) {
    const { passed, failed, skipped, total } = parsed.tests
    const parts: string[] = []
    if (passed !== undefined) parts.push(`${passed} passed`)
    if (failed !== undefined) parts.push(`${failed} failed`)
    if (skipped) parts.push(`${skipped} skipped`)
    if (parts.length === 0 && total !== undefined) parts.push(`${total} tests`)
    return parts.join(', ')
  }
  const errors = parsed.diagnostics.filter((item) => item.severity === 'error').length
  const warnings = parsed.diagnostics.length - errors
  if (errors === 0 && warnings === 0) return null
  return [errors ? `${errors}${errors >= 50 ? '+' : ''} error${errors === 1 ? '' : 's'}` : '', warnings ? `${warnings} warning${warnings === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ')
}

/** Grades a finished process: exit code first, then what the output says it could not do. */
export function gradeOutcome(
  check: Pick<PlannedCheck, 'kind' | 'expect' | 'timeoutMs'>,
  outcome: Pick<ProcessOutcome, 'exitCode' | 'signal' | 'timedOut' | 'aborted'>,
  parsed: ParsedOutput,
  text: string
): { status: CheckStatus; summary: string } {
  const counts = countSummary(parsed)
  const withCounts = (base: string): string => (counts ? `${base} — ${counts}` : base)
  if (outcome.aborted) return { status: 'cancelled', summary: 'stopped before it finished' }
  if (outcome.timedOut) return { status: 'timed_out', summary: withCounts(`timed out after ${formatDuration(check.timeoutMs)}; the process was stopped`) }
  if (outcome.exitCode === null) return { status: 'error', summary: outcome.signal ? `killed by ${outcome.signal}` : 'the command could not be started' }
  if (parsed.blocked) return { status: 'error', summary: `could not run: ${parsed.blocked}` }
  const nothingRan = parsed.noTests && (!parsed.tests || (parsed.tests.total ?? 0) === 0)
  if (check.kind === 'test' && nothingRan) return { status: 'no_tests', summary: `no tests were found (exit code ${outcome.exitCode})` }
  if (outcome.exitCode !== 0) return { status: 'failed', summary: withCounts(`exit code ${outcome.exitCode}`) }
  if ((parsed.tests?.failed ?? 0) > 0) return { status: 'failed', summary: withCounts('exit code 0, but the output reports failing tests') }
  if (check.expect) {
    let matched = false
    try {
      matched = new RegExp(check.expect, 'm').test(text)
    } catch {
      return { status: 'error', summary: `the expected-output pattern is not a valid regular expression: ${check.expect}` }
    }
    if (!matched) return { status: 'failed', summary: `exit code 0, but the output does not match /${check.expect}/` }
  }
  return { status: 'passed', summary: counts ?? 'exit code 0' }
}

export interface RunnerDeps {
  shells: ShellRegistry
  signal: AbortSignal
  /** Where the complete output is saved; without it only an excerpt is kept. */
  outputDir?: string
}

async function resolveShell(shells: ShellRegistry, requested: string | undefined): Promise<ShellInfo> {
  if (!requested) return shells.defaultShell()
  const id = requested.trim().toLowerCase() as ShellId
  const shell = (await shells.shells()).find((candidate) => candidate.id === id)
  if (!shell) throw new Error(`the shell "${requested}" is not available on this computer`)
  return shell
}

/** Runs one check to completion (or timeout, or cancellation) and records what it showed. */
export async function runCheck(check: PlannedCheck, root: string, deps: RunnerDeps): Promise<CheckResult> {
  const startedAt = Date.now()
  const base = {
    id: checkId(root, check.name),
    name: check.name,
    kind: check.kind,
    source: check.source,
    root,
    command: check.command,
    cwd: check.cwd,
    startedAt,
    ...(check.partial ? { partial: true } : {})
  }
  const blocked = (summary: string): CheckResult => ({ ...base, status: 'error', exitCode: null, durationMs: Date.now() - startedAt, summary })
  if (deps.signal.aborted) return { ...base, status: 'cancelled', exitCode: null, durationMs: 0, summary: 'stopped before it started' }

  let shell: ShellInfo
  try {
    shell = await resolveShell(deps.shells, check.shell)
  } catch (error) {
    return blocked(`could not run: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (shell.id === 'azure-cloud-shell') return blocked('could not run: checks run on this computer, not in Azure Cloud Shell')
  try {
    if (!statSync(check.cwd).isDirectory()) return blocked(`could not run: ${check.cwd} is not a folder`)
  } catch {
    return blocked(`could not run: the folder ${check.cwd} does not exist`)
  }

  const { spec, cleanup } = await deps.shells.invocation(shell, check.command, check.cwd, {
    env: { ...CHECK_ENV, ...check.env },
    ...(check.pathPrefix ? { pathPrefix: check.pathPrefix } : {})
  })
  let outcome: ProcessOutcome
  try {
    outcome = await runProcess(spec, { timeoutMs: check.timeoutMs, signal: deps.signal })
  } finally {
    await cleanup()
  }
  const text = stripVTControlCharacters(outcome.output).replace(/\r\n?/g, '\n')
  const parsed = parseOutput(text, { exitCode: outcome.exitCode, root, command: check.command })
  const { status, summary } = gradeOutcome(check, outcome, parsed, text)
  let outputPath: string | undefined
  try {
    outputPath = await saveLog(
      deps.outputDir,
      check.name,
      [`check: ${check.name} (${check.kind})`, `command: ${check.command}`, `cwd: ${check.cwd}`, `shell: ${shell.id}`, `status: ${status} — ${summary}`, `duration: ${formatDuration(outcome.durationMs)}`],
      text
    )
  } catch {
    // The excerpt below still carries the essentials.
  }
  return {
    ...base,
    shell: shell.id,
    status,
    exitCode: outcome.exitCode,
    durationMs: outcome.durationMs,
    summary,
    ...(parsed.tests ? { tests: parsed.tests } : {}),
    ...(parsed.diagnostics.length > 0 ? { diagnostics: parsed.diagnostics } : {}),
    ...(parsed.failures.length > 0 ? { failures: parsed.failures } : {}),
    ...(status !== 'passed' && text.trim().length > 0 ? { excerpt: excerptOf(text) } : {}),
    ...(outputPath ? { outputPath } : {})
  }
}
