import { randomBytes, timingSafeEqual } from 'node:crypto'
import type {
  CredentialPolicy,
  NetworkEvent,
  NetworkSendApprovalDecision,
  NetworkSendApprovalReason,
  NetworkSendApprovalRequest,
  NetworkSendApprovalState,
  NetworkSendSecurity
} from '@shared/network'
import { maskUrl } from '../browser/policy'
import { destinationKeyOf, type SendPlan } from './sendPolicy'

/**
 * The human decision behind a risky `network_send`.
 *
 * The policy engine decides what a send would do; this controller asks the
 * person whether it may. It never chooses a credential policy on its own: when
 * a redirect hop asks, the person's answer is handed back to the caller, and
 * when nobody can answer the send is refused rather than guessed at.
 *
 * An approval is bound to the exact destination — method, URL and every
 * resolved address — and the grant proves it. `authorize` mints a one-time
 * token for the final plan, so a plan rebuilt after the decision cannot quietly
 * point somewhere else or carry credentials the person did not see.
 */

/** How long a minted token stays valid before it must be used. */
const TOKEN_TTL_MS = 60_000
/** A floor and ceiling for how long a person has to answer. */
const MIN_TIMEOUT_MS = 5_000
const MAX_TIMEOUT_MS = 600_000
/** More than a handful of simultaneous questions is noise, not a workflow. */
const MAX_PENDING = 32
/** Nobody is asked about a destination this far in the future. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000

export type SendApprovalErrorCode = 'E_APPROVAL_DENIED' | 'E_APPROVAL_TIMEOUT' | 'E_APPROVAL_UNAVAILABLE' | 'E_APPROVAL_INVALID'

export class SendApprovalError extends Error {
  constructor(
    message: string,
    readonly code: SendApprovalErrorCode,
    /** How the flow should record the decision. */
    readonly approval: NetworkSendApprovalState,
    /** The origins the send would have visited, for the record. */
    readonly redirectChain: string[] = []
  ) {
    super(message)
    this.name = 'SendApprovalError'
  }
}

export interface SendApprovalControllerOptions {
  emit: (event: NetworkEvent) => void
  /** Whether a window can put the question to the person. */
  hasUi: () => boolean
  /**
   * The test seam used by the E2E suite; `src/main/index.ts` only sets it for an
   * unpackaged build. It approves with the plan's own policy and is recorded as
   * automatic, never as a person's decision.
   */
  autoApprove?: boolean
  now?: () => number
}

export interface SendApprovalInput {
  plan: SendPlan
  reason: NetworkSendApprovalReason
  /** Every origin visited so far, starting with the original destination. */
  redirectChain: string[]
  /** How long the person has to answer. */
  timeoutMs: number
  /** The person may keep or omit the credentials for a redirect hop. */
  allowCredentialChoice: boolean
}

/** An answered question. It is not a capability to send anywhere; `authorize` binds it to a plan. */
export interface SendApprovalGrant {
  id: string
  /** The policy the person (or the test seam) chose. */
  policy: CredentialPolicy | null
  /** SHA-256 of the destination the approval covers. */
  destinationKey: string
  /** The credential header names the person was shown. */
  approvedHeaders: string[]
  approvedAt: number
  /** The test seam answered rather than a person. */
  automatic: boolean
}

export interface SendApprovalResolution {
  accepted: boolean
  /** Why the decision was not taken, when it was not. */
  message?: string
}

interface Pending {
  request: NetworkSendApprovalRequest
  settle: (outcome: { decision: NetworkSendApprovalDecision } | { failure: SendApprovalError }) => void
  timer: ReturnType<typeof setTimeout>
}

interface Token {
  hash: string
  expiresAt: number
}

export class SendApprovalController {
  private readonly options: SendApprovalControllerOptions
  private readonly now: () => number
  private readonly pending = new Map<string, Pending>()
  private readonly tokens = new Map<string, Token>()
  private disposed = false

