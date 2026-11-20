import type { ContextFold, Conversation, Message } from './schemas'
import { pathTo } from './tree'

/**
 * Context folding: the math and text helpers shared by the main process, the
 * renderer and the tests. A fold never changes `conversation.messages`; it only
 * decides which earlier messages the next request shows the model, and in what
 * summarized form.
 */

/** A chat is compacted once its assembled request reaches this many tokens. */
export const AUTO_COMPACT_TOKENS = 512_000
/** Upper bound for a running summary (roughly 4K tokens). */
export const MAX_FOLDED_SUMMARY_CHARS = 16_000
/** Recent messages never folded, so the model always sees the current exchange verbatim. */
export const RECENT_MIN_MESSAGES = 6

export interface ContextBudget {
  /** Assembled-context size at which a chat is compacted. */
  threshold: number
  /** Approximate tokens of recent messages kept unfolded. */
  keep: number
}

/**
 * The threshold is 512K tokens. For a model that reports a smaller window, it
 * is 80% of that window instead, so compaction happens before the provider
 * rejects the request.
 */
export function contextBudget(contextWindow?: number): ContextBudget {
  const threshold =
    contextWindow !== undefined && contextWindow > 0
      ? Math.max(8_000, Math.min(AUTO_COMPACT_TOKENS, Math.floor(contextWindow * 0.8)))
      : AUTO_COMPACT_TOKENS
  return {
    threshold,
    keep: Math.max(4_000, Math.min(128_000, Math.floor(threshold * 0.35)))
  }
}

/* ───────────── Estimation ───────────── */

/** Tokens in a string, erring high: ASCII at ~3.5 characters per token, other scripts per character. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  let wide = 0
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) > 0x7f) wide++
  }
  return wide + Math.ceil((text.length - wide) / 3.5)
}

export interface FoldableCall {
  name: string
  input: Record<string, unknown>
  output?: string
  isError?: boolean
  outputPath?: string
  cleared?: boolean
}

/**
 * What the model's context holds for a tool result that was cleared to make
 * room. The same text is produced when the result is cleared mid-run and every
 * time the conversation is replayed afterwards, so the request a model sees
 * stays byte-identical from turn to turn.
 */
export function clearedToolOutput(path: string): string {
  return `[This result was cleared from the context to make room. It is saved in full at ${path} — read it with read_file or search it with grep.]`
}

/** The text a tool call contributes to the model's context. */
export function modelToolOutput(call: Pick<FoldableCall, 'output' | 'outputPath' | 'cleared'>): string | undefined {
  return call.cleared && call.outputPath ? clearedToolOutput(call.outputPath) : call.output
}

export interface FoldableRound {
  text: string
  reasoning?: string
  calls: FoldableCall[]
  /** Roar's verification message back to the model, which is part of its context. */
  gate?: { message: string }
}

export interface FoldableAttachment {
  name: string
  kind: string
}

/** The fields of a stored message or request message that carry context. */
export interface FoldableMessage {
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  attachments?: FoldableAttachment[]
  rounds?: FoldableRound[]
}

/** Rough token cost of one attachment; images cost roughly as much as a page of text. */
function attachmentTokens(attachment: FoldableAttachment): number {
  if (attachment.kind === 'image') return 1_200
  if (attachment.kind === 'pdf') return 3_000
  return 1_500
}

export function estimateMessageTokens(message: FoldableMessage): number {
  let tokens = 4
  tokens += estimateTextTokens(message.content)
  if (message.reasoning) tokens += estimateTextTokens(message.reasoning)
  for (const attachment of message.attachments ?? []) tokens += attachmentTokens(attachment)
  for (const round of message.rounds ?? []) {
    tokens += estimateTextTokens(round.text)
    if (round.reasoning) tokens += estimateTextTokens(round.reasoning)
    if (round.gate) tokens += 4 + estimateTextTokens(round.gate.message)
    for (const call of round.calls) {
      tokens += estimateTextTokens(call.name) + estimateTextTokens(safeJson(call.input))
      // A cleared result costs the model only the note that replaced it.
      const output = modelToolOutput(call)
      if (output !== undefined) tokens += estimateTextTokens(output)
    }
  }
  return tokens
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/* ───────────── Folds applied to a branch ───────────── */

/** Folds whose messages all belong to this path, oldest first. */
export function foldsForPath(path: Array<Pick<Message, 'id'>>, folds: readonly ContextFold[] | undefined): ContextFold[] {
  return foldsForIds(path.map((message) => message.id), folds)
}

/** The same selection for callers that already have the path's ids. */
export function foldsForIds(ids: readonly string[], folds: readonly ContextFold[] | undefined): ContextFold[] {
  if (!folds || folds.length === 0) return []
  const present = new Set(ids)
  return folds
    .filter((fold) => fold.messageIds.length > 0 && fold.messageIds.every((id) => present.has(id)))
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt)
}

