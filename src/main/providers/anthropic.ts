import { createHash, type Hash } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import type { FinishReason, ModelInfo, ReasoningEffort } from '@shared/schemas'
import { asRecord, tokenCount } from './http'
import {
  resultImages,
  ProviderError,
  nativeFor,
  nativeTurn,
  parseExtraBody,
  textWithInlinedFiles,
  type AdapterContext,
  type NativeTurn,
  type NormalizedMessage,
  type ProviderAdapter,
  type StreamEmit,
  type StreamRequest,
  type StreamResult
} from './types'

/** The Anthropic Messages API, through the official SDK. */

type Effort = Exclude<ReasoningEffort, 'default'>
type ImageMediaType = Anthropic.Base64ImageSource['media_type']

const EFFORT_LEVELS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Thinking budgets for models that predate adaptive thinking. */
const LEGACY_BUDGET: Record<Effort, number> = { low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768 }

/** Used when the model's own output ceiling is unknown. */
const FALLBACK_MAX_TOKENS = 8192
/** Generous default that keeps long answers from being cut off mid-thought. */
const PREFERRED_MAX_TOKENS = 64000

const OFFICIAL_HOST = 'api.anthropic.com'

function isOfficialHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === OFFICIAL_HOST
  } catch {
    return false
  }
}

export function createAnthropicClient(context: AdapterContext): Anthropic {
  const { provider } = context
  // The SDK appends `/v1/...` itself; tolerate a base URL that already ends in /v1.
  const baseURL = provider.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
  const key = provider.apiKey.trim()

  // With no explicit key the SDK would fall back to credentials found on this
  // machine (environment variables, `ant` login profiles) and could send them
  // to a third-party endpoint. A key is therefore always passed; when the
  // provider has none, the Authorization header is explicitly omitted so the
  // request carries no credential at all (custom headers may still add one).
  const authHeaders: Record<string, string | null> = key
    ? isOfficialHost(baseURL)
      ? {}
      : // Anthropic-compatible gateways commonly authenticate with x-api-key.
        { 'x-api-key': key }
    : { authorization: null }

  return new Anthropic({
    apiKey: key || 'unused',
    baseURL,
    defaultHeaders: { ...authHeaders, ...provider.headers },
    fetch: context.fetch,
    maxRetries: 2
  })
}

/**
 * Prefix fingerprints of native turns, keyed by the request message built for
 * each. Undefined means the turn carries none and cannot be verified.
 */
type Bindings = WeakMap<Anthropic.MessageParam, string | undefined>

function toMessageParam(message: NormalizedMessage, native: NativeTurn | undefined, bindings: Bindings): Anthropic.MessageParam {
  if (message.role === 'tool') {
    return {
      role: 'user',
      content: message.results.map(
        (result): Anthropic.ToolResultBlockParam => {
          const text = result.output.length > 0 ? result.output : '(no output)'
          const images = resultImages(result)
          return {
            type: 'tool_result',
            tool_use_id: result.id,
            // Images travel inside the result itself, after its text.
            content:
              images.length === 0
                ? text
                : [
                    { type: 'text', text },
                    ...images.map((image): Anthropic.ImageBlockParam => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data.toString('base64') } }))
                  ],
            ...(result.isError ? { is_error: true } : {})
          }
        }
      )
    }
  }
  const text = textWithInlinedFiles(message)
  if (message.role === 'assistant') {
    if (native) {
      const param: Anthropic.MessageParam = { role: 'assistant', content: native.data as Anthropic.ContentBlockParam[] }
      bindings.set(param, native.prefix)
      return param
    }
    if (!message.toolCalls || message.toolCalls.length === 0) return { role: 'assistant', content: text }
    const blocks: Anthropic.ContentBlockParam[] = text.length > 0 ? [{ type: 'text', text }] : []
    for (const call of message.toolCalls) blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input })
    return { role: 'assistant', content: blocks }
  }
  const blocks: Anthropic.ContentBlockParam[] = []
  for (const attachment of message.attachments) {
    const data = attachment.data.toString('base64')
    if (attachment.meta.kind === 'image') {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: attachment.meta.mimeType as ImageMediaType, data }
      })
    } else if (attachment.meta.kind === 'pdf') {
      blocks.push({
        type: 'document',
        title: attachment.meta.name,
        source: { type: 'base64', media_type: 'application/pdf', data }
      })
    }
  }
  if (blocks.length === 0) return { role: 'user', content: text }
  if (text.length > 0) blocks.push({ type: 'text', text })
  return { role: 'user', content: blocks }
}

