import { describe, expect, it } from 'vitest'
import { networkSendRequestSchema, type NetworkHeader } from '../../src/shared/network'
import {
  classifyAddress,
  credentialHeaderNames,
  credentialSourceOf,
  sameCredentialHeaders,
  worstDestinationClass,
  destinationKeyOf,
  isAllowlistedHost,
  isCredentialHeader,
  originOf,
  resolveDestination,
  ruleOriginSecurity
} from '../../src/main/network/sendPolicy'
import { sendPlan } from '../helpers/send-plan'

/**
 * The control plane's half of the send boundary, in isolation: the address
 * and credential classifications the approval dialog and the flow record use,
 * the key an approval is bound to, and the record of a person's rule moving
 * browser traffic. The decision itself is the network engine's and is tested
 * there (`internal/security`, `internal/send`) and end to end by the security
 * matrix against the real engine.
 */

const headers = (...entries: Array<[string, string]>): NetworkHeader[] => entries.map(([name, value]) => ({ name, value }))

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









describe('the approval key', () => {
  it('binds the destination key to method, URL and the whole address set, not the credentials', () => {
    const one = sendPlan({ url: 'https://api.test/a', headers: [], addresses: ['93.184.216.34'] })
    const two = sendPlan({ url: 'https://api.test/a', headers: [['Authorization', 'Bearer x']], policy: 'omit', addresses: ['93.184.216.34'] })
    const other = sendPlan({ url: 'https://api.test/b', headers: [], addresses: ['93.184.216.34'] })
    const moved = sendPlan({ url: 'https://api.test/a', headers: [], addresses: ['93.184.216.35'] })
    const verb = sendPlan({ url: 'https://api.test/a', method: 'DELETE', headers: [], addresses: ['93.184.216.34'] })
    expect(destinationKeyOf(one)).toBe(destinationKeyOf(two))
    expect(destinationKeyOf(one)).not.toBe(destinationKeyOf(other))
    expect(destinationKeyOf(one)).not.toBe(destinationKeyOf(moved))
    expect(destinationKeyOf(one)).not.toBe(destinationKeyOf(verb))
  })

  it('ignores URL userinfo and address order in the destination key', () => {
    const withUser = sendPlan({ url: 'https://u:p@api.test/a', headers: [], addresses: ['93.184.216.34', '93.184.216.35'] })
    const withoutUser = sendPlan({ url: 'https://api.test/a', headers: [], addresses: ['93.184.216.35', '93.184.216.34'] })
    expect(destinationKeyOf(withUser)).toBe(destinationKeyOf(withoutUser))
  })
})

describe('resolution', () => {
  it('answers an IP literal with itself, without asking a resolver', async () => {
    expect(await resolveDestination('203.0.113.10')).toEqual([{ address: '203.0.113.10', family: 4 }])
    expect(await resolveDestination('[2606:4700::1111]')).toEqual([{ address: '2606:4700::1111', family: 6 }])
  })

  it('rates a set of addresses by its most sensitive member', () => {
    expect(worstDestinationClass(['93.184.216.34'])).toBe('public')
    expect(worstDestinationClass(['93.184.216.34', '10.0.0.1'])).toBe('private')
    expect(worstDestinationClass(['10.0.0.1', '127.0.0.1', '169.254.169.254'])).toBe('metadata')
    expect(worstDestinationClass([])).toBe('public')
  })
})

describe("a person's rule moving browser traffic", () => {
  it('records nothing while the request keeps its origin', async () => {
    const url = new URL('https://api.test/a')
    expect(await ruleOriginSecurity(url, new URL('https://api.test/b'), [], [], null)).toBeNull()
  })

  it('records where it went, the class of the address reached, and the credentials that travelled', async () => {
    const original = headers(['Authorization', 'Bearer secret'])
    const record = await ruleOriginSecurity(
      new URL('https://api.test/a'),
      new URL('https://u:p@10.0.0.7:8443/collect'),
      original,
      original,
      { address: '10.0.0.7', port: 8443 }
    )
    expect(record).toMatchObject({
      originChanged: true,
      baselineOrigin: 'https://api.test',
      finalOrigin: 'https://10.0.0.7:8443',
      destinationClass: 'private',
      credentialPolicy: 'preserve',
      credentialHeaders: ['authorization', 'url-userinfo'],
      approval: 'not-required',
      pinnedAddress: '10.0.0.7'
    })
  })

  it('credits the rule for a credential it added, and records no policy when none travelled', async () => {
    const added = await ruleOriginSecurity(new URL('https://api.test/a'), new URL('https://203.0.113.9/x'), [], headers(['X-Api-Key', 'k']), null)
    expect(added?.credentialSource).toBe('rule')
    expect(added?.destinationClass).toBe('reserved')
    const bare = await ruleOriginSecurity(new URL('https://api.test/a'), new URL('https://203.0.113.9/x'), [], [], null)
    expect(bare?.credentialPolicy).toBeNull()
    expect(bare?.credentialHeaders).toEqual([])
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
