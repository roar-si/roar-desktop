import { describe, expect, it } from 'vitest'
import { DEFAULT_NETWORK_SEND_POLICY, type NetworkSendPolicySettings } from '../../src/shared/schemas'
import { networkSendRequestSchema, type NetworkHeader } from '../../src/shared/network'
import {
  classifyAddress,
  credentialHeaderNames,
  credentialSourceOf,
  sameCredentialHeaders,
  worstDestinationClass,
  destinationKeyOf,
  evaluateSend,
  isAllowlistedHost,
  isCredentialHeader,
  originOf,
  resolveDestination,
  SendPolicyError,
  type ResolveDestination,
  type SendPlan
} from '../../src/main/network/sendPolicy'

/**
 * The send policy in isolation: no sockets, no Electron, a resolver that
 * answers from a table. Every case asserts both the decision and its record,
 * because the record is what the person and the agent see afterwards.
 */

const settings = (patch: Partial<NetworkSendPolicySettings> = {}): NetworkSendPolicySettings => ({ ...DEFAULT_NETWORK_SEND_POLICY, ...patch })

/**
 * A resolver over a fixed table. A host in the table answers with its addresses;
 * every other host answers with the same public address, so a test only names
 * the hosts whose addresses matter. `null` means the resolver failed.
 */
function resolver(table: Record<string, string[] | null>): ResolveDestination {
  return async (host) => {
    const entry: string[] | null = Object.prototype.hasOwnProperty.call(table, host) ? table[host]! : ['93.184.216.34']
    if (entry === null) throw new SendPolicyError(`The address ${host} could not be resolved: no such host`, 'E_SEND_DNS')
    return entry.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }
}

const headers = (...entries: Array<[string, string]>): NetworkHeader[] => entries.map(([name, value]) => ({ name, value }))

const capture = { example: ['93.184.216.34'] }

async function plan(overrides: {
  method?: string
  url: string
  headers?: NetworkHeader[]
  baselineUrl?: string | null
  approvalBaselineUrl?: string | null
  request?: Parameters<typeof evaluateSend>[0]['request']
  settings?: NetworkSendPolicySettings
  credentialSource?: 'none' | 'stored' | 'explicit' | 'rule'
  cause?: 'send' | 'rule' | 'redirect'
  resolve?: ResolveDestination
}): Promise<SendPlan> {
  return evaluateSend({
    method: overrides.method ?? 'GET',
    url: new URL(overrides.url),
    headers: overrides.headers ?? [],
    baselineUrl: overrides.baselineUrl ?? null,
    ...(overrides.approvalBaselineUrl !== undefined ? { approvalBaselineUrl: overrides.approvalBaselineUrl } : {}),
    request: overrides.request ?? {},
    settings: overrides.settings ?? settings(),
    credentialSource: overrides.credentialSource ?? 'none',
    ...(overrides.cause ? { cause: overrides.cause } : {}),
    resolve: overrides.resolve ?? resolver(capture)
  })
}

async function refusal(promise: Promise<unknown>): Promise<SendPolicyError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof SendPolicyError) return error
    throw error
  }
  throw new Error('The send was expected to be refused, and was not.')
}

describe('credentials', () => {
  it('recognises credential headers however they are spelled, and not a WebSocket nonce', () => {
    for (const name of ['Authorization', 'COOKIE', 'x-api-key', 'x-goog-api-key', 'X-Auth-Token', 'x-amz-security-token', 'x-session-secret']) {
      expect(isCredentialHeader(name)).toBe(true)
    }
    for (const name of ['accept', 'content-type', 'sec-websocket-key', 'user-agent', 'x-request-id']) {
      expect(isCredentialHeader(name)).toBe(false)
    }
  })

  it('names each credential header once, lowercased', () => {
    const names = credentialHeaderNames(headers(['Authorization', 'Bearer a'], ['authorization', 'Bearer b'], ['Cookie', 's=1'], ['Accept', '*/*']))
    expect(names).toEqual(['authorization', 'cookie'])
  })
})

