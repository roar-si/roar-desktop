export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
  /** 1-based line number in the original (del/same) or new (add/same) text. */
  oldLine?: number
  newLine?: number
}

const MAX_CELLS = 4_000_000

/**
 * A line-level diff via longest common subsequence. For very large inputs it
 * falls back to "remove all, then add all" so the UI never stalls on the DP
 * table. Good enough for reviewing an edit before it is written to disk.
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.length === 0 ? [] : before.split('\n')
  const b = after.length === 0 ? [] : after.split('\n')

  if (a.length * b.length > MAX_CELLS) {
    const lines: DiffLine[] = []
    a.forEach((text, i) => lines.push({ type: 'del', text, oldLine: i + 1 }))
    b.forEach((text, i) => lines.push({ type: 'add', text, newLine: i + 1 }))
    return lines
  }

  // LCS length table.
  const n = a.length
  const m = b.length
  const dp = new Uint32Array((n + 1) * (m + 1))
  const at = (i: number, j: number): number => i * (m + 1) + j
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[at(i, j)] = a[i] === b[j] ? dp[at(i + 1, j + 1)]! + 1 : Math.max(dp[at(i + 1, j)]!, dp[at(i, j + 1)]!)
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 })
      i++
      j++
    } else if (dp[at(i + 1, j)]! >= dp[at(i, j + 1)]!) {
      lines.push({ type: 'del', text: a[i]!, oldLine: i + 1 })
      i++
    } else {
      lines.push({ type: 'add', text: b[j]!, newLine: j + 1 })
      j++
    }
  }
  while (i < n) lines.push({ type: 'del', text: a[i]!, oldLine: ++i })
  while (j < m) lines.push({ type: 'add', text: b[j]!, newLine: ++j })
  return lines
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.type === 'add') added++
    else if (line.type === 'del') removed++
  }
  return { added, removed }
}

/** True when the two texts are identical (ignoring a single trailing newline). */
export function sameContent(a: string, b: string): boolean {
  return a === b || a.replace(/\n$/, '') === b.replace(/\n$/, '')
}
