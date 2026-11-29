import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProwlCaptureInfo } from '../../src/shared/prowl'
import { CaptureStore } from '../../src/main/network/captureStore'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-captures-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function capture(id: string, overrides: Partial<ProwlCaptureInfo> = {}): ProwlCaptureInfo {
  return {
    id,
    path: `/var/lib/roar-prowl/captures/roar-capture-${id}.pcapng`,
    startedAt: 1_000,
    endedAt: 2_000,
    bytes: 1_000,
    packets: 10,
    drops: 0,
    active: false,
    ...overrides
  }
}

describe('capture store', () => {
  it('indexes the daemon list, newest first, and keeps it across a reopen', async () => {
    const store = await CaptureStore.open({ dir, log: silent, now: () => 5_000 })
    store.sync([
      capture('20260101T000000Z-aaaaaa-001', { startedAt: 1_000, bytes: 900 }),
      capture('20260101T000100Z-bbbbbb-001', { startedAt: 2_000, bytes: 400, active: true, endedAt: undefined })
    ])
    const list = store.list()
    expect(list.map((entry) => entry.id)).toEqual(['20260101T000100Z-bbbbbb-001', '20260101T000000Z-aaaaaa-001'])
    expect(list[0]).toMatchObject({ name: 'roar-capture-20260101T000100Z-bbbbbb-001.pcapng', active: true, endedAt: null })
    expect(store.state()).toEqual({ active: true, files: 2, bytes: 1_300, packets: 20, drops: 0 })
    expect(store.has('20260101T000000Z-aaaaaa-001')).toBe(true)
    store.close()

    const reopened = await CaptureStore.open({ dir, log: silent, now: () => 6_000 })
    expect(reopened.list()).toHaveLength(2)
    reopened.close()
  })

  it('drops a capture the daemon no longer lists', async () => {
    const store = await CaptureStore.open({ dir, log: silent })
    store.sync([capture('20260101T000000Z-aaaaaa-001'), capture('20260101T000100Z-bbbbbb-001')])
    store.sync([capture('20260101T000100Z-bbbbbb-001')])
    expect(store.list().map((entry) => entry.id)).toEqual(['20260101T000100Z-bbbbbb-001'])
    store.close()
  })

  it('chooses the oldest finished captures beyond the size bound, never the active one', async () => {
    const store = await CaptureStore.open({ dir, log: silent })
    store.sync([
      capture('20260101T000000Z-aaaaaa-001', { startedAt: 1_000, bytes: 600 }),
      capture('20260101T000100Z-bbbbbb-001', { startedAt: 2_000, bytes: 600 }),
      capture('20260101T000200Z-cccccc-001', { startedAt: 3_000, bytes: 600, active: true, endedAt: undefined })
    ])
    // 1,800 bytes total, a 1,000-byte bound: the oldest leaves, then the next.
    expect(store.retention(1_000, 0, 10_000)).toEqual(['20260101T000000Z-aaaaaa-001', '20260101T000100Z-bbbbbb-001'])
    // A time bound selects by age; the active capture is still never chosen.
    expect(store.retention(10_000, 1_500, 3_000)).toEqual(['20260101T000000Z-aaaaaa-001'])
    store.close()
  })

  it('removes a row and starts a new index when the database is unreadable', async () => {
    const store = await CaptureStore.open({ dir, log: silent })
    store.sync([capture('20260101T000000Z-aaaaaa-001')])
    store.remove('20260101T000000Z-aaaaaa-001')
    expect(store.list()).toEqual([])
    store.close()

    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'captures.db'), 'not a database')
    const recovered = await CaptureStore.open({ dir, log: silent })
    expect(recovered.list()).toEqual([])
    recovered.sync([capture('20260101T000100Z-bbbbbb-001')])
    expect(recovered.list()).toHaveLength(1)
    recovered.close()
  })
})