function asBlocks(content: Anthropic.MessageParam['content']): Anthropic.ContentBlockParam[] {
  return typeof content === 'string' ? (content.length > 0 ? [{ type: 'text', text: content }] : []) : content
}

/**
 * Tool results travel in a user turn, so a user prompt that follows them (a
 * reply that was stopped mid-run, then a new question) would form two user
 * turns in a row. They are merged into one, results first, as the API expects.
 */
function hasToolResult(message: Anthropic.MessageParam): boolean {
  return typeof message.content !== 'string' && message.content.some((block) => block.type === 'tool_result')
}

function toMessageParams(context: AdapterContext, input: StreamRequest, bindings: Bindings): Anthropic.MessageParam[] {
  const merged: Anthropic.MessageParam[] = []
  const params = input.messages.map((message) =>
    toMessageParam(message, message.role === 'tool' ? undefined : nativeFor(message, 'anthropic', context, input), bindings)
  )
  for (const message of params) {
    const previous = merged.at(-1)
    if (previous && previous.role === message.role && (hasToolResult(previous) || hasToolResult(message))) {
      previous.content = [...asBlocks(previous.content), ...asBlocks(message.content)]
    } else {
      merged.push(message)
    }
  }
  return merged
}

/** Converts response blocks into request blocks for continuing the same turn. */
function nativeBlocks(content: Anthropic.ContentBlock[]): Anthropic.ContentBlockParam[] {
  const blocks: Anthropic.ContentBlockParam[] = []
  for (const block of content) {
    if (block.type === 'text') blocks.push({ type: 'text', text: block.text })
    else if (block.type === 'thinking') blocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature })
    else if (block.type === 'redacted_thinking') blocks.push({ type: 'redacted_thinking', data: block.data })
    else if (block.type === 'tool_use') blocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input })
  }
  return blocks
}

/* ───────────── Thinking-block binding ───────────── */

function isThinking(block: Anthropic.ContentBlockParam): boolean {
  return block.type === 'thinking' || block.type === 'redacted_thinking'
}

/**
 * A running fingerprint of a request prefix, as the Messages API binds a
 * thinking block to it: the system prompt, the tools as a name-sorted set, and
 * every earlier message. Thinking blocks themselves are not part of a prefix,
 * so removing them never changes a fingerprint.
 */
class PrefixHash {
  private readonly hash: Hash

  constructor(system: Anthropic.MessageStreamParams['system'], tools: Anthropic.MessageStreamParams['tools']) {
    // Toolsets carry no name; their type identifies them.
    const key = (tool: Anthropic.ToolUnion): string => ('name' in tool && typeof tool.name === 'string' ? tool.name : tool.type)
    const sorted = [...(tools ?? [])].sort((a, b) => key(a).localeCompare(key(b)))
    this.hash = createHash('sha256').update(JSON.stringify({ system: system ?? null, tools: sorted }))
  }

  add(message: Anthropic.MessageParam): void {
    const content = typeof message.content === 'string' ? message.content : message.content.filter((block) => !isThinking(block))
    this.hash.update('\n').update(JSON.stringify({ role: message.role, content }))
  }

  digest(): string {
    return this.hash.copy().digest('hex')
  }
}

/** The fingerprint a turn produced by this request is bound to. */
export function anthropicPrefix(body: Anthropic.MessageStreamParams): string {
  const hash = new PrefixHash(body.system, body.tools)
  for (const message of body.messages) hash.add(message)
  return hash.digest()
}

/**
 * Current models accept a replayed thinking block only while everything
 * before it is unchanged (the system prompt, the tools, every earlier message);
 * a block replayed after an edit is rejected. Each replayed block is checked
 * against the fingerprint recorded when it was produced. From the first block
 * that no longer matches (the system prompt or tools changed, a fold or a
 * cleared tool result rewrote history) every thinking block is left out: a
 * trailing run of removed blocks keeps the request valid, and because the
 * check is a pure function of what is sent, every later request leaves out the
 * same blocks and keeps the same prefix.
 */
