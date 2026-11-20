import { stat } from 'node:fs/promises'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Chunk, SymbolDef } from './chunker'
import { merkleTree } from './merkle'

/**
 * One workspace's index on disk: a SQLite database (Node's built-in driver)
 * holding the file manifest, chunks with a full-text index, symbols, and
 * embeddings keyed by content. Every file is written in one transaction with
 * its manifest entry (its hash, size and modification time), so an
 * interrupted run leaves each file either fully indexed in its new version or
 * still recorded with its old one: the next run sees the difference on disk and
 * continues from there.
 */

/** Bumped when the schema changes; an index with another version is rebuilt (it is derived data). */
const SCHEMA_VERSION = '1'

export type FileState = 'indexed' | 'failed'

export interface FileRecord {
  path: string
  hash: string
  size: number
  mtime: number
  state: FileState
}

export interface StoredChunk {
  id: number
  path: string
  startLine: number
  endLine: number
  kind: string | null
  symbol: string | null
  container: string | null
  text: string
}

export interface StoredSymbol {
  path: string
  name: string
  kind: string
  line: number
  endLine: number
  container: string | null
  signature: string | null
}

export interface ChunkInput extends Chunk {
  /** Terms for the full-text index (identifiers and their parts). */
  terms: string
  /** Content key of the text that is embedded for this chunk. */
  embedKey: string
}

export interface EmbeddingJob {
  embedKey: string
  /** One chunk with this key, whose text is embedded. */
  chunkId: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime REAL NOT NULL,
  language TEXT,
  state TEXT NOT NULL,
  reason TEXT,
  indexed_at INTEGER
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  kind TEXT,
  symbol TEXT,
  container TEXT,
  text TEXT NOT NULL,
  embed_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path, start_line);
