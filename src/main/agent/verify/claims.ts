import type { CheckKind } from '@shared/schemas'

/**
 * Finds statements of success in a reply ("all tests pass", "the build
 * succeeds", "no type errors") so they can be compared with the evidence. A
 * claim is supported only when a check of that kind passed on the final state.
 * Matching is conservative and English-only: it looks for explicit success
 * phrases and skips negated ones ("not all tests pass", "tests fail").
 */

export type ClaimKind = 'test' | 'build' | 'typecheck' | 'lint' | 'any'

export interface Claim {
  kind: ClaimKind
  /** The sentence fragment that makes the claim. */
  quote: string
}

const PATTERNS: Array<[ClaimKind, RegExp]> = [
  ['test', /\b(?:all\s+(?:of\s+the\s+)?|the\s+)?(?:unit\s+|integration\s+|e2e\s+|end-to-end\s+)?tests?(?:\s+suites?)?\s+(?:now\s+|still\s+|all\s+)?(?:pass(?:es|ed)?|succeed(?:s|ed)?|(?:are|were|is)\s+(?:(?:now|all|still)\s+)*(?:passing|green|successful))\b/gi],
  ['test', /\b\d+\s*(?:\/\s*\d+\s+)?tests?\s+pass(?:ed|ing)?\b/gi],
  ['test', /\b\d+\s+passed,\s+0\s+failed\b/gi],
  ['build', /\b(?:the\s+)?(?:build|compilation)\s+(?:now\s+)?(?:succeeds|succeeded|passes|passed|is\s+(?:green|clean|successful)|works)\b/gi],
  ['build', /\b(?:it\s+|the\s+(?:code|project)\s+)?(?:compiles|builds)\s+(?:cleanly|successfully|without\s+(?:any\s+)?errors?)\b/gi],
  ['typecheck', /\b(?:the\s+)?(?:type[\s-]?check(?:ing|s)?|tsc|mypy|pyright)\s+(?:now\s+)?(?:passes|passed|succeeds|succeeded|is\s+clean|reports\s+no\s+errors)\b/gi],
  ['typecheck', /\bno\s+(?:more\s+)?type\s+errors\b/gi],
  ['lint', /\b(?:the\s+)?(?:lint(?:ing|er)?|eslint|ruff|clippy|flake8)\s+(?:now\s+)?(?:passes|passed|is\s+clean|succeeds|reports\s+no\s+(?:errors|problems))\b/gi],
  ['lint', /\bno\s+(?:more\s+)?lint(?:ing)?\s+(?:errors|warnings|issues|problems)\b/gi],
  ['any', /\ball\s+(?:the\s+)?checks\s+(?:now\s+)?(?:pass(?:ed)?|succeed(?:ed)?|are\s+green)\b/gi],
  ['any', /\b(?:everything|it\s+all)\s+(?:now\s+)?works\b/gi],
  ['any', /\b(?:fully|thoroughly)\s+(?:tested|verified)\b/gi],
  ['any', /\b(?:i\s+(?:have\s+)?)?verified\s+(?:that\s+)?(?:it|the\s+(?:fix|change|feature)|everything)\s+works\b/gi]
]

const NEGATION = /\b(?:not|n't|no|never|without|cannot|unable|fail(?:s|ed|ing)?|before|until|once|if|whether|should|would|could|might|may|will|to\s+make|ensure|so\s+that)\b[^.!?\n]{0,40}$/i

/** Success claims in `text`, in reading order; overlapping phrases count once, as the longest. */
export function findClaims(text: string): Claim[] {
  // Code blocks quote output; they are not the reply's own statements.
  const prose = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, (span) => span.replace(/[A-Za-z]/g, 'x'))
  const found: Array<Claim & { start: number; end: number }> = []
  for (const [kind, pattern] of PATTERNS) {
    for (const match of prose.matchAll(pattern)) {
      const start = match.index ?? 0
      const before = prose.slice(Math.max(0, start - 60), start)
      // Only the clause the phrase is in can negate it ("fixed the failing test; all tests pass").
      const clauseStart = Math.max(...['.', '!', '?', '\n', ';', ',', ':'].map((mark) => before.lastIndexOf(mark)))
      if (NEGATION.test(before.slice(clauseStart + 1))) continue
      found.push({ kind, quote: match[0].trim().replace(/\s+/g, ' '), start, end: start + match[0].length })
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end)
  const claims: Claim[] = []
  const seen = new Set<string>()
  let coveredUntil = -1
  for (const claim of found) {
    if (claim.start < coveredUntil) continue
    coveredUntil = claim.end
    const key = `${claim.kind}:${claim.quote.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    claims.push({ kind: claim.kind, quote: claim.quote })
    if (claims.length >= 10) break
  }
  return claims
}

/** The check kinds that can support a claim. */
export function supportingKinds(kind: ClaimKind): CheckKind[] {
  switch (kind) {
    case 'test':
      return ['test']
    case 'build':
      return ['build', 'typecheck']
    case 'typecheck':
      return ['typecheck']
    case 'lint':
      return ['lint']
    case 'any':
      return ['typecheck', 'lint', 'format', 'build', 'test', 'run', 'probe']
  }
}
