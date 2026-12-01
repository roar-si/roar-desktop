import { describe, expect, it, vi } from 'vitest'

import { ProwlEventStream, type ProwlEventCall } from '../../src/main/network/engine/events'
import type { ProwlEvent } from '../../src/shared/prowl'

const flowStart = (seq: number, id: string): unknown => ({
  type: 'flow-started',
  seq,
  flow: {
    id,
    source: 'transparent',
    protocol: 'tcp',
    transport: 'tcp',
    scheme: '',
    method: '',
    url: '',
    host: '93.184.216.34',
    port: 443,
    client: { address: '192.0.2.10', port: 50_000 },
    server: { address: '93.184.216.34', port: 443 },
    startedAt: 1_700_000_000_000,
    inspection: 'passthrough'
  }
})

function makeStream(): { stream: ProwlEventStream; events: ProwlEvent[]; gaps: Array<[number, number]>; invalid: string[] } {
  const events: ProwlEvent[] = []
  const gaps: Array<[number, number]> = []
  const invalid: string[] = []
  const instance = new ProwlEventStream({
    onEventGap: (from, to) => gaps.push([from, to]),
    onInvalidEvent: (message) => invalid.push(message)
  })
  instance.subscribe((event) => events.push(event))
  return { stream: instance, events, gaps, invalid }
}

describe('event stream', () => {
  it('fans events out and tracks the last sequence', () => {
    const { stream, events } = makeStream()
    expect(stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))).toBe(true)
    expect(stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))).toBe(true)
    expect(events.map((event) => event.seq)).toEqual([1, 2])
    expect(stream.lastSeen).toBe(2)
  })

  it('ignores other notification methods', () => {
    const { stream, events } = makeStream()
    expect(stream.acceptNotification('system.push', { hello: true })).toBe(false)
    expect(events).toHaveLength(0)
  })

  it('drops duplicates and stale sequence numbers', () => {
    const { stream, events } = makeStream()
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
    // A replayed copy of an event that arrived live, and one before that.
    stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    expect(events).toHaveLength(2)
    expect(stream.lastSeen).toBe(2)
  })

  it('reports a hole when a live event skips ahead', () => {
    const { stream, events, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    stream.acceptNotification('events.push', flowStart(5, 'tcp-5'))
    expect(events).toHaveLength(2)
    expect(gaps).toEqual([[1, 4]])
    expect(stream.lastSeen).toBe(5)
  })

  it('tolerates a first event that starts mid-run without a gap', () => {
    const { stream, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(7, 'tcp-7'))
    expect(gaps).toEqual([])
  })

  it('refuses an event the contract does not describe, and keeps going', () => {
    const { stream, events, invalid } = makeStream()
    stream.acceptNotification('events.push', { type: 'something-new', seq: 1 })
    stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
    expect(invalid).toHaveLength(1)
    expect(events.map((event) => event.seq)).toEqual([2])
  })

  it('replays everything after the last sequence and keeps live delivery separate', async () => {
    const { stream, events, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
    const call: ProwlEventCall = vi.fn(async (_method, params) => {
      return {
        events: [flowStart(3, 'tcp-3'), flowStart(4, 'tcp-4')],
        oldest: params.seq + 1,
        latest: 4,
        truncated: false
      }
    })
    const result = await stream.replay(call)
    expect(result).toEqual({ delivered: 2, truncated: false, oldest: 3, latest: 4 })
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4])
    expect(gaps).toEqual([])
    expect(stream.lastSeen).toBe(4)
  })

  it('delivers the replay before what arrived live while it was in flight, once each', async () => {
    const { stream, events, gaps } = makeStream()
    const call: ProwlEventCall = vi.fn(async () => {
      // The daemon pushed live while the replay was in flight.
      stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
      return { events: [flowStart(1, 'tcp-1'), flowStart(2, 'tcp-2')], oldest: 1, latest: 2, truncated: false }
    })
    const result = await stream.replay(call)
    // Seq 1 was never delivered: the live seq 2 must not push it out as a
    // duplicate. Only one copy of seq 2 survives.
    expect(result.delivered).toBe(2)
    expect(events.map((event) => event.seq)).toEqual([1, 2])
    expect(gaps).toEqual([])
    expect(stream.lastSeen).toBe(2)
  })

  it('delivers live events past the replay window after it, in order', async () => {
    const { stream, events, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    const call: ProwlEventCall = vi.fn(async () => {
      stream.acceptNotification('events.push', flowStart(4, 'tcp-4'))
      stream.acceptNotification('events.push', flowStart(5, 'tcp-5'))
      return { events: [flowStart(2, 'tcp-2'), flowStart(3, 'tcp-3'), flowStart(4, 'tcp-4')], oldest: 2, latest: 4, truncated: false }
    })
    await stream.replay(call)
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(gaps).toEqual([])
    // Once the replay is done, live events flow straight through again.
    stream.acceptNotification('events.push', flowStart(6, 'tcp-6'))
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('delivers what arrived live during a replay that failed', async () => {
    const { stream, events, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    const call: ProwlEventCall = vi.fn(async () => {
      stream.acceptNotification('events.push', flowStart(3, 'tcp-3'))
      throw new Error('events.since was refused')
    })
    await stream.replay(call)
    expect(events.map((event) => event.seq)).toEqual([1, 3])
    // The refused replay is a gap, and so is the hole the live event shows.
    expect(gaps).toEqual([
      [1, 2],
      [1, 1]
    ])
    stream.acceptNotification('events.push', flowStart(4, 'tcp-4'))
    expect(events.map((event) => event.seq)).toEqual([1, 3, 4])
  })

  it('reports a truncated replay as an incomplete window', async () => {
    const { stream, events, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
    const call: ProwlEventCall = vi.fn(async () => ({ events: [flowStart(3, 'tcp-3')], oldest: 3, latest: 5, truncated: true }))
    const result = await stream.replay(call)
    expect(result.truncated).toBe(true)
    expect(gaps).toEqual([[2, 2]])
    expect(events.map((event) => event.seq)).toEqual([2, 3])
  })

  it('reports a failed replay as a gap instead of throwing it away', async () => {
    const { stream, gaps } = makeStream()
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    const call: ProwlEventCall = vi.fn(async () => {
      throw new Error('events.since was refused')
    })
    const result = await stream.replay(call)
    expect(result.delivered).toBe(0)
    expect(result.truncated).toBe(true)
    expect(gaps).toEqual([[1, 1]])
  })

  it('loses nothing across a reset for a new daemon run', () => {
    const { stream, events } = makeStream()
    stream.acceptNotification('events.push', flowStart(9, 'tcp-9'))
    stream.reset()
    expect(stream.lastSeen).toBe(0)
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    expect(events.map((event) => event.seq)).toEqual([9, 1])
  })

  it('keeps delivering to a listener that remains subscribed after another unsubscribes', () => {
    const { stream, events } = makeStream()
    const second: ProwlEvent[] = []
    const unsubscribe = stream.subscribe((event) => second.push(event))
    stream.acceptNotification('events.push', flowStart(1, 'tcp-1'))
    unsubscribe()
    stream.acceptNotification('events.push', flowStart(2, 'tcp-2'))
    expect(events.map((event) => event.seq)).toEqual([1, 2])
    expect(second.map((event) => event.seq)).toEqual([1])
  })
})
