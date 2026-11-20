import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import { clipMiddle } from '@shared/context'
import type { ToolDefinition } from '../providers/types'
import type { ToolOutcome } from './index'
import { bool, int, object, str } from './toolSchema'

/**
 * Context tools: the folded originals of a conversation, as the agent sees
 * them. The renderer keeps every message; the folded span is archived before a
 * request is assembled and offered to the model here, so folding is never
 * destructive and the agent can read or search what a summary replaced.
 */

export interface FoldArchiveMessage {
  id: string
  role: 'user' | 'assistant'
  /** The message's full text, attachments and tool steps. */
  body: string
}

export interface FoldArchive {
  id: string
  summary: string
  /** Estimated tokens of the original messages. */
  tokens: number
  messageIds: string[]
  messages: FoldArchiveMessage[]
}

export const foldInputs = {
  unfold_context: z.object({
    fold: z.string().min(1).optional(),
    offset: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).optional()
  }),
  search_context: z.object({
    query: z.string().min(1),
    fold: z.string().min(1).optional(),
    regex: z.boolean().optional(),
    case_insensitive: z.boolean().optional(),
    context_chars: z.number().int().min(0).optional(),
    head_limit: z.number().int().min(1).optional()
  })
} as const
export type FoldToolName = keyof typeof foldInputs

export function foldDefinitions(): ToolDefinition[] {
  return [
    {
      name: 'unfold_context',
      description:
        'Read earlier messages of this conversation that were folded into a summary. Returns the original messages in full, oldest first, numbered and paged with offset and limit. The ids shown in the folded-context summary select a span when several exist.',
      parameters: object(
        {
          fold: str('Fold id to read. Omit to read every folded message in order.'),
          offset: int('1-based message to start from (default 1).'),
          limit: int('Messages to return (default 40, maximum 200).')
        },
        []
      )
    },
    {
      name: 'search_context',
      description:
        'Search every folded message of this conversation, including tool calls and their output. Returns one snippet per matching message with its fold and position. query is plain text unless regex is true.',
      parameters: object(
        {
          query: str('Text to find, or a regular expression when regex is true.'),
          fold: str('Only search this fold id.'),
          regex: bool('Treat query as a JavaScript regular expression.'),
          case_insensitive: bool('Ignore case.'),
          context_chars: int('Characters of context around each match (default 160).'),
          head_limit: int('Maximum matching messages to return (default 100).')
        },
        ['query']
      )
    }
  ]
}

const MAX_UNFOLD_MESSAGES = 200
/**
 * Characters of originals one call returns, and of snippets one search returns,
 * unless the caller passes the run's own result budget. Larger spans are read
 * page by page.
 */
const DEFAULT_BUDGET_CHARS = 120_000
/** How long a model-supplied regular expression may run before its worker is stopped. */
const REGEX_TIMEOUT_MS = 2_000

function select(foldId: string | undefined, archives: FoldArchive[] | undefined): FoldArchive[] {
  const all = archives ?? []
  return foldId ? all.filter((archive) => archive.id === foldId) : all
}

function missing(foldId: string | undefined): ToolOutcome {
  return foldId
    ? { output: `No folded span has the id ${foldId}.`, isError: true }
    : { output: 'No earlier messages of this conversation are folded right now.', isError: false }
}

type UnfoldInput = z.infer<typeof foldInputs.unfold_context>
type SearchInput = z.infer<typeof foldInputs.search_context>

function unfold(args: UnfoldInput, archives: FoldArchive[] | undefined, budget: number, whole: boolean): ToolOutcome {
  const selected = select(args.fold, archives)
  if (selected.length === 0) return missing(args.fold)
  const messages = selected.flatMap((archive) => archive.messages)
  const offset = args.offset ?? 1
  const limit = Math.min(args.limit ?? 40, MAX_UNFOLD_MESSAGES)
  if (offset > messages.length) {
    return { output: `The folded context has ${messages.length} messages; offset ${offset} is past the end.`, isError: false }
  }
  // Respect both the message count and the character budget, so one call never
  // returns an unbounded body. A message larger than the whole budget is
  // returned alone and whole when the caller saves long results to a file
  // (`whole`); otherwise it is trimmed in the middle.
  const page: FoldArchiveMessage[] = []
  let chars = 0
  let trimmed = 0
  for (let index = offset - 1; index < messages.length && page.length < limit; index++) {
    const message = messages[index]!
    if (message.body.length > budget && whole) {
      if (page.length === 0) page.push(message)
      break
    }
    const body =
      message.body.length > budget ? (trimmed++, clipMiddle(message.body, budget, 'characters omitted; the original is intact')) : message.body
    if (page.length > 0 && chars + body.length > budget) break
    page.push({ ...message, body })
    chars += body.length
  }
  const blocks = page.map((message, index) => `[${offset + index}/${messages.length}] ${message.role} (${message.id})\n${message.body}`)
  const count = `${messages.length} folded message${messages.length === 1 ? '' : 's'}`
  const header =
    trimmed === 0
      ? `${count} restored in full, oldest first.`
      : `${count} restored, oldest first. ${trimmed} message${trimmed === 1 ? ' is' : 's are'} longer than ${budget} characters and trimmed in the middle; the originals are intact in the conversation.`
  const nextOffset = offset + page.length
  const footer = nextOffset <= messages.length ? `\n\nContinue with offset ${nextOffset}.` : ''
  return { output: `${header}\n\n${blocks.join('\n\n')}${footer}`, isError: false }
}

