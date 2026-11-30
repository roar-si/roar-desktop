import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { NetworkBodyInfo, NetworkBodyRequest, NetworkBodyResult, NetworkFlowDetail, NetworkFlowPage, NetworkFlowQuery, NetworkFlowSummary, NetworkHeader, NetworkMessage, NetworkProcessInfo, NetworkRuleTrace, NetworkSendSecurity, NetworkServerInfo, NetworkSession, NetworkTlsInfo, NetworkProtocol, NetworkTransport, NetworkFlowSource, NetworkInspection, NetworkQuicInfo, NetworkDnsInfo, NetworkDatagramInfo } from '@shared/network'
import { NETWORK_PROTOCOLS } from '@shared/network'
import { privateDir } from '../agent/output'
import type { Logger } from '../logger'
import { newId } from '../store/atomic'
import { textOf, type CapturedBody } from './body'

/**
 * The history of captured exchanges. Flows are rows in SQLite; bodies are
 * separate files so a query for a list of flows never reads megabytes of
 * payloads, and the agent can ask for one byte range instead of a whole body.
 * History is bounded by flow count and total body bytes; the oldest flows are
 * removed first and their files deleted with them.
 *
 * The store keeps what travelled: URLs and headers are raw here. The service
 * masks credential-shaped values before anything is shown or returned to the
 * agent, and uses the raw request for replay.
 */

const SCHEMA_VERSION = '5'
const DEFAULT_BODY_CHUNK = 64_000
const MAX_BODY_CHUNK = 1_000_000
const MAX_MESSAGES = 5000
const PRUNE_BATCH = 200

export class FlowStoreError extends Error {}

/**
 * The history file is sound but was written by a build with a different
 * schema, so this one cannot read it. The file is kept aside and a new
 * history starts; losing the launch over derived data is never worth it.
 */
export class FlowStoreVersionError extends FlowStoreError {
  constructor(
    message: string,
    /** The schema version found in the file, as written. */
    readonly version: string
  ) {
    super(message)
  }
}

export interface FlowStoreOptions {
  dir: string
  log: Logger
  maxFlows: number
  maxTotalBytes: number
  keepSessions: number
}

export interface FlowStart {
  sessionId: string
  protocol: NetworkProtocol
  scheme: 'http' | 'https' | ''
  /** Defaults to tcp, the proxy's only transport. */
  transport?: NetworkTransport
  /** Defaults to proxy: a flow from a proxy listener, and every flow a pre-engine history recorded. */
  source?: NetworkFlowSource
  /** Defaults to decrypted. */
  inspection?: NetworkInspection
  /** The process, when it was known at the start. */
  process?: NetworkProcessInfo | null
  /** QUIC facts, for an HTTP/3 or QUIC flow. */
  quic?: NetworkQuicInfo | null
  /** DNS facts, for a DNS flow. */
  dns?: NetworkDnsInfo | null
  /** The live capture file that was recording when the flow started. */
  captureId?: string | null
  method: string
  /** The raw address; callers mask it before showing it. */
  url: string
  host: string
  port: number
  requestHeaders: NetworkHeader[]
  clientAddress: string
  clientPort: number
  serverAddress: string
  serverPort: number
  tabId?: string | null
  replayOf?: string | null
  startedAt?: number
}

export interface FlowFinish {
  status?: number
  statusText?: string
  requestHeaders?: NetworkHeader[]
  responseHeaders?: NetworkHeader[]
  requestBody?: CapturedBody | null
  responseBody?: CapturedBody | null
  tls?: NetworkTlsInfo | null
  messages?: NetworkMessage[]
  ruleTrace?: NetworkRuleTrace[]
  rules?: string[]
  error?: string | null
  endedAt?: number
  mocked?: boolean
  websocket?: boolean
  sse?: boolean
  rewritten?: boolean
  pausedAt?: 'request' | 'response' | null
  upstreamLocalPort?: number | null
  /** The address actually connected to, once the upstream socket exists. */
  server?: NetworkServerInfo | null
  process?: NetworkProcessInfo | null
  /** Where a sent exchange went and what it did with credentials. */
  security?: NetworkSendSecurity | null
  /** The protocol the exchange ended up speaking, when it changed. */
  protocol?: NetworkProtocol
  /** What Roar ended up able to see, when it changed. */
  inspection?: NetworkInspection
  /** Byte counts for a flow without captured bodies (a relay): what actually moved. */
  requestBytes?: number
  responseBytes?: number
  quic?: NetworkQuicInfo | null
  dns?: NetworkDnsInfo | null
  datagrams?: NetworkDatagramInfo | null
}

export interface FlowInsertResult {
  flow: NetworkFlowSummary
  removed: string[]
}

export interface FlowFinishResult {
  flow: NetworkFlowSummary | null
  removed: string[]
}

export interface FlowStats {
  flows: number
  bytes: number
  dropped: number
  sessionId: string | null
  sessionName: string | null
  startedAt: number | null
}

export interface RawFlowRequest {
  method: string
  url: string
  headers: NetworkHeader[]
  body: Buffer | null
  contentType: string | null
  /** Bytes of the body as it travelled. */
  bodySize: number
  /** Only part of the body was kept, so the stored bytes cannot stand in for the request. */
  bodyTruncated: boolean
  /** The stored bytes are decoded from `content-encoding`, so that header no longer describes them. */
  bodyDecoded: boolean
  /** The exchange has ended; until then its request body is not on disk yet. */
  finished: boolean
  /** A request body was recorded (possibly empty); false when the exchange ended before it was stored. */
  bodyRecorded: boolean
}

export interface HarRedaction {
  url(url: string): string
  headers(headers: NetworkHeader[]): NetworkHeader[]
  text(text: string): string
}

/** A body's stored metadata, including how to read its file. */
interface StoredBody extends NetworkBodyInfo {
  decoded: boolean
  charset: string | null
}

