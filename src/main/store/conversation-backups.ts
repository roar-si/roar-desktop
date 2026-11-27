import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import { conversationSchema, idSchema, type Conversation } from '@shared/schemas'
import type { BackupStatus } from '@shared/ipc'
import type { Logger } from '../logger'
import { writeJsonAtomic } from './atomic'

/**
 * Automatic backups of the conversation files, one rotating set per session.
 *
 * A backup is named `<savedAtMs>-<sha256(content)[0..12]>.json`, so every file
 * describes its own integrity: restoring re-hashes the bytes against the name,
 * parses the JSON and checks the schema before a backup is trusted, and falls
 * back to the next older one when a file fails. Writes go through the same
 * atomic rename as the conversation files themselves, so a quit or a crash can
 * never leave a half-written backup behind — it would simply not be there.
 */

const BACKUP_NAME = /^(\d+)-([0-9a-f]{12})\.json$/

/** Reads `<savedAtMs>-<hash>.json`; null for anything else (temp files, strays). */
function parseBackupName(name: string): { at: number; hash: string } | null {
  const match = BACKUP_NAME.exec(name)
  const at = match?.[1]
  const hash = match?.[2]
  if (!at || !hash) return null
  return { at: Number(at), hash }
}

export interface BackupLimits {
  /** How often the sweep looks for changed sessions and prunes. */
  sweepIntervalMs: number
  /** A session is backed up at most this often (the first backup is immediate). */
  minIntervalMs: number
  /** Newest copies kept per session once the age and size limits are applied. */
  keepPerSession: number
  maxAgeMs: number
  perSessionBytes: number
  totalBytes: number
}

const DEFAULT_LIMITS: BackupLimits = {
  sweepIntervalMs: 60_000,
  minIntervalMs: 5 * 60_000,
  keepPerSession: 10,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  perSessionBytes: 200 * 1024 * 1024,
  totalBytes: 1024 * 1024 * 1024
}

export interface Backup {
  file: string
  /** Epoch ms when the copy was taken (from its name). */
  at: number
  /** The first 12 hex digits of the content hash (from its name). */
  hash: string
}

/** How many damaged candidates restore inspects before giving up for this launch. */
const RESTORE_ATTEMPTS = 8

