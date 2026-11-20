import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReviewJournal } from '../../src/main/agent/review'
import type { Logger } from '../../src/main/logger'

const notes: string[] = []
const logger: Logger = {
  debug: (message) => notes.push(`debug ${message}`),
  info: (message) => notes.push(`info ${message}`),
  warn: (message) => notes.push(`warn ${message}`),
  error: (message) => notes.push(`error ${message}`)
}

let work: string
let outputs: string

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'roar-review-work-'))
  outputs = await mkdtemp(join(tmpdir(), 'roar-review-out-'))
})
afterAll(async () => {
  await rm(work, { recursive: true, force: true })
  await rm(outputs, { recursive: true, force: true })
})

/** Copies `content` into the reply's backup folder, the way the file tools do. */
async function backup(name: string, content: string): Promise<string> {
  const path = join(outputs, 'backups', name)
  await mkdir(join(outputs, 'backups'), { recursive: true })
  await writeFile(path, content)
  return path
}

describe('the review journal', () => {
  it('records each reply\'s files once, keeping the first (original) copy', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'a.txt')
    await writeFile(file, 'v2')
    const backupPath = await backup('a-1.txt', 'v1')
    journal.record('r1', outputs, { path: file, backupPath, created: false })
    // A later write in the same reply keeps the pre-reply copy, so undo returns to v1.
    const second = await backup('a-2.txt', 'v2')
    journal.record('r1', outputs, { path: file, backupPath: second, created: false })
    expect(journal.list('r1')).toEqual([{ path: file, backupPath, created: false }])
    expect(await journal.diff('r1', file)).toEqual({ path: file, before: 'v1', after: 'v2', tooLarge: false, beforeMissing: false })
  })

  it('reports a created file with no previous content', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'new.txt')
    await writeFile(file, 'fresh')
    journal.record('r2', outputs, { path: file, created: true })
    expect(journal.review('r2')).toEqual({ id: 'r2', files: [{ path: file, created: true }] })
    expect(await journal.diff('r2', file)).toEqual({ path: file, before: null, after: 'fresh', tooLarge: false, beforeMissing: false })
  })

  it('returns undefined for a reply that changed nothing, and refuses unknown replies and paths', async () => {
    const journal = new ReviewJournal(logger)
    expect(journal.review('none')).toBeUndefined()
    journal.record('r3', outputs, { path: join(work, 'c.txt'), created: true })
    await expect(journal.diff('gone', join(work, 'c.txt'))).rejects.toThrow(/no longer open for review/)
    await expect(journal.diff('r3', join(work, 'other.txt'))).rejects.toThrow(/not one of this reply/)
  })

  it('undoes a modification by restoring the saved copy, and can be asked again only while recorded', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'edited.txt')
    await writeFile(file, 'after the reply')
    const backupPath = await backup('edited-1.txt', 'before the reply')
    journal.record('r4', outputs, { path: file, backupPath, created: false })
    expect(await journal.undo('r4', file)).toBe('restored')
    expect(await readFile(file, 'utf8')).toBe('before the reply')
    // The content the undo replaced is kept beside the reply's outputs.
    await expect(stat(join(outputs, 'backups'))).resolves.toBeTruthy()
    await expect(journal.undo('r4', file)).rejects.toThrow(/not one of this reply/)
    expect(journal.review('r4')).toBeUndefined()
  })

  it('undoes a creation by moving the file into the reply\'s output folder, not deleting it', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'created.txt')
    await writeFile(file, 'new content')
    journal.record('r5', outputs, { path: file, created: true })
    expect(await journal.undo('r5', file)).toBe('removed')
    await expect(stat(file)).rejects.toThrow()
    const undone = join(outputs, 'undone')
    const moved = (await readdir(undone)).filter((name) => name.endsWith('created.txt'))
    expect(moved).toHaveLength(1)
    expect(await readFile(join(undone, moved[0]!), 'utf8')).toBe('new content')
  })

  it('still undoes a file the reply created and then edited', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'created-then-edited.txt')
    await writeFile(file, 'second version')
    // First tool call created the file (no backup); the second edited it (with a backup).
    const later = await backup('cte-later.txt', 'first version')
    journal.record('r7', outputs, { path: file, created: true })
    journal.record('r7', outputs, { path: file, backupPath: later, created: false })
    expect(journal.list('r7')).toEqual([{ path: file, created: true }])
    expect(await journal.undo('r7', file)).toBe('removed')
    await expect(stat(file)).rejects.toThrow()
  })

  it('refuses an undo whose saved copy is outside the reply\'s folder', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'guarded.txt')
    await writeFile(file, 'current')
    const outside = await mkdtemp(join(tmpdir(), 'roar-review-elsewhere-'))
    const foreign = join(outside, 'copy.txt')
    await writeFile(foreign, 'foreign')
    journal.record('r6', outputs, { path: file, backupPath: foreign, created: false })
    await expect(journal.undo('r6', file)).rejects.toThrow(/not inside the reply/)
    await rm(outside, { recursive: true, force: true })
  })

  it('takes back part of a change only when the file still holds the content the diff showed', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'partial.txt')
    await writeFile(file, 'a\nB\nc\nD\n')
    const backupPath = await backup('partial-1.txt', 'a\nb\nc\nd\n')
    journal.record('r8', outputs, { path: file, backupPath, created: false })

    // The first hunk is taken back; the second stays.
    await journal.revertPart('r8', file, 'a\nB\nc\nD\n', 'a\nb\nc\nD\n')
    expect(await readFile(file, 'utf8')).toBe('a\nb\nc\nD\n')
    const saved = (await readdir(join(outputs, 'backups'))).filter((name) => name.includes('partial-undo-partial.txt'))
    expect(saved).toHaveLength(1)
    expect(await readFile(join(outputs, 'backups', saved[0]!), 'utf8')).toBe('a\nB\nc\nD\n')

    // The record stays, so the remaining change can still be reviewed and undone.
    expect(await journal.diff('r8', file)).toEqual({ path: file, before: 'a\nb\nc\nd\n', after: 'a\nb\nc\nD\n', tooLarge: false, beforeMissing: false })

    // A stale view (built from the content before the first partial undo) is refused, and nothing is written.
    await expect(journal.revertPart('r8', file, 'a\nB\nc\nD\n', 'whatever')).rejects.toThrow(/^Conflict: /)
    expect(await readFile(file, 'utf8')).toBe('a\nb\nc\nD\n')

    expect(await journal.undo('r8', file)).toBe('restored')
    expect(await readFile(file, 'utf8')).toBe('a\nb\nc\nd\n')
  })

  it('refuses a partial undo of a missing file or an unrecorded path', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'vanished.txt')
    journal.record('r9', outputs, { path: file, created: true })
    await expect(journal.revertPart('r9', file, '', 'x')).rejects.toThrow(/no longer exists/)
    await expect(journal.revertPart('r9', join(work, 'elsewhere.txt'), '', 'x')).rejects.toThrow(/not one of this reply/)
    await expect(stat(file)).rejects.toThrow()
  })

  it('refuses a partial undo of a file that is not UTF-8, leaving its bytes untouched', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'latin1.txt')
    // "café\nnew\n" in Latin-1: the é is the single byte 0xE9, invalid as UTF-8.
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x6e, 0x65, 0x77, 0x0a])
    await writeFile(file, bytes)
    const backupPath = await backup('latin1-1.txt', 'plain\n')
    journal.record('r10', outputs, { path: file, backupPath, created: false })
    const lossy = bytes.toString('utf8')
    await expect(journal.revertPart('r10', file, lossy, 'plain\n')).rejects.toThrow(/not UTF-8/)
    expect((await readFile(file)).equals(bytes)).toBe(true)
  })

  it('reports a modified file whose saved copy is gone, and refuses a partial undo of it', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'no-copy.txt')
    await writeFile(file, 'current\n')
    journal.record('r11', outputs, { path: file, backupPath: join(outputs, 'backups', 'does-not-exist.txt'), created: false })
    expect(await journal.diff('r11', file)).toEqual({ path: file, before: null, after: 'current\n', tooLarge: false, beforeMissing: true })
    await expect(journal.revertPart('r11', file, 'current\n', '')).rejects.toThrow(/saved copy .* is missing/)
    expect(await readFile(file, 'utf8')).toBe('current\n')
  })
})
