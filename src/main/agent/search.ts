import { readFile, stat } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import { ToolError, walk } from './files'
import { secretFileReason, secretPathReason } from './policy'

const MAX_FILES = 20_000
const MAX_BYTES = 96 * 1024 * 1024
const MAX_FILE_BYTES = 2 * 1024 * 1024
const SNIPPET_CHARS = 240
const DEFAULT_LIMIT = 15
/** Files whose path or content matched but scored nothing are not reported. */
const MIN_SCORE = 1

interface Candidate {
  path: string
  relative: string
  score: number
  snippet: { line: number; text: string; hits: number } | null
}

export interface RepoSearchOptions {
  query: string
  root: string
  /** Only files whose relative path matches this glob. */
  glob?: string
  limit?: number
}

/** Query words: lowercase, split on camelCase and punctuation, common words dropped. */
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'where', 'what', 'which', 'how', 'why', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'all', 'any', 'can', 'does', 'did', 'its', 'our', 'their', 'there', 'then', 'than', 'them', 'they', 'you', 'your', 'in', 'on', 'of', 'to', 'is', 'it', 'as', 'at', 'by', 'or', 'be', 'if', 'so', 'no', 'up', 'we', 'us', 'me', 'my', 'an', 'ok'])

export function queryTerms(query: string): string[] {
  const expanded = query.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  const words = expanded.toLowerCase().split(/[^a-z0-9_]+/).filter((word) => word.length >= 2 && !STOP_WORDS.has(word))
  return [...new Set(words)].slice(0, 12)
}

const WORD_CHAR = /[A-Za-z0-9_]/
const isUpper = (char: string): boolean => char !== char.toLowerCase()
const isLower = (char: string): boolean => char !== char.toUpperCase()

/**
 * Whether the occurrence starting at `index` is a whole word. CamelCase counts
 * as a word break, so the term "invoice" matches `createInvoice` and "sign"
 * matches `signIn` — identifiers are how code is written, not prose.
 */
function isWordAt(text: string, index: number, length: number): boolean {
  const before = index === 0 ? '' : text[index - 1]!
  const after = index + length >= text.length ? '' : text[index + length]!
  const startsAtBreak =
    before === '' ||
    !WORD_CHAR.test(before) ||
    (isUpper(text[index]!) && isLower(before))
  const endsAtBreak = after === '' || !WORD_CHAR.test(after) || (isUpper(after) && isLower(text[index + length - 1]!))
  return startsAtBreak && endsAtBreak
}

/** How many times `term` appears as a word in `text`, given its already-lowercased form. */
function countWordInLowered(text: string, lowered: string, term: string): number {
  let count = 0
  let index = lowered.indexOf(term)
  while (index !== -1) {
    if (isWordAt(text, index, term.length)) count++
    index = lowered.indexOf(term, index + 1)
  }
  return count
}

function globToRegExp(glob: string): RegExp {
  let pattern = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!
    if (char === '*') {
      if (glob[index + 1] === '*') {
        pattern += '.*'
        index++
        if (glob[index + 1] === '/') index++
      } else pattern += '[^/]*'
    } else if (char === '?') pattern += '[^/]'
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`(^|/)${pattern}$`, 'i')
}

function isBinary(data: Buffer): boolean {
  return data.subarray(0, 8192).includes(0)
}

/**
 * Finds the files most relevant to a question about a codebase, without
 * needing an exact pattern: each query word is matched at word boundaries in
 * paths and content, a word in the path counts for more, and a file that
 * contains several different words ranks above one that repeats a single word.
 * The result is a short ranked list with the most telling line of each file.
 * This is lexical relevance, not embeddings: it is fast, local and
 * deterministic, and its output says so.
 */