function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export class ConversationBackups {
  /** Sessions changed since their last backup, holding their latest state. */
  private readonly dirty = new Map<string, Conversation>()
  private readonly lastBackupAt = new Map<string, number>()
  private readonly limits: BackupLimits
  private timer: NodeJS.Timeout | null = null
  /** Serialises sweeps so a slow run and the timer cannot overlap. */
  private sweeping: Promise<void> = Promise.resolve()

  constructor(
    private readonly dir: string,
    private readonly log: Logger,
    limits?: Partial<BackupLimits>,
    private readonly now: () => number = Date.now
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    this.timer = setInterval(() => {
      void this.sweep().catch((error) => this.log.warn('Session backup sweep failed', error))
    }, this.limits.sweepIntervalMs)
    this.timer.unref?.()
  }

  /** Marks a conversation for backup; cheap, the file is written by the sweep. */
  record(conversation: Conversation): void {
    const id = idSchema.safeParse(conversation.id)
    if (!id.success) return
    this.dirty.set(conversation.id, conversation)
  }

  private sessionDir(id: string): string {
    return join(this.dir, idSchema.parse(id))
  }

  private async listBackups(id: string): Promise<Backup[]> {
    let names: string[]
    try {
      names = await readdir(this.sessionDir(id))
    } catch {
      return []
    }
    const backups: Backup[] = []
    for (const name of names) {
      const parsed = parseBackupName(name)
      if (parsed) backups.push({ file: join(this.sessionDir(id), name), at: parsed.at, hash: parsed.hash })
    }
    return backups.sort((a, b) => b.at - a.at)
  }

  /**
   * Returns the conversation a backup holds, but only if the file is intact:
   * its bytes still hash to the name it was written under, and the JSON reads
   * back as a conversation. Anything else is reported, kept, and stepped over.
   */
  private async verify(backup: Backup): Promise<Conversation | null> {
    let bytes: Buffer
    try {
      bytes = await readFile(backup.file)
    } catch {
      return null
    }
    if (contentHash(bytes.toString('utf8')).slice(0, 12) !== backup.hash) return null
    const text = bytes.toString('utf8')
    // An unclean shutdown can leave a file zero-filled; a partial write, truncated.
    if (text.includes('\u0000')) return null
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return null
    }
    const parsed = conversationSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  private async backup(conversation: Conversation): Promise<boolean> {
    const id = idSchema.parse(conversation.id)
    const content = JSON.stringify(conversation, null, 2)
    const hash = contentHash(content).slice(0, 12)
    const at = this.now()
    const newest = (await this.listBackups(id))[0]
    if (newest && newest.hash === hash && (await this.verify(newest)) !== null) {
      // Nothing changed since the newest copy, and that copy is still sound.
      return false
    }
    await mkdir(this.dir, { recursive: true })
    await writeJsonAtomic(join(this.sessionDir(id), `${at}-${hash}.json`), conversation)
    return true
  }

  /**
   * Backs up every session changed since its last copy. A session backed up
   * recently is left for a later sweep; the first change is always written.
   */
  async sweep(): Promise<void> {
    const previous = this.sweeping
    this.sweeping = (async () => {
      await previous.catch(() => undefined)
      const now = this.now()
      for (const [id, conversation] of [...this.dirty]) {
        const last = this.lastBackupAt.get(id)
        if (last !== undefined && now - last < this.limits.minIntervalMs && (await this.listBackups(id)).length > 0) continue
        try {
          await this.backup(conversation)
          this.dirty.delete(id)
          this.lastBackupAt.set(id, now)
        } catch (error) {
          this.log.warn(`Could not back up conversation ${id}`, error)
        }
      }
      await this.prune()
    })()
    return this.sweeping
  }

  /** Backs up every changed session now, whatever the throttle says (quit time). */
  async flushDirty(): Promise<void> {
    for (const [id, conversation] of [...this.dirty]) {
      try {
        await this.backup(conversation)
        this.dirty.delete(id)
        this.lastBackupAt.set(id, this.now())
      } catch (error) {
        this.log.warn(`Could not back up conversation ${id} before quitting`, error)
      }
    }
  }

  /**
   * The newest verified backup of a session, or null when none of its copies
   * pass the integrity check (which is reported, not cleaned up).
   */
  async restore(id: string): Promise<{ conversation: Conversation; backupAt: number; file: string } | null> {
    const valid = idSchema.safeParse(id)
    if (!valid.success) return null
    const backups = await this.listBackups(id)
    for (const backup of backups.slice(0, RESTORE_ATTEMPTS)) {
      const conversation = await this.verify(backup)
      if (conversation) return { conversation, backupAt: backup.at, file: backup.file }
      this.log.warn(`Backup ${backup.file} failed its integrity check; trying the next older one`)
    }
    if (backups.length > 0) this.log.error(`No backup of conversation ${id} passed its integrity check`)
    return null
  }

  /** The ids that have backups on disk (top-level folders named as ids). */
  async sessionIds(): Promise<string[]> {
    const entries = await this.sessionDirs()
    return entries.map((entry) => entry.name)
  }

  /** Removes every backup of a session, when the conversation itself is deleted. */
  async purge(id: string): Promise<void> {
    const valid = idSchema.safeParse(id)
    if (!valid.success) return
    this.dirty.delete(id)
    this.lastBackupAt.delete(id)
    await rm(this.sessionDir(id), { recursive: true, force: true })
  }

  async purgeAll(): Promise<void> {
    this.dirty.clear()
    this.lastBackupAt.clear()
    await rm(this.dir, { recursive: true, force: true })
  }

  /** Top-level folders of the backup root named as session ids; anything else is ignored, never deleted. */
  private async sessionDirs(): Promise<Dirent[]> {
    let entries: Dirent[]
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch {
      return []
    }
    return entries.filter((entry) => entry.isDirectory() && idSchema.safeParse(entry.name).success)
  }

  /**
   * Applies the retention limits: copies past the per-session count, older than
   * the age limit or over the size limits are removed oldest-first. A file that
   * fails its integrity check is never cleaned up here — it is evidence, and
   * only a verified copy is worth keeping over it.
   */
  private async prune(): Promise<void> {
    const entries = await this.sessionDirs()
    if (entries.length === 0) return
    const now = this.now()
    let totalBytes = 0
    const globalFiles: Array<{ file: string; at: number; size: number }> = []
    for (const entry of entries) {
      const sessionDir = join(this.dir, entry.name)
      const names = await readdir(sessionDir)
      const backups: Array<Backup & { size: number }> = []
      for (const name of names) {
        const path = join(sessionDir, name)
        // A leftover temp file from a crashed backup write is junk once stale.
        if (name.endsWith('.tmp')) {
          const info = await stat(path).catch(() => null)
          if (info && now - info.mtimeMs > 24 * 60 * 60 * 1000) await rm(path, { force: true })
          continue
        }
        const parsed = parseBackupName(name)
        if (!parsed) continue
        const info = await stat(path).catch(() => null)
        if (!info) continue
        backups.push({ file: path, at: parsed.at, hash: parsed.hash, size: info.size })
      }
      backups.sort((a, b) => b.at - a.at)
      const keep: typeof backups = []
      let sessionBytes = 0
      for (const backup of backups) {
        const expired = now - backup.at > this.limits.maxAgeMs
        if (expired || keep.length >= this.limits.keepPerSession || sessionBytes + backup.size > this.limits.perSessionBytes) {
          await rm(backup.file, { force: true })
          continue
        }
        keep.push(backup)
        sessionBytes += backup.size
        globalFiles.push({ file: backup.file, at: backup.at, size: backup.size })
        totalBytes += backup.size
      }
    }
    // The overall limit takes the oldest copies first, across every session.
    if (totalBytes > this.limits.totalBytes) {
      globalFiles.sort((a, b) => a.at - b.at)
      for (const file of globalFiles) {
        if (totalBytes <= this.limits.totalBytes) break
        await rm(file.file, { force: true })
        totalBytes -= file.size
      }
    }
  }

  /** What the settings screen shows about the backups on disk. */
  async status(): Promise<BackupStatus> {
    const status: BackupStatus = { sessions: 0, files: 0, bytes: 0, lastBackupAt: null }
    for (const entry of await this.sessionDirs()) {
      const names = (await readdir(join(this.dir, entry.name))).filter((name) => parseBackupName(name) !== null)
      if (names.length === 0) continue
      status.sessions++
      for (const name of names) {
        status.files++
        status.lastBackupAt = Math.max(status.lastBackupAt ?? 0, parseBackupName(name)?.at ?? 0)
        const info = await stat(join(this.dir, entry.name, name)).catch(() => null)
        status.bytes += info?.size ?? 0
      }
    }
    return status
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
