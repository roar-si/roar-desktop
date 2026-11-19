import type { TestResult } from '@shared/ipc'
import { DEFAULT_PARAMS, type ChatEvent, type ChatRequest, type ModelInfo, type ProviderConfig, type Usage } from '@shared/schemas'
import type { AgentRuntime } from './agent'
import type { Logger } from './logger'
import { adapterFor } from './providers'
import {
  ProviderError,
  isAbortError,
  type AdapterContext,
  type LoadedAttachment,
  type NormalizedMessage,
  type StreamEmit,
  type StreamRequest,
  type ToolResult
} from './providers/types'
import { AttachmentError, type AttachmentStore } from './store/attachments'
import type { ConfigStore, ResolvedProvider } from './store/config'

const FLUSH_INTERVAL_MS = 24

/** Shown to the model for a tool call that never produced a result (the run was stopped). */
const INTERRUPTED_OUTPUT = 'The tool did not finish: the user stopped the run.'

function addUsage(a: Usage, b: Usage): Usage {
  const sum = (x: number | undefined, y: number | undefined): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0))
  return {
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    reasoningTokens: sum(a.reasoningTokens, b.reasoningTokens),
    cachedTokens: sum(a.cachedTokens, b.cachedTokens)
  }
}

/**
 * Models without tool support (common on local servers) reject any request
 * that carries tools. Say so plainly instead of leaving a bare 400.
 */
function explainToolRejection(error: unknown): unknown {
  if (!(error instanceof ProviderError)) return error
  const rejected = (error.status === 400 || error.status === 404 || error.status === 422) && /\btools?\b|function[ _-]?call/i.test(error.message)
  if (!rejected) return error
  return new ProviderError(
    `${error.message} — This model appears not to support tool calling, which agent mode needs. Turn off Agent for this chat (in the message box) or pick a model that supports tools.`,
    error.status
  )
}

function userMessage(error: unknown): { message: string; status?: number } {
  if (error instanceof ProviderError) return { message: error.message, status: error.status }
  if (error instanceof AttachmentError) return { message: error.message }
  if (error instanceof Error) return { message: error.message }
  return { message: String(error) }
}

/**
 * Runs model requests in the main process: API keys never reach the renderer,
 * there are no CORS limits, and each request can be cancelled independently.
 */
export class ChatManager {
  private readonly active = new Map<string, AbortController>()

  constructor(
    private readonly config: ConfigStore,
    private readonly attachments: AttachmentStore,
    private readonly fetchImpl: typeof fetch,
    private readonly log: Logger,
    private readonly agent: AgentRuntime | null = null
  ) {}

  private resolve(providerId: string): ResolvedProvider {
    const provider = this.config.resolveProvider(providerId)
    if (!provider) throw new ProviderError('This provider no longer exists. Pick another model.')
    if (!provider.enabled) throw new ProviderError(`${provider.name} is disabled. Enable it in Settings → Providers.`)
    return provider
  }

  private async normalize(provider: ResolvedProvider, request: ChatRequest): Promise<StreamRequest> {
    const messages: NormalizedMessage[] = []
    for (const message of request.messages) {
      const loaded: LoadedAttachment[] = []
      for (const meta of message.role === 'user' ? (message.attachments ?? []) : []) {
        loaded.push({ meta, data: await this.attachments.read(meta.id) })
      }
      // Earlier agent steps replay as the tool calls and results the model saw then.
      for (const round of message.role === 'assistant' ? (message.rounds ?? []) : []) {
        messages.push({
          role: 'assistant',
          content: round.text,
          attachments: [],
          toolCalls: round.calls.map((call) => ({ id: call.id, name: call.name, input: call.input }))
        })
        messages.push({
          role: 'tool',
          results: round.calls.map((call) => ({
            id: call.id,
            name: call.name,
            output: call.output ?? INTERRUPTED_OUTPUT,
            isError: call.output === undefined || call.isError === true
          }))
        })
      }
      if (message.role === 'assistant' && message.content.length === 0 && (message.rounds ?? []).length > 0) continue
      messages.push({ role: message.role, content: message.content, attachments: loaded })
    }
    return {
      modelId: request.modelId,
      model: provider.models.find((model) => model.id === request.modelId),
      system: request.system,
      messages,
      params: request.params
    }
  }

