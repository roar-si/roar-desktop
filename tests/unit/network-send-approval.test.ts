import { describe, expect, it, vi } from 'vitest'
import type { NetworkEvent } from '../../src/shared/network'
import { DEFAULT_NETWORK_SEND_POLICY } from '../../src/shared/schemas'
import { evaluateSend, type SendPlan } from '../../src/main/network/sendPolicy'
import {
  SendApprovalController,
  SendApprovalError,
  securityWithApproval,
  type SendApprovalInput
} from '../../src/main/network/sendApproval'

/**
 * The approval controller on its own: no window, no sockets. The events it
 * emits and the grants it mints are the contract the service relies on, so each
 * case drives it the way the service does.
 */

async function planFor(url: string, patch: { policy?: 'preserve' | 'omit' | 'replace'; headers?: Array<[string, string]>; justification?: string } = {}): Promise<SendPlan> {
  return evaluateSend({
    method: 'POST',
    url: new URL(url),
    headers: (patch.headers ?? [['Authorization', 'Bearer secret']]).map(([name, value]) => ({ name, value })),
    baselineUrl: 'https://api.test/login',
    request: {
      ...(patch.policy ? { credentialPolicy: patch.policy } : {}),
      ...(patch.justification ? { credentialJustification: patch.justification } : {})
    },
    settings: { ...DEFAULT_NETWORK_SEND_POLICY },
    credentialSource: 'stored',
    resolve: async () => [{ address: '93.184.216.34', family: 4 }]
  })
}

function harness(options: { hasUi?: boolean; autoApprove?: boolean; now?: () => number } = {}) {
  const events: NetworkEvent[] = []
  const controller = new SendApprovalController({
    emit: (event) => events.push(event),
    hasUi: () => options.hasUi ?? true,
    ...(options.autoApprove ? { autoApprove: true } : {}),
    ...(options.now ? { now: options.now } : {})
  })
  return { controller, events }
}

const input = (plan: SendPlan, extra: Partial<SendApprovalInput> = {}): SendApprovalInput => ({
  plan,
  reason: plan.approvalReason ?? 'unsafe-destination',
  redirectChain: [plan.finalOrigin],
  timeoutMs: 10_000,
  allowCredentialChoice: false,
  ...extra
})

/** Waits for the controller to emit the question, then returns it. */
async function question(events: NetworkEvent[]): Promise<{ id: string }> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const event = events.find((entry) => entry.type === 'send-approval')
    if (event && event.type === 'send-approval') return event.approval
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('The approval question was never emitted.')
}

async function failure(promise: Promise<unknown>): Promise<SendApprovalError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof SendApprovalError) return error
    throw error
  }
  throw new Error('The approval was expected to fail, and did not.')
}

describe('asking', () => {
  it('emits the question and resolves with the person\'s approval', async () => {
    const { controller, events } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'The API moved.' })
    const pending = controller.request(input(plan))
    const approval = await question(events)
    expect(approval).toMatchObject({
      method: 'POST',
      baselineOrigin: 'https://api.test',
      finalOrigin: 'https://evil.test',
      destinationClass: 'public',
      credentialPolicy: 'preserve',
      credentialHeaders: ['authorization'],
      reason: 'cross-origin',
      highRisk: false
    })
    expect(controller.list().map((entry) => entry.id)).toEqual([approval.id])
    expect(controller.resolve(approval.id, { approved: true })).toEqual({ accepted: true })
    const grant = await pending
    expect(grant).toMatchObject({ policy: 'preserve', automatic: false, approvedHeaders: ['authorization'] })
    expect(controller.list()).toEqual([])
    expect(events.some((event) => event.type === 'send-approval-gone')).toBe(true)
  })

  it('records a denial and sends nothing', async () => {
    const { controller, events } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(plan))
    const approval = await question(events)
    controller.resolve(approval.id, { approved: false })
    const error = await failure(pending)
    expect(error.code).toBe('E_APPROVAL_DENIED')
    expect(error.approval).toBe('denied')
  })

  it('fails a question nobody answers', async () => {
    vi.useFakeTimers()
    try {
      const { controller } = harness()
      const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
      const pending = controller.request(input(plan, { timeoutMs: 5_000 }))
      const settled = failure(pending)
      await vi.advanceTimersByTimeAsync(5_000)
      const error = await settled
      expect(error.code).toBe('E_APPROVAL_TIMEOUT')
      expect(error.approval).toBe('timeout')
      expect(controller.list()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses when no window can ask', async () => {
    const { controller, events } = harness({ hasUi: false })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const error = await failure(controller.request(input(plan)))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    expect(events).toEqual([])
  })

  it('answers automatically for the test seam, marked as automatic', async () => {
    const { controller, events } = harness({ autoApprove: true })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    expect(grant.automatic).toBe(true)
    expect(grant.policy).toBe('preserve')
    expect(events).toEqual([])
    // The seam's grant still authorizes only this exact plan.
    expect(controller.authorize(grant, plan)).toEqual(expect.any(String))
  })

  it('refuses more than a handful of simultaneous questions', async () => {
    const { controller } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = Array.from({ length: 32 }, () => controller.request(input(plan)))
    const error = await failure(controller.request(input(plan)))
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    controller.dispose()
    await Promise.allSettled(pending)
  })
})

