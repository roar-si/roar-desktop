import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { Tokenizer } from '@huggingface/tokenizers'
import type { InferenceSession, Tensor } from 'onnxruntime-node'
import { asArray, asNumber, asRecord, endpoint, readJsonBody, request } from '../providers/http'
import { headers as openAiHeaders } from '../providers/openai'
import { ProviderError, isAbortError } from '../providers/types'
import type { ResolvedProvider } from '../store/config'
import { sha256 } from './merkle'

/**
 * Turns text into vectors for semantic search. The default runs a bundled
 * model on this computer; a configured provider's OpenAI-compatible
 * `/embeddings` endpoint can be used instead. Either way a failure is reported
 * as an `EmbeddingError` that says whether trying again can help, and the
 * index falls back to lexical search meanwhile.
 */

export interface Embedder {
  /** Identifies the model; embeddings are cached per model, so a different id means re-embedding. */
  readonly id: string
  /** Shown to the user. */
  readonly label: string
  /** Embeds texts, returning one unit-length vector per text in the same order. */
  embed(texts: string[], kind: 'document' | 'query', signal: AbortSignal): Promise<Float32Array[]>
  dispose(): Promise<void>
}

export class EmbeddingError extends Error {
  constructor(
    message: string,
    /** True when the same request may succeed later (network, rate limit, server error). */
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'EmbeddingError'
  }
}

/** Texts sent to the model in one run; similar lengths are grouped to keep padding small. */
const LOCAL_BATCH = 16
const MAX_DOCUMENT_TOKENS = 512
const MAX_QUERY_TOKENS = 128

export function normalize(vector: Float32Array): Float32Array {
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm)
  if (norm > 0) for (let index = 0; index < vector.length; index++) vector[index]! /= norm
  return vector
}

/* ───────────── The bundled model ───────────── */

interface BundleManifest {
  model: { id: string; commit: string; dimensions: number; onnx: string; pooling: string }
}

type OrtModule = typeof import('onnxruntime-node')

/** Runs the model shipped with Roar (`npm run embeddings:prepare`), with ONNX Runtime on the CPU. */
export class LocalEmbedder implements Embedder {
  readonly id: string
  readonly label: string
  private loading: Promise<{ ort: OrtModule; session: InferenceSession; tokenizer: Tokenizer }> | null = null
  /** One model run at a time across every workspace: runs already use several threads each. */
  private queue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly dir: string,
    private readonly manifest: BundleManifest
  ) {
    this.id = `local:${manifest.model.id}@${manifest.model.commit.slice(0, 12)}`
    this.label = `${manifest.model.id} (on this computer)`
  }

  /** Reads the bundle's manifest; throws an EmbeddingError when the bundle is missing. */
  static async open(bundleRoot: string): Promise<LocalEmbedder> {
    let manifest: BundleManifest
    try {
      manifest = JSON.parse(await readFile(join(bundleRoot, 'manifest.json'), 'utf8')) as BundleManifest
    } catch {
      throw new EmbeddingError(`The embedding model is not installed (${bundleRoot}). Run npm run embeddings:prepare when building from source.`, false)
    }
    if (!manifest.model?.id || !manifest.model.onnx) throw new EmbeddingError('The embedding model bundle has an unreadable manifest.', false)
    return new LocalEmbedder(join(bundleRoot, manifest.model.id), manifest)
  }

  private load(): Promise<{ ort: OrtModule; session: InferenceSession; tokenizer: Tokenizer }> {
    this.loading ??= (async () => {
      let ort: OrtModule
      try {
        ort = createRequire(import.meta.url)('onnxruntime-node') as OrtModule
      } catch (error) {
        throw new EmbeddingError(`ONNX Runtime is not available on this platform (${process.platform}-${process.arch}): ${error instanceof Error ? error.message : String(error)}`, false)
      }
      try {
        const [tokenizerJson, tokenizerConfig] = await Promise.all([
          readFile(join(this.dir, 'tokenizer.json'), 'utf8'),
          readFile(join(this.dir, 'tokenizer_config.json'), 'utf8')
        ])
        const tokenizer = new Tokenizer(JSON.parse(tokenizerJson) as object, JSON.parse(tokenizerConfig) as object)
        const threads = Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)))
        const session = await ort.InferenceSession.create(join(this.dir, this.manifest.model.onnx), {
          intraOpNumThreads: threads,
          interOpNumThreads: 1,
          executionMode: 'sequential',
          graphOptimizationLevel: 'all',
          // Idle worker threads sleep instead of spinning, so background
          // indexing does not hold cores the rest of the computer needs.
          extra: { session: { intra_op: { allow_spinning: '0' }, inter_op: { allow_spinning: '0' } } }
        })
        return { ort, session, tokenizer }
      } catch (error) {
        throw new EmbeddingError(`The embedding model could not be loaded: ${error instanceof Error ? error.message : String(error)}`, false)
      }
    })()
    // A failed load is not cached as a permanent failure of this object; a new attempt can start fresh.
    this.loading.catch(() => {
      this.loading = null
    })
    return this.loading
  }

  embed(texts: string[], kind: 'document' | 'query', signal: AbortSignal): Promise<Float32Array[]> {
    const run = this.queue.then(() => this.run(texts, kind, signal))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async run(texts: string[], kind: 'document' | 'query', signal: AbortSignal): Promise<Float32Array[]> {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    const { ort, session, tokenizer } = await this.load()
    const limit = kind === 'query' ? MAX_QUERY_TOKENS : MAX_DOCUMENT_TOKENS
    const encoded = texts.map((text, index) => {
      const ids = tokenizer.encode(text).ids
      // Keep the closing special token when cutting a long text to the limit.
      return { index, ids: ids.length > limit ? [...ids.slice(0, limit - 1), ids[ids.length - 1]!] : ids }
    })
    encoded.sort((a, b) => a.ids.length - b.ids.length)
    const results = new Array<Float32Array>(texts.length)
    for (let start = 0; start < encoded.length; start += LOCAL_BATCH) {
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      const batch = encoded.slice(start, start + LOCAL_BATCH)
      const width = Math.max(...batch.map((item) => item.ids.length))
      const ids = new BigInt64Array(batch.length * width)
      const mask = new BigInt64Array(batch.length * width)
      batch.forEach((item, row) => {
        item.ids.forEach((id, column) => {
          ids[row * width + column] = BigInt(id)
          mask[row * width + column] = 1n
        })
      })
      const feeds: Record<string, Tensor> = {
        input_ids: new ort.Tensor('int64', ids, [batch.length, width]),
        attention_mask: new ort.Tensor('int64', mask, [batch.length, width])
      }
      if (session.inputNames.includes('token_type_ids')) feeds['token_type_ids'] = new ort.Tensor('int64', new BigInt64Array(batch.length * width), [batch.length, width])
      let output: InferenceSession.OnnxValueMapType
      try {
        output = await session.run(feeds)
      } catch (error) {
        throw new EmbeddingError(`The embedding model failed: ${error instanceof Error ? error.message : String(error)}`, false)
      }
      // The export's sentence embedding is the [CLS] token, the model's pooling.
      const pooled = (output['sentence_embedding'] ?? output['last_hidden_state']) as Tensor | undefined
      if (!pooled) throw new EmbeddingError('The embedding model returned no embedding output.', false)
      const data = pooled.data as Float32Array
      const dims = pooled.dims.at(-1)!
      const stride = output['sentence_embedding'] ? dims : width * dims
      batch.forEach((item, row) => {
        results[item.index] = normalize(Float32Array.from(data.subarray(row * stride, row * stride + dims)))
      })
    }
    return results
  }

  async dispose(): Promise<void> {
    const loading = this.loading
    this.loading = null
    if (!loading) return
    try {
      const { session } = await loading
      await session.release()
    } catch {
      // Nothing was loaded.
    }
  }
}

