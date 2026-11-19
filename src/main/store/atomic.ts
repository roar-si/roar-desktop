import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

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
 * Writes via a temp file + rename so a crash can never leave a half-written
 * file behind. Writes to the same path are serialised.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const previous = queues.get(path) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(path), { recursive: true })
      const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(temp, data)
        await renameWithRetry(temp, path)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined)
        throw error
      }
    })
  queues.set(path, next)
  void next
    .catch(() => undefined)
    .then(() => {
      if (queues.get(path) === next) queues.delete(path)
    })
  return next
}

export function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  return writeFileAtomic(path, JSON.stringify(value, null, 2))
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
  return JSON.parse(text) as unknown
}

export function newId(): string {
  return randomBytes(12).toString('base64url')
}
