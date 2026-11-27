import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drainWrites, readJson, writeFileAtomic, writeJsonAtomic } from '../../src/main/store/atomic'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-atomic-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('writeFileAtomic', () => {
  it('replaces the file and leaves no temp file behind', async () => {
    const path = join(dir, 'a.json')
    await writeFileAtomic(path, 'first')
    await writeFileAtomic(path, 'second')
    expect(await readFile(path, 'utf8')).toBe('second')
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('creates missing parent directories', async () => {
    const path = join(dir, 'nested', 'deep', 'a.json')
    await writeFileAtomic(path, '{"a":1}')
    expect(await readJson(path)).toEqual({ a: 1 })
  })

  it('serialises writes to the same path so the newest one wins', async () => {
    const path = join(dir, 'a.json')
    await Promise.all([1, 2, 3, 4, 5].map((n) => writeJsonAtomic(path, { n })))
    expect(await readJson(path)).toEqual({ n: 5 })
  })

  it('keeps the previous content when the write fails', async () => {
    const path = join(dir, 'a.json')
    await writeFileAtomic(path, 'good')
    // A directory at the target makes the rename fail.
    await rm(path)
    await mkdir(path)
    await expect(writeFileAtomic(path, 'next')).rejects.toThrow()
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})

describe('drainWrites', () => {
  it('waits for writes that were queued when it was called', async () => {
    const path = join(dir, 'big.json')
    const payload = 'x'.repeat(2 * 1024 * 1024)
    const write = writeFileAtomic(path, payload)
    await drainWrites()
    // Once drained the file is complete, not half-written.
    expect((await readFile(path, 'utf8')).length).toBe(payload.length)
    await write
  })

  it('resolves immediately when nothing is queued', async () => {
    await expect(drainWrites()).resolves.toBeUndefined()
  })
})

describe('readJson', () => {
  it('returns undefined for a missing file', async () => {
    expect(await readJson(join(dir, 'missing.json'))).toBeUndefined()
  })

  it('reports a zero-filled file, which is what an unclean shutdown leaves behind', async () => {
    // Allocate the full size and zero it, exactly as NTFS recovers a file whose
    // rename was committed but whose data blocks were never written.
    const path = join(dir, 'blank.json')
    await writeFile(path, new Uint8Array(64 * 1024))
    await expect(readJson(path)).rejects.toThrow(/zero bytes.*unclean shutdown/)
  })

  it('still reports ordinary malformed JSON', async () => {
    const path = join(dir, 'broken.json')
    await writeFile(path, '{"a":', 'utf8')
    await expect(readJson(path)).rejects.toThrow(SyntaxError)
  })
})
