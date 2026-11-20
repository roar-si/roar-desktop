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
    expect(await journal.diff('r1', file)).toEqual({ path: file, before: 'v1', after: 'v2', tooLarge: false })
  })

  it('reports a created file with no previous content', async () => {
    const journal = new ReviewJournal(logger)
    const file = join(work, 'new.txt')
    await writeFile(file, 'fresh')
    journal.record('r2', outputs, { path: file, created: true })
    expect(journal.review('r2')).toEqual({ id: 'r2', files: [{ path: file, created: true }] })
    expect(await journal.diff('r2', file)).toEqual({ path: file, before: null, after: 'fresh', tooLarge: false })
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
})
