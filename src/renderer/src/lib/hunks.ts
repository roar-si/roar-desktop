import { diffLines, type DiffLine } from './diff'

/** One contiguous run of changed lines, with the unchanged lines shown around it. */
export interface Hunk {
  /** Position among the file's hunks, in order. */
  index: number
  /** Unchanged lines shown before the change. */
  before: DiffLine[]
  /** The removed and added lines, in diff order. */
  changes: DiffLine[]
  /** Unchanged lines shown after the change (shared with the next hunk when they are close). */
  after: DiffLine[]
  added: number
  removed: number
  /** First line of the change in the new text (or where it would be, for a pure removal). */
  newStart: number
  oldStart: number
}

/** A diff split into hunks, with the lines elided between them counted. */
export interface HunkedDiff {
  lines: DiffLine[]
  hunks: Hunk[]
  added: number
  removed: number
}

const CONTEXT = 3

/**
 * Splits a line diff into hunks: each maximal run of removed or added lines,
 * with up to three unchanged lines either side. Hunks are the unit a reader
 * keeps or takes back.
 */
export function buildHunks(before: string, after: string, context = CONTEXT): HunkedDiff {
  const lines = diffLines(before, after)
  const hunks: Hunk[] = []
  let added = 0
  let removed = 0
  let at = 0
  // Track positions in both texts so a pure removal still knows where it sits.
  let oldLine = 1
  let newLine = 1
  while (at < lines.length) {
    const line = lines[at]!
    if (line.type === 'same') {
      oldLine++
      newLine++
      at++
      continue
    }
    const start = at
    const oldStart = oldLine
    const newStart = newLine
    const changes: DiffLine[] = []
    let hunkAdded = 0
    let hunkRemoved = 0
    while (at < lines.length && lines[at]!.type !== 'same') {
      const change = lines[at]!
      changes.push(change)
      if (change.type === 'add') {
        hunkAdded++
        newLine++
      } else {
        hunkRemoved++
        oldLine++
      }
      at++
    }
    added += hunkAdded
    removed += hunkRemoved
    hunks.push({
      index: hunks.length,
      before: lines.slice(Math.max(0, start - context), start),
      changes,
      after: takeSame(lines, at, context),
      added: hunkAdded,
      removed: hunkRemoved,
      newStart,
      oldStart
    })
  }
  return { lines, hunks, added, removed }
}

function takeSame(lines: DiffLine[], from: number, count: number): DiffLine[] {
  const taken: DiffLine[] = []
  for (let at = from; at < lines.length && taken.length < count && lines[at]!.type === 'same'; at++) taken.push(lines[at]!)
  return taken
}

/**
 * The new text with the given hunks taken back: their removed lines return and
 * their added lines go, while every other hunk stays as written. Joining with
 * the same separator the diff split on reproduces trailing newlines exactly.
 */
export function revertHunks(before: string, after: string, revert: ReadonlySet<number>): string {
  const lines = diffLines(before, after)
  const out: string[] = []
  let hunk = -1
  let inChange = false
  for (const line of lines) {
    if (line.type === 'same') {
      inChange = false
      out.push(line.text)
      continue
    }
    if (!inChange) {
      hunk++
      inChange = true
    }
    const takeBack = revert.has(hunk)
    if (line.type === 'del' && takeBack) out.push(line.text)
    else if (line.type === 'add' && !takeBack) out.push(line.text)
  }
  return out.join('\n')
}
