import type { Attachment, ChatParams, FinishReason, ModelInfo, Usage } from '@shared/schemas'
import type { ResolvedProvider } from '../store/config'

export interface LoadedAttachment {
  meta: Attachment
  data: Buffer
}

export interface NormalizedMessage {
  role: 'user' | 'assistant'
  content: string
  attachments: LoadedAttachment[]
}

export interface StreamRequest {
  modelId: string
  /** Capability metadata when the model came from the provider's model list. */
  model: ModelInfo | undefined
  system: string
  messages: NormalizedMessage[]
  params: ChatParams
}

export type StreamEmit = (
  event: { type: 'text'; delta: string } | { type: 'reasoning'; delta: string } | { type: 'usage'; usage: Usage }
) => void

export interface StreamResult {
  finishReason: FinishReason
  detail?: string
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
export function textWithInlinedFiles(message: NormalizedMessage): string {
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