  /** Streams a response, reporting everything (including failure) through `send`. */
  async run(request: ChatRequest, send: (event: ChatEvent) => void): Promise<void> {
    const { requestId } = request
    if (this.active.has(requestId)) throw new Error('A request with this id is already running')
    const controller = new AbortController()
    this.active.set(requestId, controller)

    // Token deltas are coalesced so a fast model does not flood the IPC channel.
    let text = ''
    let reasoning = ''
    /** Text of the current model turn, kept for the agent transcript. */
    let turnText = ''
    let usageBefore: Usage = {}
    let turnUsage: Usage = {}
    let timer: NodeJS.Timeout | null = null
    const flush = (): void => {
      if (timer) clearTimeout(timer)
      timer = null
      if (reasoning) send({ requestId, type: 'reasoning', delta: reasoning })
      if (text) send({ requestId, type: 'text', delta: text })
      reasoning = ''
      text = ''
    }
    const emit: StreamEmit = (event) => {
      if (event.type === 'usage') {
        flush()
        // Within a turn each report supersedes the last; across agent turns they add up.
        turnUsage = { ...turnUsage, ...event.usage }
        send({ requestId, type: 'usage', usage: addUsage(usageBefore, turnUsage) })
        return
      }
      // Preserve ordering when the stream switches between reasoning and text.
      if (event.type === 'text' && reasoning) flush()
      if (event.type === 'reasoning' && text) flush()
      if (event.type === 'text') {
        text += event.delta
        turnText += event.delta
      } else reasoning += event.delta
      timer ??= setTimeout(flush, FLUSH_INTERVAL_MS)
    }

    const started = Date.now()
    let protocol = 'unknown'
    try {
      const provider = this.resolve(request.providerId)
      protocol = provider.protocol
      const context: AdapterContext = { provider, fetch: this.fetchImpl, signal: controller.signal }
      const adapter = adapterFor(provider.protocol)
      const input = await this.normalize(provider, request)
      const agent = request.agent ? this.agent : null
      if (request.agent && !agent) throw new Error('Agent mode is not available in this build.')
      const cwd = agent ? agent.workingDirectory(request.agent?.cwd ?? null) : ''
      if (agent) {
        input.tools = await agent.definitions()
        const prompt = await agent.systemPrompt(cwd)
        input.system = input.system.trim().length > 0 ? `${prompt}\n\n${input.system}` : prompt
      }

      let turns = 0
      let toolCalls = 0
      for (;;) {
        turnText = ''
        turnUsage = {}
        const result = await adapter.stream(context, input, emit).catch((error: unknown) => {
          throw agent ? explainToolRejection(error) : error
        })
        usageBefore = addUsage(usageBefore, turnUsage)
        turns++
        if (!agent || !result.toolCalls || result.toolCalls.length === 0) {
          flush()
          send({ requestId, type: 'done', finishReason: result.finishReason, detail: result.detail })
          break
        }

        flush()
        const calls = result.toolCalls
        send({ requestId, type: 'round', calls: calls.map((call) => ({ id: call.id, name: call.name, input: call.input })) })
        input.messages.push({ role: 'assistant', content: turnText, attachments: [], toolCalls: calls, native: result.native })
        const results: ToolResult[] = []
        for (const call of calls) {
          if (controller.signal.aborted) break
          const outcome = await agent.execute(call, { cwd, signal: controller.signal })
          toolCalls++
          results.push({ id: call.id, name: call.name, ...outcome })
          send({ requestId, type: 'tool_result', id: call.id, output: outcome.output, isError: outcome.isError })
        }
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        input.messages.push({ role: 'tool', results })
      }
      this.log.info(
        `chat ${requestId} done (${protocol}, ${request.modelId}, ${Date.now() - started}ms${agent ? `, agent: ${turns} turns, ${toolCalls} tool calls` : ''})`
      )
    } catch (error) {
      flush()
      if (controller.signal.aborted || isAbortError(error)) {
        send({ requestId, type: 'done', finishReason: 'aborted' })
        this.log.info(`chat ${requestId} stopped by user`)
      } else {
        const failure = userMessage(error)
        send({ requestId, type: 'error', ...failure })
        this.log.warn(`chat ${requestId} failed (${protocol}, ${request.modelId}, status ${failure.status ?? 'n/a'})`, failure.message)
      }
    } finally {
      this.active.delete(requestId)
    }
  }

  stop(requestId: string): void {
    this.active.get(requestId)?.abort()
  }

  stopAll(): void {
    for (const controller of this.active.values()) controller.abort()
  }

  /** Runs a request to completion and returns the text (used for chat titles). */
  async complete(request: ChatRequest, timeoutMs = 60_000): Promise<string> {
    let output = ''
    let failure: string | null = null
    const timer = setTimeout(() => this.stop(request.requestId), timeoutMs)
    try {
      await this.run(request, (event) => {
        if (event.type === 'text') output += event.delta
        else if (event.type === 'error') failure = event.message
      })
    } finally {
      clearTimeout(timer)
    }
    if (failure !== null) throw new ProviderError(failure)
    return output
  }

  async listModels(providerId: string): Promise<ModelInfo[]> {
    const provider = this.config.resolveProvider(providerId)
    if (!provider) throw new ProviderError('Provider not found.')
    const signal = AbortSignal.timeout(30_000)
    try {
      return await adapterFor(provider.protocol).listModels({ provider, fetch: this.fetchImpl, signal })
    } catch (error) {
      if (signal.aborted) throw new ProviderError('The provider did not answer within 30 seconds.')
      throw error
    }
  }

  /**
   * Verifies a provider end to end. Listing models proves the URL and key; if
   * the endpoint has no model list, a one-token chat with a known model does.
   */
  async test(providerId: string): Promise<{ result: TestResult; provider?: ProviderConfig }> {
    const started = Date.now()
    const elapsed = (): number => Date.now() - started
    let listFailure: string
    try {
      const models = await this.listModels(providerId)
      const provider = await this.config.setDiscoveredModels(providerId, models)
      return {
        provider,
        result: { ok: true, message: `Connected — ${models.length} model${models.length === 1 ? '' : 's'} available.`, latencyMs: elapsed() }
      }
    } catch (error) {
      listFailure = userMessage(error).message
      const status = error instanceof ProviderError ? error.status : undefined
      if (status === 401 || status === 403) return { result: { ok: false, message: listFailure, latencyMs: elapsed() } }
    }

    const provider = this.config.resolveProvider(providerId)
    const model = provider?.models[0]
    if (!provider || !model) {
      return {
        result: {
          ok: false,
          message: `${listFailure} If this endpoint has no model list, add a model name by hand and test again.`,
          latencyMs: elapsed()
        }
      }
    }
    try {
      await this.complete(
        {
          requestId: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          providerId,
          modelId: model.id,
          system: '',
          messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
          params: { ...DEFAULT_PARAMS }
        },
        30_000
      )
      return { result: { ok: true, message: `Connected — "${model.id}" responded.`, latencyMs: elapsed() } }
    } catch (error) {
      return { result: { ok: false, message: userMessage(error).message, latencyMs: elapsed() } }
    }
  }
}