interface StoredBodies {
  request?: StoredBody
  response?: StoredBody
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS flows (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  protocol TEXT NOT NULL,
  scheme TEXT NOT NULL,
  method TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  status INTEGER,
  status_text TEXT,
  request_headers TEXT NOT NULL DEFAULT '[]',
  response_headers TEXT NOT NULL DEFAULT '[]',
  request_bytes INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  body_bytes INTEGER NOT NULL DEFAULT 0,
  mime_type TEXT,
  tab_id TEXT,
  pid INTEGER,
  process_name TEXT,
  rules TEXT NOT NULL DEFAULT '[]',
  rule_trace TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  mocked INTEGER NOT NULL DEFAULT 0,
  websocket INTEGER NOT NULL DEFAULT 0,
  sse INTEGER NOT NULL DEFAULT 0,
  replay_of TEXT,
  client_address TEXT NOT NULL,
  client_port INTEGER NOT NULL,
  server_address TEXT NOT NULL,
  server_port INTEGER NOT NULL,
  tls TEXT,
  bodies TEXT NOT NULL DEFAULT '{}',
  messages TEXT NOT NULL DEFAULT '[]',
  upstream_local_port INTEGER,
  paused_at TEXT,
  rewritten INTEGER NOT NULL DEFAULT 0,
  changed INTEGER NOT NULL DEFAULT 0,
  security TEXT,
  transport TEXT NOT NULL DEFAULT 'tcp',
  source TEXT NOT NULL DEFAULT 'proxy',
  inspection TEXT NOT NULL DEFAULT 'decrypted',
  process_path TEXT,
  process_user TEXT,
  process_source TEXT,
  process_status TEXT,
  quic TEXT,
  dns TEXT,
  datagrams TEXT,
  capture_id TEXT,
  process_signer TEXT
);
CREATE INDEX IF NOT EXISTS flows_seq ON flows(seq);
CREATE INDEX IF NOT EXISTS flows_session ON flows(session_id, seq);
CREATE INDEX IF NOT EXISTS flows_host ON flows(host);
CREATE INDEX IF NOT EXISTS flows_tab ON flows(tab_id);
CREATE INDEX IF NOT EXISTS flows_started ON flows(started_at);
CREATE INDEX IF NOT EXISTS flows_changed ON flows(changed);
CREATE INDEX IF NOT EXISTS flows_upstream ON flows(upstream_local_port, server_port);
`

/** Indexes over columns that an older history gains by migration, created after it. */
const MIGRATED_INDEXES = `
CREATE INDEX IF NOT EXISTS flows_pid ON flows(pid);
CREATE INDEX IF NOT EXISTS flows_protocol ON flows(protocol);
CREATE INDEX IF NOT EXISTS flows_capture ON flows(capture_id);
`

const SUMMARY_COLUMNS = `id, seq, session_id, started_at, ended_at, duration_ms, protocol, scheme, method, url, host, port,
  status, status_text, request_bytes, response_bytes, mime_type, tab_id, pid, process_name, rules, error,
  mocked, websocket, sse, replay_of, security, transport, source, inspection, process_path, process_user,
  process_source, process_status, quic, dns, datagrams, capture_id, process_signer`

const PROTOCOLS = new Set<string>(NETWORK_PROTOCOLS)
const TRANSPORTS = new Set<string>(['tcp', 'udp', 'quic', 'icmp'])
const SOURCES = new Set<string>(['proxy', 'transparent', 'device'])
const INSPECTIONS = new Set<string>(['decrypted', 'metadata-only', 'passthrough'])
const PROCESS_SOURCES = new Set<string>(['ip-helper', 'etw', 'libproc', 'procfs', 'lsof', 'ebpf', 'unresolved', 'proxy'])

/** A stored protocol, validated: a value this build does not know reads as HTTP/1.1, never as an unchecked cast. */
function protocolOf(value: unknown): NetworkProtocol {
  return typeof value === 'string' && PROTOCOLS.has(value) ? (value as NetworkProtocol) : 'http/1.1'
}

function oneOf<T extends string>(value: unknown, allowed: Set<string>, fallback: T): T {
  return typeof value === 'string' && allowed.has(value) ? (value as T) : fallback
}

const num = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** An unreadable history file is moved aside, never deleted: it may still hold evidence. */
function isCorrupt(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
  return message.includes('malformed') || message.includes('not a database') || message.includes('file is encrypted')
}

function bodyPath(dir: string, id: string, part: 'request' | 'response'): string {
  return join(dir, 'bodies', `${id}.${part}.bin`)
}

function parseCookies(headers: NetworkHeader[]): Array<{ name: string; value: string }> {
  const cookie = headers.find((header) => header.name.toLowerCase() === 'cookie')?.value
  if (!cookie) return []
  const result: Array<{ name: string; value: string }> = []
  for (const part of cookie.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    result.push({ name: part.slice(0, index).trim(), value: part.slice(index + 1).trim() })
  }
  return result
}

function parseSetCookies(headers: NetworkHeader[]): Array<{ name: string; value: string; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; expires?: string }> {
  const result: Array<{ name: string; value: string; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; expires?: string }> = []
  for (const header of headers) {
    if (header.name.toLowerCase() !== 'set-cookie') continue
    const [pair, ...attributes] = header.value.split(';')
    const index = pair?.indexOf('=') ?? -1
    if (!pair || index <= 0) continue
    const cookie: { name: string; value: string; path?: string; domain?: string; httpOnly?: boolean; secure?: boolean; expires?: string } = {
      name: pair.slice(0, index).trim(),
      value: pair.slice(index + 1).trim()
    }
    for (const attribute of attributes) {
      const [rawName, ...rawValue] = attribute.split('=')
      const name = rawName?.trim().toLowerCase() ?? ''
      const value = rawValue.join('=').trim()
      if (name === 'path' && value) cookie.path = value
      else if (name === 'domain' && value) cookie.domain = value
      else if (name === 'httponly') cookie.httpOnly = true
      else if (name === 'secure') cookie.secure = true
      else if (name === 'expires' && value) {
        const date = new Date(value)
        if (!Number.isNaN(date.getTime())) cookie.expires = date.toISOString()
      }
    }
    result.push(cookie)
  }
  return result
}

export class FlowStore {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private readonly bodiesDir: string
  private maxFlows: number
  private maxTotalBytes: number
  private keepSessions: number
  /**
   * The decoded (and, when asked, masked) text of the body most recently read,
   * so paging a large body does not decode and mask it again for every range.
   * One entry is enough for a detail view and keeps the memory bounded.
   */
  private display: { key: string; bytes: Buffer; total: number; redacted: boolean } | null = null

  private constructor(private readonly options: FlowStoreOptions) {
    this.maxFlows = options.maxFlows
    this.maxTotalBytes = options.maxTotalBytes
    this.keepSessions = options.keepSessions
    this.bodiesDir = join(options.dir, 'bodies')
    const path = join(options.dir, 'flows.db')
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 })
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;')
      this.backupBeforeMigration(path)
      this.db.exec(SCHEMA)
      this.migrate(path)
      this.setMeta('schema', SCHEMA_VERSION)
      if (this.meta('seq') === null) this.setMeta('seq', '0')
      if (this.meta('dropped') === null) this.setMeta('dropped', '0')
      // A previous run may have stopped between a request and its response.
      // The connections are gone; the history must not show them as still open.
      this.statement(
        `UPDATE flows SET ended_at = ?, duration_ms = ? - started_at,
          error = COALESCE(error, 'Roar stopped before this exchange completed')
         WHERE ended_at IS NULL`
      ).run(Date.now(), Date.now())
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  static async open(options: FlowStoreOptions): Promise<FlowStore> {
    await privateDir(options.dir)
    await privateDir(join(options.dir, 'bodies'))
    const path = join(options.dir, 'flows.db')
    try {
      const store = new FlowStore(options)
      await store.cleanup()
      return store
    } catch (error) {
      // A history this build cannot read — damaged, or written for another
      // schema — must never stop the app from starting. It is moved aside with
      // its WAL files, never deleted, and a new history begins.
      const mismatch = error instanceof FlowStoreVersionError ? error : null
      if (!isCorrupt(error) && !mismatch) throw error
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const label = mismatch
        ? `schema-${mismatch.version.replace(/[^A-Za-z0-9.-]/g, '').slice(0, 24) || 'unknown'}`
        : 'corrupt'
      for (const suffix of ['', '-wal', '-shm']) {
        await rename(`${path}${suffix}`, `${path}.${label}-${stamp}${suffix}`).catch(() => undefined)
      }
      const reason = mismatch
        ? `was written for schema ${mismatch.version}, and this version of Roar reads schema ${SCHEMA_VERSION}`
        : 'was unreadable'
      options.log.error(`The network history ${reason}; it was moved aside and a new one was started`, error)
      const store = new FlowStore(options)
      await store.cleanup()
      return store
    }
  }

  /**
   * Brings an older history forward instead of refusing it. Version 2 adds the
   * security record for a sent exchange; every existing row reads as a capture
   * that was not sent by the agent, which is what it was. A version from the
   * future is still refused: this build cannot know what its columns mean.
   */
  /**
   * Copies a history written by an older schema aside, whole and consistent,
   * before anything adds to it: `flows.db.schema-<n>-backup-<time>`. A
   * migration only adds columns, but a copy taken first means no upgrade can
   * cost a captured exchange whatever goes wrong. A fresh file, a current one,
   * or one from a newer build (which is kept aside, not migrated) is not
   * copied.
   */
  private backupBeforeMigration(path: string): void {
    const hasMeta = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
    if (!hasMeta) return
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value?: unknown } | undefined
    const version = typeof row?.value === 'string' ? row.value : null
    if (version === null || version === SCHEMA_VERSION) return
    const numeric = Number.parseInt(version, 10)
    if (!Number.isInteger(numeric) || numeric < 1 || numeric >= Number.parseInt(SCHEMA_VERSION, 10)) return
    const backup = `${path}.schema-${numeric}-backup-${Date.now()}`
    this.db.prepare('VACUUM INTO ?').run(backup)
    this.options.log.info(`The network history was copied to ${backup} before its schema ${numeric} was migrated.`)
  }

  private migrate(path: string): void {
    const version = this.meta('schema')
    if (version === null || version === SCHEMA_VERSION) {
      this.ensureColumns()
      return
    }
    const numeric = Number.parseInt(version, 10)
    if (!Number.isInteger(numeric) || numeric < 1 || numeric > Number.parseInt(SCHEMA_VERSION, 10)) {
      throw new FlowStoreVersionError(
        `The network history uses schema ${version}, and this version of Roar reads schema ${SCHEMA_VERSION}. The file was kept at ${path}.`,
        version
      )
    }
    // Each step adds columns only; no captured exchange is rewritten.
    this.ensureColumns()
  }

  /** Adds a column the current schema expects when an older table lacks it. */
  private ensureColumns(): void {
    const existing = new Set(
      (this.db.prepare('PRAGMA table_info(flows)').all() as Array<Record<string, unknown>>).map((column) => String(column['name'] ?? '')).filter(Boolean)
    )
    const expected: Array<[string, string]> = [
      ['pid', 'INTEGER'],
      ['process_name', 'TEXT'],
      ['rule_trace', "TEXT NOT NULL DEFAULT '[]'"],
      ['rewritten', 'INTEGER NOT NULL DEFAULT 0'],
      ['changed', 'INTEGER NOT NULL DEFAULT 0'],
      ['security', 'TEXT'],
      ['transport', "TEXT NOT NULL DEFAULT 'tcp'"],
      ['source', "TEXT NOT NULL DEFAULT 'proxy'"],
      ['inspection', "TEXT NOT NULL DEFAULT 'decrypted'"],
      ['process_path', 'TEXT'],
      ['process_user', 'TEXT'],
      ['process_source', 'TEXT'],
      ['process_status', 'TEXT'],
      ['quic', 'TEXT'],
      ['dns', 'TEXT'],
      ['datagrams', 'TEXT'],
      ['capture_id', 'TEXT'],
      ['process_signer', 'TEXT']
    ]
    for (const [name, type] of expected) {
      if (existing.has(name)) continue
      this.db.exec(`ALTER TABLE flows ADD COLUMN ${name} ${type}`)
    }
    this.db.exec(MIGRATED_INDEXES)
  }

  private statement(sql: string): StatementSync {
    let prepared = this.statements.get(sql)
    if (!prepared) {
      prepared = this.db.prepare(sql)
      this.statements.set(sql, prepared)
    }
    return prepared
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private parse<T>(value: unknown, fallback: T, what: string): T {
    if (typeof value !== 'string' || value.length === 0) return fallback
    try {
      return JSON.parse(value) as T
    } catch (error) {
      this.options.log.warn(`A stored ${what} could not be read`, error)
      return fallback
    }
  }

  private meta(key: string): string | null {
    return text(this.statement('SELECT value FROM meta WHERE key = ?').get(key)?.['value'])
  }

  private setMeta(key: string, value: string): void {
    this.statement('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  private incrementDropped(count: number): void {
    if (count <= 0) return
    const current = Number(this.meta('dropped') ?? '0')
    this.setMeta('dropped', String(current + count))
  }

  /* ───────────── Sessions ───────────── */

  /** Ends any open session and starts a new one, keeping only the newest `keepSessions` sessions. */
  startSession(name?: string): NetworkSession {
    const now = Date.now()
    const id = newId()
    this.transaction(() => {
      this.statement('UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL').run(now)
      this.statement('INSERT INTO sessions (id, name, started_at) VALUES (?, ?, ?)').run(id, name?.trim() || `Session ${new Date(now).toLocaleString()}`, now)
    })
    const removed = this.pruneSessions()
    this.removeBodyFiles(removed)
    return this.sessionById(id)!
  }

  private pruneSessions(): string[] {
    const extra = [...this.statement('SELECT id FROM sessions ORDER BY started_at DESC LIMIT -1 OFFSET ?').iterate(this.keepSessions)]
    if (extra.length === 0) return []
    const ids = extra.map((row) => text(row['id'])).filter((id): id is string => id !== null)
    const flows = ids.length
      ? [...this.statement(`SELECT id FROM flows WHERE session_id IN (${ids.map(() => '?').join(',')})`).iterate(...ids)].map((row) => text(row['id'])).filter((id): id is string => id !== null)
      : []
    this.transaction(() => {
      for (const id of ids) this.statement('DELETE FROM sessions WHERE id = ?').run(id)
    })
    return flows
  }

  private sessionById(id: string): NetworkSession | null {
    const row = this.statement(
      `SELECT s.id, s.name, s.started_at, s.ended_at,
        (SELECT COUNT(*) FROM flows f WHERE f.session_id = s.id) AS flows,
        (SELECT COALESCE(SUM(f.body_bytes), 0) FROM flows f WHERE f.session_id = s.id) AS bytes
       FROM sessions s WHERE s.id = ?`
    ).get(id)
    if (!row) return null
    return {
      id: text(row['id']) ?? id,
      name: text(row['name']) ?? '',
      startedAt: num(row['started_at']),
      endedAt: row['ended_at'] === null ? null : num(row['ended_at']),
      flows: num(row['flows']),
      bytes: num(row['bytes'])
    }
  }

  /** The open session, or the newest session when the last one was closed on quit. */
  currentSession(): NetworkSession | null {
    const row = this.statement('SELECT id FROM sessions ORDER BY ended_at IS NULL DESC, started_at DESC LIMIT 1').get()
    const id = text(row?.['id'])
    return id ? this.sessionById(id) : null
  }

  sessions(): NetworkSession[] {
    return [...this.statement('SELECT id FROM sessions ORDER BY started_at DESC').iterate()]
      .map((row) => this.sessionById(text(row['id']) ?? ''))
      .filter((session): session is NetworkSession => session !== null)
  }

  /** Ends the open session, for a clean quit. */
  endSession(): void {
    this.statement('UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL').run(Date.now())
  }

  /** Removes a finished session and every flow it holds. */
  deleteSession(id: string): string[] {
    const session = this.sessionById(id)
    if (!session) throw new FlowStoreError('That session no longer exists.')
    if (session.endedAt === null) throw new FlowStoreError('The current session cannot be deleted while capture is running. Clear its flows instead.')
    const flows = [...this.statement('SELECT id FROM flows WHERE session_id = ?').iterate(id)]
      .map((row) => text(row['id']))
      .filter((flowId): flowId is string => flowId !== null)
    this.statement('DELETE FROM sessions WHERE id = ?').run(id)
    void this.removeBodyFiles(flows)
    return flows
  }

  /* ───────────── Flows ───────────── */

  insert(start: FlowStart): FlowInsertResult {
    const removed = this.pruneFlows(1)
    // The oldest flow's metadata is gone; its bodies must not outlive it. The
    // deletion runs in the background because insert is called on the request
    // path, and a crash before it finishes is covered by cleanup() on the next open.
    void this.removeBodyFiles(removed)
    const id = newId()
    const startedAt = start.startedAt ?? Date.now()
    const seq = Number(this.meta('seq') ?? '0') + 1
    this.transaction(() => {
      this.setMeta('seq', String(seq))
      this.statement(
        `INSERT INTO flows (id, seq, session_id, started_at, protocol, scheme, method, url, host, port,
          request_headers, client_address, client_port, server_address, server_port, tab_id, replay_of,
          transport, source, inspection, pid, process_name, process_path, process_user, process_source, process_status, quic, dns,
          capture_id, process_signer)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        seq,
        start.sessionId,
        startedAt,
        start.protocol,
        start.scheme,
        start.method,
        start.url,
        start.host,
        start.port,
        JSON.stringify(start.requestHeaders),
        start.clientAddress,
        start.clientPort,
        start.serverAddress,
        start.serverPort,
        start.tabId ?? null,
        start.replayOf ?? null,
        start.transport ?? 'tcp',
        start.source ?? 'proxy',
        start.inspection ?? 'decrypted',
        start.process?.pid ?? null,
        start.process?.name ?? null,
        start.process?.path ?? null,
        start.process?.user ?? null,
        start.process?.source ?? null,
        start.process?.status ?? null,
        start.quic ? JSON.stringify(start.quic) : null,
        start.dns ? JSON.stringify(start.dns) : null,
        start.captureId ?? null,
        start.process?.signer ?? null
      )
    })
    return { flow: this.summary(id)!, removed }
  }

  async finish(id: string, finish: FlowFinish): Promise<FlowFinishResult> {
    const row = this.statement('SELECT started_at, bodies FROM flows WHERE id = ?').get(id)
    if (!row) return { flow: null, removed: [] }
    const previous = this.parse<StoredBodies>(row['bodies'], {}, 'body index')
    const bodies: StoredBodies = { ...previous }
    if (finish.requestBody) bodies.request = await this.writeBody(id, 'request', finish.requestBody)
    if (finish.responseBody) bodies.response = await this.writeBody(id, 'response', finish.responseBody)
    const bodyBytes = (bodies.request?.stored ?? 0) + (bodies.response?.stored ?? 0)
    const endedAt = finish.endedAt ?? Date.now()
    const startedAt = num(row['started_at'])
    const responseHeaders = finish.responseHeaders ?? []
    const contentType = finish.responseBody?.contentType ?? responseHeaders.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? null
    const rules = finish.rules ?? []
    const messages = (finish.messages ?? []).slice(-MAX_MESSAGES)
    this.statement(
      `UPDATE flows SET ended_at = ?, duration_ms = ?, status = ?, status_text = ?, response_headers = ?,
        request_headers = COALESCE(?, request_headers),
        request_bytes = ?, response_bytes = ?, body_bytes = ?, mime_type = ?, rules = ?, rule_trace = ?,
        error = ?, mocked = ?, websocket = ?, sse = ?, rewritten = ?, paused_at = ?, upstream_local_port = ?,
        server_address = COALESCE(?, server_address), server_port = COALESCE(?, server_port),
        tls = ?, bodies = ?, messages = ?, pid = COALESCE(?, pid), process_name = COALESCE(?, process_name),
        security = COALESCE(?, security), changed = ?, protocol = COALESCE(?, protocol), inspection = COALESCE(?, inspection),
        quic = COALESCE(?, quic), dns = COALESCE(?, dns), datagrams = COALESCE(?, datagrams)
       WHERE id = ?`
    ).run(
      endedAt,
      Math.max(0, endedAt - startedAt),
      finish.status ?? null,
      finish.statusText ?? null,
      JSON.stringify(responseHeaders),
      finish.requestHeaders ? JSON.stringify(finish.requestHeaders) : null,
      finish.requestBody?.size ?? finish.requestBytes ?? 0,
      finish.responseBody?.size ?? finish.responseBytes ?? 0,
      bodyBytes,
      contentType,
      JSON.stringify(rules),
      JSON.stringify(finish.ruleTrace ?? []),
      finish.error ?? null,
      finish.mocked ? 1 : 0,
      finish.websocket ? 1 : 0,
      finish.sse ? 1 : 0,
      finish.rewritten ? 1 : 0,
      finish.pausedAt ?? null,
      finish.upstreamLocalPort ?? null,
      finish.server?.address ?? null,
      finish.server?.port ?? null,
      finish.tls ? JSON.stringify(finish.tls) : null,
      JSON.stringify(bodies),
      JSON.stringify(messages),
      finish.process?.pid ?? null,
      finish.process?.name ?? null,
      finish.security ? JSON.stringify(finish.security) : null,
      rules.length > 0 || finish.mocked || finish.rewritten ? 1 : 0,
      finish.protocol ?? null,
      finish.inspection ?? null,
      finish.quic ? JSON.stringify(finish.quic) : null,
      finish.dns ? JSON.stringify(finish.dns) : null,
      finish.datagrams ? JSON.stringify(finish.datagrams) : null,
      id
    )
    const removed = this.pruneBytes()
    // finish is already off the response path; wait for the files so a body
    // dropped for the byte budget is gone before the removal is announced.
    await this.removeBodyFiles(removed)
    return { flow: this.summary(id), removed }
  }

  private async writeBody(id: string, part: 'request' | 'response', body: CapturedBody): Promise<StoredBody> {
    // A body can be written once when an exchange ends; a view loaded before
    // that must not keep serving the earlier bytes.
    this.invalidateDisplay(id)
    const stored: StoredBody = {
      size: body.size,
      stored: body.data.length,
      truncated: body.truncated,
      encoding: body.encoding,
      contentType: body.contentType,
      binary: body.binary,
      decoded: body.decoded,
      charset: body.charset
    }
    if (body.data.length === 0) {
      await rm(bodyPath(this.options.dir, id, part), { force: true })
      return stored
    }
    const target = bodyPath(this.options.dir, id, part)
    const temp = `${target}.${newId()}.tmp`
    await writeFile(temp, body.data, { mode: 0o600 })
    try {
      await rename(temp, target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error
      // Windows will not rename over an existing file; replace it explicitly.
      await rm(target, { force: true })
      await rename(temp, target)
    }
    return stored
  }

  summary(id: string): NetworkFlowSummary | null {
    const row = this.statement(`SELECT ${SUMMARY_COLUMNS} FROM flows WHERE id = ?`).get(id)
    return row ? this.toSummary(row) : null
  }

  private toSummary(row: Record<string, unknown>): NetworkFlowSummary {
    const status = row['status'] === null ? undefined : num(row['status'])
    const duration = row['duration_ms'] === null ? undefined : num(row['duration_ms'])
    const process: NetworkProcessInfo | undefined =
      row['pid'] === null
        ? undefined
        : {
            pid: num(row['pid']),
            name: text(row['process_name']) ?? '',
            ...(text(row['process_path']) ? { path: text(row['process_path'])! } : {}),
            ...(text(row['process_user']) ? { user: text(row['process_user'])! } : {}),
            ...(text(row['process_signer']) ? { signer: text(row['process_signer'])! } : {}),
            ...(text(row['process_source']) && PROCESS_SOURCES.has(text(row['process_source'])!) ? { source: text(row['process_source']) as NonNullable<NetworkProcessInfo['source']> } : {}),
            ...(text(row['process_status']) === 'resolved' || text(row['process_status']) === 'unresolved' ? { status: text(row['process_status']) as 'resolved' | 'unresolved' } : {})
          }
    const security = this.parse<NetworkSendSecurity | null>(row['security'], null, 'send security')
    const quic = this.parse<NetworkQuicInfo | null>(row['quic'], null, 'QUIC facts')
    const dns = this.parse<NetworkDnsInfo | null>(row['dns'], null, 'DNS facts')
    const datagrams = this.parse<NetworkDatagramInfo | null>(row['datagrams'], null, 'datagram records')
    return {
      id: text(row['id']) ?? '',
      seq: num(row['seq']),
      sessionId: text(row['session_id']) ?? '',
      startedAt: num(row['started_at']),
      ...(duration === undefined ? {} : { durationMs: duration }),
      protocol: protocolOf(row['protocol']),
      scheme: oneOf<'http' | 'https' | ''>(row['scheme'] ?? 'https', new Set(['http', 'https', '']), 'https'),
      transport: oneOf<NetworkTransport>(row['transport'], TRANSPORTS, 'tcp'),
      source: oneOf<NetworkFlowSource>(row['source'], SOURCES, 'proxy'),
      inspection: oneOf<NetworkInspection>(row['inspection'], INSPECTIONS, 'decrypted'),
      method: text(row['method']) ?? '',
      url: text(row['url']) ?? '',
      host: text(row['host']) ?? '',
      port: num(row['port']),
      ...(status === undefined ? {} : { status }),
      ...(text(row['status_text']) ? { statusText: text(row['status_text'])! } : {}),
      requestBytes: num(row['request_bytes']),
      responseBytes: num(row['response_bytes']),
      ...(text(row['mime_type']) ? { mimeType: text(row['mime_type'])! } : {}),
      ...(text(row['tab_id']) ? { tabId: text(row['tab_id'])! } : {}),
      ...(process ? { process } : {}),
      rules: this.parse<string[]>(row['rules'], [], 'rule list'),
      ...(text(row['error']) ? { error: text(row['error'])! } : {}),
      ...(num(row['mocked']) ? { mocked: true } : {}),
      ...(num(row['websocket']) ? { websocket: true } : {}),
      ...(num(row['sse']) ? { sse: true } : {}),
      ...(text(row['replay_of']) ? { replayOf: text(row['replay_of'])! } : {}),
      ...(security ? { security } : {}),
      ...(quic ? { quic } : {}),
      ...(dns ? { dns } : {}),
      ...(datagrams ? { datagrams } : {}),
      ...(text(row['capture_id']) ? { captureId: text(row['capture_id'])! } : {})
    }
  }

  detail(id: string): NetworkFlowDetail | null {
    const row = this.statement(`SELECT ${SUMMARY_COLUMNS}, request_headers, response_headers, client_address, client_port,
      server_address, server_port, tls, rule_trace, bodies, messages, upstream_local_port, paused_at, rewritten
      FROM flows WHERE id = ?`).get(id)
    if (!row) return null
    const summary = this.toSummary(row)
    const bodies = this.parse<StoredBodies>(row['bodies'], {}, 'body index')
    return {
      ...summary,
      requestHeaders: this.parse<NetworkHeader[]>(row['request_headers'], [], 'request headers'),
      responseHeaders: this.parse<NetworkHeader[]>(row['response_headers'], [], 'response headers'),
      client: {
        address: text(row['client_address']) ?? '',
        port: num(row['client_port']),
        ...(summary.tabId ? { tabId: summary.tabId } : {}),
        ...(summary.process ? { process: summary.process } : {})
      },
      server: { address: text(row['server_address']) ?? '', port: num(row['server_port']) },
      tls: this.parse<NetworkTlsInfo | null>(row['tls'], null, 'TLS description'),
      ruleTrace: this.parse<NetworkRuleTrace[]>(row['rule_trace'], [], 'rule trace'),
      bodies: { request: bodies.request ? publicBody(bodies.request) : null, response: bodies.response ? publicBody(bodies.response) : null },
      messages: this.parse<NetworkMessage[]>(row['messages'], [], 'messages'),
      upstreamLocalPort: row['upstream_local_port'] === null ? null : num(row['upstream_local_port']),
      pausedAt: (text(row['paused_at']) as 'request' | 'response' | null) ?? null,
      rewritten: num(row['rewritten']) === 1
    }
  }

  /** The raw request, for replay. It is never returned to the agent or the UI. */
  async rawRequest(id: string): Promise<RawFlowRequest | null> {
    const row = this.statement('SELECT method, url, request_headers, bodies, ended_at FROM flows WHERE id = ?').get(id)
    if (!row) return null
    const bodies = this.parse<StoredBodies>(row['bodies'], {}, 'body index')
    const headers = this.parse<NetworkHeader[]>(row['request_headers'], [], 'request headers')
    let body: Buffer | null = null
    if (bodies.request && bodies.request.stored > 0) {
      try {
        body = await readFile(bodyPath(this.options.dir, id, 'request'))
      } catch (error) {
        this.options.log.warn(`The stored request body for flow ${id} could not be read`, error)
      }
    }
    return {
      method: text(row['method']) ?? 'GET',
      url: text(row['url']) ?? '',
      headers,
      body,
      contentType: bodies.request?.contentType ?? headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? null,
      bodySize: bodies.request?.size ?? 0,
      bodyTruncated: bodies.request?.truncated ?? false,
      bodyDecoded: bodies.request?.decoded ?? false,
      finished: row['ended_at'] !== null && row['ended_at'] !== undefined,
      bodyRecorded: bodies.request !== undefined
    }
  }

  async body(request: NetworkBodyRequest, redactText?: (text: string) => string): Promise<NetworkBodyResult> {
    const row = this.statement('SELECT bodies FROM flows WHERE id = ?').get(request.flowId)
    if (!row) throw new FlowStoreError(`Flow ${request.flowId} was not found. It may have been removed by the history limit.`)
    const bodies = this.parse<StoredBodies>(row['bodies'], {}, 'body index')
    const meta = bodies[request.part]
    if (!meta) throw new FlowStoreError(`Flow ${request.flowId} has no ${request.part} body.`)
    const requestedOffset = Math.max(0, Math.floor(request.offset ?? 0))
    const requestedLength = Math.max(0, Math.min(Math.floor(request.length ?? DEFAULT_BODY_CHUNK), MAX_BODY_CHUNK))
    const binary = meta.binary || !meta.decoded
    if (binary) {
      const offset = Math.min(requestedOffset, meta.stored)
      let data: Buffer = Buffer.alloc(0)
      if (meta.stored > 0 && requestedLength > 0 && offset < meta.stored) {
        const whole = await this.readBodyFile(request.flowId, request.part)
        data = whole.subarray(offset, Math.min(offset + requestedLength, meta.stored, whole.length))
      }
      return {
        flowId: request.flowId,
        part: request.part,
        offset,
        length: data.length,
        total: meta.stored,
        text: null,
        base64: data.toString('base64'),
        truncated: meta.truncated || offset + data.length < meta.stored,
        binary: true,
        redacted: false,
        contentType: meta.contentType,
        encoding: meta.encoding
      }
    }

    // Text is decoded and masked as one string: a credential-shaped value that
    // crosses a range boundary is still one value, and a multi-byte character
    // is never split between two ranges.
    const key = this.displayKey(request.flowId, request.part, redactText !== undefined)
    let display = this.display?.key === key ? this.display : null
    if (!display) {
      const whole = meta.stored > 0 ? await this.readBodyFile(request.flowId, request.part) : Buffer.alloc(0)
      const text = textOf(whole.subarray(0, meta.stored), meta.charset)
      const masked = redactText ? redactText(text) : text
      const bytes = Buffer.from(masked, 'utf8')
      display = { key, bytes, total: bytes.length, redacted: masked !== text }
      this.display = display
    }
    const bytes = display.bytes
    const total = display.total
    let offset = Math.min(requestedOffset, total)
    // Land on the first character boundary at or after the requested offset.
    while (offset < total && (bytes[offset]! & 0xc0) === 0x80) offset += 1
    let end = Math.min(offset + requestedLength, total)
    // Do not end inside a character. If the requested range is shorter than the
    // character it starts in, return that whole character so reading progresses.
    while (end > offset && end < total && (bytes[end]! & 0xc0) === 0x80) end -= 1
    if (end === offset && offset < total && requestedLength > 0) {
      end = offset + 1
      while (end < total && (bytes[end]! & 0xc0) === 0x80) end += 1
    }
    const data = bytes.subarray(offset, end)
    return {
      flowId: request.flowId,
      part: request.part,
      offset,
      length: data.length,
      total,
      text: data.toString('utf8'),
      base64: null,
      truncated: meta.truncated || end < total,
      binary: false,
      redacted: display.redacted,
      contentType: meta.contentType,
      encoding: meta.encoding
    }
  }

  private async readBodyFile(id: string, part: 'request' | 'response'): Promise<Buffer> {
    try {
      return await readFile(bodyPath(this.options.dir, id, part))
    } catch (error) {
      throw new FlowStoreError(`The ${part} body for flow ${id} is missing from disk: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private displayKey(id: string, part: 'request' | 'response', redacted: boolean): string {
    return `${id}\u0000${part}\u0000${redacted ? 'redacted' : 'raw'}`
  }

  private invalidateDisplay(id: string): void {
    if (this.display?.key.startsWith(`${id}\u0000`)) this.display = null
  }

  /** The whole stored body, for comparison and export. */
  async bodyData(id: string, part: 'request' | 'response'): Promise<{ data: Buffer; meta: StoredBody } | null> {
    const row = this.statement('SELECT bodies FROM flows WHERE id = ?').get(id)
    if (!row) return null
    const meta = this.parse<StoredBodies>(row['bodies'], {}, 'body index')[part]
    if (!meta) return null
    if (meta.stored === 0) return { data: Buffer.alloc(0), meta }
    return { data: await this.readBodyFile(id, part), meta }
  }

  /** Updates live fields of a flow without ending it, such as a resolved process or a breakpoint hold. */
  updateLive(
    id: string,
    patch: {
      process?: NetworkProcessInfo | null
      pausedAt?: 'request' | 'response' | null
      messages?: NetworkMessage[]
      /** A QUIC flow's facts after its client migrated, with the new client endpoint. */
      quic?: NetworkQuicInfo
      client?: { address: string; port: number }
    }
  ): NetworkFlowSummary | null {
    if (patch.quic !== undefined) {
      this.statement('UPDATE flows SET quic = ? WHERE id = ?').run(JSON.stringify(patch.quic), id)
    }
    if (patch.client !== undefined) {
      this.statement('UPDATE flows SET client_address = ?, client_port = ? WHERE id = ?').run(patch.client.address, patch.client.port, id)
    }
    if (patch.process !== undefined) {
      this.statement(
        'UPDATE flows SET pid = ?, process_name = ?, process_path = ?, process_user = ?, process_signer = ?, process_source = ?, process_status = ? WHERE id = ?'
      ).run(
        patch.process?.pid ?? null,
        patch.process?.name ?? null,
        patch.process?.path ?? null,
        patch.process?.user ?? null,
        patch.process?.signer ?? null,
        patch.process?.source ?? null,
        patch.process?.status ?? null,
        id
      )
    }
    if (patch.pausedAt !== undefined) {
      this.statement('UPDATE flows SET paused_at = ? WHERE id = ?').run(patch.pausedAt, id)
    }
    if (patch.messages !== undefined) {
      this.statement('UPDATE flows SET messages = ? WHERE id = ?').run(JSON.stringify(patch.messages.slice(-MAX_MESSAGES)), id)
    }
    return this.summary(id)
  }

  /**
   * Flows whose client and server ports match a captured packet's 5-tuple.
   * Addresses and time are checked by the caller, because a capture can be
   * oriented either way and a port is not unique on its own.
   */
  flowsForPacket(
    clientPort: number,
    serverPort: number
  ): Array<{ id: string; startedAt: number; endedAt: number | null; clientAddress: string; serverAddress: string }> {
    if (!Number.isInteger(clientPort) || clientPort <= 0 || !Number.isInteger(serverPort) || serverPort <= 0) return []
    return this.statement('SELECT id, started_at, ended_at, client_address, server_address FROM flows WHERE client_port = ? AND server_port = ?')
      .all(clientPort, serverPort)
      .map((row) => ({
        id: text(row['id']) ?? '',
        startedAt: num(row['started_at']),
        endedAt: row['ended_at'] === null ? null : num(row['ended_at']),
        clientAddress: text(row['client_address']) ?? '',
        serverAddress: text(row['server_address']) ?? ''
      }))
      .filter((flow) => flow.id.length > 0)
  }

  /**
   * The flows that may have travelled over one captured TCP connection: the
   * same upstream local port and server port. A kept-alive connection can carry
   * several flows, and a port can be reused later, so callers also compare the
   * flow's start and end with the connection's time range.
   */
  flowsForUpstream(upstreamLocalPort: number, serverPort: number): Array<{ id: string; startedAt: number; endedAt: number | null; serverAddress: string }> {
    if (!Number.isInteger(upstreamLocalPort) || upstreamLocalPort <= 0) return []
    return this.statement('SELECT id, started_at, ended_at, server_address FROM flows WHERE upstream_local_port = ? AND server_port = ?')
      .all(upstreamLocalPort, serverPort)
      .map((row) => ({
        id: text(row['id']) ?? '',
        startedAt: num(row['started_at']),
        endedAt: row['ended_at'] === null ? null : num(row['ended_at']),
        serverAddress: text(row['server_address']) ?? ''
      }))
      .filter((flow) => flow.id.length > 0)
  }

  list(query: NetworkFlowQuery): NetworkFlowPage {
    const where: string[] = []
    const params: Array<string | number> = []
    if (query.sessionId) {
      where.push('session_id = ?')
      params.push(query.sessionId)
    }
    if (query.since !== undefined) {
      where.push('seq > ?')
      params.push(Math.max(0, Math.floor(query.since)))
    }
    if (query.host) {
      where.push('lower(host) = lower(?)')
      params.push(query.host)
    }
    if (query.methods?.length) {
      where.push(`upper(method) IN (${query.methods.map(() => '?').join(',')})`)
      params.push(...query.methods.map((method) => method.toUpperCase()))
    }
    if (query.tabId) {
      where.push('tab_id = ?')
      params.push(query.tabId)
    }
    if (query.changed) where.push('changed = 1')
    if (query.protocol) {
      where.push('protocol = ?')
      params.push(query.protocol)
    }
    if (query.transport) {
      where.push('transport = ?')
      params.push(query.transport)
    }
    if (query.source) {
      where.push('source = ?')
      params.push(query.source)
    }
    if (query.captureId) {
      where.push('capture_id = ?')
      params.push(query.captureId)
    }
    if (query.pid !== undefined) {
      if (!Number.isInteger(query.pid) || query.pid < 0) {
        return { flows: [], latest: Number(this.meta('seq') ?? '0'), total: 0 }
      }
      where.push('pid = ?')
      params.push(query.pid)
    }
    const status = query.status ?? 'all'
    if (status === 'success') where.push('status BETWEEN 200 AND 299')
    else if (status === 'redirect') where.push('status BETWEEN 300 AND 399')
    else if (status === 'client-error') where.push('status BETWEEN 400 AND 499')
    else if (status === 'server-error') where.push('status BETWEEN 500 AND 599')
    else if (status === 'failed') where.push('status IS NULL AND error IS NOT NULL AND ended_at IS NOT NULL')
    else if (status === 'pending') where.push('ended_at IS NULL')
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const matcher = compileSearch(query.search)
    const ids: string[] = []
    for (const row of this.statement(`SELECT id, url FROM flows ${clause} ORDER BY seq DESC`).iterate(...params)) {
      const url = text(row['url']) ?? ''
      if (matcher(url)) ids.push(text(row['id']) ?? '')
    }
    const limit = Math.min(Math.max(Math.floor(query.limit ?? 100), 1), 1000)
    const page = ids.slice(0, limit)
    return {
      flows: this.summaries(page),
      latest: Number(this.meta('seq') ?? '0'),
      total: ids.length
    }
  }

  private summaries(ids: string[]): NetworkFlowSummary[] {
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(',')
    return [...this.statement(`SELECT ${SUMMARY_COLUMNS} FROM flows WHERE id IN (${placeholders}) ORDER BY seq ASC`).iterate(...ids)].map((row) => this.toSummary(row))
  }

  /* ───────────── Bounds and cleanup ───────────── */

  configure(limits: { maxFlows: number; maxTotalBytes: number; keepSessions: number }): string[] {
    this.maxFlows = limits.maxFlows
    this.maxTotalBytes = limits.maxTotalBytes
    this.keepSessions = limits.keepSessions
    const removed = [...this.pruneFlows(), ...this.pruneSessions(), ...this.pruneBytes()]
    void this.removeBodyFiles(removed)
    return removed
  }

  private pruneFlows(reserve = 0): string[] {
    const count = num(this.statement('SELECT COUNT(*) AS n FROM flows').get()?.['n'])
    if (count + reserve <= this.maxFlows) return []
    const excess = count + reserve - this.maxFlows
    const ids = [...this.statement('SELECT id FROM flows ORDER BY seq ASC LIMIT ?').iterate(excess)]
      .map((row) => text(row['id']))
      .filter((id): id is string => id !== null)
    this.transaction(() => {
      for (const id of ids) this.statement('DELETE FROM flows WHERE id = ?').run(id)
    })
    this.incrementDropped(ids.length)
    return ids
  }

  private pruneBytes(): string[] {
    let total = num(this.statement('SELECT COALESCE(SUM(body_bytes), 0) AS n FROM flows').get()?.['n'])
    if (total <= this.maxTotalBytes) return []
    const removed: string[] = []
    while (total > this.maxTotalBytes) {
      const rows = [...this.statement('SELECT id, body_bytes FROM flows WHERE body_bytes > 0 ORDER BY seq ASC LIMIT ?').iterate(PRUNE_BATCH)]
      if (rows.length === 0) break
      const ids = rows.map((row) => text(row['id'])).filter((id): id is string => id !== null)
      this.transaction(() => {
        for (const id of ids) this.statement('DELETE FROM flows WHERE id = ?').run(id)
      })
      for (const row of rows) total -= num(row['body_bytes'])
      removed.push(...ids)
    }
    this.incrementDropped(removed.length)
    return removed
  }

  stats(): FlowStats {
    const row = this.statement('SELECT COUNT(*) AS flows, COALESCE(SUM(body_bytes), 0) AS bytes FROM flows').get()
    const session = this.currentSession()
    return {
      flows: num(row?.['flows']),
      bytes: num(row?.['bytes']),
      dropped: Number(this.meta('dropped') ?? '0'),
      sessionId: session?.id ?? null,
      sessionName: session?.name ?? null,
      startedAt: session?.startedAt ?? null
    }
  }

  /** Removes every flow in a session, keeping the session itself. */
  clear(sessionId?: string): string[] {
    const ids = [...(sessionId ? this.statement('SELECT id FROM flows WHERE session_id = ?').iterate(sessionId) : this.statement('SELECT id FROM flows').iterate())]
      .map((row) => text(row['id']))
      .filter((id): id is string => id !== null)
    if (ids.length === 0) return []
    this.transaction(() => {
      if (sessionId) this.statement('DELETE FROM flows WHERE session_id = ?').run(sessionId)
      else this.statement('DELETE FROM flows').run()
    })
    void this.removeBodyFiles(ids)
    return ids
  }

  private removeBodyFiles(ids: string[]): Promise<void> {
    if (ids.length === 0) return Promise.resolve()
    const display = this.display
    if (display && ids.some((id) => display.key.startsWith(`${id}\u0000`))) this.display = null
    return Promise.all(
      ids.flatMap((id) => [
        rm(bodyPath(this.options.dir, id, 'request'), { force: true }),
        rm(bodyPath(this.options.dir, id, 'response'), { force: true })
      ])
    ).then(
      () => undefined,
      (error) => this.options.log.warn('Some network body files could not be removed', error)
    )
  }

  /** Deletes body files no flow references, and closes a history interrupted before a clean quit. */
  async cleanup(): Promise<void> {
    const ids = new Set([...this.statement('SELECT id FROM flows').iterate()].map((row) => text(row['id'])).filter((id): id is string => id !== null))
    const files = await readdir(this.bodiesDir).catch(() => [] as string[])
    await Promise.all(
      files.map(async (file) => {
        const match = /^(.+)\.(request|response)\.bin$/.exec(file)
        if (match && ids.has(match[1]!)) return
        await rm(join(this.bodiesDir, file), { force: true }).catch(() => undefined)
      })
    )
  }

  /* ───────────── HAR ───────────── */

  async exportHar(options: { sessionId?: string; ids?: string[]; redact: HarRedaction }): Promise<{ json: string; flows: number }> {
    const where: string[] = []
    const params: string[] = []
    if (options.sessionId) {
      where.push('session_id = ?')
      params.push(options.sessionId)
    }
    if (options.ids?.length) {
      where.push(`id IN (${options.ids.map(() => '?').join(',')})`)
      params.push(...options.ids)
    }
    const rows = [...this.statement(`SELECT id FROM flows ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ASC`).iterate(...params)]
    const entries: unknown[] = []
    for (const row of rows) {
      const id = text(row['id'])
      if (!id) continue
      const detail = this.detail(id)
      if (!detail) continue
      entries.push(await this.harEntry(detail, options.redact))
    }
    const har = {
      log: {
        version: '1.2',
        creator: { name: 'Roar', version: '1.0' },
        pages: [],
        entries
      }
    }
    return { json: JSON.stringify(har, null, 2), flows: entries.length }
  }

  private async harEntry(detail: NetworkFlowDetail, redact: HarRedaction): Promise<Record<string, unknown>> {
    const requestBody = await this.bodyData(detail.id, 'request')
    const responseBody = await this.bodyData(detail.id, 'response')
    const url = redact.url(detail.url)
    const parsed = new URL(url)
    const queryString = [...parsed.searchParams].map(([name, value]) => ({ name, value }))
    const requestText = requestBody && requestBody.meta.stored > 0 ? bodyForHar(requestBody.data, requestBody.meta, redact) : null
    const responseText = responseBody && responseBody.meta.stored > 0 ? bodyForHar(responseBody.data, responseBody.meta, redact) : null
    const requestHeaders = redact.headers(detail.requestHeaders)
    const responseHeaders = redact.headers(detail.responseHeaders)
    return {
      startedDateTime: new Date(detail.startedAt).toISOString(),
      time: detail.durationMs ?? 0,
      request: {
        method: detail.method,
        url,
        httpVersion: detail.protocol,
        cookies: parseCookies(requestHeaders),
        headers: requestHeaders,
        queryString,
        headersSize: -1,
        bodySize: requestBody?.meta.size ?? 0,
        ...(requestText
          ? {
              postData: {
                mimeType: requestBody?.meta.contentType ?? 'application/octet-stream',
                text: requestText.text,
                ...(requestText.encoding ? { encoding: requestText.encoding } : {})
              }
            }
          : {})
      },
      response: {
        status: detail.status ?? 0,
        statusText: detail.statusText ?? '',
        httpVersion: detail.protocol,
        cookies: parseSetCookies(responseHeaders),
        headers: responseHeaders,
        content: {
          size: responseBody?.meta.size ?? 0,
          compression: responseBody ? Math.max(0, responseBody.meta.size - responseBody.meta.stored) : 0,
          mimeType: responseBody?.meta.contentType ?? detail.mimeType ?? '',
          ...(responseText ? { text: responseText.text, ...(responseText.encoding ? { encoding: responseText.encoding } : {}) } : {})
        },
        redirectURL: responseHeaders.find((header) => header.name.toLowerCase() === 'location')?.value ?? '',
        headersSize: -1,
        bodySize: responseBody?.meta.size ?? 0
      },
      cache: {},
      timings: { send: 0, wait: detail.durationMs ?? 0, receive: 0 },
      serverIPAddress: detail.server.address,
      connection: detail.upstreamLocalPort ? String(detail.upstreamLocalPort) : `${detail.server.address}:${detail.server.port}`,
      _roar: {
        id: detail.id,
        seq: detail.seq,
        sessionId: detail.sessionId,
        tabId: detail.tabId,
        process: detail.process,
        rules: detail.rules,
        ruleTrace: detail.ruleTrace.map((trace) => ({
          ...trace,
          reasons: trace.reasons.map((reason) => redact.text(reason)),
          actions: trace.actions.map((action) => redact.text(action))
        })),
        tls: detail.tls,
        mocked: detail.mocked ?? false,
        replayOf: detail.replayOf,
        pausedAt: detail.pausedAt,
        rewritten: detail.rewritten,
        security: detail.security,
        bodies: detail.bodies,
        messages: detail.messages.length
      }
    }
  }

  close(): void {
    this.endSession()
    this.display = null
    this.db.close()
  }
}

function publicBody(body: StoredBody): NetworkBodyInfo {
  return {
    size: body.size,
    stored: body.stored,
    truncated: body.truncated,
    encoding: body.encoding,
    contentType: body.contentType,
    binary: body.binary
  }
}

function bodyForHar(data: Buffer, meta: StoredBody, redact: HarRedaction): { text: string; encoding?: 'base64' } {
  if (meta.binary || !meta.decoded) return { text: data.toString('base64'), encoding: 'base64' }
  return { text: redact.text(textOf(data, meta.charset)) }
}

/** Compiles a substring search or /regular expression/ into a URL predicate. */
function compileSearch(search: string | undefined): (url: string) => boolean {
  const value = search?.trim()
  if (!value) return () => true
  if (value.length > 2 && value.startsWith('/')) {
    const end = value.lastIndexOf('/')
    if (end > 0) {
      const pattern = value.slice(1, end)
      const flags = value.slice(end + 1)
      try {
        const regex = new RegExp(pattern, flags)
        // test() advances lastIndex for a global or sticky expression; a URL
        // predicate must give the same answer each time it is asked.
        return (url) => {
          regex.lastIndex = 0
          return regex.test(url)
        }
      } catch (error) {
        throw new FlowStoreError(`The search pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const needle = value.toLowerCase()
  return (url) => url.toLowerCase().includes(needle)
}
