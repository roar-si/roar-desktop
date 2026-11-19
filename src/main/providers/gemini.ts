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

/** Google's Generative Language API (`models/{id}:streamGenerateContent`). */

function headers(context: AdapterContext): Record<string, string> {
  const result: Record<string, string> = { 'content-type': 'application/json' }
  if (context.provider.apiKey) result['x-goog-api-key'] = context.provider.apiKey
  return { ...result, ...context.provider.headers }
}

function toContent(message: NormalizedMessage): Json {
  const parts: Json[] = []
  for (const attachment of message.attachments) {
    if (attachment.meta.kind === 'text') continue
    parts.push({ inlineData: { mimeType: attachment.meta.mimeType, data: attachment.data.toString('base64') } })
  }
  const text = textWithInlinedFiles(message)
  if (text.length > 0 || parts.length === 0) parts.push({ text })
  return { role: message.role === 'assistant' ? 'model' : 'user', parts }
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
  const body: Json = { contents: input.messages.map(toContent) }
  if (input.system.trim().length > 0) body.systemInstruction = { parts: [{ text: input.system }] }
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
        const text = asString(record?.text)
        if (!record || !text) continue
        emit({ type: record.thought === true ? 'reasoning' : 'text', delta: text })
      }
      finish = asString(candidate.finishReason) ?? finish
    }
    if (blocked) return { finishReason: 'content_filter', detail: `The prompt was blocked (${blocked}).` }
    const finishReason = finishFrom(finish)
    return finishReason === 'content_filter' || finishReason === 'other'
      ? { finishReason, detail: `Generation stopped: ${finish}.` }
      : { finishReason }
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
