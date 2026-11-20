/**
 * How code text becomes search terms. Identifiers are indexed whole and in
 * their parts, so `createInvoice`, `create_invoice` and the query "invoice"
 * all meet; the same splitting is applied to queries.
 */

const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?/g

/** The parts of one identifier: camelCase, PascalCase, snake_case and digits split, lowercased. */
export function identifierParts(identifier: string): string[] {
  const spaced = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/[_$]+/g, ' ')
  return spaced
    .toLowerCase()
    .split(' ')
    .filter((part) => part.length > 0)
}

/** Whole identifiers and their parts, for the full-text index. Very long runs are cut. */
export function indexTerms(text: string, maxTerms = 20_000): string {
  const terms: string[] = []
  for (const match of text.matchAll(IDENTIFIER)) {
    const whole = match[0].toLowerCase()
    if (whole.length > 64) continue
    terms.push(whole)
    const parts = identifierParts(match[0])
    if (parts.length > 1) for (const part of parts) if (part.length > 1) terms.push(part)
    if (terms.length >= maxTerms) break
  }
  return terms.join(' ')
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'where', 'what', 'which', 'how', 'why', 'are', 'was', 'were', 'has', 'have', 'had',
  'not', 'but', 'all', 'any', 'can', 'do', 'does', 'did', 'its', 'our', 'their', 'there', 'then', 'than', 'them', 'they', 'you', 'your', 'in', 'on', 'of', 'to',
  'is', 'it', 'as', 'at', 'by', 'or', 'be', 'if', 'so', 'no', 'up', 'we', 'us', 'me', 'my', 'an', 'ok', 'find', 'code', 'show', 'get', 'file', 'files'
])

export interface QueryTerms {
  /** Lowercased search terms (identifiers, their parts and singular forms), without stop words. */
  terms: string[]
  /** The forms of each query word, for measuring how much of the query a match covers. */
  groups: string[][]
  /** Words written like code (`createInvoice`, `parse_args`, `Session`, `utf8`), for symbol lookup by name and prefix. */
  identifiers: string[]
  /** Plain lowercase words (`invoice`), which name a symbol only when the query is short. */
  plain: string[]
}

/** The singular of a plain English plural ("users" → "user", "entries" → "entry"), or null. */
export function singular(word: string): string | null {
  if (word.length <= 3 || !/^[a-z]+$/.test(word)) return null
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (/(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2)
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) return word.slice(0, -1)
  return null
}

export function queryTerms(query: string): QueryTerms {
  const terms: string[] = []
  const groups: string[][] = []
  const identifiers: string[] = []
  const plain: string[] = []
  for (const match of query.matchAll(IDENTIFIER)) {
    const word = match[0]
    const lower = word.toLowerCase()
    const parts = identifierParts(word)
    // English words in a question ("detected", "save") are not names; matching them by prefix
    // against definitions would rank `detectChecks` or `saveBaseline` for any sentence. A
    // capital counts as code only after the first word, where a sentence starts with one.
    const capitalized = /^[A-Z][a-z0-9]*$/.test(word) && match.index !== 0
    const codeLike = parts.length > 1 || /[_$]/.test(word) || capitalized
    if (codeLike && word.length >= 2 && !STOP_WORDS.has(lower)) identifiers.push(word)
    else if (word.length >= 3 && !STOP_WORDS.has(lower) && /^[A-Za-z]+$/.test(word)) plain.push(lower)
    if (STOP_WORDS.has(lower) || lower.length < 2) continue
    const forms = [lower]
    if (parts.length > 1) for (const part of parts) if (part.length >= 2 && !STOP_WORDS.has(part)) forms.push(part)
    const single = singular(lower)
    if (single) forms.push(single)
    terms.push(...forms)
    groups.push(forms)
  }
  return { terms: [...new Set(terms)].slice(0, 24), groups: groups.slice(0, 12), identifiers: [...new Set(identifiers)].slice(0, 12), plain: [...new Set(plain)].slice(0, 12) }
}

/** An FTS5 MATCH expression that finds chunks containing any of the terms, ranked by BM25. */
export function ftsQuery(terms: string[]): string | null {
  const safe = terms.filter((term) => /^[a-z0-9_$.]+$/.test(term)).map((term) => `"${term.replace(/"/g, '')}"`)
  return safe.length > 0 ? safe.join(' OR ') : null
}
