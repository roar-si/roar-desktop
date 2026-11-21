import { Globe, ShieldAlert, Terminal, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useChat } from '@/store/chat'
import { Button, Modal } from './ui'

/** Seconds left before the main process refuses an unanswered request on its own. */
function secondsLeft(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
}

/**
 * A command Roar judged destructive, waiting for the user's decision. The
 * command does not run until this is answered; Escape or Deny refuses it, and
 * so does leaving it unanswered until it expires.
 */
export function ApprovalDialog() {
  const pending = useChat((state) => state.approvals[0])
  const approve = useChat((state) => state.approve)
  const [left, setLeft] = useState(0)

  useEffect(() => {
    if (!pending) return
    const tick = (): void => setLeft(secondsLeft(pending.request.expiresAt))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [pending])

  if (!pending) return null
  const { request } = pending
  const deny = (): void => approve(request.id, false)
  const browser = request.tool === 'browser'

  return (
    <Modal onClose={deny} className="w-[min(680px,94vw)]" labelledBy="approval-title">
      <div className="flex items-center gap-2.5 border-b border-line px-5 py-3.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-danger-soft text-danger">
          <ShieldAlert className="size-4" />
        </span>
        <div className="min-w-0">
          <h2 id="approval-title" className="text-[14px] font-semibold">
            {browser ? 'Let the agent do this in the browser?' : 'Run this command?'}
          </h2>
          <p className="text-[12px] text-subtle">{browser ? 'Roar flagged this browser action as sensitive. It happens only if you approve.' : 'Roar flagged it as destructive. It runs only if you approve.'}</p>
        </div>
      </div>

      <div className="flex flex-col gap-3 px-5 py-4">
        <div>
          <p className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium tracking-wide text-subtle uppercase">
            {browser ? <Globe className="size-3" /> : <Terminal className="size-3" />} {browser ? 'Action' : 'Command'}
          </p>
          <pre className="selectable max-h-56 overflow-auto rounded-lg bg-[var(--code-bg)] px-3 py-2 font-mono text-[12.5px] leading-relaxed break-words whitespace-pre-wrap">
            {request.command}
          </pre>
        </div>
        <p className="selectable font-mono text-[11.5px] break-all text-subtle">
          {request.cwd}
          {request.shell ? `  ·  ${request.shell}` : ''}
        </p>
        <div className="rounded-lg border border-danger/20 bg-danger-soft/50 px-3 py-2">
          <p className="mb-1 flex items-center gap-1.5 text-[12px] font-medium text-danger">
            <TriangleAlert className="size-3.5" /> What it could do
          </p>
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-[12px] text-fg">
            {request.risks.map((risk) => (
              <li key={risk}>{risk}</li>
            ))}
          </ul>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3.5">
        <p className="text-[12px] text-subtle">
          {left > 0 ? `Declined automatically in ${left}s if unanswered.` : 'Declining automatically…'}
        </p>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={deny} data-autofocus>
            Deny
          </Button>
          <Button variant="danger" onClick={() => approve(request.id, true)} data-testid="approval-allow">
            {browser ? 'Allow' : 'Run command'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
