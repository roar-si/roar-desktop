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
  type StreamResult,
  type ToolCallRequest
} from './types'

/** Google's Generative Language API (`models/{id}:streamGenerateContent`). */

function headers(context: AdapterContext): Record<string, string> {
  const result: Record<string, string> = { 'content-type': 'application/json' }
  if (context.provider.apiKey) result['x-goog-api-key'] = context.provider.apiKey
  return { ...result, ...context.provider.headers }
}

/**
 * Gemini only sometimes assigns ids to function calls. Calls without one get a
 * local id with this prefix, which is never sent back to the API.
 */
const LOCAL_ID_PREFIX = 'roar-gemini-'

function withCallId(record: Json, id: string): Json {
  return id.startsWith(LOCAL_ID_PREFIX) ? record : { ...record, id }
}

function toContent(message: NormalizedMessage, native: NativeTurn | undefined): Json {
  if (message.role === 'tool') {
    const parts: Json[] = message.results.map((result) => ({
      functionResponse: withCallId(
        { name: result.name, response: result.isError ? { error: result.output } : { output: result.output } },
        result.id
      )
    }))
    // Images a tool returned follow the responses in the same turn, as inline data.
    for (const result of message.results) {
      for (const image of resultImages(result)) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data.toString('base64') } })
    }
    return { role: 'user', parts }
  }
  // Parts go back exactly as received: thought signatures must not be moved or merged.
  if (native) return { role: 'model', parts: native.data as Json[] }
  const parts: Json[] = []
  for (const attachment of message.attachments) {
    if (attachment.meta.kind === 'text') continue
    parts.push({ inlineData: { mimeType: attachment.meta.mimeType, data: attachment.data.toString('base64') } })
  }
  const text = textWithInlinedFiles(message)
  const calls = message.role === 'assistant' ? (message.toolCalls ?? []) : []
  if (text.length > 0 || (parts.length === 0 && calls.length === 0)) parts.push({ text })
  for (const call of calls) parts.push({ functionCall: withCallId({ name: call.name, args: call.input }, call.id) })
  return { role: message.role === 'assistant' ? 'model' : 'user', parts }
}

function hasFunctionResponse(content: Json): boolean {
  return asArray(content.parts).some((part) => asRecord(part)?.functionResponse !== undefined)
}

/**
 * Function responses travel as a user turn; a prompt right after them (a run
 * that was stopped, then a new question) is merged into that turn. Other
 * consecutive turns are sent as they are.
 */
function toContents(context: AdapterContext, input: StreamRequest): Json[] {
  const merged: Json[] = []
  const contents = input.messages.map((message) =>
    toContent(message, message.role === 'tool' ? undefined : nativeFor(message, 'gemini', context, input))
  )
  for (const content of contents) {
    const previous = merged.at(-1)
    if (previous && previous.role === content.role && (hasFunctionResponse(previous) || hasFunctionResponse(content))) {
      previous.parts = [...asArray(previous.parts), ...asArray(content.parts)]
    } else {
      merged.push(content)
    }
  }
  return merged
}

/** Thinking budgets in tokens; -1 lets the model decide (dynamic thinking). */
const THINKING_BUDGET: Record<Exclude<ReasoningEffort, 'default'>, number> = {
  low: 1024,
  medium: 8192,
  high: 24576,
  xhigh: -1,
  max: -1
}

export function buildGeminiBody(context: AdapterContext, input: StreamRequest): Json {
  const generationConfig: Json = {}
  if (input.params.temperature !== null) generationConfig.temperature = input.params.temperature
  if (input.params.topP !== null) generationConfig.topP = input.params.topP
  if (input.params.maxTokens !== null) generationConfig.maxOutputTokens = input.params.maxTokens
  if (input.params.reasoningEffort !== 'default') {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingBudget: THINKING_BUDGET[input.params.reasoningEffort]
    }
  }
  const body: Json = { contents: toContents(context, input) }
  if (input.system.trim().length > 0) body.systemInstruction = { parts: [{ text: input.system }] }
  if (input.tools && input.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: input.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters
        }))
      }
    ]
  }
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig
  return { ...body, ...parseExtraBody(context.provider) }
}

function finishFrom(reason: string | undefined): FinishReason {
  switch (reason) {
    case undefined:
    case 'STOP':
      return 'stop'
    case 'MAX_TOKENS':
      return 'length'
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return 'content_filter'
    default:
      return 'other'
  }
}

