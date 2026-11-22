import {
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Clock,
  ExternalLink,
  Image,
  LoaderCircle,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldMinus,
  ShieldQuestionMark,
  ShieldX,
  TriangleAlert
} from 'lucide-react'
import { memo, useState, type ReactNode } from 'react'
import type { ChangedFile, CheckResult, CheckStatus, Criterion, VerificationGate, VerificationRun, VerificationStatus, VerificationSummary } from '@shared/schemas'
import { api, cn, errorMessage, formatDuration } from '@/lib/utils'
import { useApp } from '@/store/app'

/**
 * How the evidence stands for a reply: Roar's own verdict from the checks it
 * recorded, shown apart from whatever the model wrote.
 */

type Tone = 'ok' | 'danger' | 'warn' | 'muted'

const STATUS: Record<VerificationStatus, { label: string; icon: typeof Shield; tone: Tone }> = {
  verified: { label: 'Verified', icon: ShieldCheck, tone: 'ok' },
  partial: { label: 'Partially verified', icon: ShieldAlert, tone: 'warn' },
  failed: { label: 'Verification failed', icon: ShieldX, tone: 'danger' },
  blocked: { label: 'Verification blocked', icon: ShieldMinus, tone: 'warn' },
  unverified: { label: 'Unverified', icon: ShieldQuestionMark, tone: 'muted' },
  not_applicable: { label: 'Nothing to verify', icon: Shield, tone: 'muted' }
}

/** The outcome as one word, for places that already say "verification". */
const OUTCOME: Record<VerificationStatus, string> = {
  verified: 'verified',
  partial: 'partially verified',
  failed: 'failed',
  blocked: 'blocked',
  unverified: 'unverified',
  not_applicable: 'nothing to verify'
}

const CHECK_STATUS: Record<CheckStatus, { label: string; icon: typeof CircleCheck; className: string }> = {
  passed: { label: 'Passed', icon: CircleCheck, className: 'text-ok' },
  failed: { label: 'Failed', icon: CircleX, className: 'text-danger' },
  error: { label: 'Could not run', icon: CircleSlash, className: 'text-accent' },
  timed_out: { label: 'Timed out', icon: Clock, className: 'text-danger' },
  cancelled: { label: 'Stopped', icon: CircleDashed, className: 'text-subtle' },
  no_tests: { label: 'No tests found', icon: CircleDashed, className: 'text-accent' }
}

const SOURCE: Record<CheckResult['source'], string> = {
  detected: 'project',
  project: '.roar/verify.json',
  agent: 'agent-defined',
  command: 'run by the agent'
}

const toneClasses: Record<Tone, string> = {
  ok: 'border-ok/30 text-ok',
  danger: 'border-danger/30 text-danger',
  warn: 'border-accent/30 text-accent',
  muted: 'border-line text-subtle'
}

/** A path relative to its project, for display. */
function shortPath(path: string, root: string | undefined): string {
  if (!root) return path
  const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const full = normalize(path)
  const base = normalize(root)
  const caseless = /^[a-z]:\//i.test(base)
  const inside = caseless ? full.toLowerCase().startsWith(`${base.toLowerCase()}/`) : full.startsWith(`${base}/`)
  return inside ? full.slice(base.length + 1) : path
}

function openEvidence(path: string): void {
  api.app.openEvidence(path).catch((error) => useApp.getState().toast('error', `Could not open the file: ${errorMessage(error)}`))
}

function EvidenceLink({ path, label, icon: Icon }: { path: string; label: string; icon: typeof ExternalLink }) {
  return (
    <button
      type="button"
      onClick={() => openEvidence(path)}
      title={path}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-muted hover:bg-hover hover:text-fg"
    >
      <Icon className="size-3" />
      {label}
    </button>
  )
}

function Pre({ children }: { children: ReactNode }) {
  return (
    <pre className="selectable max-h-64 overflow-auto rounded-lg bg-hover px-3 py-2 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap">
      {children}
    </pre>
  )
}