/* ───────────── A provider's embeddings endpoint ───────────── */

const PROVIDER_BATCH = 64
/** One embeddings request may take this long (retries included) before it counts as a failure. */
const PROVIDER_TIMEOUT_MS = 90_000

/** POSTs to `{base}/embeddings` of an OpenAI-compatible provider (OpenAI, Ollama, LM Studio, vLLM, Mistral, Together, …). */
export class ProviderEmbedder implements Embedder {
  readonly id: string
  readonly label: string

  constructor(
    private readonly provider: ResolvedProvider,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch,
    private readonly timeoutMs = PROVIDER_TIMEOUT_MS
  ) {
    // The endpoint is part of the identity: the same provider entry pointed at another
    // server is another model, and its vectors must not be mixed with the old ones.
    this.id = `provider:${provider.id}:${sha256(provider.baseUrl).slice(0, 12)}:${model}`
    this.label = `${model} (${provider.name})`
  }

  async embed(texts: string[], _kind: 'document' | 'query', signal: AbortSignal): Promise<Float32Array[]> {
    const results: Float32Array[] = []
    for (let start = 0; start < texts.length; start += PROVIDER_BATCH) {
      const batch = texts.slice(start, start + PROVIDER_BATCH)
      // Transient failures are retried inside `request` (with backoff and retry-after); the
      // deadline bounds the whole attempt, so a provider that never answers cannot stall indexing.
      const context = { provider: this.provider, fetch: this.fetchImpl, signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) }
      let body: unknown
      try {
        const response = await request(context, endpoint(this.provider.baseUrl, 'embeddings'), {
          method: 'POST',
          headers: openAiHeaders(context),
          body: JSON.stringify({ model: this.model, input: batch, encoding_format: 'float' })
        })
        body = await readJsonBody(response)
      } catch (error) {
        if (signal.aborted) throw error
        if (isAbortError(error)) throw new EmbeddingError(`${this.provider.name} did not answer within ${Math.round(this.timeoutMs / 1000)} seconds.`, true)
        const status = error instanceof ProviderError ? error.status : undefined
        // Network failures, timeouts, rate limits and server errors may clear; a rejected key, model or request will not.
        const retryable = status === undefined || status === 408 || status === 429 || status >= 500
        throw new EmbeddingError(`${this.provider.name}: ${error instanceof Error ? error.message : String(error)}`, retryable)
      }
      const data = asArray(asRecord(body)?.['data'])
      if (data.length !== batch.length) throw new EmbeddingError(`${this.provider.name} returned ${data.length} embeddings for ${batch.length} texts.`, false)
      const ordered = [...data].sort((a, b) => (asNumber(asRecord(a)?.['index']) ?? 0) - (asNumber(asRecord(b)?.['index']) ?? 0))
      for (const item of ordered) {
        const values = asArray(asRecord(item)?.['embedding'])
        if (values.length === 0 || values.some((value) => typeof value !== 'number')) {
          throw new EmbeddingError(`${this.provider.name} returned an embedding that is not a list of numbers (base64 output is not supported).`, false)
        }
        results.push(normalize(Float32Array.from(values as number[])))
      }
    }
    return results
  }

  async dispose(): Promise<void> {
    // Nothing is held open.
  }
}
