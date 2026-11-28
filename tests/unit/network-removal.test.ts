import { describe, expect, it } from 'vitest'
import type { NetworkFlowSummary } from '@shared/network'
import { filtersActive, removalAdjustment, type NetworkFilterState } from '../../src/renderer/src/store/networkRemoval'

const filters = (overrides: Partial<NetworkFilterState> = {}): NetworkFilterState => ({
  search: '',
  method: '',
  status: 'all',
  changed: false,
  sessionId: null,
  ...overrides
})

function flow(id: string): NetworkFlowSummary {
  return {
    id,
    seq: 1,
    sessionId: 's_one',
    startedAt: 1,
    protocol: 'http/1.1',
    scheme: 'https',
    transport: 'tcp',
    source: 'proxy',
    inspection: 'decrypted',
    method: 'GET',
    url: `https://example.test/${id}`,
    host: 'example.test',
    port: 443,
    requestBytes: 0,
    responseBytes: 0,
    rules: []
  }
}

describe('network list removal', () => {
  it('counts a filter as active only when it narrows the list', () => {
    expect(filtersActive(filters())).toBe(false)
    expect(filtersActive(filters({ search: '   ' }))).toBe(false)
    expect(filtersActive(filters({ search: 'api' }))).toBe(true)
    expect(filtersActive(filters({ method: 'POST' }))).toBe(true)
    expect(filtersActive(filters({ status: 'failed' }))).toBe(true)
    expect(filtersActive(filters({ changed: true }))).toBe(true)
    expect(filtersActive(filters({ sessionId: 's_one' }))).toBe(true)
  })

  it('subtracts every removed flow when the whole history is shown', () => {
    expect(removalAdjustment(filters(), [], ['a', 'b'])).toEqual({ removed: 2, refresh: false })
    // The same id announced twice is one flow.
    expect(removalAdjustment(filters(), [flow('a')], ['a', 'a'])).toEqual({ removed: 1, refresh: false })
  })

  it('asks for a fresh filtered count when a removed flow was not in the list', () => {
    const active = filters({ status: 'failed' })
    // Both removed flows are on screen: their rows and the total are known.
    expect(removalAdjustment(active, [flow('a'), flow('b')], ['a', 'b'])).toEqual({ removed: 2, refresh: false })
    // One removed flow never matched the filter (or was on a later page), so
    // the visible total cannot say how many matching flows remain.
    expect(removalAdjustment(active, [flow('a')], ['a', 'b'])).toEqual({ removed: 1, refresh: true })
    expect(removalAdjustment(active, [], ['a'])).toEqual({ removed: 0, refresh: true })
  })
})
