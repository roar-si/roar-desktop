import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { classifyAddress, isAllowlistedHost, isCredentialHeader } from '../../src/main/network/sendPolicy'

/**
 * tests/fixtures/send-policy.json is the one description of the send boundary's
 * classifications. The daemon's `internal/security` reads the same file
 * (conformance_test.go): a destination must be the same class, and a header the
 * same kind of header, whichever executor decides the send.
 */
interface Corpus {
  addresses: Array<[string, string]>
  credentialHeaders: Array<[string, boolean]>
  allowlist: Array<[string, string[], boolean]>
}

const corpus = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'send-policy.json'), 'utf8')) as Corpus

describe('the shared send-policy corpus', () => {
  it('has every section', () => {
    expect(corpus.addresses.length).toBeGreaterThan(40)
    expect(corpus.credentialHeaders.length).toBeGreaterThan(20)
    expect(corpus.allowlist.length).toBeGreaterThan(10)
  })

  it.each(corpus.addresses)('classifies %j as %s', (address, expected) => {
    expect(classifyAddress(address)).toBe(expected)
  })

  it.each(corpus.credentialHeaders)('treats %j as a credential header: %s', (name, expected) => {
    expect(isCredentialHeader(name)).toBe(expected)
  })

  it.each(corpus.allowlist)('matches %j against %j: %s', (host, list, expected) => {
    expect(isAllowlistedHost(host, list)).toBe(expected)
  })
})