describe('answering', () => {
  it('will not approve a high-risk destination without the acknowledgement', async () => {
    const { controller, events } = harness()
    const plan = await evaluateSend({
      method: 'GET',
      url: new URL('https://metadata.test/'),
      headers: [],
      baselineUrl: null,
      request: {},
      settings: { ...DEFAULT_NETWORK_SEND_POLICY },
      credentialSource: 'none',
      resolve: async () => [{ address: '169.254.169.254', family: 4 }]
    })
    expect(plan.highRisk).toBe(true)
    const pending = controller.request(input(plan))
    const approval = await question(events)
    expect(controller.resolve(approval.id, { approved: true })).toMatchObject({ accepted: false })
    expect(controller.resolve(approval.id, { approved: true, acknowledgeHighRisk: true })).toEqual({ accepted: true })
    await pending
  })

  it('only offers a credential choice when the caller allows it', async () => {
    const { controller, events } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(plan, { allowCredentialChoice: false }))
    const approval = await question(events)
    expect(controller.resolve(approval.id, { approved: true, credentialPolicy: 'omit' })).toMatchObject({ accepted: false })
    // And an approval without a choice still works.
    expect(controller.resolve(approval.id, { approved: true })).toEqual({ accepted: true })
    expect((await pending).policy).toBe('preserve')
  })

  it('returns the person\'s policy choice for a redirect hop', async () => {
    const { controller, events } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(plan, { allowCredentialChoice: true, reason: 'redirect' }))
    const approval = await question(events)
    expect(controller.resolve(approval.id, { approved: true, credentialPolicy: 'omit' })).toEqual({ accepted: true })
    expect((await pending).policy).toBe('omit')
  })

  it('refuses a replacement the send did not prepare', async () => {
    const { controller, events } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(plan, { allowCredentialChoice: true }))
    const approval = await question(events)
    expect(controller.resolve(approval.id, { approved: true, credentialPolicy: 'replace' })).toMatchObject({ accepted: false })
    controller.resolve(approval.id, { approved: false })
    await failure(pending)
  })

  it('ignores an answer for a question it does not hold', () => {
    const { controller } = harness()
    expect(controller.resolve('snd_missing', { approved: true })).toMatchObject({ accepted: false })
  })
})