function keepBoundThinking(body: Anthropic.MessageStreamParams, bindings: Bindings): { kept: number; dropped: number } {
  const hash = new PrefixHash(body.system, body.tools)
  let broken = false
  let kept = 0
  let dropped = 0
  body.messages = body.messages.map((message) => {
    let sent = message
    if (message.role === 'assistant' && typeof message.content !== 'string' && message.content.some(isThinking)) {
      if (!broken) {
        const expected = bindings.get(message)
        if (expected === undefined || expected !== hash.digest()) broken = true
      }
      const count = message.content.filter(isThinking).length
      if (broken) {
        const content = message.content.filter((block) => !isThinking(block))
        sent = { role: 'assistant', content: content.length > 0 ? content : [{ type: 'text', text: '(no response text)' }] }
        dropped += count
      } else {
        kept += count
      }
    }
    hash.add(sent)
    return sent
  })
  return { kept, dropped }
}

export function buildAnthropicParams(context: AdapterContext, input: StreamRequest): Anthropic.MessageStreamParams {
  const { params, model } = input
  const effort = params.reasoningEffort === 'default' ? null : params.reasoningEffort

  const maxTokens =
    params.maxTokens ?? (model?.maxOutputTokens ? Math.min(model.maxOutputTokens, PREFERRED_MAX_TOKENS) : FALLBACK_MAX_TOKENS)

  const bindings: Bindings = new WeakMap()
  const body: Anthropic.MessageStreamParams = {
    model: input.modelId,
    max_tokens: maxTokens,
    messages: toMessageParams(context, input, bindings)
  }
  if (input.system.trim().length > 0) body.system = input.system
  if (input.tools && input.tools.length > 0) {
    body.tools = input.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters as Anthropic.Tool.InputSchema
    }))
  }

  // Temperature and top-p are deliberately not sent: the Messages API version
  // this SDK speaks (2026-10-21) rejects sampling parameters on every model.
  // A compatible gateway that still wants them can receive them through the
  // provider's "extra body" setting.

  const knowsCapabilities = model?.adaptiveThinking !== undefined || model?.budgetThinking !== undefined
  if (model?.adaptiveThinking === true || (!knowsCapabilities && effort !== null)) {
    // Current models think adaptively; without `display: summarized` the
    // reasoning text arrives empty and the UI would show a silent pause.
    body.thinking = { type: 'adaptive', display: 'summarized' }
  } else if (model?.budgetThinking === true && effort !== null && maxTokens > 2048) {
    body.thinking = { type: 'enabled', budget_tokens: Math.max(1024, Math.min(LEGACY_BUDGET[effort], maxTokens - 1024)) }
  }

  const effortSupported = model?.effortLevels ? model.effortLevels.includes(effort ?? '') : !knowsCapabilities
  if (effort !== null && effortSupported) body.output_config = { effort }

  // An agent run resends the whole conversation on every step. Automatic
  // caching moves the cache breakpoint to the newest block, so each step pays
  // only for what it appended. Compatible gateways may not know the field, so
  // it is sent to Anthropic's own API only (a gateway can get it via extra body).
  if (isOfficialHost(context.provider.baseUrl)) body.cache_control = { type: 'ephemeral' }

  const final = { ...body, ...parseExtraBody(context.provider) } as Anthropic.MessageStreamParams
  const { kept, dropped } = keepBoundThinking(final, bindings)
  if (dropped > 0) {
    context.log?.info(`anthropic: sent ${kept} earlier thinking block(s); left out ${dropped} whose conversation prefix has changed since`)
  }
  return final
}

function finishFrom(message: Anthropic.Message, native: (blocks: Anthropic.ContentBlockParam[]) => NativeTurn): StreamResult {
  const reason = message.stop_reason
  if (reason === 'refusal') {
    const details = message.stop_details
    const category = details?.category ? ` (${details.category})` : ''
    return {
      finishReason: 'refusal',
      detail: details?.explanation ?? `The model declined to respond to this request${category}.`
    }
  }
  if (reason === 'tool_use') {
    const toolCalls = message.content
      .filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use')
      .map((block) => ({ id: block.id, name: block.name, input: (block.input ?? {}) as Record<string, unknown> }))
    if (toolCalls.length > 0) {
      return { finishReason: 'stop', toolCalls, native: native(nativeBlocks(message.content)) }
    }
  }
  let finishReason: FinishReason = 'other'
  if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'tool_use' || reason === null) finishReason = 'stop'
  else if (reason === 'max_tokens') finishReason = 'length'
  if (reason === 'model_context_window_exceeded') {
    return { finishReason: 'length', detail: "The conversation exceeded the model's context window." }
  }
  // A finished answer keeps its thinking for the turns that follow. Without
  // thinking blocks the canonical text is the same turn, so nothing is kept.
  if ((reason === 'end_turn' || reason === 'stop_sequence') && message.content.some((block) => block.type === 'thinking' || block.type === 'redacted_thinking')) {
    const blocks = nativeBlocks(message.content)
    if (!blocks.some((block) => block.type === 'tool_use')) return { finishReason, native: native(blocks) }
  }
  return { finishReason }
}

