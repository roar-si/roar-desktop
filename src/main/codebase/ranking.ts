/**
 * Hybrid ranking: each signal (semantic similarity, BM25 keyword match, symbol
 * names, file paths) ranks chunks on its own, and reciprocal-rank fusion
 * combines the rankings. RRF needs no score calibration between signals, so a
 * chunk found by several of them rises above one found strongly by only one.
 */

export type Signal = 'semantic' | 'keyword' | 'symbol' | 'path'

/** RRF's damping constant: larger values flatten the advantage of the very top ranks. */
const RRF_K = 60

/**
 * What kind of query it is decides how much each signal counts. A sentence
 * ("where do users log in") is about meaning, so similarity leads; a query
 * written in identifiers (`createInvoice`, `parse_args`, `Foo.bar()`) names
 * code, so exact words and definitions lead. Anything else is weighed evenly,
 * with a matching definition name as the strongest single hint.
 */
export type QueryStyle = 'natural' | 'code' | 'mixed'

const SIGNAL_WEIGHTS: Record<QueryStyle, Record<Signal, number>> = {
  natural: { semantic: 1.5, keyword: 0.8, symbol: 1, path: 0.5 },
  code: { semantic: 0.8, keyword: 1.2, symbol: 1.5, path: 0.6 },
  mixed: { semantic: 1, keyword: 1, symbol: 1.3, path: 0.6 }
}

export function queryStyle(query: string): QueryStyle {
  if (/[a-z0-9][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|::|->|\w\.\w|\w\(|[{}[\];=<>]/.test(query)) return 'code'
  const words = query.trim().split(/\s+/).filter((word) => word.length > 0)
  return words.length >= 3 ? 'natural' : 'mixed'
}

export interface Fused {
  chunkId: number
  score: number
  /** 1-based rank of the chunk in each signal that found it. */
  ranks: Partial<Record<Signal, number>>
}

/**
 * Fuses per-signal rankings (best first, chunk ids) into one ranking.
 * `strength` scales one chunk's contribution within a signal (0–1), for
 * example the share of query words a keyword match actually contains.
 */
export function fuseRankings(
  rankings: Partial<Record<Signal, number[]>>,
  style: QueryStyle = 'mixed',
  strength: Partial<Record<Signal, Map<number, number>>> = {}
): Fused[] {
  const weights = SIGNAL_WEIGHTS[style]
  const fused = new Map<number, Fused>()
  for (const [signal, ids] of Object.entries(rankings) as Array<[Signal, number[]]>) {
    ids.forEach((chunkId, index) => {
      let entry = fused.get(chunkId)
      if (!entry) {
        entry = { chunkId, score: 0, ranks: {} }
        fused.set(chunkId, entry)
      }
      if (entry.ranks[signal] !== undefined) return
      entry.ranks[signal] = index + 1
      entry.score += (weights[signal] * (strength[signal]?.get(chunkId) ?? 1)) / (RRF_K + index + 1)
    })
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || a.chunkId - b.chunkId)
}

/** The share of query terms (any of a term's forms) that appear in a text. */
export function termCoverage(text: string, groups: string[][]): number {
  if (groups.length === 0) return 1
  const lower = text.toLowerCase()
  let found = 0
  for (const forms of groups) if (forms.some((form) => lower.includes(form))) found++
  return found / groups.length
}

/**
 * Keeps the ranking diverse: at most `perFile` chunks of one file, so one
 * large file cannot fill every result slot.
 */
export function diversify<T extends { path: string }>(ranked: T[], limit: number, perFile = 3): T[] {
  const taken = new Map<string, number>()
  const result: T[] = []
  for (const item of ranked) {
    const count = taken.get(item.path) ?? 0
    if (count >= perFile) continue
    taken.set(item.path, count + 1)
    result.push(item)
    if (result.length >= limit) break
  }
  return result
}

/** How many of the query terms appear as whole words in a path (split at separators and camelCase). */
export function pathMatches(path: string, terms: string[]): number {
  const words = new Set(
    path
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 0)
  )
  let count = 0
  for (const term of terms) if (words.has(term)) count++
  return count
}
