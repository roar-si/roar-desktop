import {
  MAX_FOLDED_SUMMARY_CHARS,
  chunkTranscript,
  clampSummary,
  digestText,
  digestTranscript,
  type FoldableMessage
} from '@shared/context'

/**
 * Builds the running summary that replaces folded messages in a request.
 * Pure but for the `complete` callback it is given, so it can be tested
 * without a provider and reused for any model.
 */

/** How many characters one message keeps when a fold is too large for one merge request. */
const MAX_MERGED_PARTS = 24
const PART_CHAR_LIMIT = 6_000
const PART_CONCURRENCY = 3

export type SummaryComplete = (system: string, user: string) => Promise<string>

export const SUMMARY_SYSTEM = [
  'You maintain a running summary of a conversation so an AI assistant can continue the work after the earliest messages are folded away.',
  'Carry forward everything needed to continue without the originals: the goals and preferences the user stated, decisions made, the current state, unresolved problems, exact names, paths, commands, URLs, numbers, code and tool results.',
  'Merge the previous summary with the new excerpt into one summary. Be dense, specific and organized under short headings. Omit pleasantries and repetition. Reply with the summary only.'
].join('\n\n')

/**
 * Summarizes `messages`, building on `previous` (the summary of an earlier
 * fold, if any). Large spans are summarized in parallel parts and merged. When
 * the model cannot help, a deterministic digest stands in, so a fold always
 * preserves something readable.
 */
export async function summarizeFold(
  complete: SummaryComplete,
  previous: string,
  messages: FoldableMessage[],
  contextWindow?: number
): Promise<string> {
  const chunks = chunkTranscript(messages, chunkTokens(contextWindow))
  if (chunks.length === 0) return clampSummary(previous)

  // Once a call fails, the model is unavailable for this fold: stop asking it
  // and digest the rest, rather than paying for a timeout on every part.
  let unavailable = false
  const guarded: SummaryComplete = async (system, user) => {
    if (unavailable) throw new Error('summary model unavailable')
    try {
      return await complete(system, user)
    } catch (error) {
      unavailable = true
      throw error
    }
  }

  if (chunks.length === 1) {
    const summary = await merge(guarded, previous, chunks, messages)
    return summary
  }

  const parts = await pool(chunks, PART_CONCURRENCY, async (chunk, index) => {
    const user = [
      `<conversation-part index="${index + 1}" total="${chunks.length}">`,
      chunk,
      '</conversation-part>',
      '',
      'Write the summary of this part. It will be merged with the other parts afterwards; keep every fact that matters.'
    ].join('\n')
    try {
      const raw = await guarded(SUMMARY_SYSTEM, user)
      return clampSummary(raw, PART_CHAR_LIMIT) || digestText(chunk, 4_000)
    } catch {
      return digestText(chunk, 4_000)
    }
  })

  const bounded = parts.length > MAX_MERGED_PARTS ? parts.map((part) => digestText(part, 2_000)) : parts
  if (unavailable) return fallbackSummary(previous, parts, messages)
  return merge(guarded, previous, bounded, messages)
}

function chunkTokens(contextWindow?: number): number {
  if (contextWindow === undefined || contextWindow <= 0) return 48_000
  return Math.max(6_000, Math.min(96_000, Math.floor(contextWindow * 0.35)))
}

async function merge(
  complete: SummaryComplete,
  previous: string,
  parts: string[],
  messages: FoldableMessage[]
): Promise<string> {
  const previousBlock = previous.trim().length > 0 ? `<previous-summary>\n${previous.trim()}\n</previous-summary>\n\n` : ''
  const partsBlock =
    parts.length === 1
      ? `<conversation>\n${parts[0]}\n</conversation>`
      : `<parts>\n${parts.map((part, index) => `<part index="${index + 1}">\n${part}\n</part>`).join('\n\n')}\n</parts>`
  const instruction =
    parts.length === 1
      ? 'Summarize this excerpt of the conversation, continuing the previous summary if there is one.'
      : 'Merge the previous summary (if any) and these part summaries into one running summary of everything before the current messages.'
  try {
    const raw = await complete(SUMMARY_SYSTEM, `${previousBlock}${partsBlock}\n\n${instruction}`)
    const summary = clampSummary(raw)
    if (summary.length > 0) return summary
  } catch {
    // Falls back below.
  }
  return fallbackSummary(previous, parts, messages)
}

/** The model-free stand-in: keep the previous summary and a digest of the new span. */
function fallbackSummary(previous: string, parts: string[], messages: FoldableMessage[]): string {
  const digest = parts.length === 1 ? digestText(parts[0]!, 8_000) : digestTranscript(messages)
  return clampSummary([previous.trim(), digest].filter((part) => part.length > 0).join('\n\n'), MAX_FOLDED_SUMMARY_CHARS)
}

async function pool<Item, Result>(items: Item[], size: number, run: (item: Item, index: number) => Promise<Result>): Promise<Result[]> {
  const results = new Array<Result>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await run(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}