CREATE INDEX IF NOT EXISTS chunks_embed ON chunks(embed_key);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(terms, symbols, path, tokenize = "unicode61 tokenchars '_'");
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_lower TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  container TEXT,
  signature TEXT
);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(name_lower);
CREATE INDEX IF NOT EXISTS symbols_path ON symbols(path);
CREATE TABLE IF NOT EXISTS vectors (
  model TEXT NOT NULL,
  embed_key TEXT NOT NULL,
  vector BLOB NOT NULL,
  scale REAL NOT NULL,
  PRIMARY KEY (model, embed_key)
) WITHOUT ROWID;
`

const DROP = `
DROP TABLE IF EXISTS chunks_fts;
DROP TABLE IF EXISTS symbols;
DROP TABLE IF EXISTS chunks;
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS vectors;
DROP TABLE IF EXISTS meta;
`

const num = (value: unknown): number => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : 0)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

export class IndexStore {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  constructor(readonly path: string) {
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 })
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;')
      this.db.exec(SCHEMA)
      const version = this.meta('schema')
      if (version !== null && version !== SCHEMA_VERSION) {
        this.db.exec(DROP)
        this.db.exec(SCHEMA)
      }
      this.setMeta('schema', SCHEMA_VERSION)
    } catch (error) {
      // An unreadable file must not stay open: on Windows the handle would keep it from being replaced.
      this.db.close()
      throw error
    }
  }

  private statement(sql: string): StatementSync {
    let prepared = this.statements.get(sql)
    if (!prepared) {
      prepared = this.db.prepare(sql)
      this.statements.set(sql, prepared)
    }
    return prepared
  }

  /** Runs `work` in one transaction: all of it is written, or none. */
  transaction<T>(work: () => T): T {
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

  meta(key: string): string | null {
    return text(this.statement('SELECT value FROM meta WHERE key = ?').get(key)?.['value'])
  }

  setMeta(key: string, value: string): void {
    this.statement('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /** The manifest: every file the index knows, with its state. */
  files(): Map<string, FileRecord> {
    const files = new Map<string, FileRecord>()
    for (const row of this.statement('SELECT path, hash, size, mtime, state FROM files').iterate()) {
      const path = text(row['path'])!
      files.set(path, { path, hash: text(row['hash']) ?? '', size: num(row['size']), mtime: num(row['mtime']), state: (text(row['state']) ?? 'failed') as FileState })
    }
    return files
  }

  file(path: string): FileRecord | null {
    const row = this.statement('SELECT path, hash, size, mtime, state FROM files WHERE path = ?').get(path)
    if (!row) return null
    return { path, hash: text(row['hash']) ?? '', size: num(row['size']), mtime: num(row['mtime']), state: (text(row['state']) ?? 'failed') as FileState }
  }

  /** Refreshes a file's size and modification time when its content is unchanged (a touch or a checkout). */
  touch(path: string, size: number, mtime: number): void {
    this.statement('UPDATE files SET size = ?, mtime = ? WHERE path = ?').run(size, mtime, path)
  }

  /** Replaces everything indexed for one file, in one transaction. */
  writeFile(record: { path: string; hash: string; size: number; mtime: number; language: string | null }, chunks: ChunkInput[], symbols: SymbolDef[]): number[] {
    return this.transaction(() => {
      this.clearFile(record.path)
      this.statement(
        "INSERT INTO files (path, hash, size, mtime, language, state, reason, indexed_at) VALUES (?, ?, ?, ?, ?, 'indexed', NULL, ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, size = excluded.size, mtime = excluded.mtime, language = excluded.language, state = 'indexed', reason = NULL, indexed_at = excluded.indexed_at"
      ).run(record.path, record.hash, record.size, record.mtime, record.language, Date.now())
      const insertChunk = this.statement('INSERT INTO chunks (path, start_line, end_line, kind, symbol, container, text, embed_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      const insertFts = this.statement('INSERT INTO chunks_fts (rowid, terms, symbols, path) VALUES (?, ?, ?, ?)')
      const ids: number[] = []
      for (const chunk of chunks) {
        const result = insertChunk.run(record.path, chunk.startLine, chunk.endLine, chunk.kind, chunk.symbol, chunk.container, chunk.text, chunk.embedKey)
        const id = num(result.lastInsertRowid)
        ids.push(id)
        insertFts.run(id, chunk.terms, [chunk.symbol, chunk.container].filter(Boolean).join(' '), record.path.replace(/[/._-]+/g, ' '))
      }
      const insertSymbol = this.statement('INSERT INTO symbols (path, name, name_lower, kind, line, end_line, container, signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      for (const symbol of symbols) insertSymbol.run(record.path, symbol.name, symbol.name.toLowerCase(), symbol.kind, symbol.line, symbol.endLine, symbol.container, symbol.signature)
      return ids
    })
  }

  /** Marks a file that could not be indexed, keeping nothing stale from an earlier version. */
  failFile(record: { path: string; hash: string; size: number; mtime: number }, reason: string): void {
    this.transaction(() => {
      this.clearFile(record.path)
      this.statement(
        "INSERT INTO files (path, hash, size, mtime, state, reason) VALUES (?, ?, ?, ?, 'failed', ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, size = excluded.size, mtime = excluded.mtime, state = 'failed', reason = excluded.reason"
      ).run(record.path, record.hash, record.size, record.mtime, reason)
    })
  }

  /** Chunk ids of a file, before it is replaced or removed. */
  chunkIds(path: string): number[] {
    return this.statement('SELECT id FROM chunks WHERE path = ?').all(path).map((row) => num(row['id']))
  }

  private clearFile(path: string): void {
    this.statement('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE path = ?)').run(path)
    this.statement('DELETE FROM chunks WHERE path = ?').run(path)
    this.statement('DELETE FROM symbols WHERE path = ?').run(path)
  }

  /** Removes deleted files and everything indexed for them. */
  removeFiles(paths: string[]): void {
    if (paths.length === 0) return
    this.transaction(() => {
      for (const path of paths) {
        this.clearFile(path)
        this.statement('DELETE FROM files WHERE path = ?').run(path)
      }
    })
  }

  /** The Merkle root of the indexed files: the snapshot this index holds. */
  snapshot(): string {
    const files = new Map<string, string>()
    for (const row of this.statement("SELECT path, hash FROM files WHERE state = 'indexed'").iterate()) files.set(text(row['path'])!, text(row['hash'])!)
    return merkleTree(files).root
  }

  counts(model: string | null): { indexed: number; failed: number; chunks: number; symbols: number; embedded: number } {
    const states = new Map<string, number>()
    for (const row of this.statement('SELECT state, COUNT(*) AS n FROM files GROUP BY state').iterate()) states.set(text(row['state'])!, num(row['n']))
    const chunks = num(this.statement('SELECT COUNT(*) AS n FROM chunks').get()?.['n'])
    const symbols = num(this.statement('SELECT COUNT(*) AS n FROM symbols').get()?.['n'])
    const embedded =
      model === null
        ? 0
        : num(this.statement('SELECT COUNT(*) AS n FROM chunks c WHERE EXISTS (SELECT 1 FROM vectors v WHERE v.model = ? AND v.embed_key = c.embed_key)').get(model)?.['n'])
    return { indexed: states.get('indexed') ?? 0, failed: states.get('failed') ?? 0, chunks, symbols, embedded }
  }

  chunkCount(): number {
    return num(this.statement('SELECT COUNT(*) AS n FROM chunks').get()?.['n'])
  }

  /** Distinct chunk contents that have no embedding from `model` yet. */
  missingEmbeddings(model: string, limit: number): EmbeddingJob[] {
    return this.statement(
      'SELECT embed_key, MIN(id) AS id FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.model = ? AND v.embed_key = c.embed_key) GROUP BY embed_key LIMIT ?'
    )
      .all(model, limit)
      .map((row) => ({ embedKey: text(row['embed_key'])!, chunkId: num(row['id']) }))
  }

  putVectors(model: string, entries: Array<{ embedKey: string; vector: Int8Array; scale: number }>): void {
    const insert = this.statement('INSERT INTO vectors (model, embed_key, vector, scale) VALUES (?, ?, ?, ?) ON CONFLICT(model, embed_key) DO UPDATE SET vector = excluded.vector, scale = excluded.scale')
    this.transaction(() => {
      for (const entry of entries) insert.run(model, entry.embedKey, new Uint8Array(entry.vector.buffer, entry.vector.byteOffset, entry.vector.byteLength), entry.scale)
    })
  }

  /** Every chunk that has an embedding from `model`, for the in-memory vector index. */
  *vectors(model: string, chunkIds?: number[]): Generator<{ chunkId: number; vector: Int8Array; scale: number }> {
    const rows = chunkIds
      ? chunkIds.flatMap((id) => this.statement('SELECT c.id AS id, v.vector AS vector, v.scale AS scale FROM chunks c JOIN vectors v ON v.model = ? AND v.embed_key = c.embed_key WHERE c.id = ?').all(model, id))
      : this.statement('SELECT c.id AS id, v.vector AS vector, v.scale AS scale FROM chunks c JOIN vectors v ON v.model = ? AND v.embed_key = c.embed_key').iterate(model)
    for (const row of rows) {
      const blob = row['vector'] as Uint8Array
      yield { chunkId: num(row['id']), vector: new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength), scale: num(row['scale']) }
    }
  }

  /** Paths of indexed files under a folder (for a deleted folder). */
  pathsUnder(dir: string): string[] {
    return this.statement('SELECT path FROM files WHERE substr(path, 1, ?) = ?').all(dir.length + 1, `${dir}/`).map((row) => text(row['path'])!)
  }

  /** The chunks that carry each of these content keys. */
  chunkIdsForKeys(keys: string[]): Array<{ id: number; key: string }> {
    const select = this.statement('SELECT id FROM chunks WHERE embed_key = ?')
    return keys.flatMap((key) => select.all(key).map((row) => ({ id: num(row['id']), key })))
  }

  /** Drops embeddings no chunk uses any more. */
  collectGarbage(): void {
    this.statement('DELETE FROM vectors WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.embed_key = vectors.embed_key)').run()
  }

  /** Chunks matching an FTS5 expression, best BM25 first (paths and symbols weigh more than body text). */
  keyword(match: string, limit: number): Array<{ id: number; rank: number }> {
    return this.statement('SELECT rowid AS id, bm25(chunks_fts, 1.0, 4.0, 2.0) AS rank FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?')
      .all(match, limit)
      .map((row) => ({ id: num(row['id']), rank: num(row['rank']) }))
  }

  /** Symbols named exactly `name` (any case), or starting with it when `prefix` is set. */
  symbols(name: string, options: { prefix?: boolean; limit: number }): StoredSymbol[] {
    const lower = name.toLowerCase()
    const rows = options.prefix
      ? this.statement("SELECT * FROM symbols WHERE name_lower >= ? AND name_lower < ? || char(1114111) ORDER BY length(name), path LIMIT ?").all(lower, lower, options.limit)
      : this.statement('SELECT * FROM symbols WHERE name_lower = ? ORDER BY path, line LIMIT ?').all(lower, options.limit)
    return rows.map((row) => ({
      path: text(row['path'])!,
      name: text(row['name'])!,
      kind: text(row['kind'])!,
      line: num(row['line']),
      endLine: num(row['end_line']),
      container: text(row['container']),
      signature: text(row['signature'])
    }))
  }

  chunks(ids: number[]): Map<number, StoredChunk> {
    const result = new Map<number, StoredChunk>()
    const select = this.statement('SELECT id, path, start_line, end_line, kind, symbol, container, text FROM chunks WHERE id = ?')
    for (const id of new Set(ids)) {
      const row = select.get(id)
      if (row) result.set(id, toChunk(row))
    }
    return result
  }

  /** The smallest chunk of `path` that contains `line`. */
  chunkAt(path: string, line: number): StoredChunk | null {
    const row = this.statement('SELECT id, path, start_line, end_line, kind, symbol, container, text FROM chunks WHERE path = ? AND start_line <= ? AND end_line >= ? ORDER BY end_line - start_line LIMIT 1').get(path, line, line)
    return row ? toChunk(row) : null
  }

  /** The first chunk of a file. */
  firstChunk(path: string): StoredChunk | null {
    const row = this.statement('SELECT id, path, start_line, end_line, kind, symbol, container, text FROM chunks WHERE path = ? ORDER BY start_line LIMIT 1').get(path)
    return row ? toChunk(row) : null
  }

  /** Paths of indexed files, for path matching. */
  paths(): string[] {
    return this.statement("SELECT path FROM files WHERE state = 'indexed'").all().map((row) => text(row['path'])!)
  }

  /** Chunks whose full-text terms contain `term`, for occurrence (reference) search. */
  chunksWithTerm(term: string, limit: number): StoredChunk[] {
    return this.statement(
      'SELECT c.id, c.path, c.start_line, c.end_line, c.kind, c.symbol, c.container, c.text FROM chunks_fts f JOIN chunks c ON c.id = f.rowid WHERE chunks_fts MATCH ? ORDER BY c.path, c.start_line LIMIT ?'
    )
      .all(`terms : "${term.replace(/"/g, '')}"`, limit)
      .map(toChunk)
  }

  async bytes(): Promise<number> {
    let total = 0
    for (const suffix of ['', '-wal', '-shm']) total += await stat(`${this.path}${suffix}`).then((info) => info.size, () => 0)
    return total
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // A checkpoint is housekeeping; closing still releases the file.
    }
    this.db.close()
  }
}

function toChunk(row: Record<string, unknown>): StoredChunk {
  return {
    id: num(row['id']),
    path: text(row['path'])!,
    startLine: num(row['start_line']),
    endLine: num(row['end_line']),
    kind: text(row['kind']),
    symbol: text(row['symbol']),
    container: text(row['container']),
    text: text(row['text']) ?? ''
  }
}
