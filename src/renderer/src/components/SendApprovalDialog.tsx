import { Globe, ShieldAlert, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { NetworkCredentialSource } from '@shared/network'
import { useNetwork } from '@/store/network'
import { Button, Modal } from './ui'

/** Seconds left before the main process refuses an unanswered send on its own. */
function secondsLeft(expiresAt: number): number {
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
}

/** Where the send's credentials came from: the captured request, the caller, or a network rule. */
function sourceLabel(source: NetworkCredentialSource): string {
  if (source === 'stored') return 'from the captured request'
  if (source === 'explicit') return 'supplied with this send'
  if (source === 'rule') return 'added or changed by a network rule'
  return 'no credentials'
}

/**
 * A risky `network_send` waiting for the user's decision. Nothing is sent until
 * this is answered; Escape, Deny or leaving it unanswered refuses it.
 *
 * The dialog shows what the person actually needs to judge the request: where
 * it goes, how sensitive that destination is, which credentials it carries and
 * why the agent says it needs them.
 */
export function SendApprovalDialog() {
  const pending = useNetwork((state) => state.approvals[0])
  const resolve = useNetwork((state) => state.resolveSendApproval)
  const [left, setLeft] = useState(0)
  const [acknowledged, setAcknowledged] = useState(false)
  const [choice, setChoice] = useState<'preserve' | 'omit'>('preserve')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setAcknowledged(false)
    setError(null)
    setBusy(false)
    setChoice(pending?.credentialPolicy === 'omit' ? 'omit' : 'preserve')
  }, [pending?.id, pending?.credentialPolicy])

  useEffect(() => {
    if (!pending) return
    const tick = (): void => setLeft(secondsLeft(pending.expiresAt))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [pending])

  if (!pending) return null

  const answer = async (approved: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const result = await resolve(pending.id, {
        approved,
        ...(pending.highRisk ? { acknowledgeHighRisk: acknowledged } : {}),
        ...(pending.allowCredentialChoice ? { credentialPolicy: choice } : {})
      })
      if (!result.accepted) {
        setError(result.message ?? 'The decision could not be recorded.')
        setBusy(false)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setBusy(false)
    }
  }
  const deny = (): void => {
    if (!busy) void answer(false)
  }
  const approve = (): void => {
    if (!busy && (!pending.highRisk || acknowledged)) void answer(true)
  }

  const reason =
    pending.reason === 'unsafe-destination'
      ? 'This destination is not on the public internet.'
      : pending.reason === 'rule-rewrite'
        ? 'A network rule rewrote the request to another place.'
        : pending.reason === 'redirect'
          ? 'The server redirected this request to another origin.'
          : pending.reason === 'explicit-credentials'
            ? 'This send carries credentials to an address they were not captured from.'
            : 'This send carries credentials captured from another origin.'

  return (
    <Modal onClose={deny} className="w-[min(720px,94vw)]" labelledBy="send-approval-title">
      <div className="flex items-center gap-2.5 border-b border-line px-5 py-3.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-danger-soft text-danger">
          <ShieldAlert className="size-4" />
        </span>
        <div className="min-w-0">
          <h2 id="send-approval-title" className="text-heading font-semibold">Send this request?</h2>
          <p className="text-secondary text-subtle">Roar flagged it as sensitive. It is sent only if you approve.</p>
        </div>
      </div>

      <div className="flex max-h-[70vh] flex-col gap-3 overflow-auto px-5 py-4">
        <div>
          <p className="section-label mb-1 flex items-center gap-1.5">
            <Globe className="size-3" /> Request
          </p>
          <pre className="selectable max-h-40 overflow-auto rounded-control bg-code-surface px-3 py-2 font-mono text-ui leading-relaxed break-all whitespace-pre-wrap">
            {pending.method} {pending.url}
          </pre>
        </div>

        <dl className="grid grid-cols-[7.5rem_1fr] gap-x-3 gap-y-1.5 text-secondary">
          <dt className="text-subtle">From</dt>
          <dd className="selectable font-mono break-all">{pending.baselineOrigin}</dd>
          <dt className="text-subtle">To</dt>
          <dd className={`selectable font-mono break-all ${pending.baselineOrigin !== pending.finalOrigin ? 'text-danger' : ''}`}>
            {pending.finalOrigin}
            {pending.baselineOrigin !== pending.finalOrigin ? '  (a different origin)' : ''}
          </dd>
          <dt className="text-subtle">Destination</dt>
          <dd className={pending.destinationClass === 'public' ? '' : 'text-danger'}>
            {pending.destinationClass}
            {pending.addresses.length > 0 ? `  ·  ${pending.addresses.join(', ')}` : ''}
          </dd>
          <dt className="text-subtle">Credentials</dt>
          <dd className="selectable">
            {pending.credentialHeaders.length > 0 ? pending.credentialHeaders.join(', ') : 'none'}
            {pending.credentialHeaders.length > 0 ? `  ·  ${sourceLabel(pending.credentialSource)}` : ''}
          </dd>
          {pending.credentialPolicy ? (
            <>
              <dt className="text-subtle">Handling</dt>
              <dd>{pending.credentialPolicy === 'preserve' ? 'They are sent as captured' : pending.credentialPolicy === 'omit' ? 'They are omitted' : 'They are replaced'}</dd>
            </>
          ) : null}
        </dl>

        {pending.redirectChain.length > 1 ? (
          <div>
            <p className="section-label mb-1">Redirect chain</p>
            <p className="selectable font-mono text-secondary break-all">{pending.redirectChain.join('  →  ')}</p>
          </div>
        ) : null}

        {pending.justification ? (
          <div>
            <p className="section-label mb-1">Why the agent needs it</p>
            <p className="selectable rounded-control bg-control px-3 py-2 text-ui leading-relaxed">{pending.justification}</p>
          </div>
        ) : null}

        <div className="rounded-control border border-danger/20 bg-danger-soft/50 px-3 py-2">
          <p className="mb-1 flex items-center gap-1.5 text-secondary font-normal text-danger">
            <TriangleAlert className="size-3.5" /> What it means
          </p>
          <p className="text-secondary text-fg">{reason}</p>
          {pending.highRisk ? (
            <p className="mt-1 text-secondary text-fg">
              A link-local or cloud-metadata address is not a normal website; approving it can expose machine identity or credentials.
            </p>
          ) : null}
        </div>

        {pending.allowCredentialChoice ? (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-secondary text-muted">Credentials on the next origin</legend>
            {(['preserve', 'omit'] as const).map((value) => (
              <label key={value} className="flex items-center gap-2 text-ui">
                <input type="radio" name="credential-choice" value={value} checked={choice === value} onChange={() => setChoice(value)} />
                {value === 'preserve' ? 'Keep them (the same server family is not guaranteed)' : 'Omit them (safer if the origin is unrelated)'}
              </label>
            ))}
          </fieldset>
        ) : null}

        {pending.highRisk ? (
          <label className="flex items-start gap-2 text-ui">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
              data-testid="send-approval-acknowledge"
            />
            I understand this destination is not a normal website and want to send the request anyway.
          </label>
        ) : null}

        {error ? (
          <p className="rounded-control border border-danger/20 bg-danger-soft px-3 py-2 text-secondary text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3.5">
        <p className="text-secondary text-subtle">
          {left > 0 ? `Declined automatically in ${left}s if unanswered.` : 'Declining automatically…'}
        </p>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={deny} disabled={busy} data-autofocus>
            Deny
          </Button>
          <Button
            variant="danger"
            onClick={approve}
            loading={busy}
            disabled={pending.highRisk && !acknowledged}
            data-testid="send-approval-allow"
          >
            Send
          </Button>
        </div>
      </div>
    </Modal>
  )
}
