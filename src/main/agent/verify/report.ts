import type { CheckResult, CheckStatus, Criterion, VerificationRun, VerificationStatus } from '@shared/schemas'
import type { ProjectPlan } from './detect'
import { displayPath } from './paths'

/**
 * Text renderings of verification: what the model is shown (tool results and
 * the gate's message) and the one-line headline the reader sees. Everything
 * here states recorded facts — commands, exit codes, counts, file:line
 * diagnostics, log paths — and never more than the evidence shows.
 */

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

const STATUS_WORDS: Record<CheckStatus, string> = {
  passed: 'passed',
  failed: 'FAILED',
  error: 'COULD NOT RUN',
  timed_out: 'TIMED OUT',
  cancelled: 'STOPPED',
  no_tests: 'NO TESTS FOUND'
}

export const RUN_STATUS_WORDS: Record<VerificationStatus, string> = {
  verified: 'verified',
  partial: 'partially verified',
  failed: 'failed',
  blocked: 'blocked',
  unverified: 'unverified',
  not_applicable: 'nothing to verify'
}

/** Whether every failure of a failing check was already there before the changes. */
export function isPreExisting(result: CheckResult): boolean {
  const comparison = result.comparison
  if (!comparison || (result.status !== 'failed' && result.status !== 'timed_out')) return false
  return comparison.baselineStatus !== 'passed' && comparison.baselineStatus !== 'no_tests' && comparison.newFailures.length === 0
}

/** A set of results as one status. */
export function statusOf(results: CheckResult[]): VerificationStatus {
  if (results.length === 0) return 'unverified'
  const failing = results.filter((result) => result.status === 'failed' || result.status === 'timed_out')
  if (failing.some((result) => !isPreExisting(result))) return 'failed'
  const passed = results.filter((result) => result.status === 'passed')
  if (failing.length > 0) return 'partial'
  if (results.some((result) => result.status === 'error')) return passed.length > 0 ? 'partial' : 'blocked'
  if (results.some((result) => result.status === 'cancelled')) return passed.length > 0 ? 'partial' : 'unverified'
  return passed.length > 0 ? 'verified' : 'unverified'
}

function where(result: CheckResult): string {
  return result.command ?? (result.url ? `GET ${result.url}` : '')
}

export function checkLine(result: CheckResult): string {
  const scope = result.partial ? ' (partial)' : ''
  return `- ${result.name}${scope} · ${where(result)} · ${STATUS_WORDS[result.status]} (${result.summary}) · ${formatDuration(result.durationMs)}`
}

function comparisonLine(result: CheckResult): string | null {
  const comparison = result.comparison
  if (!comparison) return null
  const against = comparison.baseline === 'run' ? 'the run before the changes' : 'the last result on this state before the changes'
  if (result.status === 'passed') {
    return comparison.fixed.length > 0 ? `  Compared with ${against}: fixed ${comparison.fixed.length} failure${comparison.fixed.length === 1 ? '' : 's'}.` : null
  }
  if (result.status !== 'failed') return null
  if (comparison.baselineStatus === 'passed') return `  Compared with ${against}: this check passed then, so its failures are new.`
  if (isPreExisting(result)) {
    return comparison.persisting.length > 0
      ? `  Compared with ${against}: all ${comparison.persisting.length} failure${comparison.persisting.length === 1 ? '' : 's'} were already there; nothing new.`
      : `  Compared with ${against}: it failed then too, and no new failure was found.`
  }
  return `  Compared with ${against}: ${comparison.newFailures.length} new failure${comparison.newFailures.length === 1 ? '' : 's'}${comparison.persisting.length ? `, ${comparison.persisting.length} already there` : ''}${comparison.fixed.length ? `, ${comparison.fixed.length} fixed` : ''}.`
}

/** The details a reader needs to act on a check that did not pass. */
export function checkDetails(result: CheckResult, maxChars = 3_000): string[] {
  const lines: string[] = []
  const comparison = comparisonLine(result)
  if (comparison) lines.push(comparison)
  if (result.status === 'passed') {
    if (result.screenshotPath) lines.push(`    Screenshot: ${result.screenshotPath}`)
    return lines
  }
  const newOnes = new Set(result.comparison?.newFailures ?? [])
  for (const name of (result.failures ?? []).slice(0, 10)) lines.push(`    ✗ ${name}${newOnes.has(`test: ${name}`) ? ' (new)' : ''}`)
  if ((result.failures?.length ?? 0) > 10) lines.push(`    … ${result.failures!.length - 10} more failing tests`)
  const errors = (result.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === 'error')
  for (const diagnostic of errors.slice(0, 15)) {
    const position = diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}${diagnostic.column ? `:${diagnostic.column}` : ''}` : ''} ` : ''
    lines.push(`    ${position}${diagnostic.code ? `${diagnostic.code}: ` : ''}${diagnostic.message}`)
  }
  if (errors.length > 15) lines.push(`    … ${errors.length - 15} more errors`)
  // The output itself, when the parsed details do not already explain the failure.
  if (result.excerpt && (lines.length <= 1 || result.status !== 'failed' || (result.failures?.length ?? 0) > 0)) {
    const excerpt = result.excerpt.length > maxChars ? `…${result.excerpt.slice(-maxChars)}` : result.excerpt
    lines.push('    Output:', ...excerpt.split('\n').map((line) => `    | ${line}`))
  }
  if (result.outputPath) lines.push(`    Full output: ${result.outputPath}`)
  if (result.screenshotPath) lines.push(`    Screenshot: ${result.screenshotPath}`)
  return lines
}

