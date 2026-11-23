import { CircleAlert, CircleCheck, Globe } from 'lucide-react'
import type { Message, ToolCall, ToolImage } from '@shared/schemas'
import { summary } from '../ToolCalls'
import { Screenshot } from './Screenshot'

/** What the latest page check of a reply reported, read from the browser tool's own summary line. */
export function lastPageCheck(calls: ToolCall[]): { url: string; errors: number; failed: number } | null {
  for (const call of [...calls].reverse()) {
    if ((call.name !== 'browser_navigate' && call.name !== 'browser_act') || call.isError || !call.output) continue
    const errors = /(\d+) new console errors?/.exec(call.output)
    const failed = /(\d+) failed requests?/.exec(call.output)
    const url = / — (\S+)\n/.exec(call.output)
    if (errors && failed) return { url: url?.[1] ?? '', errors: Number(errors[1]), failed: Number(failed[1]) }
  }
  return null
}

/**
 * The browser evidence of one agent reply — its screenshots and what its
 * latest page check found — shown beside the reply's diffs in Review.
 */
export function TurnBrowser({ message }: { message: Message | undefined }) {
  const calls = (message?.rounds ?? []).flatMap((round) => round.calls)
  const shots = calls.flatMap((call) => (call.images ?? []).map((image): { image: ToolImage; caption: string } => ({ image, caption: summary(call) })))
  const check = lastPageCheck(calls)
  if (shots.length === 0 && !check) return null
  const clean = check && check.errors === 0 && check.failed === 0
  return (
    <div className="mb-1.5 rounded-card border border-line bg-elevated px-2.5 py-2" data-testid="turn-browser">
      <p className="mb-1.5 flex items-center gap-1.5 text-secondary text-muted">
        <Globe className="size-3.5 text-subtle" />
        <span className="font-normal text-fg">Browser</span>
        {check ? (
          <span className={clean ? 'flex items-center gap-1 text-ok' : 'flex items-center gap-1 text-danger'}>
            {clean ? <CircleCheck className="size-3" /> : <CircleAlert className="size-3" />}
            {check.errors} console error{check.errors === 1 ? '' : 's'}, {check.failed} failed request{check.failed === 1 ? '' : 's'} on the last page check
          </span>
        ) : null}
      </p>
      {shots.length > 0 ? (
        <div className="flex gap-2 overflow-x-auto pb-0.5">
          {shots.slice(-6).map((shot) => (
            <Screenshot key={shot.image.path} image={shot.image} caption={shot.caption} className="shrink-0" />
          ))}
        </div>
      ) : null}
    </div>
  )
}