export function foldedMessageIds(folds: readonly ContextFold[]): Set<string> {
  const ids = new Set<string>()
  for (const fold of folds) for (const id of fold.messageIds) ids.add(id)
  return ids
}

export interface SessionUsage {
  /** Tokens the next request carries, with folds replacing their messages. */
  context: number
  /** Tokens the branch holds with nothing folded. */
  total: number
  /**
   * Prompt + reply tokens reported by the provider for the latest turn, when
   * that turn was a single request (no agent rounds) made after the newest
   * fold. Agent usage is a sum across tool turns, so it is not used.
   */
  reported: number
}

export function measureSession(conversation: Conversation, leafId: string | null): SessionUsage {
  const path = pathTo(conversation, leafId)
  const folds = foldsForPath(path, conversation.folds)
  const folded = foldedMessageIds(folds)

  let context = estimateTextTokens(conversation.systemPrompt)
  let total = context
  let newestFold = 0
  for (const fold of folds) {
    context += estimateTextTokens(fold.summary)
    newestFold = Math.max(newestFold, fold.createdAt)
  }
  for (const message of path) {
    const tokens = estimateMessageTokens(message)
    total += tokens
    if (!folded.has(message.id)) context += tokens
  }

  const last = path.findLast((message) => message.role === 'assistant')
  const reported =
    last &&
    (last.rounds ?? []).length === 0 &&
    last.createdAt > newestFold &&
    last.usage?.inputTokens !== undefined
      ? (last.usage.inputTokens ?? 0) + (last.usage.outputTokens ?? 0)
      : 0

  return { context: Math.max(context, reported), total, reported }
}

/* ───────────── Planning a fold ───────────── */

export interface FoldPlan {
  /** Messages to add to the fold, oldest first. */
  messageIds: string[]
  /** The fold to extend, or null to start a new one. */
  foldId: string | null
  /** Estimated tokens of the messages being folded. */
  tokens: number
}

/** A fold smaller than this is not worth a summary request. */
const MIN_FOLD_TOKENS = 1_000

/**
 * Chooses the oldest unfolded messages to fold. Recent messages (at least
 * `RECENT_MIN_MESSAGES` and roughly `keepTokens`) stay verbatim, and the
 * remaining thread starts on a user message so every provider gets a valid
 * conversation. Returns null when there is nothing worth folding.
 */
export function planFold(
  path: Message[],
  folds: readonly ContextFold[] | undefined,
  keepTokens: number,
  minRecent = RECENT_MIN_MESSAGES
): FoldPlan | null {
  if (path.length <= minRecent) return null
  const applied = foldsForPath(path, folds)
  const covered = foldedMessageIds(applied)

  // Walk back from the newest message until the kept window is large enough.
  let kept = 0
  let cut = -1
  for (let index = path.length - 1; index >= 0; index--) {
    kept += estimateMessageTokens(path[index]!)
    if (path.length - index >= minRecent && kept >= keepTokens) {
      cut = index
      break
    }
  }
  if (cut <= 0) return null

  // Start the kept thread on the user turn that opened this exchange.
  while (cut > 0 && path[cut]!.role !== 'user') cut--
  if (path[cut]!.role !== 'user') return null

  const candidates = path.slice(0, cut).filter((message) => !covered.has(message.id))
  if (candidates.length === 0) return null
  const tokens = candidates.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
  if (tokens < MIN_FOLD_TOKENS) return null

  // Extend the newest applicable fold: a branch keeps one running summary.
  const target = applied.at(-1) ?? null
  return { messageIds: candidates.map((message) => message.id), foldId: target?.id ?? null, tokens }
}

/* ───────────── Text for summaries and tools ───────────── */

/**
 * Everything a message carried, as plain text: its content, attachments, and
 * each agent step with the tool calls and results.
 */