/** What the verify tool returns to the model. */
export function describeRun(run: VerificationRun, notes: string[], criteria: Criterion[] | undefined): string {
  const lines: string[] = []
  for (const root of run.roots) {
    const changed = root.changedFiles.length > 0 ? `; changed in this reply: ${root.changedFiles.slice(0, 12).join(', ')}${root.changedFiles.length > 12 ? `, … (${root.changedFiles.length} files)` : ''}` : ''
    lines.push(`Verification of ${root.root} (${root.tracking === 'git' ? 'git' : root.tracking === 'scan' ? 'folder scan' : 'files written by tools'}${changed})`)
    if (root.note) lines.push(`  ${root.note}`)
    for (const result of run.checks.filter((check) => check.root === root.root)) {
      lines.push(checkLine(result), ...checkDetails(result))
    }
  }
  if (run.checks.length === 0) lines.push('No checks ran.')
  for (const note of notes) lines.push(`Note: ${note}`)
  if (criteria && criteria.length > 0) {
    lines.push('Criteria:')
    for (const criterion of criteria) lines.push(`- [${criterion.status}] ${criterion.text}${criterion.checks.length ? ` (${criterion.checks.join(', ')})` : ' (no check linked)'}`)
  }
  lines.push(`Status: ${RUN_STATUS_WORDS[run.status]}.`)
  return lines.join('\n')
}

/** What verify with plan_only returns: what would run, and why. */
export function describePlan(items: Array<{ plan: ProjectPlan; tracking: string; changed: string[] }>, extra: string[]): string {
  const lines: string[] = []
  for (const { plan, tracking, changed } of items) {
    lines.push(`Project ${plan.root} (${plan.ecosystems.join(', ') || 'no recognized tooling'}; changes tracked by ${tracking})`)
    if (changed.length > 0) lines.push(`  Changed in this reply: ${changed.slice(0, 20).map((file) => displayPath(file, plan.root)).join(', ')}${changed.length > 20 ? ', …' : ''}`)
    if (plan.configError) lines.push(`  ${plan.configError}`)
    if (plan.checks.length === 0 && !plan.configError) lines.push('  No checks were found. Pass commands or probes to verify, or list checks in .roar/verify.json.')
    for (const check of plan.checks) {
      lines.push(`  - ${check.name} [${check.kind}${check.partial ? ', partial' : ''}] ${check.command}${check.cwd !== plan.root ? ` (in ${check.cwd})` : ''}`)
      lines.push(`      ${check.why}; time limit ${formatDuration(check.timeoutMs)}`)
    }
    for (const note of plan.notes) lines.push(`  Note: ${note}`)
  }
  lines.push(...extra)
  return lines.join('\n')
}

export interface GateProblem {
  root: string
  /** What is wrong, in one paragraph, followed by detail lines. */
  lines: string[]
}

/** The message sent back to the model when its turn ended with work that is not established. */
export function gateMessage(options: {
  cycle: number
  maxCycles: number
  changed: Array<{ root: string; files: string[] }>
  ran: CheckResult[]
  problems: GateProblem[]
  claims: string[]
}): string {
  const lines = ['[Roar verification — an automatic message from the app, not from the user]', '']
  const changed = options.changed.map(({ root, files }) => `${files.length} file${files.length === 1 ? '' : 's'} in ${root} (${files.slice(0, 8).join(', ')}${files.length > 8 ? ', …' : ''})`)
  if (changed.length > 0) lines.push(`Your turn ended with changes: ${changed.join('; ')}.`)
  if (options.ran.length > 0) {
    lines.push('', 'Roar ran these checks on the final state:')
    for (const result of options.ran) lines.push(checkLine(result))
  }
  for (const problem of options.problems) lines.push('', ...problem.lines)
  if (options.claims.length > 0) {
    lines.push('', `Your reply says ${options.claims.map((claim) => `"${claim}"`).join(', ')}, but no passing check on the final state supports ${options.claims.length === 1 ? 'that' : 'those statements'}.`)
  }
  lines.push(
    '',
    `Fix what failed and end your turn again; Roar checks the final state each time (this was check ${options.cycle} of ${options.maxCycles}). Use the verify tool to rerun checks while you work. If something cannot be fixed here, or a failure does not come from your changes, say so plainly in your reply instead of claiming success — the reply is marked with what the evidence shows either way.`
  )
  return lines.join('\n')
}