describe('destination classification', () => {
  it('classifies IPv4 ranges and cloud metadata endpoints', () => {
    expect(classifyAddress('93.184.216.34')).toBe('public')
    expect(classifyAddress('8.8.8.8')).toBe('public')
    expect(classifyAddress('10.1.2.3')).toBe('private')
    expect(classifyAddress('172.16.0.1')).toBe('private')
    expect(classifyAddress('172.31.255.254')).toBe('private')
    expect(classifyAddress('172.32.0.1')).toBe('public')
    expect(classifyAddress('192.168.1.1')).toBe('private')
    expect(classifyAddress('100.64.0.1')).toBe('private')
    expect(classifyAddress('127.0.0.1')).toBe('loopback')
    expect(classifyAddress('169.254.10.10')).toBe('link-local')
    expect(classifyAddress('169.254.169.254')).toBe('metadata')
    expect(classifyAddress('169.254.170.2')).toBe('metadata')
    expect(classifyAddress('100.100.100.200')).toBe('metadata')
    expect(classifyAddress('192.0.0.192')).toBe('metadata')
    expect(classifyAddress('192.0.2.10')).toBe('reserved')
    expect(classifyAddress('224.0.0.251')).toBe('reserved')
    expect(classifyAddress('255.255.255.255')).toBe('reserved')
    expect(classifyAddress('not-an-address')).toBe('reserved')
  })

  it('classifies IPv6 ranges, mapped IPv4 and NAT64', () => {
    expect(classifyAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe('public')
    expect(classifyAddress('::1')).toBe('loopback')
    expect(classifyAddress('[::1]')).toBe('loopback')
    expect(classifyAddress('fe80::1%eth0')).toBe('link-local')
    expect(classifyAddress('fd12:3456::1')).toBe('private')
    expect(classifyAddress('fc00::1')).toBe('private')
    expect(classifyAddress('ff02::fb')).toBe('reserved')
    expect(classifyAddress('::ffff:127.0.0.1')).toBe('loopback')
    expect(classifyAddress('::ffff:10.0.0.1')).toBe('private')
    expect(classifyAddress('64:ff9b::7f00:1')).toBe('loopback')
    expect(classifyAddress('fd00:ec2::254')).toBe('metadata')
    expect(classifyAddress('2001:db8::1')).toBe('reserved')
  })

  it('matches an allowlisted host by exact name or suffix, never across an IP and a name', () => {
    expect(isAllowlistedHost('api.test', ['api.test'])).toBe(true)
    expect(isAllowlistedHost('api.test', ['API.TEST.'])).toBe(true)
    expect(isAllowlistedHost('a.api.test', ['.api.test'])).toBe(true)
    expect(isAllowlistedHost('a.api.test', ['*.api.test'])).toBe(true)
    expect(isAllowlistedHost('eviltest', ['api.test'])).toBe(false)
    expect(isAllowlistedHost('api.test.evil', ['.api.test'])).toBe(false)
    expect(isAllowlistedHost('127.0.0.1', ['127.0.0.1'])).toBe(true)
    expect(isAllowlistedHost('127.0.0.1', ['*.0.0.1'])).toBe(false)
  })

  it('normalises an origin', () => {
    expect(originOf(new URL('https://Example.com:443/a?b=c'))).toBe('https://example.com')
    expect(originOf(new URL('http://example.com:8080/'))).toBe('http://example.com:8080')
  })
})

describe('same-origin replay', () => {
  it('preserves the credentials the captured request carried, without a policy or approval', async () => {
    const result = await plan({
      url: 'https://api.test/echo',
      baselineUrl: 'https://api.test/login',
      headers: headers(['Authorization', 'Bearer secret'], ['Accept', 'application/json']),
      credentialSource: 'stored'
    })
    expect(result.originChanged).toBe(false)
    expect(result.credentialPolicy).toBe('preserve')
    expect(result.requiresApproval).toBe(false)
    expect(result.credentialHeaders).toEqual(['authorization'])
    expect(result.headers).toEqual(headers(['Authorization', 'Bearer secret'], ['Accept', 'application/json']))
    expect(result.security).toMatchObject({ baselineOrigin: 'https://api.test', finalOrigin: 'https://api.test', approval: 'not-required' })
  })

  it('needs nothing when there are no credentials', async () => {
    const result = await plan({ url: 'https://api.test/echo', headers: headers(['Accept', 'text/plain']), credentialSource: 'none' })
    expect(result.credentialPolicy).toBeNull()
    expect(result.requiresApproval).toBe(false)
    expect(result.credentialHeaders).toEqual([])
  })

  it('uses the earlier hop as the approval baseline for a same-origin redirect, but keeps the record\'s baseline', async () => {
    const result = await plan({
      url: 'https://cdn.test/asset',
      baselineUrl: 'https://original.test/',
      approvalBaselineUrl: 'https://cdn.test/start',
      headers: headers(['Authorization', 'Bearer token']),
      credentialSource: 'stored',
      cause: 'redirect'
    })
    // Record: the credentials actually came from another origin.
    expect(result.baselineOrigin).toBe('https://original.test')
    expect(result.originChanged).toBe(true)
    // Decision: the hop is same-origin with the one just approved, so nothing new is asked.
    expect(result.requiresApproval).toBe(false)
  })
})

describe('cross-origin replay', () => {
  const crossOrigin = {
    url: 'https://evil.test/collect',
    baselineUrl: 'https://api.test/login',
    headers: headers(['Authorization', 'Bearer secret'], ['Accept', '*/*']),
    credentialSource: 'stored' as const
  }

  it('refuses a cross-origin send with credentials and no policy, sending nothing', async () => {
    const error = await refusal(plan(crossOrigin))
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    expect(error.detail.credentialHeaders).toEqual(['authorization'])
    expect(error.detail.baselineOrigin).toBe('https://api.test')
    expect(error.detail.finalOrigin).toBe('https://evil.test')
    expect(error.message).toContain('choose')
  })

  it('refuses preserve without a justification unless a person will be asked', async () => {
    const error = await refusal(plan({ ...crossOrigin, request: { credentialPolicy: 'preserve' } }))
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    expect(error.message).toContain('justification')
  })

  it('preserves them and asks the person once a justification is given', async () => {
    const result = await plan({
      ...crossOrigin,
      request: { credentialPolicy: 'preserve', credentialJustification: 'The API moved to the new host.' }
    })
    expect(result.originChanged).toBe(true)
    expect(result.requiresApproval).toBe(true)
    expect(result.approvalReason).toBe('cross-origin')
    expect(result.highRisk).toBe(false)
    expect(result.justification).toBe('The API moved to the new host.')
    expect(result.headers).toEqual(headers(['Authorization', 'Bearer secret'], ['Accept', '*/*']))
    expect(result.security).toMatchObject({ baselineOrigin: 'https://api.test', finalOrigin: 'https://evil.test', credentialPolicy: 'preserve' })
  })

  it('omits the credentials by the caller\'s explicit choice, with no approval', async () => {
    const result = await plan({ ...crossOrigin, request: { credentialPolicy: 'omit' } })
    expect(result.requiresApproval).toBe(false)
    expect(result.credentialPolicy).toBe('omit')
    expect(result.headers).toEqual(headers(['Accept', '*/*']))
    // The record still names what was withheld.
    expect(result.credentialHeaders).toEqual(['authorization'])
  })

  it('replaces the credentials with the supplied ones', async () => {
    const result = await plan({
      ...crossOrigin,
      request: { credentialPolicy: 'replace', replacementHeaders: { Authorization: 'Bearer other' } }
    })
    expect(result.requiresApproval).toBe(true)
    expect(result.approvalReason).toBe('cross-origin')
    expect(result.headers).toEqual(headers(['Accept', '*/*'], ['Authorization', 'Bearer other']))
    expect(result.credentialHeaders).toEqual(['authorization'])
  })

  it('refuses replace without replacement headers, and a malformed replacement', async () => {
    expect((await refusal(plan({ ...crossOrigin, request: { credentialPolicy: 'replace' } }))).code).toBe('E_SEND_POLICY_REQUIRED')
    const malformed = await refusal(plan({ ...crossOrigin, request: { credentialPolicy: 'replace', replacementHeaders: { 'bad name': 'x' } } }))
    expect(malformed.code).toBe('E_SEND_POLICY_REQUIRED')
    const newline = await refusal(plan({ ...crossOrigin, request: { credentialPolicy: 'replace', replacementHeaders: { Authorization: 'a\r\nb' } } }))
    expect(newline.code).toBe('E_SEND_POLICY_REQUIRED')
  })

  it('treats credentials the caller supplied as needing a decision even with no stored baseline', async () => {
    const result = await plan({
      url: 'https://api.test/echo',
      headers: headers(['x-api-key', 'fresh-key']),
      credentialSource: 'explicit',
      request: { credentialPolicy: 'preserve', credentialJustification: 'The caller supplied the key for this call.' }
    })
    expect(result.requiresApproval).toBe(true)
    expect(result.approvalReason).toBe('explicit-credentials')
  })

  it('treats URL userinfo as credential material', async () => {
    const error = await refusal(
      plan({
        url: 'https://user:pass@api.test/echo',
        baselineUrl: 'https://other.test/',
        headers: headers(),
        credentialSource: 'none'
      })
    )
    expect(error.code).toBe('E_SEND_POLICY_REQUIRED')
    // The refusal names the URL credentials, so the caller knows what is at stake.
    expect(error.detail.credentialHeaders).toEqual(['url-userinfo'])

    const omitted = await plan({
      url: 'https://user:pass@api.test/echo',
      baselineUrl: 'https://other.test/',
      headers: headers(),
      credentialSource: 'none',
      request: { credentialPolicy: 'omit' }
    })
    expect(omitted.url.username).toBe('')
    expect(omitted.url.password).toBe('')
    expect(omitted.credentialHeaders).toContain('url-userinfo')
  })
})

describe('unsafe destinations', () => {
  const local: Record<string, string[]> = {
    'app.local': ['10.0.0.7'],
    'device.local': ['169.254.20.20'],
    'metadata.local': ['169.254.169.254'],
    'loop.local': ['127.0.0.1'],
    'mixed.test': ['93.184.216.34', '10.0.0.5'],
    'public.test': ['93.184.216.34']
  }

  it('classifies by the worst address the host resolved to', async () => {
    const result = await plan({ url: 'https://mixed.test/', resolve: resolver(local) })
    expect(result.addresses).toEqual(['93.184.216.34', '10.0.0.5'])
    expect(result.destinationClass).toBe('private')
  })

  it('asks before a private destination and records it', async () => {
    const result = await plan({ url: 'https://app.local/', resolve: resolver(local) })
    expect(result.destinationClass).toBe('private')
    expect(result.requiresApproval).toBe(true)
    expect(result.approvalReason).toBe('unsafe-destination')
    expect(result.security.destinationClass).toBe('private')
  })

  it('treats link-local and metadata destinations as high-risk', async () => {
    const linkLocal = await plan({ url: 'https://device.local/', resolve: resolver(local) })
    expect(linkLocal.highRisk).toBe(true)
    const metadata = await plan({ url: 'https://metadata.local/', resolve: resolver(local) })
    expect(metadata.destinationClass).toBe('metadata')
    expect(metadata.highRisk).toBe(true)
  })

  it('honours the opt-in settings per class', async () => {
    const privateOk = await plan({ url: 'https://app.local/', resolve: resolver(local), settings: settings({ allowPrivate: true }) })
    expect(privateOk.requiresApproval).toBe(false)
    // The same switch covers loopback: a local test server is what it is for.
    const loopbackOk = await plan({ url: 'https://loop.local/', resolve: resolver(local), settings: settings({ allowPrivate: true }) })
    expect(loopbackOk.requiresApproval).toBe(false)
    // Allowing private addresses does not allow metadata.
    const metadata = await plan({ url: 'https://metadata.local/', resolve: resolver(local), settings: settings({ allowPrivate: true }) })
    expect(metadata.requiresApproval).toBe(true)
    // Nor link-local, which has its own switch.
    const linkLocal = await plan({ url: 'https://device.local/', resolve: resolver(local), settings: settings({ allowPrivate: true }) })
    expect(linkLocal.requiresApproval).toBe(true)
  })

  it('leaves loopback gated when the private opt-in is off', async () => {
    const result = await plan({ url: 'https://loop.local/', resolve: resolver(local) })
    expect(result.requiresApproval).toBe(true)
    expect(result.highRisk).toBe(false)
  })

  it('honours the allowlist', async () => {
    const result = await plan({ url: 'https://app.local/', resolve: resolver(local), settings: settings({ allowlist: ['app.local'] }) })
    expect(result.requiresApproval).toBe(false)
  })

  it('does not let the allowlist cover a link-local or metadata destination', async () => {
    // A name that answers with an instance-credential address is that endpoint
    // however it is spelled; listing the name must not skip the high-risk
    // decision. Listing the literal must not either.
    const listed: Array<[string, string, Partial<NetworkSendPolicySettings>]> = [
      ['https://metadata.local/', '169.254.169.254', { allowlist: ['metadata.local'] }],
      ['https://device.local/', '169.254.20.20', { allowlist: ['device.local'] }],
      ['https://metadata.local/', '169.254.169.254', { allowlist: ['169.254.169.254'] }]
    ]
    for (const [url, address, options] of listed) {
      const listed = await plan({ url, resolve: resolver(local), settings: settings(options) })
      expect(listed.destinationClass).toBe(address === '169.254.169.254' ? 'metadata' : 'link-local')
      expect(listed.highRisk).toBe(true)
      expect(listed.requiresApproval).toBe(true)
      expect(listed.approvalReason).toBe('unsafe-destination')
    }
    // Their own switches still decide, which is what keeps the allowlist from
    // being the only path: the setting is the person's decision.
    const optedIn = await plan({
      url: 'https://metadata.local/',
      resolve: resolver(local),
      settings: settings({ allowlist: ['metadata.local'], allowMetadata: true })
    })
    expect(optedIn.requiresApproval).toBe(false)
  })

  it('still lets the allowlist cover private and loopback destinations', async () => {
    const privateOk = await plan({ url: 'https://app.local/', resolve: resolver(local), settings: settings({ allowlist: ['app.local'] }) })
    expect(privateOk.destinationClass).toBe('private')
    expect(privateOk.requiresApproval).toBe(false)
    const loopbackOk = await plan({ url: 'https://loop.local/', resolve: resolver(local), settings: settings({ allowlist: ['loop.local'] }) })
    expect(loopbackOk.destinationClass).toBe('loopback')
    expect(loopbackOk.requiresApproval).toBe(false)
  })

  it('does not let a public destination bypass the credentials decision', async () => {
    const result = await plan({ url: 'https://public.test/', resolve: resolver(local) })
    expect(result.destinationClass).toBe('public')
    expect(result.requiresApproval).toBe(false)
  })

  it('reports a resolution failure as a DNS error', async () => {
    const error = await refusal(plan({ url: 'https://missing.test/', resolve: resolver({ 'missing.test': null }) }))
    expect(error.code).toBe('E_SEND_DNS')
    expect(await refusal(plan({ url: 'https://empty.test/', resolve: async () => [] }))).toMatchObject({ code: 'E_SEND_DNS' })
  })

  it('resolves an IP literal without a resolver call', async () => {
    const addresses = await resolveDestination('192.0.2.9')
    expect(addresses).toEqual([{ address: '192.0.2.9', family: 4 }])
  })
})

describe('rule and redirect causes', () => {
  it('labels a rule rewrite that changes origin and needs approval without a justification', async () => {
    const result = await plan({
      url: 'https://other.test/sink',
      baselineUrl: 'https://api.test/source',
      headers: headers(['Authorization', 'Bearer secret']),
      credentialSource: 'stored',
      request: { credentialPolicy: 'preserve' },
      cause: 'rule'
    })
    expect(result.requiresApproval).toBe(true)
    expect(result.approvalReason).toBe('rule-rewrite')
    expect(result.justification).toBeNull()
  })

  it('asks about a rule rewrite with no policy at all, preserving for the person to see', async () => {
    const result = await plan({
      url: 'https://other.test/sink',
      baselineUrl: 'https://api.test/source',
      headers: headers(['Authorization', 'Bearer secret']),
      credentialSource: 'stored',
      cause: 'rule'
    })
    expect(result.requiresApproval).toBe(true)
    expect(result.credentialPolicy).toBe('preserve')
    expect(result.approvalReason).toBe('rule-rewrite')
  })

  it('labels a credential-free rule rewrite with no approval', async () => {
    const result = await plan({
      url: 'https://other.test/sink',
      baselineUrl: 'https://api.test/source',
      headers: headers(['Accept', '*/*']),
      credentialSource: 'stored',
      cause: 'rule'
    })
    expect(result.requiresApproval).toBe(false)
    expect(result.originChanged).toBe(true)
  })

  it('labels a redirect hop', async () => {
    const result = await plan({
      url: 'https://elsewhere.test/',
      baselineUrl: 'https://api.test/',
      approvalBaselineUrl: 'https://api.test/',
      headers: headers(['Authorization', 'Bearer secret']),
      credentialSource: 'stored',
      request: { credentialPolicy: 'preserve' },
      cause: 'redirect'
    })
    expect(result.approvalReason).toBe('redirect')
  })
})

describe('DNS pinning and the approval key', () => {
  it('pins the first resolved address and records it', async () => {
    const result = await plan({ url: 'https://api.test/', resolve: resolver({ 'api.test': ['93.184.216.34', '93.184.216.35'] }) })
    expect(result.addresses).toEqual(['93.184.216.34', '93.184.216.35'])
    expect(result.pinnedAddress).toBe('93.184.216.34')
    expect(result.security.pinnedAddress).toBe('93.184.216.34')
  })

  it('binds the destination key to method, URL and the whole address set, not the credentials', async () => {
    const one = await plan({ url: 'https://api.test/a', resolve: resolver({ 'api.test': ['93.184.216.34'] }) })
    const two = await plan({
      url: 'https://api.test/a',
      headers: headers(['Authorization', 'Bearer x']),
      credentialSource: 'explicit',
      request: { credentialPolicy: 'omit' },
      resolve: resolver({ 'api.test': ['93.184.216.34'] })
    })
    const other = await plan({ url: 'https://api.test/b', resolve: resolver({ 'api.test': ['93.184.216.34'] }) })
    const moved = await plan({ url: 'https://api.test/a', resolve: resolver({ 'api.test': ['93.184.216.35'] }) })
    expect(destinationKeyOf(one)).toBe(destinationKeyOf(two))
    expect(destinationKeyOf(one)).not.toBe(destinationKeyOf(other))
    expect(destinationKeyOf(one)).not.toBe(destinationKeyOf(moved))
  })

  it('ignores URL userinfo in the destination key, since the policy settles it', async () => {
    const withUser = await plan({
      url: 'https://u:p@api.test/a',
      headers: headers(),
      credentialSource: 'none',
      request: { credentialPolicy: 'omit' },
      resolve: resolver({ 'api.test': ['93.184.216.34'] })
    })
    const withoutUser = await plan({ url: 'https://api.test/a', resolve: resolver({ 'api.test': ['93.184.216.34'] }) })
    expect(destinationKeyOf(withUser)).toBe(destinationKeyOf(withoutUser))
  })

  it('uses a supplied address set instead of resolving again', async () => {
    let asked = 0
    const result = await evaluateSend({
      method: 'GET',
      url: new URL('https://api.test/next'),
      headers: [],
      baselineUrl: null,
      request: {},
      settings: settings(),
      credentialSource: 'none',
      addresses: ['93.184.216.34'],
      resolve: async () => {
        asked += 1
        return [{ address: '93.184.216.99', family: 4 }]
      }
    })
    expect(asked).toBe(0)
    expect(result.addresses).toEqual(['93.184.216.34'])
    expect(result.pinnedAddress).toBe('93.184.216.34')
  })

  it('hashes the plan so a rebuild after approval is distinguishable', async () => {
    const base = await plan({
      url: 'https://evil.test/collect',
      baselineUrl: 'https://api.test/',
      headers: headers(['Authorization', 'Bearer secret']),
      credentialSource: 'stored',
      request: { credentialPolicy: 'omit' }
    })
    const changed = await plan({
      url: 'https://evil.test/collect',
      baselineUrl: 'https://api.test/',
      headers: headers(['Authorization', 'Bearer secret'], ['X-Extra', '1']),
      credentialSource: 'stored',
      request: { credentialPolicy: 'omit' }
    })
    expect(base.hash).not.toBe(changed.hash)
  })
})

describe('records', () => {
  it('never mutates the caller\'s header array', async () => {
    const original = headers(['Authorization', 'Bearer secret'], ['Cookie', 'a=1'])
    const copy = original.map((header) => ({ ...header }))
    await plan({ url: 'https://api.test/', headers: original, request: { credentialPolicy: 'omit' }, resolve: resolver(capture) })
    expect(original).toEqual(copy)
  })

  it('records the credential source that was given', async () => {
    const result = await plan({
      url: 'https://api.test/echo',
      headers: headers(['Authorization', 'Bearer secret']),
      credentialSource: 'explicit',
      request: { credentialPolicy: 'preserve', credentialJustification: 'Supplied by the caller.' }
    })
    expect(result.security.credentialSource).toBe('explicit')
  })
})

describe('masking is display-only', () => {
  it('keeps the original URL in the plan and masks only what is shown', async () => {
    const { maskUrl } = await import('../../src/main/browser/policy')
    const result = await plan({
      url: 'https://api.test/echo?token=abc&x=1',
      headers: headers(['Authorization', 'Bearer secret']),
      request: { credentialPolicy: 'preserve' }
    })
    // The send still carries the real query.
    expect(result.url.searchParams.get('token')).toBe('abc')
    // The display hides it.
    expect(maskUrl(result.url.toString())).toContain('token=hidden')
  })
})

describe('resolution', () => {
  it('never hands an IP literal to a resolver, so no resolver can remap it', async () => {
    let calls = 0
    const counting: ResolveDestination = async () => {
      calls += 1
      return [{ address: '10.9.9.9', family: 4 }]
    }
    const literal = await plan({ url: 'http://203.0.113.10/x', resolve: counting })
    expect(literal.addresses).toEqual(['203.0.113.10'])
    expect(literal.destinationClass).toBe('reserved')
    const v6 = await plan({ url: 'http://[2606:4700::1111]/', resolve: counting })
    expect(v6.addresses).toEqual(['2606:4700::1111'])
    expect(calls).toBe(0)
  })

  it('reports any resolver failure as a DNS refusal', async () => {
    const failing: ResolveDestination = async () => {
      throw new Error('ENOTFOUND')
    }
    const error = await refusal(plan({ url: 'https://missing.test/', resolve: failing }))
    expect(error.code).toBe('E_SEND_DNS')
    expect(error.message).toContain('missing.test')
  })

  it('rates a set of addresses by its most sensitive member', () => {
    expect(worstDestinationClass(['93.184.216.34'])).toBe('public')
    expect(worstDestinationClass(['93.184.216.34', '10.0.0.1'])).toBe('private')
    expect(worstDestinationClass(['10.0.0.1', '127.0.0.1', '169.254.169.254'])).toBe('metadata')
    expect(worstDestinationClass([])).toBe('public')
  })
})

describe('credential source', () => {
  const url = new URL('https://api.example.com/')

  it('says none when nothing credential-shaped travels', () => {
    expect(credentialSourceOf({ original: headers(['accept', '*/*']), final: headers(['accept', '*/*']), explicitNames: new Set(), originalUrl: url, finalUrl: url })).toBe('none')
  })

  it('credits the captured request when nothing changed the credentials', () => {
    const stored = headers(['authorization', 'Bearer a'])
    expect(credentialSourceOf({ original: stored, final: headers(['authorization', 'Bearer a']), explicitNames: new Set(), originalUrl: url, finalUrl: url })).toBe('stored')
  })

  it('credits the caller for a credential it supplied, ahead of a rule', () => {
    const final = headers(['authorization', 'Bearer mine'], ['x-api-key', 'from-rule'])
    expect(credentialSourceOf({ original: headers(['authorization', 'Bearer mine']), final, explicitNames: new Set(['authorization']), originalUrl: url, finalUrl: url })).toBe('explicit')
  })

  it('credits a rule that added or changed a credential', () => {
    expect(credentialSourceOf({ original: [], final: headers(['authorization', 'Bearer rule']), explicitNames: new Set(), originalUrl: url, finalUrl: url })).toBe('rule')
    expect(
      credentialSourceOf({ original: headers(['cookie', 'a=1']), final: headers(['cookie', 'a=2']), explicitNames: new Set(), originalUrl: url, finalUrl: url })
    ).toBe('rule')
    expect(credentialSourceOf({ original: [], final: [], explicitNames: new Set(), originalUrl: url, finalUrl: new URL('https://u:p@other.example.com/') })).toBe('rule')
  })

  it('treats userinfo the caller wrote as explicit', () => {
    const withUser = new URL('https://u:p@api.example.com/')
    expect(credentialSourceOf({ original: [], final: [], explicitNames: new Set(), originalUrl: withUser, finalUrl: withUser })).toBe('explicit')
  })

  it('compares credential headers by name, value and order, ignoring others', () => {
    expect(sameCredentialHeaders(headers(['Authorization', 'x'], ['accept', '1']), headers(['authorization', 'x'], ['accept', '2']))).toBe(true)
    expect(sameCredentialHeaders(headers(['cookie', 'a'], ['cookie', 'b']), headers(['cookie', 'b'], ['cookie', 'a']))).toBe(false)
    expect(sameCredentialHeaders(headers(['cookie', 'a']), [])).toBe(false)
  })
})

describe('the send request schema', () => {
  it('accepts replacement headers for a replace redirect policy alone', () => {
    const parsed = networkSendRequestSchema.safeParse({
      replayOf: 'flow-1',
      redirectPolicy: 'follow',
      redirectCredentialPolicy: 'replace',
      replacementHeaders: { authorization: 'Bearer next' }
    })
    expect(parsed.success).toBe(true)
  })

  it('requires replacement headers for either replace policy', () => {
    expect(networkSendRequestSchema.safeParse({ replayOf: 'flow-1', redirectCredentialPolicy: 'replace' }).success).toBe(false)
    expect(networkSendRequestSchema.safeParse({ replayOf: 'flow-1', credentialPolicy: 'replace' }).success).toBe(false)
  })

  it('rejects replacement headers that no policy would use', () => {
    expect(networkSendRequestSchema.safeParse({ replayOf: 'flow-1', credentialPolicy: 'omit', replacementHeaders: { authorization: 'x' } }).success).toBe(false)
  })
})
