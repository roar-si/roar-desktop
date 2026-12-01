import { createHash } from 'node:crypto'
import type { CredentialPolicy, NetworkCredentialSource, NetworkSendApprovalReason } from '../../src/shared/network'
import { credentialHeaderNames, worstDestinationClass, type SendPlan } from '../../src/main/network/sendPolicy'

/**
 * A send plan as the network engine answers one (`send.plan`, read through the
 * service's `planFromEngine`), built by hand for the tests of the code that
 * reads plans: the approval controller and the approval key. The engine makes
 * the decision; these tests only need its shape.
 */
export function sendPlan(input: {
  url: string
  method?: string
  headers?: Array<[string, string]>
  baselineUrl?: string
  addresses?: string[]
  policy?: CredentialPolicy | null
  justification?: string | null
  credentialSource?: NetworkCredentialSource
  requiresApproval?: boolean
  approvalReason?: NetworkSendApprovalReason | null
}): SendPlan {
  const url = new URL(input.url)
  const headers = (input.headers ?? [['Authorization', 'Bearer secret']]).map(([name, value]) => ({ name, value }))
  const addresses = input.addresses ?? ['93.184.216.34']
  const baselineOrigin = new URL(input.baselineUrl ?? input.url).origin
  const finalOrigin = url.origin
  const credentialHeaders = credentialHeaderNames(headers)
  const policy = input.policy === undefined ? (credentialHeaders.length > 0 ? 'preserve' : null) : input.policy
  const destinationClass = worstDestinationClass(addresses)
  const originChanged = baselineOrigin !== finalOrigin
  const requiresApproval = input.requiresApproval ?? (destinationClass !== 'public' || (originChanged && policy === 'preserve' && credentialHeaders.length > 0))
  const method = (input.method ?? 'POST').toUpperCase()
  const hash = createHash('sha256')
    .update(JSON.stringify({ method, url: url.toString(), headers, addresses, policy }))
    .digest('hex')
  return {
    planId: `plan-${hash.slice(0, 12)}`,
    method,
    url,
    headers,
    baselineOrigin,
    finalOrigin,
    originChanged,
    destinationClass,
    addresses: [...addresses],
    pinnedAddress: addresses[0] ?? null,
    credentialHeaders,
    credentialPolicy: policy,
    credentialSource: input.credentialSource ?? (credentialHeaders.length > 0 ? 'stored' : 'none'),
    justification: input.justification ?? null,
    approvalReason: input.approvalReason ?? (requiresApproval ? (destinationClass !== 'public' ? 'unsafe-destination' : 'cross-origin') : null),
    requiresApproval,
    highRisk: destinationClass === 'link-local' || destinationClass === 'metadata',
    hash,
    security: {
      originChanged,
      baselineOrigin,
      finalOrigin,
      destinationClass,
      credentialPolicy: policy,
      credentialHeaders,
      credentialSource: input.credentialSource ?? (credentialHeaders.length > 0 ? 'stored' : 'none'),
      approval: 'not-required',
      redirectChain: [finalOrigin],
      pinnedAddress: addresses[0] ?? null,
      executor: 'daemon'
    }
  }
}
