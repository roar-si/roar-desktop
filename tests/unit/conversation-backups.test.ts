import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type Conversation } from '../../src/shared/schemas'
import { drainWrites } from '../../src/main/store/atomic'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConversationBackups } from '../../src/main/store/conversation-backups'
import { ConversationStore } from '../../src/main/store/conversations'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

let dir: string
let clock = 1_000_000_000_000
const now = (): number => clock
/** Sweep interval far beyond a test's life: the sweep only runs when called. */
const LONG_SWEEP = 3_600_000
const created: ConversationBackups[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-backup-'))
  clock = 1_000_000_000_000
})
afterEach(async () => {
  for (const backups of created.splice(0)) backups.dispose()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

function conversation(id: string, text = 'Hello'): Conversation {
  return {
    id,
    title: `Chat ${id}`,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    model: null,
    systemPrompt: 'Be nice',
    personaId: null,
    projectId: null,
    agent: false,
    folds: [],
    params: { ...DEFAULT_PARAMS },
    messages: {
      u1: { id: 'u1', parentId: null, role: 'user', content: text, createdAt: 1, status: 'complete' },
      a1: { id: 'a1', parentId: 'u1', role: 'assistant', content: 'A reply', createdAt: 2, status: 'complete' }
    },
    leafId: 'a1'
  }
}

/** One launch: fresh store and backup manager over the same folders. */
function launch(): { backups: ConversationBackups; store: ConversationStore } {
  const backups = new ConversationBackups(join(dir, 'backups', 'conversations'), silent, { sweepIntervalMs: LONG_SWEEP }, now)
  created.push(backups)
  const store = new ConversationStore(join(dir, 'conversations'), new AttachmentStore(join(dir, 'attachments')), silent, backups)
  return { backups, store }
}

const backupDir = (id: string): string => join(dir, 'backups', 'conversations', id)
const liveFile = (id: string): string => join(dir, 'conversations', `${id}.json`)
const zeroFilled = async (id: string): Promise<void> => writeFile(liveFile(id), new Uint8Array(4096))

/** A backup file's name is its own integrity proof; this recomputes it for the tests. */
const hashOf = (content: string): string => createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 12)

describe('ConversationBackups', () => {
  it('backs a session up on the sweep, dedupes unchanged content, and rotates changed content', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(1)

    // An unchanged session is not copied again.
    clock += 10 * 60_000
    await store.save(conversation('c1'))
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(1)

    // A changed session is, and the throttle only delays it briefly.
    await store.save({ ...conversation('c1'), messages: { u1: { ...conversation('c1').messages.u1!, content: 'Changed' } } })
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(1)
    clock += 10 * 60_000
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(2)
  })

  it('keeps at most ten copies and prunes ones past thirty days', async () => {
    const { backups, store } = launch()
    await store.load()
    for (let round = 0; round < 14; round++) {
      await store.save({ ...conversation('c1'), messages: { u1: { ...conversation('c1').messages.u1!, content: `v${round}` } } })
      clock += 6 * 60_000
      await backups.sweep()
    }
    expect(await readdir(backupDir('c1'))).toHaveLength(10)

    // Everything expires eventually, and nothing is written behind the clock's back.
    clock += 31 * 24 * 60 * 60 * 1000
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(0)
    expect(await backups.restore('c1')).toBeNull()
  })

  it('verifies a backup against its own name, and falls back to the next older one when it fails', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 10 * 60_000
    await backups.sweep()
    const first = await backups.restore('c1')
    expect(first?.conversation.messages.a1?.content).toBe('A reply')

    // A newer copy whose bytes no longer match its name (bit rot, a partial
    // write that survived) is stepped over, not trusted and not deleted.
    await store.save({ ...conversation('c1'), messages: { ...conversation('c1').messages, a1: { ...conversation('c1').messages.a1!, content: 'Newer' } } })
    clock += 10 * 60_000
    await backups.sweep()
    const files = (await readdir(backupDir('c1'))).sort()
    const newest = join(backupDir('c1'), files[1]!)
    await writeFile(newest, '{"id":"c1"') // truncated mid-write
    const restored = await backups.restore('c1')
    expect(restored?.conversation.messages.a1?.content).toBe('A reply')
    expect(await readdir(backupDir('c1'))).toHaveLength(2)

    // A copy that parses but hashes to something else is refused too.
    await writeFile(newest, JSON.stringify(conversation('c1'), null, 2))
    expect((await backups.restore('c1'))?.conversation.messages.a1?.content).toBe('A reply')

    // A zero-filled copy — the signature of an unclean shutdown — as well.
    await writeFile(newest, new Uint8Array(2048))
    expect((await backups.restore('c1'))?.conversation.messages.a1?.content).toBe('A reply')

    // A copy with a structurally wrong payload is refused like any other.
    await writeFile(newest, JSON.stringify({ nonsense: true }))
    expect((await backups.restore('c1'))?.conversation.messages.a1?.content).toBe('A reply')
  })

  it('restores a session from a backup when its live file was left zero-filled', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    await zeroFilled('c1')

    const next = launch()
    await next.store.load()
    const restored = next.store.get('c1')
    expect(restored?.messages.a1?.content).toBe('A reply')
    expect(restored?.recovery).toMatchObject({ reason: 'zero-filled' })
    expect(restored?.recovery?.damagedFile).toContain('c1.json.corrupt-')
    // The damaged original is kept exactly as it lies.
    const quarantined = (await readdir(join(dir, 'conversations'))).find((name) => name.startsWith('c1.json.corrupt-'))
    expect(quarantined).toBeDefined()
    expect((await readFile(join(dir, 'conversations', quarantined!))).length).toBe(4096)
    // And the person is told.
    expect(next.store.drainEvents()).toEqual([
      { type: 'recovered', items: [expect.objectContaining({ id: 'c1', title: 'Chat c1', reason: 'zero-filled' })] }
    ])
  })

  it('restores sessions whose files were truncated, malformed, or of the wrong shape', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()

    for (const [damaged, reason] of [
      ['{"id":"c1', 'truncated'],
      ['{ not json at all', 'malformed'],
      [JSON.stringify({ nonsense: true }), 'malformed']
    ] as const) {
      await writeFile(liveFile('c1'), damaged, 'utf8')
      const next = launch()
      await next.store.load()
      expect(next.store.get('c1')?.messages.a1?.content).toBe('A reply')
      expect(next.store.get('c1')?.recovery?.reason).toBe(reason)
      expect(next.store.drainEvents()).toEqual([
        { type: 'recovered', items: [expect.objectContaining({ id: 'c1', reason })] }
      ])
      // The restored session, with its recovery note, is written back to disk.
      const again = launch()
      await again.store.load()
      expect(again.store.get('c1')?.recovery?.reason).toBe(reason)
    }
  })

  it('restores a session whose file went missing, because deleting a session removes its backups first', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    await rm(liveFile('c1'))

    const next = launch()
    await next.store.load()
    expect(next.store.get('c1')?.messages.a1?.content).toBe('A reply')
    expect(next.store.get('c1')?.recovery).toMatchObject({ reason: 'missing' })
    // Nothing was damaged, so there is no quarantine copy.
    expect((await readdir(join(dir, 'conversations'))).some((name) => name.includes('corrupt-'))).toBe(false)
    expect(next.store.drainEvents()).toEqual([
      { type: 'recovered', items: [expect.objectContaining({ id: 'c1', reason: 'missing' })] }
    ])
  })

  it('keeps a damaged original and reports it when no backup can restore the session', async () => {
    await mkdir(join(dir, 'conversations'), { recursive: true })
    await zeroFilled('c1')
    const { store } = launch()
    await store.load()
    expect(store.get('c1')).toBeNull()
    const quarantined = (await readdir(join(dir, 'conversations'))).find((name) => name.startsWith('c1.json.corrupt-'))
    expect(quarantined).toBeDefined()
    // Never discarded: the original bytes are exactly where they were put.
    expect((await readFile(join(dir, 'conversations', quarantined!))).length).toBe(4096)
    expect(store.drainEvents()).toEqual([
      { type: 'damaged', items: [expect.objectContaining({ id: 'c1', reason: 'zero-filled' })] }
    ])
  })

  it('leaves a file alone when it cannot even be moved aside, and reports it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_234_567_890)
    // A folder already sitting at the quarantine path makes the rename fail.
    await mkdir(join(dir, 'conversations', 'c1.json.corrupt-1234567890'), { recursive: true })
    await writeFile(liveFile('c1'), '{ not json', 'utf8')
    const { store } = launch()
    await store.load()
    expect(await readFile(liveFile('c1'), 'utf8')).toBe('{ not json')
    expect(store.drainEvents()).toEqual([
      { type: 'damaged', items: [expect.objectContaining({ id: 'c1', reason: 'malformed', damagedFile: liveFile('c1') })] }
    ])
  })

  it('treats a file replaced by a directory as damage, keeps the directory, and restores the session', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    await rm(liveFile('c1'))
    await mkdir(liveFile('c1'))

    const next = launch()
    await next.store.load()
    expect(next.store.get('c1')?.messages.a1?.content).toBe('A reply')
    expect(next.store.get('c1')?.recovery?.reason).toBe('unreadable')
    // The oddity is preserved, not deleted.
    expect((await readdir(join(dir, 'conversations'))).some((name) => name.startsWith('c1.json.corrupt-'))).toBe(true)
  })

  it('does not restore a backup whose conversation is not the one the file was named for', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    // The only copy left is a copy of c1 filed under c2's name; it must not
    // come back as c2, and c1's live file is gone.
    await rm(backupDir('c1'), { recursive: true, force: true })
    await mkdir(backupDir('c2'), { recursive: true })
    await writeFile(join(backupDir('c2'), `${clock + 5_000}-${hashOf(JSON.stringify(conversation('c1'), null, 2))}.json`), JSON.stringify(conversation('c1'), null, 2))
    await rm(liveFile('c1'))

    const next = launch()
    await next.store.load()
    expect(next.store.get('c1')).toBeNull()
    expect(next.store.get('c2')).toBeNull()
    expect(next.store.drainEvents().find((event) => event.type === 'recovered')).toBeUndefined()
  })

  it('removes a session\'s backups with the session, and every backup with all of them', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    await store.save(conversation('c2'))
    clock += 1_000
    await backups.sweep()
    expect(await backups.sessionIds()).toEqual(expect.arrayContaining(['c1', 'c2']))

    await store.remove('c1')
    expect(await readdir(backupDir('c1')).catch(() => [])).toEqual([])
    expect(await backups.restore('c1')).toBeNull()

    await store.removeAll()
    expect(await backups.sessionIds()).toEqual([])
  })

  it('backs up everything changed when asked at quit time, whatever the throttle says', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    await store.save(conversation('c2'))
    await backups.flushDirty()
    await drainWrites()
    expect((await backups.restore('c1'))?.conversation.id).toBe('c1')
    expect((await backups.restore('c2'))?.conversation.id).toBe('c2')
    // And the sweep has nothing left to do.
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(1)
  })

  it('survives saves, sweeps and drains running together, with every backup verifying', async () => {
    const { backups, store } = launch()
    await store.load()
    await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => store.save(conversation(`c${i}`, `text ${i}`))),
      (async () => {
        for (let round = 0; round < 3; round++) {
          await backups.sweep()
          clock += 6 * 60_000
        }
      })()
    ])
    await backups.flushDirty()
    await drainWrites()
    for (let i = 0; i < 20; i++) {
      const restored = await backups.restore(`c${i}`)
      expect(restored?.conversation.id).toBe(`c${i}`)
      expect(restored?.conversation.messages.u1?.content).toBe(`text ${i}`)
    }
  })

  it('recovers across a relaunch with no clean shutdown, ignoring a leftover temp file', async () => {
    {
      const { store } = launch()
      await store.load()
      await store.save(conversation('c1'))
    }
    // No flush, no sweep — the process simply stopped.
    const { backups, store } = launch()
    await store.load()
    expect(store.get('c1')).not.toBeNull()
    await store.save({ ...conversation('c1'), messages: { u1: { ...conversation('c1').messages.u1!, content: 'after restart' } } })
    clock += 6 * 60_000
    await mkdir(backupDir('c1'), { recursive: true })
    await writeFile(join(backupDir('c1'), '99999999999999-abc123def456.json.tmp'), 'partial')
    await backups.sweep()
    expect((await readdir(backupDir('c1'))).filter((name) => name.endsWith('.json'))).toHaveLength(1)
    const restored = await backups.restore('c1')
    expect(restored?.conversation.messages.u1?.content).toBe('after restart')
  })

  it('reports what the backups hold', async () => {
    const { backups, store } = launch()
    expect(await backups.status()).toEqual({ sessions: 0, files: 0, bytes: 0, lastBackupAt: null })
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    const status = await backups.status()
    expect(status.sessions).toBe(1)
    expect(status.files).toBe(1)
    expect(status.bytes).toBeGreaterThan(0)
    expect(status.lastBackupAt).toBe(clock)
  })

  it('prunes stale temp files left by a crashed backup write, and nothing else', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    const staleTemp = join(backupDir('c1'), '99999999999999-abc123def456.json.tmp')
    await writeFile(staleTemp, 'partial')
    // Make it look a day old.
    const old = new Date(clock - 25 * 60 * 60 * 1000)
    await utimes(staleTemp, old, old)
    await backups.sweep()
    expect(await readdir(backupDir('c1'))).toHaveLength(1)
  })

  it('keeps the recovery note of a restored session through a normal save and reload', async () => {
    const { backups, store } = launch()
    await store.load()
    await store.save(conversation('c1'))
    clock += 1_000
    await backups.sweep()
    await zeroFilled('c1')
    const next = launch()
    await next.store.load()
    const recovered = next.store.get('c1')!
    expect(recovered.recovery?.acknowledged).toBeUndefined()
    await next.store.save({ ...recovered, recovery: { ...recovered.recovery!, acknowledged: true } })
    const again = launch()
    await again.store.load()
    expect(again.store.get('c1')?.recovery).toMatchObject({ reason: 'zero-filled', acknowledged: true })
  })
})
