import type { FinishReason, ModelInfo, ReasoningEffort, Usage } from '@shared/schemas'
import {
  asArray,
  asRecord,
  asString,
  endpoint,
  extractErrorMessage,
  readJsonBody,
  request,
  tokenCount,
  type Json
} from './http'
import { parseSse } from './sse'
import { ThinkTagSplitter } from './think'
import {
  resultImages,
  ProviderError,
  nativeFor,
  nativeTurn,
  parseExtraBody,
  parseToolArguments,
  textWithInlinedFiles,
  type AdapterContext,
  type ChatTurn,
  type NativeTurn,
  type NormalizedMessage,
  type ProviderAdapter,
  type StreamEmit,
  type StreamRequest,
  type StreamResult,
  type ToolCallRequest
} from './types'

/**
 * The Chat Completions wire format. Besides OpenAI itself this is what
 * OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, Fireworks, Azure,
 * Ollama, LM Studio, vLLM, LiteLLM and most gateways speak.
 */

export function headers(context: AdapterContext): Record<string, string> {
  const result: Record<string, string> = { 'content-type': 'application/json' }
  if (context.provider.apiKey) result.authorization = `Bearer ${context.provider.apiKey}`
  // Custom headers win, so non-Bearer schemes (e.g. Azure's `api-key`) work.
  return { ...result, ...context.provider.headers }
}

function wireToolCalls(calls: ToolCallRequest[]): Json[] {
  return calls.map((call) => ({
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.invalidArguments ?? JSON.stringify(call.input) }
  }))
}

