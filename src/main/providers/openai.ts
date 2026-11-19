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
  ProviderError,
  parseExtraBody,
  textWithInlinedFiles,
  type AdapterContext,
  type NormalizedMessage,
  type ProviderAdapter,
  type StreamEmit,
  type StreamRequest,
  type StreamResult
} from './types'

/**
 * The Chat Completions wire format. Besides OpenAI itself this is what
 * OpenRouter, Groq, Mistral, DeepSeek, xAI, Together, Fireworks, Azure,
 * Ollama, LM Studio, vLLM, LiteLLM and most gateways speak.
 */

function headers(context: AdapterContext): Record<string, string> {
  const result: Record<string, string> = { 'content-type': 'application/json' }
  if (context.provider.apiKey) result.authorization = `Bearer ${context.provider.apiKey}`
  // Custom headers win, so non-Bearer schemes (e.g. Azure's `api-key`) work.
  return { ...result, ...context.provider.headers }
}

function toWireMessage(message: NormalizedMessage): Json {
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
  for (const message of input.messages) messages.push(toWireMessage(message))

  const body: Json = { model: input.modelId, messages, stream: true }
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

export const openAiAdapter: ProviderAdapter = {
  async stream(context: AdapterContext, input: StreamRequest, emit: StreamEmit): Promise<StreamResult> {
    const url = endpoint(context.provider.baseUrl, 'chat/completions')
    const response = await request(context, url, {
      method: 'POST',
      headers: { ...headers(context), accept: 'text/event-stream' },
      body: JSON.stringify(buildOpenAiBody(context, input))
    })

    const splitter = new ThinkTagSplitter()
    const emitContent = (chunk: string): void => {
      if (chunk.length === 0) return
      const split = splitter.push(chunk)
      if (split.reasoning) emit({ type: 'reasoning', delta: split.reasoning })
      if (split.text) emit({ type: 'text', delta: split.text })
    }
    const finishContent = (): void => {
      const rest = splitter.flush()
      if (rest.reasoning) emit({ type: 'reasoning', delta: rest.reasoning })
      if (rest.text) emit({ type: 'text', delta: rest.text })
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('event-stream') && contentType.includes('json')) {
      // The server ignored `stream: true` and answered in one piece.
      const json = asRecord(await readJsonBody(response)) ?? {}
      if (json.error !== undefined) throw new ProviderError(extractErrorMessage(json) ?? 'The provider returned an error.')
      const choice = asRecord(asArray(json.choices)[0])
      const message = asRecord(choice?.message) ?? {}
      const reasoning = reasoningText(message)
      if (reasoning) emit({ type: 'reasoning', delta: reasoning })
      emitContent(contentText(message.content))
      finishContent()
      const usage = usageFrom(json.usage)
      if (usage) emit({ type: 'usage', usage })
      return { finishReason: finishFrom(asString(choice?.finish_reason)) }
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
        const reasoning = reasoningText(delta)
        if (reasoning) emit({ type: 'reasoning', delta: reasoning })
        emitContent(contentText(delta.content))
      }
      finish = asString(choice.finish_reason) ?? finish
    }
    finishContent()
    return { finishReason: finishFrom(finish) }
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