/** Most specific first; `APIConnectionError` is a subclass of `APIError` in this SDK. */
function translate(error: unknown): unknown {
  if (error instanceof Anthropic.APIUserAbortError) return error
  if (error instanceof Anthropic.AuthenticationError) {
    return new ProviderError(`Authentication failed — check the API key. ${error.message}`, 401)
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(`Access denied — the key may lack permission for this model. ${error.message}`, 403)
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new ProviderError(`Not found — check the base URL and model name. ${error.message}`, 404)
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ProviderError(`Rate limit or quota reached. ${error.message}`, 429)
  }
  if (error instanceof Anthropic.APIConnectionError) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : ''
    return new ProviderError(`Could not reach the provider: ${error.message}${cause}. Check the base URL and your connection.`)
  }
  if (error instanceof Anthropic.APIError) {
    return new ProviderError(error.message, typeof error.status === 'number' ? error.status : undefined)
  }
  return error
}

export const anthropicAdapter: ProviderAdapter = {
  async stream(context: AdapterContext, input: StreamRequest, emit: StreamEmit): Promise<StreamResult> {
    const client = createAnthropicClient(context)
    try {
      const params = buildAnthropicParams(context, input)
      const prefix = anthropicPrefix(params)
      const stream = client.messages.stream(params, { signal: context.signal })
      for await (const event of stream) {
        if (event.type !== 'content_block_delta') continue
        if (event.delta.type === 'text_delta') emit({ type: 'text', delta: event.delta.text })
        else if (event.delta.type === 'thinking_delta') emit({ type: 'reasoning', delta: event.delta.thinking })
      }
      const message = await stream.finalMessage()
      const usage = message.usage
      const cacheRead = tokenCount(usage.cache_read_input_tokens) ?? 0
      const cacheWrite = tokenCount(usage.cache_creation_input_tokens) ?? 0
      emit({
        type: 'usage',
        usage: {
          inputTokens: usage.input_tokens + cacheRead + cacheWrite,
          outputTokens: usage.output_tokens,
          cachedTokens: cacheRead > 0 ? cacheRead : undefined
        }
      })
      return finishFrom(message, (blocks) => nativeTurn('anthropic', context, input, blocks, prefix))
    } catch (error) {
      throw translate(error)
    }
  },

  async listModels(context: AdapterContext): Promise<ModelInfo[]> {
    const client = createAnthropicClient(context)
    const models: ModelInfo[] = []
    try {
      for await (const model of client.models.list({ limit: 1000 }, { signal: context.signal })) {
        const raw = asRecord(model) ?? {}
        const capabilities = asRecord(raw.capabilities)
        const thinkingTypes = asRecord(asRecord(capabilities?.thinking)?.types)
        const effort = asRecord(capabilities?.effort)
        const supported = (node: unknown): boolean | undefined => {
          const value = asRecord(node)?.supported
          return typeof value === 'boolean' ? value : undefined
        }
        models.push({
          id: model.id,
          name: model.display_name && model.display_name !== model.id ? model.display_name : undefined,
          contextWindow: tokenCount(raw.max_input_tokens) || undefined,
          maxOutputTokens: tokenCount(raw.max_tokens) || undefined,
          vision: supported(capabilities?.image_input),
          adaptiveThinking: supported(thinkingTypes?.adaptive),
          budgetThinking: supported(thinkingTypes?.enabled),
          effortLevels: effort ? EFFORT_LEVELS.filter((level) => supported(effort[level]) === true) : undefined
        })
        if (models.length >= 5000) break
      }
    } catch (error) {
      throw translate(error)
    }
    return models
  }
}