function toWireMessages(message: NormalizedMessage, native: NativeTurn | undefined): Json[] {
  if (message.role === 'tool') {
    const wire: Json[] = message.results.map((result) => ({
      role: 'tool',
      tool_call_id: result.id,
      content: result.output.length > 0 ? result.output : '(no output)'
    }))
    // Tool messages carry text only in this protocol, so images a tool
    // returned follow the results as one user message that names their calls.
    const withImages = message.results.filter((result) => resultImages(result).length > 0)
    if (withImages.length > 0) {
      const parts: Json[] = [{ type: 'text', text: `Images returned by tool call${withImages.length === 1 ? '' : 's'} ${withImages.map((result) => `${result.name} (${result.id})`).join(', ')}:` }]
      for (const result of withImages) {
        for (const image of resultImages(result)) parts.push({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data.toString('base64')}` } })
      }
      wire.push({ role: 'user', content: parts })
    }
    return wire
  }
  if (native) return [native.data as Json]
  if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
    const text = textWithInlinedFiles(message)
    return [{ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: wireToolCalls(message.toolCalls) }]
  }
  return [toWireMessage(message)]
}

function toWireMessage(message: ChatTurn): Json {
  const text = textWithInlinedFiles(message)
  const media = message.attachments.filter((attachment) => attachment.meta.kind !== 'text')
  if (message.role === 'assistant' || media.length === 0) return { role: message.role, content: text }
  const parts: Json[] = []
  if (text.length > 0) parts.push({ type: 'text', text })
  for (const attachment of media) {
    const dataUrl = `data:${attachment.meta.mimeType};base64,${attachment.data.toString('base64')}`
    if (attachment.meta.kind === 'image') parts.push({ type: 'image_url', image_url: { url: dataUrl } })
    else parts.push({ type: 'file', file: { filename: attachment.meta.name, file_data: dataUrl } })
  }
  return { role: 'user', content: parts }
}

/** `reasoning_effort` has no level above "high" in this protocol. */
function wireEffort(effort: ReasoningEffort): string | undefined {
  if (effort === 'default') return undefined
  return effort === 'xhigh' || effort === 'max' ? 'high' : effort
}

export function buildOpenAiBody(context: AdapterContext, input: StreamRequest): Json {
  const messages: Json[] = []
  if (input.system.trim().length > 0) messages.push({ role: 'system', content: input.system })
  // Servers that stream `reasoning_content` differ on replaying it: some need it
  // back within a tool loop, some reject it in earlier turns. Native turns are
  // therefore sent only for the current turn (after the last user message).
  const currentTurn = input.messages.findLastIndex((message) => message.role === 'user')
  input.messages.forEach((message, index) => {
    const native = message.role !== 'tool' && index > currentTurn ? nativeFor(message, 'openai', context, input) : undefined
    messages.push(...toWireMessages(message, native))
  })

  const body: Json = { model: input.modelId, messages, stream: true }
  if (input.tools && input.tools.length > 0) {
    body.tools = input.tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters }
    }))
  }
  if (context.provider.includeUsage) body.stream_options = { include_usage: true }
  if (input.params.temperature !== null) body.temperature = input.params.temperature
  if (input.params.topP !== null) body.top_p = input.params.topP
  if (input.params.maxTokens !== null) body[context.provider.maxTokensParam] = input.params.maxTokens
  const effort = wireEffort(input.params.reasoningEffort)
  if (effort) body.reasoning_effort = effort
  return { ...body, ...parseExtraBody(context.provider) }
}

function finishFrom(reason: string | undefined): FinishReason {
  switch (reason) {
    case undefined:
    case 'stop':
    case 'eos':
    case 'end_turn':
      return 'stop'
    case 'length':
    case 'max_tokens':
      return 'length'
    case 'content_filter':
      return 'content_filter'
    default:
      return 'other'
  }
}

function usageFrom(raw: unknown): Usage | undefined {
  const usage = asRecord(raw)
  if (!usage) return undefined
  const result: Usage = {
    inputTokens: tokenCount(usage.prompt_tokens),
    outputTokens: tokenCount(usage.completion_tokens),
    reasoningTokens: tokenCount(asRecord(usage.completion_tokens_details)?.reasoning_tokens),
    cachedTokens: tokenCount(asRecord(usage.prompt_tokens_details)?.cached_tokens)
  }
  return result.inputTokens === undefined && result.outputTokens === undefined ? undefined : result
}

/** Content is normally a string, but some servers send an array of typed parts. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  let text = ''
  for (const part of asArray(content)) {
    const record = asRecord(part)
    if (record && (record.type === undefined || record.type === 'text')) text += asString(record.text) ?? ''
  }
  return text
}

function reasoningText(delta: Json): string {
  return asString(delta.reasoning_content) ?? asString(delta.reasoning) ?? ''
}

/**
 * Collects streamed tool calls. Each arrives as fragments keyed by `index`
 * (id and name first, then the arguments string in pieces). Servers that send
 * whole calls without an index are handled by falling back to position.
 */
class ToolCallAccumulator {
  private readonly calls = new Map<number, { id: string; name: string; arguments: string }>()

  private indexFor(entry: Json): number {
    if (typeof entry.index === 'number') return entry.index
    if (typeof entry.id === 'string' && entry.id.length > 0) {
      for (const [index, call] of this.calls) if (call.id === entry.id) return index
      return this.calls.size === 0 ? 0 : Math.max(...this.calls.keys()) + 1
    }
    // No index and no id: a continuation of the most recent call.
    return this.calls.size === 0 ? 0 : Math.max(...this.calls.keys())
  }

  push(raw: unknown): void {
    for (const item of asArray(raw)) {
      const entry = asRecord(item)
      if (!entry) continue
      const index = this.indexFor(entry)
      const fn = asRecord(entry.function)
      const current = this.calls.get(index) ?? { id: '', name: '', arguments: '' }
      if (typeof entry.id === 'string' && entry.id.length > 0) current.id = entry.id
      if (typeof fn?.name === 'string' && fn.name.length > 0) {
        // Names normally arrive once; tolerate servers that repeat them in every fragment.
        current.name = current.name.length === 0 || current.name === fn.name ? fn.name : current.name + fn.name
      }
      if (typeof fn?.arguments === 'string') current.arguments += fn.arguments
      // Some servers send the arguments as an object rather than a JSON string.
      else if (asRecord(fn?.arguments)) current.arguments = JSON.stringify(fn?.arguments)
      this.calls.set(index, current)
    }
  }

  finish(): ToolCallRequest[] {
    return [...this.calls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, call]) => call.name.length > 0)
      .map(([index, call]) => ({
        id: call.id || `call_${index}_${Math.random().toString(36).slice(2, 10)}`,
        name: call.name,
        ...parseToolArguments(call.arguments)
      }))
  }
}

/** The turn as the server produced it; `reasoning_content` is echoed for servers that require it. */
function nativeAssistant(text: string, calls: ToolCallRequest[], reasoning: string, reasoningField: boolean): Json {
  const message: Json = { role: 'assistant', content: text.length > 0 ? text : null, tool_calls: wireToolCalls(calls) }
  if (reasoningField && reasoning.length > 0) message.reasoning_content = reasoning
  return message
}

function toolResult(finish: string | undefined, calls: ToolCallRequest[], native: (calls: ToolCallRequest[]) => NativeTurn): StreamResult {
  // A reply cut off by the token limit may carry a half-written call; it is not run.
  if (calls.length > 0 && finish !== 'length' && finish !== 'max_tokens') {
    return { finishReason: 'stop', toolCalls: calls, native: native(calls) }
  }
  return { finishReason: finishFrom(finish) }
}

export const openAiAdapter: ProviderAdapter = {
  async stream(context: AdapterContext, input: StreamRequest, emit: StreamEmit): Promise<StreamResult> {
    const url = endpoint(context.provider.baseUrl, 'chat/completions')
    const response = await request(context, url, {
      method: 'POST',
      headers: { ...headers(context), accept: 'text/event-stream' },
      body: JSON.stringify(buildOpenAiBody(context, input))
    })

    const splitter = new ThinkTagSplitter()
    const toolCalls = new ToolCallAccumulator()
    let visibleText = ''
    let reasoningSoFar = ''
    let reasoningField = false
    const emitReasoning = (delta: Json): void => {
      const reasoning = reasoningText(delta)
      if (!reasoning) return
      if (typeof delta.reasoning_content === 'string') reasoningField = true
      reasoningSoFar += reasoning
      emit({ type: 'reasoning', delta: reasoning })
    }
    const emitSplit = (split: { text: string; reasoning: string }): void => {
      if (split.reasoning) emit({ type: 'reasoning', delta: split.reasoning })
      if (split.text) {
        visibleText += split.text
        emit({ type: 'text', delta: split.text })
      }
    }
    const emitContent = (chunk: string): void => {
      if (chunk.length > 0) emitSplit(splitter.push(chunk))
    }
    const finishContent = (): void => emitSplit(splitter.flush())
    const native = (calls: ToolCallRequest[]): NativeTurn =>
      nativeTurn('openai', context, input, nativeAssistant(visibleText, calls, reasoningSoFar, reasoningField))

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('event-stream') && contentType.includes('json')) {
      // The server ignored `stream: true` and answered in one piece.
      const json = asRecord(await readJsonBody(response)) ?? {}
      if (json.error !== undefined) throw new ProviderError(extractErrorMessage(json) ?? 'The provider returned an error.')
      const choice = asRecord(asArray(json.choices)[0])
      const message = asRecord(choice?.message) ?? {}
      emitReasoning(message)
      emitContent(contentText(message.content))
      finishContent()
      toolCalls.push(message.tool_calls)
      const usage = usageFrom(json.usage)
      if (usage) emit({ type: 'usage', usage })
      return toolResult(asString(choice?.finish_reason), toolCalls.finish(), native)
    }

    if (!response.body) throw new ProviderError('The provider returned an empty response.')
    let finish: string | undefined
    for await (const event of parseSse(response.body)) {
      if (event.data === '[DONE]') break
      let json: Json | undefined
      try {
        json = asRecord(JSON.parse(event.data))
      } catch {
        continue // Keep-alive or non-JSON noise between events.
      }
      if (!json) continue
      if (json.error !== undefined) {
        throw new ProviderError(extractErrorMessage(json) ?? 'The provider reported an error mid-stream.')
      }
      const usage = usageFrom(json.usage)
      if (usage) emit({ type: 'usage', usage })
      const choice = asRecord(asArray(json.choices)[0])
      if (!choice) continue
      const delta = asRecord(choice.delta) ?? asRecord(choice.message)
      if (delta) {
        emitReasoning(delta)
        emitContent(contentText(delta.content))
        toolCalls.push(delta.tool_calls)
      }
      finish = asString(choice.finish_reason) ?? finish
    }
    finishContent()
    return toolResult(finish, toolCalls.finish(), native)
  },

  async listModels(context: AdapterContext): Promise<ModelInfo[]> {
    const response = await request(context, endpoint(context.provider.baseUrl, 'models'), {
      method: 'GET',
      headers: headers(context)
    })
    const json = await readJsonBody(response)
    const record = asRecord(json)
    const list = Array.isArray(json) ? json : asArray(record?.data).length > 0 ? asArray(record?.data) : asArray(record?.models)
    const models: ModelInfo[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const entry = asRecord(item)
      const id = asString(entry?.id) ?? asString(entry?.name)
      if (!entry || !id || seen.has(id)) continue
      seen.add(id)
      const name = asString(entry.name) ?? asString(entry.display_name)
      const modalities = asArray(asRecord(entry.architecture)?.input_modalities)
      models.push({
        id: id.slice(0, 256),
        name: name && name !== id ? name.slice(0, 256) : undefined,
        contextWindow: tokenCount(entry.context_length) || tokenCount(entry.context_window) || undefined,
        vision: modalities.length > 0 ? modalities.includes('image') : undefined
      })
    }
    return models.sort((a, b) => a.id.localeCompare(b.id))
  }
}
