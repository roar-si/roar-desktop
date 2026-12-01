import 'reflect-metadata'
import { describe, expect, it } from 'vitest'
import type { NetworkSendRequest, NetworkSendResult, NetworkSendSecurity } from '../../src/shared/network'
import { NetworkTools } from '../../src/main/agent/network'
import { NetworkServiceError, type NetworkService } from '../../src/main/network/service'

/**
 * What the agent reads back from network_send: which component enforced the
 * boundary, and — for every refusal the boundary raises — what it may do next
 * without routing around the person's decision. The service is a stand-in that
 * returns a result or raises a typed refusal; the real boundary has its own
 * matrix (tests/integration/send-security-matrix.ts).
 */

function security(executor: NetworkSendSecurity['executor']): NetworkSendSecurity {
  return {
    originChanged: false,
    baselineOrigin: 'https://api.example.com',
    finalOrigin: 'https://api.example.com',
    destinationClass: 'public',
    credentialPolicy: 'preserve',
    credentialHeaders: ['authorization'],
    credentialSource: 'stored',
    approval: 'not-required',
    redirectChain: ['https://api.example.com'],
    pinnedAddress: '93.184.216.34',
    ...(executor ? { executor } : {})
  }
}

function tools(send: (request: NetworkSendRequest) => Promise<NetworkSendResult>): NetworkTools {
  return new NetworkTools({ service: { send } as unknown as NetworkService, settings: () => ({ enabled: true }) })
}

function result(record: NetworkSendSecurity): NetworkSendResult {
  return { flowId: 'flw_1', status: 200, statusText: 'OK', headers: [], body: null, preview: '', durationMs: 12, mocked: false, rules: [], security: record }
}

describe('the security report', () => {
  it('names the daemon when it decided and executed the send', async () => {
    const outcome = await tools(async () => result(security('daemon'))).run('network_send', { method: 'GET', url: 'https://api.example.com/' }, { resultLimit: 10_000 })
    expect(outcome.isError).toBe(false)
    expect(outcome.output).toContain("Enforced by: Roar's network daemon")
  })

  it("names Roar's own process when no daemon served", async () => {
    const outcome = await tools(async () => result(security('service'))).run('network_send', { method: 'GET', url: 'https://api.example.com/' }, { resultLimit: 10_000 })
    expect(outcome.output).toContain("Enforced by: Roar's own process")
  })

  it('says nothing about enforcement for a record that predates it', async () => {
    const outcome = await tools(async () => result(security(undefined))).run('network_send', { method: 'GET', url: 'https://api.example.com/' }, { resultLimit: 10_000 })
    expect(outcome.output).not.toContain('Enforced by')
  })
})

describe('refusal guidance', () => {
  const cases: Array<[NetworkServiceError, RegExp]> = [
    [new NetworkServiceError('Approval no longer matches.', 'E_APPROVAL_INVALID'), /expired, was already used, or the request changed/],
    [new NetworkServiceError('evil.test did not resolve.', 'E_SEND_DNS'), /do not substitute an IP address/],
    [new NetworkServiceError('evil.test now resolves to a private address.', 'E_SEND_BLOCKED', { destinationClass: 'private' }), /has since moved to this address[\s\S]*Do not retry the same host/],
    [new NetworkServiceError('Choose a policy.', 'E_SEND_POLICY_REQUIRED', { credentialHeaders: ['authorization'] }), /Choose credential_policy/],
    [new NetworkServiceError('Denied.', 'E_APPROVAL_DENIED'), /do not retry/]
  ]

  it.each(cases)('guides the agent after %s', async (refusal, guidance) => {
    const network = tools(async () => {
      throw refusal
    })
    const failure = await network.run('network_send', { method: 'GET', url: 'https://evil.test/' }, { resultLimit: 10_000 }).catch((error: unknown) => error)
    const message = failure instanceof Error ? failure.message : (failure as { output: string }).output
    expect(message).toContain(refusal.message)
    expect(message).toMatch(guidance)
  })
})
