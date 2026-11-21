import { clearedToolOutput, estimateTextTokens } from '@shared/context'
import { resultImages, type NormalizedMessage, type StreamRequest, type ToolResult } from '../providers/types'

/** What one image in a request is counted as (a screenshot costs roughly this much on current models). */
export const IMAGE_TOKENS = 1_600

/**
 * Tool-result clearing: the lightest form of context compaction. An agent run
 * resends everything it has done on every step, so a long run eventually
 * outgrows the model's window. Before that happens, the oldest tool results
 * are replaced by a note naming the file that holds each in full. The calls
 * themselves (tool, arguments) stay, the conversation keeps its structure, and
 * the model can read back anything it still needs with its ordinary file tools.
 *
 * Clearing is a decision about space, not relevance: it only runs when a
 * request nears the threshold, takes the oldest results first, never touches
 * the newest rounds (the model is working from those), and frees well below
 * the threshold so it happens rarely — each clearing rewrites earlier history,
 * which costs the provider's prompt cache from that point.
 */

/** Newest tool rounds that are never cleared. */
export const KEEP_RECENT_TOOL_ROUNDS = 3
/** Results shorter than this are left alone; the note replacing them would save little. */
export const MIN_CLEARABLE_CHARS = 1_000
/** Clearing frees space down to this fraction of the threshold. */
export const CLEAR_TARGET_RATIO = 0.6

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

function messageTokens(message: NormalizedMessage): number {
  if (message.role === 'tool') {
    return message.results.reduce((sum, result) => sum + 8 + estimateTextTokens(result.name) + estimateTextTokens(result.output) + resultImages(result).length * IMAGE_TOKENS, 0)
  }
  let tokens = 4
  // A native turn holds everything the provider will be sent back (reasoning included).
  if (message.native) tokens += estimateTextTokens(safeJson(message.native.data))
  else {
    tokens += estimateTextTokens(message.content)
    for (const call of message.toolCalls ?? []) tokens += estimateTextTokens(call.name) + estimateTextTokens(safeJson(call.input))
  }
  for (const attachment of message.attachments) {
    if (attachment.meta.kind === 'image') tokens += 1_200
    else if (attachment.meta.kind === 'pdf') tokens += Math.max(3_000, Math.ceil(attachment.data.length / 40))
    else tokens += Math.ceil(attachment.data.length / 3.5)
  }
  return tokens
}

/** Tokens a request will carry, erring high (the same estimate folding uses). */
export function estimateRequestTokens(request: StreamRequest): number {
  let tokens = estimateTextTokens(request.system)
  if (request.tools && request.tools.length > 0) tokens += estimateTextTokens(safeJson(request.tools))
  for (const message of request.messages) tokens += messageTokens(message)
  return tokens
}

export interface ClearingOptions {
  /** Request size at which clearing starts. */
  threshold: number
  /** Request size clearing aims for. */
  target: number
  keepRecent?: number
  minChars?: number
  /** Writes a result to a file and returns the path (used when it has none yet). */
  save: (result: ToolResult) => Promise<string>
  /** Told about a result that could not be saved; it is left in place. */
  onSaveError?: (result: ToolResult, error: unknown) => void
}

export interface ClearingResult {
  /** The results that now carry a note, oldest first. */
  cleared: ToolResult[]
  tokensBefore: number
  tokensAfter: number
}

/**
 * Clears the oldest eligible tool results in place when the request is at or
 * over the threshold. Returns null when nothing needed doing. Only results
 * with a `ref` are eligible, because a clearing has to be recorded in the
 * conversation for every later request to send the same note.
 */
export async function clearOldToolResults(request: StreamRequest, options: ClearingOptions): Promise<ClearingResult | null> {
  const tokensBefore = estimateRequestTokens(request)
  if (tokensBefore < options.threshold) return null

  const keepRecent = options.keepRecent ?? KEEP_RECENT_TOOL_ROUNDS
  const minChars = options.minChars ?? MIN_CLEARABLE_CHARS
  const toolTurns = request.messages.filter((message): message is Extract<NormalizedMessage, { role: 'tool' }> => message.role === 'tool')
  const eligibleTurns = toolTurns.slice(0, Math.max(0, toolTurns.length - keepRecent))

  const cleared: ToolResult[] = []
  let estimate = tokensBefore
  for (const turn of eligibleTurns) {
    for (const result of turn.results) {
      if (estimate <= options.target) break
      const images = resultImages(result).length
      // A short result is still worth clearing when it carries images.
      if (!result.ref || result.cleared || (result.output.length < minChars && images === 0)) continue
      let path = result.outputPath
      if (!path) {
        try {
          path = await options.save(result)
        } catch (error) {
          options.onSaveError?.(result, error)
          continue
        }
      }
      const note = clearedToolOutput(path)
      estimate -= estimateTextTokens(result.output) - estimateTextTokens(note) + images * IMAGE_TOKENS
      result.output = note
      result.outputPath = path
      result.cleared = true
      cleared.push(result)
    }
    if (estimate <= options.target) break
  }
  return { cleared, tokensBefore, tokensAfter: estimate }
}
