/**
 * Reads Server-Sent Events from a response stream without holding the stream
 * back: each event is reported as soon as its terminating blank line arrives.
 * The parser follows the event-stream rules for field names, comments,
 * multi-line data and CR/LF/CRLF endings, and bounds one event's text.
 */

export interface SseEvent {
  event: string
  id: string | null
  data: string
  retry: number | null
  /** A readable rendering, bounded. */
  text: string
  bytes: number
  truncated: boolean
}

export interface SseTapOptions {
  onEvent: (event: SseEvent) => void
  maxEventBytes?: number
}

const DEFAULT_MAX_EVENT = 64 * 1024

export class SseTap {
  private readonly decoder = new TextDecoder('utf-8')
  private readonly maxEvent: number
  private pending = ''
  private event: string | null = null
  private id: string | null = null
  private retry: number | null = null
  private data: string[] = []
  private dataBytes = 0
  private truncated = false
  private skippingLine = false

  constructor(private readonly options: SseTapOptions) {
    this.maxEvent = Math.max(1024, options.maxEventBytes ?? DEFAULT_MAX_EVENT)
  }

  push(chunk: Buffer): void {
    this.pending += this.decoder.decode(chunk, { stream: true })
    if (this.skippingLine) {
      const end = this.pending.search(/[\r\n]/)
      if (end < 0) {
        this.pending = ''
        return
      }
      this.pending = this.pending.slice(end + 1)
      this.skippingLine = false
    }
    this.drain(false)
    if (!this.skippingLine && this.pending.length > this.maxEvent * 2 && !/[\r\n]/.test(this.pending)) {
      // One line is already past the bound; drop it rather than growing without end.
      this.truncated = true
      this.pending = ''
      this.skippingLine = true
    }
  }

  /** Flushes the decoder and any event that was complete except for its blank line. */
  end(): void {
    this.pending += this.decoder.decode()
    if (this.skippingLine) {
      this.pending = ''
      this.skippingLine = false
      this.truncated = true
    }
    this.drain(true)
    if (this.pending.length > 0) {
      const line = this.pending.slice(0, this.maxEvent * 2)
      if (line.length < this.pending.length) this.truncated = true
      this.pending = ''
      this.line(line)
    }
    this.dispatch()
  }

  private drain(final: boolean): void {
    for (;;) {
      const cr = this.pending.indexOf('\r')
      const lf = this.pending.indexOf('\n')
      let index: number
      if (cr < 0) index = lf
      else if (lf < 0) index = cr
      else index = Math.min(cr, lf)
      if (index < 0) return
      if (this.pending[index] === '\r' && index === this.pending.length - 1 && !final) {
        // A trailing CR may be the first half of CRLF; wait for the next chunk.
        return
      }
      let skip = 1
      if (this.pending[index] === '\r' && this.pending[index + 1] === '\n') skip = 2
      if (index > this.maxEvent * 2) {
        // A single line past the bound is not parsed; its event is marked cut.
        this.truncated = true
        this.pending = this.pending.slice(index + skip)
        continue
      }
      const line = this.pending.slice(0, index)
      this.pending = this.pending.slice(index + skip)
      this.line(line)
    }
  }

  private line(line: string): void {
    if (line === '') {
      this.dispatch()
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'event':
        this.event = value
        break
      case 'data':
        this.addData(value)
        break
      case 'id':
        if (!value.includes('\0')) this.id = value
        break
      case 'retry': {
        if (/^\d+$/.test(value)) {
          const retry = Number(value)
          if (Number.isSafeInteger(retry)) this.retry = retry
        }
        break
      }
      default:
        break
    }
  }

  private addData(value: string): void {
    if (this.truncated) return
    const room = this.maxEvent - this.dataBytes
    if (room <= 0) {
      this.truncated = true
      return
    }
    if (value.length > room) {
      this.data.push(value.slice(0, room))
      this.dataBytes += room
      this.truncated = true
      return
    }
    this.data.push(value)
    this.dataBytes += value.length + 1
  }

  private dispatch(): void {
    if (this.data.length === 0 && this.event === null && this.id === null && this.retry === null) return
    const event = this.event ?? 'message'
    const data = this.data.join('\n')
    const parts = [`event: ${event}`]
    if (this.id !== null) parts.push(`id: ${this.id}`)
    if (this.retry !== null) parts.push(`retry: ${this.retry}`)
    parts.push(`data: ${data}`)
    if (this.truncated) parts.push('[event truncated at the capture bound]')
    const text = parts.join('\n')
    this.options.onEvent({
      event,
      id: this.id,
      data,
      retry: this.retry,
      text,
      bytes: this.dataBytes,
      truncated: this.truncated
    })
    this.event = null
    this.id = null
    this.retry = null
    this.data = []
    this.dataBytes = 0
    this.truncated = false
  }
}