export function messageBody(message: FoldableMessage): string {
  const parts: string[] = []
  if (message.content.trim().length > 0) parts.push(message.content)
  if (message.reasoning?.trim()) parts.push(`[reasoning]\n${message.reasoning}`)
  for (const attachment of message.attachments ?? []) parts.push(`[attachment: ${attachment.name} (${attachment.kind})]`)
  for (const round of message.rounds ?? []) {
    if (round.text.trim().length > 0) parts.push(round.text)
    if (round.gate) parts.push(`[verification]\n${round.gate.message}`)
    for (const call of round.calls) {
      parts.push(`[tool call ${call.name}] ${safeJson(call.input)}`)
      if (call.output !== undefined) parts.push(`[tool result${call.isError ? ' (error)' : ''}]\n${call.output}`)
      if (call.outputPath) parts.push(`[full tool result saved at ${call.outputPath}]`)
    }
  }
  return parts.join('\n\n')
}

/**
 * Keeps the head and tail of a long text and elides the middle. The single
 * implementation shared by summaries, context tools and command output.
 */
export function clipMiddle(text: string, max: number, note = 'characters omitted'): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n\n… ${text.length - max} ${note} …\n\n${text.slice(-half)}`
}

export function digestText(text: string, maxChars = 8_000): string {
  return clipMiddle(text.trim(), maxChars, 'characters omitted; the original is intact')
}

/**
 * Splits a span into transcript excerpts that fit a token budget. A single
 * oversized message is clipped in the middle for the summary; the original
 * stays complete in the conversation and in the context tools.
 */
export function chunkTranscript(messages: FoldableMessage[], budgetTokens: number): string[] {
  const charBudget = Math.max(2_000, Math.floor(budgetTokens * 3))
  const chunks: string[] = []
  let buffer = ''
  for (const message of messages) {
    const label = message.role === 'user' ? 'User' : 'Assistant'
    const body = messageBody(message)
    let block = `### ${label}\n${body.length > 0 ? body : '(no text)'}`
    if (block.length > charBudget) block = clipMiddle(block, charBudget, 'characters omitted; the original is intact')
    if (buffer.length > 0 && buffer.length + block.length + 2 > charBudget) {
      chunks.push(buffer)
      buffer = ''
    }
    buffer = buffer.length > 0 ? `${buffer}\n\n${block}` : block
  }
  if (buffer.length > 0) chunks.push(buffer)
  return chunks
}

/** A deterministic, model-free summary of a span: one compact line per message. */
export function digestTranscript(messages: FoldableMessage[], maxChars = 12_000): string {
  const lines: string[] = []
  for (const message of messages) {
    const body = messageBody(message).replace(/\s+/g, ' ').trim()
    lines.push(`- ${message.role === 'user' ? 'User' : 'Assistant'}: ${body.slice(0, 600)}${body.length > 600 ? '…' : ''}`)
  }
  return clipMiddle(lines.join('\n'), maxChars)
}

export function clampSummary(text: string, max = MAX_FOLDED_SUMMARY_CHARS): string {
  const clean = text.trim()
  return clean.length > max ? `${clean.slice(0, max)}\n[… summary truncated]` : clean
}

/* ───────────── Session recap ───────────── */

/**
 * The most recent part of a session, rendered for the recap prompt. Reasoning
 * is left out: a recap is about the work, not the model's inner monologue.
 * Running summaries of folded spans open it, so a long session is recapped
 * from everything it covered, not only the turns still shown verbatim.
 */
export function recapTranscript(messages: FoldableMessage[], folded: string[] = [], maxChars = 16_000): string {
  const blocks: string[] = []
  const summary = folded
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .join('\n\n')
  if (summary.length > 0) {
    const block = `### Earlier summary\n${summary}`
    blocks.push(block.length > maxChars ? clipMiddle(block, maxChars) : block)
  }
  let used = blocks.reduce((sum, block) => sum + block.length, 0)
  const recent: string[] = []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const body = messageBody({ ...message, reasoning: undefined }).replace(/\s+/g, ' ').trim()
    if (body.length === 0) continue
    const block = `### ${message.role === 'user' ? 'User' : 'Assistant'}\n${body.slice(0, 2_000)}`
    if (recent.length > 0 && used + block.length + 2 > maxChars) break
    recent.unshift(block)
    used += block.length + 2
  }
  return [...blocks, ...recent].join('\n\n')
}

/** One clean line from whatever the model wrote. */
export function cleanRecap(raw: string): string {
  const first = raw.split(/\r?\n/).find((candidate) => candidate.trim().length > 0) ?? ''
  const line = first
    .trim()
    .replace(/^[-*•]+\s*/, '')
    .replace(/^[*_`~]+\s*/, '')
    .replace(/^(session\s+)?(recap|summary)\s*[:—-]\s*/i, '')
    .replace(/^[*_`~]+\s*/, '')
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[*_`~]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220)
    .trim()
  return line
}