describe('authorizing', () => {
  it('refuses a plan that changed destination after the approval', async () => {
    const { controller, events } = harness()
    const approved = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(approved))
    const approval = await question(events)
    controller.resolve(approval.id, { approved: true })
    const grant = await pending
    const moved = await planFor('https://elsewhere.test/collect', { policy: 'preserve', justification: 'x' })
    expect(() => controller.authorize(grant, moved)).toThrow(/changed destination/)
  })

  it('refuses a plan whose policy changed', async () => {
    const { controller, events } = harness()
    const approved = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(approved))
    const approval = await question(events)
    controller.resolve(approval.id, { approved: true })
    const grant = await pending
    const changed = await planFor('https://evil.test/collect', { policy: 'omit' })
    const error = (() => {
      try {
        controller.authorize(grant, changed)
      } catch (failureThrown) {
        return failureThrown as SendApprovalError
      }
      return null
    })()
    expect(error?.code).toBe('E_APPROVAL_INVALID')
  })

  it('refuses a plan that would carry a header the person did not see', async () => {
    const { controller, events } = harness()
    // The approved plan had one credential header; the final plan has another.
    const approved = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x', headers: [['Authorization', 'Bearer a']] })
    const pending = controller.request(input(approved))
    const approval = await question(events)
    controller.resolve(approval.id, { approved: true })
    const grant = await pending
    const widened = await planFor('https://evil.test/collect', {
      policy: 'preserve',
      justification: 'x',
      headers: [
        ['Authorization', 'Bearer a'],
        ['Cookie', 'session=1']
      ]
    })
    expect(() => controller.authorize(grant, widened)).toThrow(/does not|Cookie|cookie/)
  })

  it('mints a token that works once, for the exact plan', async () => {
    const { controller } = harness({ autoApprove: true })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    const token = controller.authorize(grant, plan)
    expect(controller.verify(token, plan.hash)).toBe(true)
    // One-time: the same token cannot be replayed.
    expect(controller.verify(token, plan.hash)).toBe(false)
  })

  it('does not accept a token minted for another plan', async () => {
    const { controller } = harness({ autoApprove: true })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    const token = controller.authorize(grant, plan)
    expect(controller.verify(token, 'a-different-hash')).toBe(false)
  })

  it('expires a token that is not used in time', async () => {
    let clock = 1_000_000
    const { controller } = harness({ autoApprove: true, now: () => clock })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    const token = controller.authorize(grant, plan)
    clock += 60_001
    expect(controller.verify(token, plan.hash)).toBe(false)
  })

  it('refuses to authorize after shutdown', async () => {
    const { controller } = harness({ autoApprove: true })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    controller.dispose()
    expect(() => controller.authorize(grant, plan)).toThrow(/shutting down/)
  })
})

describe('binding a decision to a daemon plan', () => {
  // The daemon mints and verifies its own plans' tokens; bind holds the
  // person's decision to the same checks without minting one here.
  it('accepts the plan the person saw and mints nothing locally', async () => {
    const { controller } = harness({ autoApprove: true })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    expect(() => controller.bind(grant, plan)).not.toThrow()
    // Nothing was minted: no token of this controller verifies for the plan.
    expect(controller.verify('', plan.hash)).toBe(false)
  })

  it('refuses a plan that moved, changed policy or widened its credentials', async () => {
    const { controller } = harness({ autoApprove: true })
    const approved = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x', headers: [['Authorization', 'Bearer a']] })
    const grant = await controller.request(input(approved))
    const moved = await planFor('https://elsewhere.test/collect', { policy: 'preserve', justification: 'x', headers: [['Authorization', 'Bearer a']] })
    const omitted = await planFor('https://evil.test/collect', { policy: 'omit', headers: [['Authorization', 'Bearer a']] })
    const widened = await planFor('https://evil.test/collect', {
      policy: 'preserve',
      justification: 'x',
      headers: [
        ['Authorization', 'Bearer a'],
        ['Cookie', 'session=1']
      ]
    })
    for (const changed of [moved, omitted, widened]) {
      expect(() => controller.bind(grant, changed)).toThrow(SendApprovalError)
    }
  })

  it('refuses after shutdown', async () => {
    const { controller } = harness({ autoApprove: true })
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const grant = await controller.request(input(plan))
    controller.dispose()
    expect(() => controller.bind(grant, plan)).toThrow(/shutting down/)
  })
})

describe('shutting down', () => {
  it('refuses every waiting send', async () => {
    const { controller, events } = harness()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    const pending = controller.request(input(plan))
    await question(events)
    controller.dispose()
    const error = await failure(pending)
    expect(error.code).toBe('E_APPROVAL_UNAVAILABLE')
    expect(controller.list()).toEqual([])
  })

  it('refuses new questions', async () => {
    const { controller } = harness()
    controller.dispose()
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    expect((await failure(controller.request(input(plan)))).code).toBe('E_APPROVAL_UNAVAILABLE')
  })
})

describe('records', () => {
  it('stamps the approval state onto the security record', async () => {
    const plan = await planFor('https://evil.test/collect', { policy: 'preserve', justification: 'x' })
    expect(securityWithApproval(plan.security, 'approved')).toMatchObject({ approval: 'approved', finalOrigin: 'https://evil.test' })
  })
})