export async function searchRepoTool(options: RepoSearchOptions, signal: AbortSignal): Promise<string> {
  const terms = queryTerms(options.query)
  if (terms.length === 0) throw new ToolError('The query has no searchable words; give a few words describing what you are looking for.')
  let rootInfo
  try {
    rootInfo = await stat(options.root)
  } catch {
    throw new ToolError(`${options.root} does not exist.`)
  }
  if (!rootInfo.isDirectory()) throw new ToolError(`${options.root} is not a directory.`)
  // A folder link can lead into a credential folder; the walk itself does not
  // follow links, so checking the root is enough here.
  const rootSecret = await secretFileReason(options.root)
  if (rootSecret) throw new ToolError(`${options.root} is not available to the agent: ${rootSecret}. Credential files are protected in every mode.`)

  const pattern = options.glob ? globToRegExp(options.glob) : undefined
  const limit = options.limit ?? DEFAULT_LIMIT
  const candidates: Candidate[] = []
  let scanned = 0
  let bytes = 0
  let skipped = 0

  for await (const file of walk(options.root, signal)) {
    if (signal.aborted) break
    if (scanned >= MAX_FILES || bytes >= MAX_BYTES) break
    const rel = relative(options.root, file).split(sep).join('/')
    if (secretPathReason(file)) {
      skipped++
      continue
    }
    if (pattern && !pattern.test(rel)) continue
    scanned++

    let pathScore = 0
    // Lowercase each path once; it is tested against every term.
    const relLower = rel.toLowerCase()
    const pathHits = terms.filter((term) => countWordInLowered(rel, relLower, term) > 0).length
    pathScore += pathHits * 8
    // A file named after the words is more likely to be about them than one that merely mentions them.
    const base = rel.slice(rel.lastIndexOf('/') + 1)
    const baseLower = base.toLowerCase()
    if (terms.some((term) => countWordInLowered(base, baseLower, term) > 0)) pathScore += 4

    let content: string | null = null
    let contentScore = 0
    let snippet: Candidate['snippet'] = null
    try {
      const info = await stat(file)
      if (info.size > MAX_FILE_BYTES) {
        skipped++
        continue
      }
      bytes += info.size
      const data = await readFile(file)
      if (isBinary(data)) {
        skipped++
        continue
      }
      content = data.toString('utf8')
    } catch {
      skipped++
      continue
    }

    const lines = content.split(/\r?\n/)
    let best: { line: number; text: string; hits: number } | null = null
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!
      const lineLower = line.toLowerCase()
      let hits = 0
      for (const term of terms) if (countWordInLowered(line, lineLower, term) > 0) hits++
      if (hits === 0) continue
      // The first line with the most query words is the most telling one.
      if (!best || hits > best.hits) {
        const trimmed = line.trim()
        best = { line: index + 1, text: trimmed.length > SNIPPET_CHARS ? `${trimmed.slice(0, SNIPPET_CHARS)}…` : trimmed, hits }
        if (hits === terms.length) break
      }
    }
    if (best) {
      contentScore += best.hits * 5
      // Additional occurrences count a little, so a file about the subject beats one passing mention.
      const contentLower = content.toLowerCase()
      for (const term of terms) {
        const occurrences = countWordInLowered(content, contentLower, term)
        if (occurrences > 1) contentScore += Math.min(occurrences - 1, 3)
      }
      snippet = best
    }

    const score = pathScore + contentScore
    if (score >= MIN_SCORE) candidates.push({ path: file, relative: rel, score, snippet })
  }

  candidates.sort((a, b) => b.score - a.score || a.relative.localeCompare(b.relative))
  const shown = candidates.slice(0, limit)
  const header = `${candidates.length} file${candidates.length === 1 ? '' : 's'} matching "${options.query.trim()}" in ${options.root} (${scanned} file${scanned === 1 ? '' : 's'} searched${skipped > 0 ? `, ${skipped} skipped` : ''}). Ranked by lexical relevance — file paths, then matching words in the content.`
  if (shown.length === 0) {
    return `${header}\nNo file matched. Try fewer or more specific words, or use grep for an exact pattern.`
  }
  const blocks = shown.map((candidate) => {
    const head = `${candidate.relative}  (score ${candidate.score})`
    return candidate.snippet ? `${head}\n${String(candidate.snippet.line).padStart(5)}: ${candidate.snippet.text}` : head
  })
  const more = candidates.length > shown.length ? `\n\n… ${candidates.length - shown.length} more. Narrow the query, add a glob, or raise limit.` : ''
  return `${header}\n\n${blocks.join('\n\n')}${more}`
}
