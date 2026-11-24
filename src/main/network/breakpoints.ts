import {
  breakpointResumeSchema,
  parseNetworkUrl,
  type BreakpointResume,
  type NetworkBreakpoint,
  type NetworkEvent,
  type NetworkHeader
} from '@shared/network'
import type { Logger } from '../logger'
import { newId } from '../store/atomic'

/**
 * Flows held at a breakpoint. A rule pauses an exchange, this controller keeps
 * the exchange alive and shows what is waiting, and a person or the agent lets
 * it continue with changes. The exchange is bounded by time: an unanswered
 * breakpoint expires so a forgotten pause cannot hold a connection forever.
 *
 * What is shown is masked. Changes are a patch, not a replacement, so a masked
 * header copied back never overwrites the value it hid.
 */

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const MAX_HELD = 100
const MAX_HEADERS = 500
const MAX_PREVIEW = 64_000
const DEFAULT_TIMEOUT_MS = 120_000

export class BreakpointError extends Error {}

export interface BreakpointInput {
  flowId: string
  stage: 'request' | 'response'
  method: string
  url: string
  status?: number
  headers: NetworkHeader[]
  /** The decoded text body, when it is text. */
  body: string | null
  bodyTruncated: boolean
  /** Why the flow is paused, such as the rule that asked for it. */
  reason: string
  timeoutMs?: number
}

export interface BreakpointControllerOptions {
  log: Logger
  emit: (event: NetworkEvent) => void
  maskUrl: (url: string) => string
  maskHeaders: (headers: NetworkHeader[]) => NetworkHeader[]
  redactText: (text: string) => string
  now?: () => number
  timeoutMs?: number
}

interface Held {
  breakpoint: NetworkBreakpoint
  resolve: (decision: BreakpointResume | null) => void
  timer: NodeJS.Timeout
}

function checkHeaderName(name: string, where: string): void {
  if (!HEADER_NAME.test(name)) throw new BreakpointError(`${where} "${name}" is not a valid header name.`)
}

function checkHeaderValue(value: string, where: string): void {
  if (/[\r\n]/.test(value)) throw new BreakpointError(`${where} contains a line break, which a header value cannot hold.`)
}

/** Validates a resume decision and returns it unchanged; throws an actionable BreakpointError. */
export function validateResume(decision: BreakpointResume, stage: 'request' | 'response'): BreakpointResume {
  const parsed = breakpointResumeSchema.safeParse(decision)
  if (!parsed.success) {
    throw new BreakpointError(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'resume'}: ${issue.message}`).join('; '))
  }
  const checked = parsed.data
  const edits = checked.url !== undefined || checked.headers !== undefined || checked.removeHeaders !== undefined || checked.body !== undefined || checked.mock !== undefined
  if (checked.drop && edits) throw new BreakpointError('Drop the exchange or change it, not both.')
  if (checked.url !== undefined) {
    if (stage !== 'request') throw new BreakpointError('Only a request breakpoint can change the address.')
    if (!parseNetworkUrl(checked.url)) throw new BreakpointError(`"${checked.url}" is not an absolute http or https address.`)
  }
  for (const header of checked.headers ?? []) {
    checkHeaderName(header.name, 'The header name')
    checkHeaderValue(header.value, `The value for ${header.name}`)
  }
  for (const name of checked.removeHeaders ?? []) checkHeaderName(name, 'The header name to remove')
  if (checked.mock) {
    if (edits && (checked.url !== undefined || checked.headers !== undefined || checked.removeHeaders !== undefined || checked.body !== undefined)) {
      throw new BreakpointError('A mock already supplies the response; do not combine it with header, address or body changes.')
    }
    for (const [name, value] of Object.entries(checked.mock.headers ?? {})) {
      checkHeaderName(name, 'The mock header name')
      checkHeaderValue(value, `The mock header ${name}`)
    }
    if (checked.mock.mimeType) checkHeaderValue(checked.mock.mimeType, 'The mock content type')
  }
  return checked
}

export class BreakpointController {
  private readonly held = new Map<string, Held>()
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(private readonly options: BreakpointControllerOptions) {
    this.now = options.now ?? Date.now
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  }

  /** Holds an exchange and resolves with the decision, or null when it expires or is released. */
  hold(input: BreakpointInput): Promise<BreakpointResume | null> {
    if (this.held.size >= MAX_HELD) {
      throw new BreakpointError(`Too many flows are waiting at breakpoints (${MAX_HELD}). Resume or drop one before another can pause.`)
    }
    const id = `bp_${newId()}`
    const createdAt = this.now()
    const timeoutMs = Math.max(1_000, input.timeoutMs ?? this.timeoutMs)
    const expiresAt = createdAt + timeoutMs
    const body = input.body === null ? null : this.preview(input.body)
    const breakpoint: NetworkBreakpoint = {
      id,
      flowId: input.flowId,
      stage: input.stage,
      createdAt,
      expiresAt,
      method: input.method,
      url: this.options.maskUrl(input.url),
      status: input.status,
      headers: this.options.maskHeaders(input.headers).slice(0, MAX_HEADERS),
      body,
      bodyTruncated: input.bodyTruncated || (input.body !== null && input.body.length > MAX_PREVIEW),
      reason: input.reason
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.expire(id), timeoutMs)
      timer.unref?.()
      this.held.set(id, { breakpoint, resolve, timer })
      this.options.emit({ type: 'breakpoint', breakpoint })
    })
  }

  /** Lets a held exchange continue. The decision is validated before it is accepted. */
  resume(id: string, decision: BreakpointResume): NetworkBreakpoint {
    const entry = this.held.get(id)
    if (!entry) throw new BreakpointError(`Breakpoint ${id} is no longer waiting. It may have expired or been resumed already.`)
    const checked = validateResume(decision, entry.breakpoint.stage)
    this.held.delete(id)
    clearTimeout(entry.timer)
    this.options.emit({ type: 'breakpoint-gone', id })
    entry.resolve(checked)
    return entry.breakpoint
  }

  /** Releases every breakpoint held by a flow, as when its connection closed. */
  releaseFlow(flowId: string): void {
    for (const [id, entry] of this.held) {
      if (entry.breakpoint.flowId !== flowId) continue
      this.held.delete(id)
      clearTimeout(entry.timer)
      this.options.emit({ type: 'breakpoint-gone', id })
      entry.resolve(null)
    }
  }

  /** Releases every held exchange, resolving each as expired so its proxy path ends. */
  clear(): void {
    for (const [id, entry] of this.held) {
      this.held.delete(id)
      clearTimeout(entry.timer)
      this.options.emit({ type: 'breakpoint-gone', id })
      entry.resolve(null)
    }
  }

  list(): NetworkBreakpoint[] {
    return [...this.held.values()].map((entry) => structuredClone(entry.breakpoint)).sort((left, right) => left.createdAt - right.createdAt)
  }

  count(): number {
    return this.held.size
  }

  private expire(id: string): void {
    const entry = this.held.get(id)
    if (!entry) return
    this.held.delete(id)
    this.options.emit({ type: 'breakpoint-gone', id })
    this.options.log.info(`Network breakpoint ${id} expired after ${Math.round((this.now() - entry.breakpoint.createdAt) / 1000)} seconds; the exchange was stopped`)
    entry.resolve(null)
  }

  private preview(body: string): string {
    const redacted = this.options.redactText(body)
    return redacted.length > MAX_PREVIEW ? redacted.slice(0, MAX_PREVIEW) : redacted
  }
}
