import type { Attachment, ChatParams, FinishReason, ModelInfo, ProviderProtocol, Usage } from '@shared/schemas'
import type { ResolvedProvider } from '../store/config'

export interface LoadedAttachment {
  meta: Attachment
  data: Buffer
}

/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolCallRequest {
  id: string
  name: string
  input: Record<string, unknown>
  /** Set when the model's arguments were not a JSON object; `input` is then empty. */
  invalidArguments?: string
}

export interface ToolResult {
  id: string
  name: string
  output: string
  isError: boolean
}

/**
 * An assistant turn exactly as the provider produced it (Anthropic content
 * blocks with thinking signatures, Gemini parts with thought signatures, the
 * OpenAI assistant message). Within one agent run these must be sent back
 * verbatim; an adapter ignores a turn recorded by a different protocol.
 */
export interface NativeTurn {
  protocol: ProviderProtocol
  data: unknown
}

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
  attachments: LoadedAttachment[]
  /** Assistant only: tools the model called at the end of this turn. */
  toolCalls?: ToolCallRequest[]
  native?: NativeTurn
}

/** The results of the tool calls in the preceding assistant turn. */
export interface ToolTurn {
  role: 'tool'
  results: ToolResult[]
}

export type NormalizedMessage = ChatTurn | ToolTurn

export interface StreamRequest {
  modelId: string
  /** Capability metadata when the model came from the provider's model list. */
  model: ModelInfo | undefined
  system: string
  messages: NormalizedMessage[]
  params: ChatParams
  tools?: ToolDefinition[]
}

export type StreamEmit = (
  event: { type: 'text'; delta: string } | { type: 'reasoning'; delta: string } | { type: 'usage'; usage: Usage }
) => void

export interface StreamResult {
  finishReason: FinishReason
  detail?: string
  /** Tools the model wants run before it continues. */
  toolCalls?: ToolCallRequest[]
  /** This turn in the provider's own format, for continuing the same run. */
  native?: NativeTurn
}

/** Parses tool-call arguments delivered as a JSON string. */
export function parseToolArguments(raw: string): { input: Record<string, unknown>; invalidArguments?: string } {
  if (raw.trim() === '') return { input: {} }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return { input: parsed as Record<string, unknown> }
  } catch {
    // Reported to the model below so it can retry with valid JSON.
  }
  return { input: {}, invalidArguments: raw }
}

export interface AdapterContext {
  provider: ResolvedProvider
  fetch: typeof fetch
  signal: AbortSignal
}

export interface ProviderAdapter {
  stream(context: AdapterContext, request: StreamRequest, emit: StreamEmit): Promise<StreamResult>
  listModels(context: AdapterContext): Promise<ModelInfo[]>
}

/** A failure whose message is meant for the user. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'APIUserAbortError')
}

/** Text files are inlined ahead of the user's own words, each clearly delimited. */
export function textWithInlinedFiles(message: ChatTurn): string {
  const files = message.attachments
    .filter((attachment) => attachment.meta.kind === 'text')
    .map((attachment) => `<file name="${attachment.meta.name}">\n${attachment.data.toString('utf8')}\n</file>`)
  if (files.length === 0) return message.content
  return message.content.length > 0 ? `${files.join('\n\n')}\n\n${message.content}` : files.join('\n\n')
}

export function parseExtraBody(provider: ResolvedProvider): Record<string, unknown> {
  if (provider.extraBody.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(provider.extraBody)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Validated on save; an unparsable value here means the file was edited by hand.
  }
  throw new ProviderError('This provider\'s "extra body" setting is not a valid JSON object.')
}