interface MatchSpan {
  index: number
  length: number
}

type RegexResult =
  | { ok: true; spans: Array<MatchSpan | null> }
  | { ok: false; reason: 'invalid' | 'timeout'; detail: string }

/**
 * The regular expression runs in its own thread, so a pattern that backtracks
 * catastrophically cannot block the main process: the worker is terminated and
 * the model gets the timeout instead of a frozen app.
 */
const REGEX_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const { pattern, flags, bodies } = workerData
let expression = null
try {
  expression = new RegExp(pattern, flags)
} catch (error) {
  parentPort.postMessage({ ok: false, reason: 'invalid', detail: String((error && error.message) || error) })
}
if (expression) {
  const spans = bodies.map((body) => {
    expression.lastIndex = 0
    const found = expression.exec(body)
    return found ? { index: found.index, length: found[0].length } : null
  })
  parentPort.postMessage({ ok: true, spans })
}
`

function runRegex(pattern: string, flags: string, bodies: string[]): Promise<RegexResult> {
  return new Promise((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(REGEX_WORKER_SOURCE, { eval: true, workerData: { pattern, flags, bodies } })
    } catch (error) {
      resolve({ ok: false, reason: 'invalid', detail: error instanceof Error ? error.message : String(error) })
      return
    }
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: RegexResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      void worker.terminate()
      resolve(result)
    }
    timer = setTimeout(
      () => finish({ ok: false, reason: 'timeout', detail: `stopped after ${REGEX_TIMEOUT_MS} ms` }),
      REGEX_TIMEOUT_MS
    )
    timer.unref()
    worker.once('message', (message: RegexResult) => finish(message))
    worker.once('error', (error) =>
      finish({ ok: false, reason: 'invalid', detail: error instanceof Error ? error.message : String(error) })
    )
    worker.once('exit', (code) =>
      finish({ ok: false, reason: 'invalid', detail: `the regular expression thread exited with code ${code}` })
    )
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Plain text is searched without a model-supplied regular expression, so it is
 * always linear. Lowercasing can change a string's length (a few characters map
 * to two), so those messages are matched with a case-insensitive literal
 * instead of an index into the folded copy.
 */
function plainSpans(bodies: string[], query: string, caseInsensitive: boolean): Array<MatchSpan | null> {
  const literal = caseInsensitive ? new RegExp(escapeRegExp(query), 'i') : null
  return bodies.map((body) => {
    if (!caseInsensitive) {
      const index = body.indexOf(query)
      return index === -1 ? null : { index, length: query.length }
    }
    const lowered = body.toLowerCase()
    const needle = query.toLowerCase()
    if (lowered.length === body.length) {
      const index = lowered.indexOf(needle)
      return index === -1 ? null : { index, length: query.length }
    }
    const found = literal!.exec(body)
    return found ? { index: found.index, length: found[0].length } : null
  })
}

function describeMatches(
  count: number,
  query: string,
  archives: FoldArchive[],
  found: Array<{ archive: FoldArchive; index: number; span: MatchSpan }>,
  limit: number,
  contextChars: number,
  budget: number
): ToolOutcome {
  if (count === 0) {
    const messages = archives.reduce((sum, archive) => sum + archive.messages.length, 0)
    return { output: `No match for "${query}" in ${messages} folded messages.`, isError: false }
  }

  const matches: string[] = []
  let chars = 0
  let total = 0
  for (const { archive, index, span } of found) {
    total++
    if (matches.length >= limit || chars >= budget) continue
    const message = archive.messages[index]!
    const start = Math.max(0, span.index - contextChars)
    const end = Math.min(message.body.length, span.index + span.length + contextChars)
    const snippet = message.body.slice(start, end).replace(/\s+/g, ' ').trim()
    const block = `[fold ${archive.id} · message ${index + 1}/${archive.messages.length} · ${message.role}]\n${start > 0 ? '…' : ''}${snippet}${end < message.body.length ? '…' : ''}`
    // Snippets stop at the character budget too, so a search over a very large
    // fold cannot return megabytes; every match is still counted below.
    if (matches.length > 0 && chars + block.length > budget) continue
    matches.push(block)
    chars += block.length
  }

  const shown = matches.length < total
    ? matches.length < limit
      ? `\n\n${total - matches.length} more matched; narrow the query or lower context_chars to see them here.`
      : `\n\n${total - matches.length} more matched; raise head_limit or narrow the query.`
    : ''
  return { output: `${total} matching message${total === 1 ? '' : 's'}.\n\n${matches.join('\n\n')}${shown}`, isError: false }
}

async function search(args: SearchInput, archives: FoldArchive[] | undefined, budget: number): Promise<ToolOutcome> {
  const selected = select(args.fold, archives)
  if (selected.length === 0) return missing(args.fold)
  const expressions: Array<{ archive: FoldArchive; index: number; body: string }> = []
  for (const archive of selected) {
    for (let index = 0; index < archive.messages.length; index++) {
      const message = archive.messages[index]!
      expressions.push({ archive, index, body: message.body })
    }
  }

  const limit = Math.min(args.head_limit ?? 100, 500)
  const contextChars = Math.min(args.context_chars ?? 160, 5_000)

  let spans: Array<MatchSpan | null>
  if (args.regex) {
    const result = await runRegex(args.query, args.case_insensitive ? 'gi' : 'g', expressions.map((entry) => entry.body))
    if (!result.ok) {
      return {
        output:
          result.reason === 'invalid'
            ? `Invalid regular expression: ${result.detail}`
            : `The regular expression was ${result.detail} without finishing; the pattern backtracks too much for the folded text. Simplify it or search for plain text.`,
        isError: true
      }
    }
    spans = result.spans
  } else {
    spans = plainSpans(expressions.map((entry) => entry.body), args.query, args.case_insensitive ?? false)
  }
  const found: Array<{ archive: FoldArchive; index: number; span: MatchSpan }> = []
  let count = 0
  for (let position = 0; position < expressions.length; position++) {
    const span = spans[position]
    if (!span) continue
    count++
    found.push({ ...expressions[position]!, span })
  }
  return describeMatches(count, args.query, selected, found, limit, contextChars, budget)
}

/** How a fold tool sizes its result: the character budget, and whether a long result is saved to a file. */
export interface FoldToolBudget {
  chars: number
  /** The caller keeps complete results in a file, so one oversized message can be returned whole. */
  savesLongResults: boolean
}

const DEFAULT_FOLD_BUDGET: FoldToolBudget = { chars: DEFAULT_BUDGET_CHARS, savesLongResults: false }

export function executeFoldTool(
  name: 'unfold_context',
  input: UnfoldInput,
  archives: FoldArchive[] | undefined,
  budget?: FoldToolBudget
): Promise<ToolOutcome>
export function executeFoldTool(
  name: 'search_context',
  input: SearchInput,
  archives: FoldArchive[] | undefined,
  budget?: FoldToolBudget
): Promise<ToolOutcome>
export async function executeFoldTool(
  name: FoldToolName,
  input: UnfoldInput | SearchInput,
  archives: FoldArchive[] | undefined,
  budget: FoldToolBudget = DEFAULT_FOLD_BUDGET
): Promise<ToolOutcome> {
  return name === 'unfold_context'
    ? unfold(input as UnfoldInput, archives, budget.chars, budget.savesLongResults)
    : search(input as SearchInput, archives, budget.chars)
}

/**
 * A written summary is model output: a literal closing tag inside it would end
 * the block early and turn the rest of the summary into context. Tag-shaped
 * names are escaped; nothing else about the text changes.
 */
function escapeBlockTags(text: string): string {
  // A tag followed by whitespace, a slash, a closing bracket or the end of the
  // text is one the parser would honour; only those are escaped.
  return text.replace(/<\/?(summary|folded-context)(?=[\s/>]|$)/gi, (match) => `&lt;${match.slice(1)}`)
}

/**
 * The block appended to the system prompt in place of the folded messages. It
 * states what the summaries replace and how to get the originals back; it adds
 * no rules of its own. The tool sentence appears only when the tools are
 * offered, which is agent mode with folds.
 */
export function foldSystemBlock(archives: FoldArchive[], toolsAvailable: boolean): string {
  if (archives.length === 0) return ''
  const lines = [
    '<folded-context>',
    'Earlier messages of this conversation are folded: each summary below stands in for the messages it names. The complete originals are kept in the conversation.',
    ''
  ]
  for (const archive of archives) {
    lines.push(
      `<summary fold="${archive.id}" messages="${archive.messages.length}" tokens="${archive.tokens}">`,
      escapeBlockTags(archive.summary),
      '</summary>',
      ''
    )
  }
  if (toolsAvailable) {
    lines.push(
      'Call unfold_context to read a span in full, and search_context to search across folded messages. Both also return the text of text attachments that were folded with their message.'
    )
  }
  lines.push('</folded-context>')
  return lines.join('\n')
}
