import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { FileHandle } from 'node:fs/promises'

const queues = new Map<string, Promise<void>>()

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Antivirus scanners and sync clients can briefly hold a file open on Windows,
 * which makes the rename fail with EPERM/EBUSY/EACCES. Those are transient.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const attempts = 6
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (!transient || attempt >= attempts) throw error
      await delay(40 * attempt)
    }
  }
}

/**
 * Flushes the rename to disk so the name and the file it points at survive a
 * power loss. Best effort: Windows cannot fsync a directory handle (EPERM) and
 * relies on its own journal, so failures here are ignored.
 */
async function syncDirectory(path: string): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Platform or filesystem without directory fsync; the write itself is durable.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * Writes via a temp file + rename so a crash can never leave a half-written
 * file behind. Writes to the same path are serialised.
 *
 * The temp file is fsynced before the rename. Without that, an unclean
 * shutdown can commit the rename while the data it names is still only in the
 * page cache, and the recovered file is allocated at full size but zero-filled.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const previous = queues.get(path) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(temp, data, { flush: true })
        await renameWithRetry(temp, path)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined)
        throw error
      }
      await syncDirectory(dirname(path))
    })
  queues.set(path, next)
  void next
    .catch(() => undefined)
    .then(() => {
      if (queues.get(path) === next) queues.delete(path)
    })
  return next
}

/** Resolves once the writes queued now have settled, so quitting cannot abandon one. */
export async function drainWrites(): Promise<void> {
  for (let pass = 0; pass < 4 && queues.size > 0; pass++) {
    await Promise.allSettled([...queues.values()])
  }
}

export function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  return writeFileAtomic(path, JSON.stringify(value, null, 2))
}

/**
 * Thrown by {@link readJson} when a file exists but cannot hold the JSON that
 * was written — for example a file left zero-filled by an unclean shutdown.
 * It is distinct from I/O failures (permissions, a directory in place of the
 * file) so a caller can quarantine corrupt content and carry on while still
 * surfacing real read errors.
 */
export class CorruptFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CorruptFileError'
  }
}

/** Returns `undefined` when the file does not exist; throws on any other failure. */
export async function readJson(path: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  // An unclean shutdown can leave a file allocated at its full size with every
  // byte zero: the rename was committed, the data never reached the disk.
  if (text.includes('\u0000')) throw new CorruptFileError(`${path} contains zero bytes throughout (${text.length} bytes); the data was lost to an unclean shutdown`)
  return JSON.parse(text) as unknown
}

export function newId(): string {
  return randomBytes(12).toString('base64url')
}
