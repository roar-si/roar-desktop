import type { TestResult } from '@shared/ipc'
import { DEFAULT_PARAMS, type ChatEvent, type ChatRequest, type ModelInfo, type ProviderConfig } from '@shared/schemas'
import type { Logger } from './logger'
import { adapterFor } from './providers'
import {
  ProviderError,
  isAbortError,
  type AdapterContext,
  type LoadedAttachment,
  type NormalizedMessage,
  type StreamEmit,
  type StreamRequest
} from './providers/types'
import { AttachmentError, type AttachmentStore } from './store/attachments'
import type { ConfigStore, ResolvedProvider } from './store/config'

const FLUSH_INTERVAL_MS = 24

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
    private readonly log: Logger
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
        send({ requestId, type: 'usage', usage: event.usage })
        return
      }
      // Preserve ordering when the stream switches between reasoning and text.
      if (event.type === 'text' && reasoning) flush()
      if (event.type === 'reasoning' && text) flush()
      if (event.type === 'text') text += event.delta
      else reasoning += event.delta
      timer ??= setTimeout(flush, FLUSH_INTERVAL_MS)
    }

    const started = Date.now()
    let protocol = 'unknown'
    try {
      const provider = this.resolve(request.providerId)
      protocol = provider.protocol
      const context: AdapterContext = { provider, fetch: this.fetchImpl, signal: controller.signal }
      const result = await adapterFor(provider.protocol).stream(context, await this.normalize(provider, request), emit)
      flush()
      send({ requestId, type: 'done', finishReason: result.finishReason, detail: result.detail })
      this.log.info(`chat ${requestId} done (${protocol}, ${request.modelId}, ${result.finishReason}, ${Date.now() - started}ms)`)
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