  constructor(options: SendApprovalControllerOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  /** The questions still waiting, oldest first. */
  list(): NetworkSendApprovalRequest[] {
    return [...this.pending.values()].map((entry) => entry.request).sort((left, right) => left.createdAt - right.createdAt)
  }

  /**
   * Emits the question and waits for an answer. Rejects with a
   * `SendApprovalError` when the person denies it, does not answer, or no
   * window exists; it never resolves an approval nobody gave.
   */
  request(input: SendApprovalInput): Promise<SendApprovalGrant> {
    const { plan } = input
    if (this.disposed) {
      return Promise.reject(new SendApprovalError('Roar is shutting down, so nothing was sent.', 'E_APPROVAL_UNAVAILABLE', 'denied', input.redirectChain))
    }
    if (this.pending.size >= MAX_PENDING) {
      return Promise.reject(
        new SendApprovalError('Too many sends are already waiting for approval. Nothing was sent.', 'E_APPROVAL_UNAVAILABLE', 'denied', input.redirectChain)
      )
    }
    if (this.options.autoApprove) {
      return Promise.resolve({
        id: `auto_${randomBytes(9).toString('hex')}`,
        policy: plan.credentialPolicy,
        destinationKey: destinationKeyOf(plan),
        approvedHeaders: [...plan.credentialHeaders],
        approvedAt: this.now(),
        automatic: true
      })
    }
    if (!this.options.hasUi()) {
      return Promise.reject(
        new SendApprovalError(
          `Sending to ${plan.finalOrigin} needs a person's approval, and no Roar window can ask. Nothing was sent.`,
          'E_APPROVAL_UNAVAILABLE',
          'denied',
          input.redirectChain
        )
      )
    }

    const createdAt = this.now()
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(Math.floor(input.timeoutMs), MAX_TIMEOUT_MS))
    const id = `snd_${randomBytes(9).toString('hex')}`
    const request: NetworkSendApprovalRequest = {
      id,
      method: plan.method.toUpperCase(),
      url: maskUrl(plan.url.toString()),
      baselineOrigin: plan.baselineOrigin,
      finalOrigin: plan.finalOrigin,
      destinationClass: plan.destinationClass,
      addresses: [...plan.addresses],
      credentialPolicy: plan.credentialPolicy,
      credentialHeaders: [...plan.credentialHeaders],
      credentialSource: plan.credentialSource,
      justification: plan.justification,
      reason: input.reason,
      highRisk: plan.highRisk,
      allowCredentialChoice: input.allowCredentialChoice,
      redirectChain: [...input.redirectChain],
      createdAt,
      expiresAt: createdAt + timeoutMs
    }

    return new Promise<SendApprovalGrant>((resolve, reject) => {
      const settle = (outcome: { decision: NetworkSendApprovalDecision } | { failure: SendApprovalError }): void => {
        const entry = this.pending.get(id)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pending.delete(id)
        this.options.emit({ type: 'send-approval-gone', id })
        if ('failure' in outcome) {
          reject(outcome.failure)
          return
        }
        if (!outcome.decision.approved) {
          reject(new SendApprovalError(`Sending to ${plan.finalOrigin} was denied. Nothing was sent.`, 'E_APPROVAL_DENIED', 'denied', input.redirectChain))
          return
        }
        resolve({
          id,
          policy: outcome.decision.credentialPolicy ?? plan.credentialPolicy,
          destinationKey: destinationKeyOf(plan),
          approvedHeaders: [...plan.credentialHeaders],
          approvedAt: this.now(),
          automatic: false
        })
      }
      const timer = setTimeout(() => {
        settle({
          failure: new SendApprovalError(
            `The approval for ${plan.finalOrigin} expired after ${Math.round(timeoutMs / 1000)} seconds. Nothing was sent.`,
            'E_APPROVAL_TIMEOUT',
            'timeout',
            input.redirectChain
          )
        })
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        request,
        settle,
        timer
      })
      this.options.emit({ type: 'send-approval', approval: request })
    })
  }

