import { mkdir, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { NetworkLiveCapture, NetworkLiveCaptureState } from '@shared/network'
import type { ProwlCaptureInfo } from '@shared/prowl'
import type { Logger } from '../logger'

/**
 * The index of live capture files the privileged daemon writes. The files
 * themselves stay in the daemon's service-only directory; this store records
 * what the daemon reported so the UI and the agent can list captures across
 * restarts without asking for the list on every render, and so retention can
 * decide which finished files to delete.
 *
 * It is an index, not a copy: a row that disagrees with the daemon's list is
 * corrected by the next sync, and a file the daemon no longer has is removed
 * from the index.
 */

const SCHEMA_VERSION = '1'

export class CaptureStoreError extends Error {}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS captures (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  bytes INTEGER NOT NULL,
  packets INTEGER NOT NULL,
  drops INTEGER NOT NULL,
  active INTEGER NOT NULL,
  recovered INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS captures_started ON captures(started_at);
`

export interface CaptureStoreOptions {
  /** The directory that holds captures.db. */
  dir: string
  log: Logger
  now?: () => number
}

interface Row {
  id: string
  path: string
  started_at: number
  ended_at: number | null
  bytes: number
  packets: number
  drops: number
  active: number
  recovered: number
  first_seen_at: number
}

export class CaptureStore {
  private readonly db: DatabaseSync
  private readonly log: Logger
  private readonly now: () => number

  private constructor(private readonly options: CaptureStoreOptions) {
    this.log = options.log
    this.now = options.now ?? Date.now
    this.db = new DatabaseSync(join(options.dir, 'captures.db'), { timeout: 5000 })
  }

  static async open(options: CaptureStoreOptions): Promise<CaptureStore> {
    await mkdir(options.dir, { recursive: true })
    let store: CaptureStore | null = null
    try {
      store = new CaptureStore(options)
      store.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
      store.db.exec(SCHEMA)
      store.db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('schema', SCHEMA_VERSION)
      const version = store.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema') as { value?: string } | undefined
      if (version?.value !== SCHEMA_VERSION) throw new CaptureStoreError(`captures.db uses schema ${String(version?.value)}, and this build reads schema ${SCHEMA_VERSION}`)
      return store
    } catch (error) {
      // The failed handle still holds the file open (and on Windows locks it),
      // so close it before moving the database aside.
      store?.close()
      const file = join(options.dir, 'captures.db')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      for (const suffix of ['', '-wal', '-shm']) {
        await rename(`${file}${suffix}`, `${file}.broken-${stamp}${suffix}`).catch(() => undefined)
      }
      options.log.error('The capture index could not be read; it was moved aside and a new one was started', error)
    }
    const fresh = new CaptureStore(options)
    fresh.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
    fresh.db.exec(SCHEMA)
    fresh.db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('schema', SCHEMA_VERSION)
    return fresh
  }

  close(): void {
    try {
      this.db.close()
    } catch (error) {
      this.log.debug('The capture index was already closed', error)
    }
  }

  /**
   * Replaces the index with what the daemon reports. A capture the daemon no
   * longer has — deleted by retention, by the person, or because the file was
   * moved — disappears here too, so the two never disagree for longer than one
   * sync.
   */
  sync(captures: ProwlCaptureInfo[]): void {
    const now = this.now()
    const insert = this.db.prepare(
      `INSERT INTO captures (id, path, started_at, ended_at, bytes, packets, drops, active, recovered, first_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         path = excluded.path,
         started_at = excluded.started_at,
         ended_at = excluded.ended_at,
         bytes = excluded.bytes,
         packets = excluded.packets,
         drops = excluded.drops,
         active = excluded.active,
         recovered = excluded.recovered`
    )
    const seen = new Set<string>()
    this.db.exec('BEGIN')
    try {
      for (const capture of captures) {
        if (!validId(capture.id)) continue
        seen.add(capture.id)
        insert.run(
          capture.id,
          capture.path,
          capture.startedAt,
          capture.endedAt ?? null,
          Math.max(0, capture.bytes),
          Math.max(0, capture.packets),
          Math.max(0, capture.drops),
          capture.active ? 1 : 0,
          capture.recovered ? 1 : 0,
          now
        )
      }
      const existing = this.db.prepare('SELECT id FROM captures').all() as Array<{ id?: string }>
      const remove = this.db.prepare('DELETE FROM captures WHERE id = ?')
      for (const row of existing) {
        if (typeof row.id === 'string' && !seen.has(row.id)) remove.run(row.id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** The captures the daemon reported, newest first. */
  list(): NetworkLiveCapture[] {
    return (this.db.prepare('SELECT * FROM captures ORDER BY started_at DESC, id DESC').all() as unknown as Row[]).map(toCapture)
  }

  state(): NetworkLiveCaptureState {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END), 0) AS active, COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(packets), 0) AS packets, COALESCE(SUM(drops), 0) AS drops FROM captures')
      .get() as { active?: number; files?: number; bytes?: number; packets?: number; drops?: number } | undefined
    return {
      active: (row?.active ?? 0) > 0,
      files: row?.files ?? 0,
      bytes: row?.bytes ?? 0,
      packets: row?.packets ?? 0,
      drops: row?.drops ?? 0
    }
  }

  /**
   * Which finished captures to delete under the retention settings. The oldest
   * are chosen first; a capture still being written is never chosen, and the
   * bytes are recomputed as candidates leave. Returns the ids in removal order.
   */
  retention(maxBytes: number, maxAgeMs: number, now: number = this.now()): string[] {
    const rows = this.db
      .prepare('SELECT id, started_at, bytes FROM captures WHERE active = 0 ORDER BY started_at ASC, id ASC')
      .all() as unknown as Array<{ id: string; started_at: number; bytes: number }>
    let total = 0
    const all = this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM captures').get() as { total?: number } | undefined
    total = all?.total ?? 0
    const chosen: string[] = []
    for (const row of rows) {
      const tooOld = maxAgeMs > 0 && now - row.started_at > maxAgeMs
      if (tooOld || total > maxBytes) {
        chosen.push(row.id)
        total -= row.bytes
      }
    }
    return chosen
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM captures WHERE id = ?').run(id)
  }

  has(id: string): boolean {
    const row = this.db.prepare('SELECT 1 AS present FROM captures WHERE id = ?').get(id) as { present?: number } | undefined
    return (row?.present ?? 0) === 1
  }
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}(-[0-9]{3,6})?$/.test(id)
}

function toCapture(row: Row): NetworkLiveCapture {
  const path = String(row.path ?? '')
  return {
    id: row.id,
    name: basename(path) || row.id,
    startedAt: row.started_at,
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : row.ended_at,
    bytes: row.bytes,
    packets: row.packets,
    drops: row.drops,
    active: row.active === 1,
    recovered: row.recovered === 1
  }
}