function usageFrom(raw: unknown): Usage | undefined {
  const usage = asRecord(raw)
  if (!usage) return undefined
  const candidates = tokenCount(usage.candidatesTokenCount)
  const thoughts = tokenCount(usage.thoughtsTokenCount)
  const result: Usage = {
    inputTokens: tokenCount(usage.promptTokenCount),
    // Gemini reports thinking separately from visible output; bill-wise both are output.
    outputTokens: candidates === undefined && thoughts === undefined ? undefined : (candidates ?? 0) + (thoughts ?? 0),
    reasoningTokens: thoughts,
    cachedTokens: tokenCount(usage.cachedContentTokenCount)
  }
  return result.inputTokens === undefined && result.outputTokens === undefined ? undefined : result
}

function modelPath(modelId: string): string {
  const bare = modelId.replace(/^models\//, '')
  return `models/${bare.split('/').map(encodeURIComponent).join('/')}`
}

export const geminiAdapter: ProviderAdapter = {
  async stream(context: AdapterContext, input: StreamRequest, emit: StreamEmit): Promise<StreamResult> {
    const url = endpoint(context.provider.baseUrl, `${modelPath(input.modelId)}:streamGenerateContent`, { alt: 'sse' })
    const response = await request(context, url, {
      method: 'POST',
      headers: { ...headers(context), accept: 'text/event-stream' },
      body: JSON.stringify(buildGeminiBody(context, input))
    })
    if (!response.body) throw new ProviderError('The provider returned an empty response.')

    let finish: string | undefined
    let blocked: string | undefined
    // Every part is kept as received: thought signatures must go back verbatim.
    const parts: Json[] = []
    const toolCalls: ToolCallRequest[] = []
    for await (const event of parseSse(response.body)) {
      let json: Json | undefined
      try {
        json = asRecord(JSON.parse(event.data))
      } catch {
        continue
      }
      if (!json) continue
      if (json.error !== undefined) {
        throw new ProviderError(extractErrorMessage(json) ?? 'The provider reported an error mid-stream.')
      }
      blocked = asString(asRecord(json.promptFeedback)?.blockReason) ?? blocked
      const usage = usageFrom(json.usageMetadata)
      if (usage) emit({ type: 'usage', usage })
      const candidate = asRecord(asArray(json.candidates)[0])
      if (!candidate) continue
      for (const part of asArray(asRecord(candidate.content)?.parts)) {
        const record = asRecord(part)
        if (!record) continue
        const call = asRecord(record.functionCall)
        const text = asString(record.text)
        if (call || text || record.thoughtSignature !== undefined) parts.push(record)
        if (call) {
          const name = asString(call.name)
          if (!name) continue
          const id = asString(call.id) ?? `${LOCAL_ID_PREFIX}${toolCalls.length}-${Math.random().toString(36).slice(2, 10)}`
          toolCalls.push({ id, name, input: asRecord(call.args) ?? {} })
          continue
        }
        if (!text) continue
        emit({ type: record.thought === true ? 'reasoning' : 'text', delta: text })
      }
      finish = asString(candidate.finishReason) ?? finish
    }
    if (blocked) return { finishReason: 'content_filter', detail: `The prompt was blocked (${blocked}).` }
    const finishReason = finishFrom(finish)
    if (toolCalls.length > 0 && finishReason === 'stop') {
      return { finishReason, toolCalls, native: nativeTurn('gemini', context, input, parts) }
    }
    if (finishReason === 'content_filter' || finishReason === 'other') return { finishReason, detail: `Generation stopped: ${finish}.` }
    // A final answer that carries thought signatures keeps them for the next turn.
    if (finishReason === 'stop' && parts.some((part) => part.thoughtSignature !== undefined)) {
      return { finishReason, native: nativeTurn('gemini', context, input, parts) }
    }
    return { finishReason }
  },

  async listModels(context: AdapterContext): Promise<ModelInfo[]> {
    const models: ModelInfo[] = []
    let pageToken: string | undefined
    for (let page = 0; page < 20; page++) {
      const query: Record<string, string> = { pageSize: '1000' }
      if (pageToken) query.pageToken = pageToken
      const response = await request(context, endpoint(context.provider.baseUrl, 'models', query), {
        method: 'GET',
        headers: headers(context)
      })
      const json = asRecord(await readJsonBody(response)) ?? {}
      for (const item of asArray(json.models)) {
        const entry = asRecord(item)
        const name = asString(entry?.name)
        if (!entry || !name) continue
        const methods = asArray(entry.supportedGenerationMethods)
        if (methods.length > 0 && !methods.includes('generateContent')) continue
        models.push({
          id: name.replace(/^models\//, '').slice(0, 256),
          name: asString(entry.displayName)?.slice(0, 256),
          contextWindow: tokenCount(entry.inputTokenLimit) || undefined,
          maxOutputTokens: tokenCount(entry.outputTokenLimit) || undefined
        })
      }
      pageToken = asString(json.nextPageToken)
      if (!pageToken) break
    }
    return models.sort((a, b) => a.id.localeCompare(b.id))
  }
}