  /**
   * Answers a question. Returns `accepted: false` with a reason instead of
   * approving when the decision is incomplete — a high-risk destination needs
   * its acknowledgement, and only a redirect hop may choose a policy.
   */
  resolve(id: string, decision: NetworkSendApprovalDecision): SendApprovalResolution {
    const entry = this.pending.get(id)
    if (!entry) return { accepted: false, message: 'This send is no longer waiting for approval.' }
    if (!decision.approved) {
      entry.settle({ decision })
      return { accepted: true }
    }
    if (entry.request.highRisk && decision.acknowledgeHighRisk !== true) {
      return { accepted: false, message: 'This destination is high-risk. Tick the acknowledgement to approve it.' }
    }
    if (decision.credentialPolicy !== undefined) {
      if (!entry.request.allowCredentialChoice) return { accepted: false, message: 'This send does not offer a credential choice.' }
      if (!['preserve', 'omit', 'replace'].includes(decision.credentialPolicy)) {
        return { accepted: false, message: 'Choose preserve, omit or replace.' }
      }
    }
    if (decision.credentialPolicy === 'replace' && entry.request.credentialPolicy !== 'replace') {
      return { accepted: false, message: 'Replacement credentials were not prepared for this send; choose preserve or omit.' }
    }
    entry.settle({ decision })
    return { accepted: true }
  }

  /**
   * Binds an answered question to the final plan and mints the one-time token
   * the send must present. It refuses a plan whose destination differs from the
   * one the person saw, whose policy is not the one they chose, or that would
   * carry a credential header that was not disclosed.
   */
  authorize(grant: SendApprovalGrant, plan: SendPlan): string {
    this.bind(grant, plan)
    const token = randomBytes(24).toString('base64url')
    this.pruneTokens()
    this.tokens.set(token, { hash: plan.hash, expiresAt: this.now() + TOKEN_TTL_MS })
    return token
  }

  /**
   * Checks that an answered question covers the plan about to run, without
   * minting a token here. The daemon executes its own plans and mints their
   * tokens itself (`send.authorize`); the person's decision is still bound to
   * the destination, policy and credentials they saw, by the same checks.
   */
  bind(grant: SendApprovalGrant, plan: SendPlan): void {
    if (this.disposed) throw new SendApprovalError('Roar is shutting down, so nothing was sent.', 'E_APPROVAL_UNAVAILABLE', 'denied')
    const key = destinationKeyOf(plan)
    if (key !== grant.destinationKey) {
      throw new SendApprovalError('The send changed destination after it was approved. Nothing was sent.', 'E_APPROVAL_INVALID', 'denied')
    }
    if (plan.credentialPolicy !== grant.policy) {
      throw new SendApprovalError('The send changed its credential policy after it was approved. Nothing was sent.', 'E_APPROVAL_INVALID', 'denied')
    }
    const approved = new Set(grant.approvedHeaders.map((name) => name.toLowerCase()))
    for (const name of plan.credentialHeaders) {
      if (!approved.has(name.toLowerCase())) {
        throw new SendApprovalError(`The send would carry "${name}", which was not part of the approved request. Nothing was sent.`, 'E_APPROVAL_INVALID', 'denied')
      }
    }
  }

  /** Consumes a token. It is valid once, for the exact plan hash it was minted for. */
  verify(token: string, hash: string): boolean {
    const entry = this.tokens.get(token)
    // A presented token is spent whether or not it matched, so a refusal cannot be retried against the hash.
    this.tokens.delete(token)
    if (!entry) return false
    if (entry.expiresAt < this.now()) return false
    const left = Buffer.from(entry.hash, 'utf8')
    const right = Buffer.from(hash, 'utf8')
    return left.length === right.length && timingSafeEqual(left, right)
  }

  /** Refuses every waiting send; called when the app quits. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of [...this.pending.values()]) {
      entry.settle({
        failure: new SendApprovalError('Roar is shutting down, so nothing was sent.', 'E_APPROVAL_UNAVAILABLE', 'denied', entry.request.redirectChain)
      })
    }
    this.tokens.clear()
  }

  private pruneTokens(): void {
    const now = this.now()
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt < now - MAX_CLOCK_SKEW_MS) this.tokens.delete(token)
    }
  }
}

/** A security record with the approval this controller reached. */
export function securityWithApproval(security: NetworkSendSecurity, approval: NetworkSendApprovalState): NetworkSendSecurity {
  return { ...security, approval }
}