function comparisonText(check: CheckResult): string | null {
  const comparison = check.comparison
  if (!comparison) return null
  const against = comparison.baseline === 'run' ? 'the run before the changes' : 'the last result on the starting state'
  if (check.status === 'passed') return comparison.fixed.length > 0 ? `Fixed ${comparison.fixed.length} failure${comparison.fixed.length === 1 ? '' : 's'} compared with ${against}.` : null
  if (check.status !== 'failed') return null
  if (comparison.baselineStatus === 'passed') return `Passed in ${against}; these failures are new.`
  if (comparison.newFailures.length === 0) return `Failed in ${against} too; no new failures.`
  return `${comparison.newFailures.length} new failure${comparison.newFailures.length === 1 ? '' : 's'} compared with ${against}${comparison.persisting.length ? `; ${comparison.persisting.length} already there` : ''}.`
}

const CheckRow = memo(function CheckRow({ check, stale }: { check: CheckResult; stale?: boolean }) {
  const [open, setOpen] = useState(false)
  const status = CHECK_STATUS[check.status]
  const Icon = status.icon
  const comparison = comparisonText(check)
  const newFailures = new Set(check.comparison?.newFailures ?? [])
  const errors = (check.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === 'error')
  const warnings = (check.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === 'warning')
  return (
    <div className="rounded-lg border border-line bg-elevated" data-check={check.name} data-check-status={check.status}>
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-hover/60">
        <Icon className={cn('size-3.5 shrink-0', status.className)} aria-label={status.label} />
        <span className="shrink-0 font-medium text-fg">{check.name}</span>
        {check.partial ? <span className="shrink-0 rounded bg-hover px-1.5 py-px text-[10.5px] text-subtle">partial</span> : null}
        {stale ? (
          <span className="shrink-0 rounded bg-hover px-1.5 py-px text-[10.5px] text-subtle" title="This result describes an earlier state; the files changed after it ran.">
            before final changes
          </span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{check.summary}</span>
        <span className="shrink-0 font-mono text-[10.5px] text-subtle tabular-nums">{formatDuration(check.durationMs)}</span>
        <ChevronDown className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="flex animate-fade-in flex-col gap-2 border-t border-line px-2.5 py-2 text-[12px]">
          <p className="selectable font-mono text-[11.5px] break-all text-muted">
            {check.command ?? (check.url ? `GET ${check.url}` : '')}
            {check.cwd ? <span className="text-subtle">{`  ·  in ${check.cwd}`}</span> : null}
            {check.shell ? <span className="text-subtle">{`  ·  ${check.shell}`}</span> : null}
          </p>
          <p className="text-[11.5px] text-subtle">
            {status.label}
            {check.exitCode !== undefined && check.exitCode !== null ? ` · exit code ${check.exitCode}` : ''} · {SOURCE[check.source]}
          </p>
          {comparison ? <p className="text-[12px] text-muted">{comparison}</p> : null}
          {(check.failures ?? []).length > 0 ? (
            <ul className="selectable flex flex-col gap-0.5 font-mono text-[11.5px]">
              {check.failures!.map((name) => (
                <li key={name} className="break-all text-danger">
                  ✗ {name}
                  {newFailures.has(`test: ${name}`) ? <span className="ml-1.5 text-[10.5px] text-subtle">new</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {errors.length + warnings.length > 0 ? (
            <ul className="selectable flex flex-col gap-0.5 font-mono text-[11.5px]">
              {[...errors, ...warnings].slice(0, 30).map((diagnostic, index) => (
                <li key={index} className={cn('break-all', diagnostic.severity === 'error' ? 'text-fg' : 'text-subtle')}>
                  {diagnostic.file ? `${diagnostic.file}${diagnostic.line ? `:${diagnostic.line}${diagnostic.column ? `:${diagnostic.column}` : ''}` : ''}  ` : ''}
                  {diagnostic.code ? `${diagnostic.code}  ` : ''}
                  {diagnostic.message}
                </li>
              ))}
            </ul>
          ) : null}
          {check.excerpt ? <Pre>{check.excerpt}</Pre> : null}
          {check.outputPath || check.screenshotPath ? (
            <div className="flex flex-wrap gap-1">
              {check.outputPath ? <EvidenceLink path={check.outputPath} label="Full output" icon={ExternalLink} /> : null}
              {check.screenshotPath ? <EvidenceLink path={check.screenshotPath} label="Screenshot" icon={Image} /> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
})

export function CheckList({ checks, freshness }: { checks: CheckResult[]; freshness?: (check: CheckResult) => boolean }) {
  if (checks.length === 0) return <p className="text-[12px] text-subtle italic">No checks ran.</p>
  return (
    <div className="flex flex-col gap-1">
      {checks.map((check) => (
        <CheckRow key={`${check.id}:${check.startedAt}`} check={check} stale={freshness ? !freshness(check) : false} />
      ))}
    </div>
  )
}

function Criteria({ criteria }: { criteria: Criterion[] }) {
  const icon = { verified: CircleCheck, failed: CircleX, unverified: CircleDashed }
  const color = { verified: 'text-ok', failed: 'text-danger', unverified: 'text-subtle' }
  return (
    <ul className="flex flex-col gap-1">
      {criteria.map((criterion, index) => {
        const Icon = icon[criterion.status]
        return (
          <li key={index} className="flex items-start gap-2 text-[12.5px]">
            <Icon className={cn('mt-0.5 size-3.5 shrink-0', color[criterion.status])} aria-label={criterion.status} />
            <span className="selectable min-w-0 flex-1">
              {criterion.text}
              <span className="ml-1.5 text-[11px] text-subtle">{criterion.checks.length > 0 ? criterion.checks.join(', ') : 'no check linked'}</span>
            </span>
          </li>
        )
      })}
    </ul>
  )
}

const VIA: Record<ChangedFile['via'], string> = { file_tool: 'file tool', command: 'command', verification: 'by the checks', unknown: 'not observed' }

function ChangedFiles({ files, total }: { files: ChangedFile[]; total: number }) {
  const [open, setOpen] = useState(false)
  if (files.length === 0) return null
  return (
    <div>
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex items-center gap-1 text-[12px] text-muted hover:text-fg">
        <ChevronDown className={cn('size-3 transition-transform duration-150', open && 'rotate-180')} />
        {total} changed file{total === 1 ? '' : 's'}
      </button>
      {open ? (
        <ul className="mt-1 flex animate-fade-in flex-col gap-0.5 font-mono text-[11.5px] selectable">
          {files.map((file) => (
            <li key={file.path} className="flex min-w-0 items-baseline gap-2" title={file.path}>
              <span className={cn('w-14 shrink-0 text-[10.5px]', file.change === 'deleted' ? 'text-danger' : file.change === 'added' ? 'text-ok' : 'text-subtle')}>{file.change ?? 'changed'}</span>
              <span className="min-w-0 flex-1 truncate">{shortPath(file.path, file.root)}</span>
              <span className="shrink-0 text-[10.5px] text-subtle">{file.kind === 'doc' || file.kind === 'other' ? `${file.kind} · ` : ''}{VIA[file.via]}</span>
            </li>
          ))}
          {total > files.length ? <li className="text-subtle">… {total - files.length} more</li> : null}
        </ul>
      ) : null}
    </div>
  )
}

/** The verification status of a whole reply, under its text. */
export const VerificationPanel = memo(function VerificationPanel({ summary }: { summary: VerificationSummary }) {
  const config = STATUS[summary.status]
  const [open, setOpen] = useState(summary.status === 'failed' || summary.status === 'blocked' || (summary.unsupportedClaims?.length ?? 0) > 0)
  const Icon = config.icon
  const fresh = new Map(summary.checks.map((check) => [`${check.id}:${check.startedAt}`, check.fresh]))
  return (
    <div className={cn('mt-3 animate-rise-in rounded-xl border bg-elevated text-[13px]', toneClasses[config.tone].split(' ')[0])} data-testid="verification-panel" data-status={summary.status}>
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex w-full min-w-0 items-start gap-2 px-3 py-2 text-left hover:bg-hover/60">
        <Icon className={cn('mt-0.5 size-4 shrink-0', toneClasses[config.tone].split(' ')[1])} />
        <span className="min-w-0 flex-1">
          <span className="font-medium text-fg">{config.label}</span>
          <span className="selectable ml-2 text-muted">{summary.headline}</span>
        </span>
        {summary.gateCycles > 0 ? (
          <span className="shrink-0 rounded bg-hover px-1.5 py-px text-[10.5px] text-subtle" title="Times Roar sent the model back because its work was not established.">
            sent back {summary.gateCycles}×
          </span>
        ) : null}
        <ChevronDown className={cn('mt-0.5 size-3.5 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="flex animate-fade-in flex-col gap-2.5 border-t border-line px-3 py-2.5">
          {summary.unsupportedClaims && summary.unsupportedClaims.length > 0 ? (
            <p className="flex items-start gap-2 rounded-lg bg-danger-soft px-2.5 py-1.5 text-[12.5px]" data-testid="unsupported-claims">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-danger" />
              <span>
                The reply says {summary.unsupportedClaims.map((claim) => `“${claim}”`).join(', ')}, but no passing check on the final state supports it.
              </span>
            </p>
          ) : null}
          {summary.notes && summary.notes.length > 0 ? (
            <ul className="flex flex-col gap-0.5 text-[12px] text-muted">
              {summary.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          ) : null}
          {summary.criteria && summary.criteria.length > 0 ? <Criteria criteria={summary.criteria} /> : null}
          <CheckList checks={summary.checks} freshness={(check) => fresh.get(`${check.id}:${check.startedAt}`) ?? true} />
          <ChangedFiles files={summary.changedFiles} total={summary.changedCount} />
        </div>
      ) : null}
    </div>
  )
})

/** One verification run (a verify call, or a check recognized in a command). */
export function RunDetails({ run }: { run: VerificationRun }) {
  return (
    <div className="flex flex-col gap-1.5" data-testid="verification-run" data-status={run.status}>
      <p className="text-[10.5px] font-medium tracking-wide text-subtle uppercase">Verification · {OUTCOME[run.status]}</p>
      {run.criteria && run.criteria.length > 0 ? <Criteria criteria={run.criteria} /> : null}
      <CheckList checks={run.checks} />
    </div>
  )
}

/** Roar's response when the model ended its turn with work that was not established. */
export const GateCard = memo(function GateCard({ gate }: { gate: VerificationGate }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-2.5 animate-rise-in rounded-xl border border-accent/30 bg-accent-soft/40 text-[13px]" data-testid="verification-gate">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left">
        <ShieldAlert className="size-3.5 shrink-0 text-accent" />
        <span className="shrink-0 font-medium text-muted">Roar sent the work back</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-subtle">
          check {gate.cycle}
          {gate.run ? ` · ran ${gate.run.checks.length} check${gate.run.checks.length === 1 ? '' : 's'}: ${OUTCOME[gate.run.status]}` : ''}
        </span>
        <ChevronDown className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="flex animate-fade-in flex-col gap-2.5 border-t border-accent/20 px-3 py-2.5">
          {gate.run ? <CheckList checks={gate.run.checks} /> : null}
          <div>
            <p className="mb-1 text-[10.5px] font-medium tracking-wide text-subtle uppercase">Sent to the model</p>
            <Pre>{gate.message}</Pre>
          </div>
        </div>
      ) : null}
    </div>
  )
})

/** What verification is doing while the reply waits for it. */
export function VerifyingLine({ text }: { text: string }) {
  return (
    <p className="my-2 flex animate-fade-in items-center gap-2 text-[12.5px] text-muted" data-testid="verifying">
      <LoaderCircle className="size-3.5 shrink-0 animate-spin text-accent" />
      <span className="min-w-0 truncate">{text}</span>
    </p>
  )
}
