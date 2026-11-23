import { Check, CircleDashed, CircleSlash, ListChecks, LoaderCircle } from 'lucide-react'
import { memo } from 'react'
import type { AgentRound } from '@shared/schemas'
import { cn } from '@/lib/utils'

type Step = { step: string; status: 'pending' | 'in_progress' | 'done' | 'blocked' }

const MARK = {
  pending: { icon: CircleDashed, className: 'text-subtle' },
  in_progress: { icon: LoaderCircle, className: 'text-subtle animate-spin' },
  done: { icon: Check, className: 'text-ok' },
  blocked: { icon: CircleSlash, className: 'text-danger' }
} as const

/** The last plan the model recorded, from the reply's rounds. */
function latestPlan(rounds: AgentRound[]): Step[] | null {
  for (let index = rounds.length - 1; index >= 0; index--) {
    const calls = rounds[index]?.calls ?? []
    for (let at = calls.length - 1; at >= 0; at--) {
      const call = calls[at]
      if (call?.name !== 'update_plan' || call.output === undefined) continue
      const steps = call.input['steps']
      if (!Array.isArray(steps)) continue
      const parsed: Step[] = []
      for (const raw of steps) {
        if (typeof raw !== 'object' || raw === null) continue
        const step = (raw as Record<string, unknown>)['step']
        const status = (raw as Record<string, unknown>)['status']
        if (typeof step !== 'string' || step.length === 0) continue
        if (status !== 'pending' && status !== 'in_progress' && status !== 'done' && status !== 'blocked') continue
        parsed.push({ step, status })
      }
      if (parsed.length > 0) return parsed
    }
  }
  return null
}

/** The model's checklist for the task, kept current as it works. */
export const AgentPlan = memo(function AgentPlan({ rounds, live }: { rounds: AgentRound[]; live: boolean }) {
  const steps = latestPlan(rounds)
  if (!steps) return null
  const done = steps.filter((step) => step.status === 'done').length
  return (
    <div className="mb-3 rounded-card border border-line bg-elevated text-ui" data-testid="agent-plan">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <ListChecks className="size-3.5 shrink-0 text-muted" />
        <span className="text-heading font-semibold text-fg">Plan</span>
        <span className="ml-auto font-mono text-meta text-subtle tabular-nums">
          {done}/{steps.length}
        </span>
        {live && done < steps.length ? <LoaderCircle className="size-3.5 shrink-0 animate-spin text-subtle" aria-label="Working" /> : null}
      </div>
      <ol className="flex flex-col gap-1 px-3 py-2">
        {steps.map((step, index) => {
          const mark = MARK[step.status]
          const Icon = mark.icon
          return (
            <li key={`${index}-${step.step}`} className="flex items-start gap-2">
              <Icon className={cn('mt-0.5 size-3.5 shrink-0', mark.className)} aria-label={step.status} />
              <span
                className={cn(
                  'selectable min-w-0 flex-1 leading-relaxed',
                  step.status === 'done' ? 'text-subtle line-through decoration-subtle/60' : step.status === 'blocked' ? 'text-danger' : 'text-fg'
                )}
              >
                {step.step}
              </span>
            </li>
          )
        })}
      </ol>
    </div>
  )
})
