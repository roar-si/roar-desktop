import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import type { Transform } from 'node:stream'

/**
 * Captured bodies are kept in the form a person and the agent can read: a
 * gzip or brotli response is decoded once, bounded by the capture limit, and
 * marked with the encoding it arrived in. A body that cannot be decoded, or
 * that is binary, stays as bytes and is offered as base64.
 */

export interface CapturedBody {
  /** The bytes kept for reading (decoded when possible). */
  data: Buffer
  /** Bytes as they travelled, including any that were not kept. */
  size: number
  /** The body was longer than the capture limit, or its compressed stream was cut. */
  truncated: boolean
  /** The Content-Encoding it arrived in. */
  encoding: string | null
  contentType: string | null
  /** The bytes are decoded from `encoding` (false when decoding failed). */
  decoded: boolean
  binary: boolean
  charset: string | null
}

export interface PrepareBodyOptions {
  contentType?: string | null
  contentEncoding?: string | null
  /** Total bytes received before the capture limit cut them off. */
  receivedBytes?: number
  /** The capture already stopped at the limit. */
  truncated?: boolean
  limit: number
}

const TEXT_TYPES = [
  /^text\//i,
  /^application\/(json|ld\+json|xml|xhtml\+xml|javascript|ecmascript|x-javascript|graphql|x-www-form-urlencoded|yaml|x-yaml|csv|ndjson|x-ndjson|sql|event-stream|problem\+json|merge-patch\+json|json-patch\+json)$/i,
  /^application\/[^;]+\+(json|xml)$/i,
  /^application\/vnd\.[^;]+\+(json|xml)$/i
]
const BINARY_TYPES = /^(image|audio|video|font)\/|^application\/(octet-stream|pdf|zip|gzip|x-gzip|x-tar|wasm|protobuf|x-protobuf|grpc|vnd\.ms-|x-7z|x-rar|x-bzip2|x-xz|x-font)/i

/** The charset named by a Content-Type, lowercased, or null. */
export function charsetOf(contentType: string | null | undefined): string | null {
  if (!contentType) return null
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)
  return match?.[1]?.toLowerCase() ?? null
}

function mimeOf(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

/** Whether bytes are text a person can read, judged by type and then by content. */
export function isTextual(contentType: string | null | undefined, sample: Buffer): boolean {
  const mime = mimeOf(contentType)
  if (mime) {
    if (BINARY_TYPES.test(mime)) return false
    if (TEXT_TYPES.some((pattern) => pattern.test(mime))) return true
    // An unknown application type is judged by its bytes below.
  }
  if (sample.length === 0) return true
  const head = sample.subarray(0, Math.min(sample.length, 4096))
  if (head.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head)
    return true
  } catch {
    return false
  }
}

/** Decodes bytes to text with the body's charset, replacing malformed sequences. */
export function textOf(data: Buffer, charset: string | null): string {
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(data)
    } catch {
      // An unknown charset label: UTF-8 is the safe reading.
    }
  }
  return data.toString('utf8')
}

/** The decoded body, whether the decoded output was cut at the limit, and whether decoding succeeded. */
interface DecodeResult {
  data: Buffer
  truncated: boolean
  ok: boolean
}

function decoderFor(encoding: string): (() => Transform) | null {
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return createGunzip
    case 'deflate':
      return createInflate
    case 'br':
      return createBrotliDecompress
    case 'identity':
    case '':
      return null
    default:
      return null
  }
}

/** Inflates one layer, keeping at most `limit` bytes and stopping early. */
function decodeLayer(factory: () => Transform, data: Buffer, limit: number): Promise<DecodeResult> {
  return new Promise((resolve) => {
    const stream = factory()
    const chunks: Buffer[] = []
    let length = 0
    let settled = false
    const finish = (truncated: boolean, ok: boolean): void => {
      if (settled) return
      settled = true
      stream.destroy()
      resolve({ data: Buffer.concat(chunks), truncated, ok })
    }
    stream.on('data', (chunk: Buffer) => {
      if (length >= limit) {
        finish(true, true)
        return
      }
      const room = limit - length
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk
      chunks.push(kept)
      length += kept.length
      if (kept.length < chunk.length) finish(true, true)
    })
    stream.on('end', () => finish(false, true))
    // A stream that fails after producing bytes still has a usable prefix; it
    // is marked cut so the caller keeps it as decoded but incomplete. No bytes
    // means the encoding could not be read, and the raw body is kept instead.
    stream.on('error', () => finish(true, length > 0))
    stream.end(data)
  })
}

/**
 * Removes Content-Encoding layers in reverse order. A stream cut at the limit
 * still yields the decoded prefix; an unreadable stream is reported so the
 * caller can keep the raw bytes.
 */
async function decodeContent(data: Buffer, encoding: string, limit: number): Promise<DecodeResult> {
  const layers = encoding
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .reverse()
  let current = data
  let truncated = false
  for (const layer of layers) {
    const factory = decoderFor(layer)
    if (!factory) return { data, truncated: false, ok: false }
    const result = await decodeLayer(factory, current, limit)
    if (!result.ok) return { data, truncated: false, ok: false }
    current = result.data
    truncated = truncated || result.truncated
  }
  return { data: current, truncated, ok: true }
}

export async function prepareBody(raw: Buffer, options: PrepareBodyOptions): Promise<CapturedBody> {
  const limit = Math.max(1, options.limit)
  const encoding = options.contentEncoding?.trim().toLowerCase() || null
  const contentType = options.contentType?.trim() || null
  const received = options.receivedBytes ?? raw.length
  let data = raw.length > limit ? raw.subarray(0, limit) : raw
  let truncated = options.truncated === true || raw.length > limit
  let decoded = true
  if (encoding && !truncated) {
    const result = await decodeContent(data, encoding, limit)
    if (result.ok) {
      data = result.data
      truncated = truncated || result.truncated
      decoded = true
    } else {
      decoded = false
    }
  } else if (encoding) {
    // A cut compressed stream cannot be inflated; keep the bytes as they are.
    decoded = false
  }
  if (data.length > limit) {
    data = data.subarray(0, limit)
    truncated = true
  }
  const charset = charsetOf(contentType)
  return {
    data,
    size: Math.max(received, raw.length),
    truncated,
    encoding,
    contentType,
    decoded,
    binary: !decoded || !isTextual(contentType, data),
    charset
  }
}

/** A body that was written by a rule or a breakpoint, already text. */
export function bodyFromText(text: string, contentType: string | null, limit: number): CapturedBody {
  const bytes = Buffer.from(text, 'utf8')
  const data = bytes.length > limit ? bytes.subarray(0, limit) : bytes
  return {
    data,
    size: bytes.length,
    truncated: bytes.length > limit,
    encoding: null,
    contentType,
    decoded: true,
    binary: false,
    charset: charsetOf(contentType)
  }
}

/** An empty body, for a request or response that has none. */
export function emptyBody(contentType: string | null): CapturedBody {
  return {
    data: Buffer.alloc(0),
    size: 0,
    truncated: false,
    encoding: null,
    contentType,
    decoded: true,
    binary: false,
    charset: charsetOf(contentType)
  }
}
