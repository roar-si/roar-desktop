export interface SseEvent {
  event: string | null
  data: string
}

/**
 * Incremental Server-Sent Events decoder following the WHATWG parsing rules:
 * any of CRLF / LF / CR ends a line, multi-line `data:` fields are joined with
 * newlines, comment lines are ignored, and a blank line dispatches the event.
 */
export class SseDecoder {
  private buffer = ''
  private dataLines: string[] = []
  private eventName: string | null = null

  push(text: string): SseEvent[] {
    this.buffer += text
    const events: SseEvent[] = []
    let start = 0
    for (;;) {
      let index = -1
      for (let i = start; i < this.buffer.length; i++) {
        const code = this.buffer.charCodeAt(i)
        if (code === 10 || code === 13) {
          index = i
          break
        }
      }
      if (index === -1) break
      let width = 1
      if (this.buffer.charCodeAt(index) === 13) {
        // A trailing CR may be the first half of a CRLF split across chunks.
        if (index === this.buffer.length - 1) break
        if (this.buffer.charCodeAt(index + 1) === 10) width = 2
      }
      const event = this.line(this.buffer.slice(start, index))
      if (event) events.push(event)
      start = index + width
    }
    this.buffer = this.buffer.slice(start)
    return events
  }

  /** Call once the stream has ended to release anything still buffered. */
  flush(): SseEvent[] {
    const events: SseEvent[] = []
    const rest = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer
    this.buffer = ''
    if (rest.length > 0) {
      const event = this.line(rest)
      if (event) events.push(event)
    }
    const last = this.dispatch()
    if (last) events.push(last)
    return events
  }

  private line(line: string): SseEvent | null {
    if (line === '') return this.dispatch()
    if (line.startsWith(':')) return null
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') this.dataLines.push(value)
    else if (field === 'event') this.eventName = value
    return null
  }

  private dispatch(): SseEvent | null {
    if (this.dataLines.length === 0) {
      this.eventName = null
      return null
    }
    const event: SseEvent = { event: this.eventName, data: this.dataLines.join('\n') }
    this.dataLines = []
    this.eventName = null
    return event
  }
}

export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader()
  const text = new TextDecoder('utf-8')
  const decoder = new SseDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      for (const event of decoder.push(text.decode(value, { stream: true }))) yield event
    }
    for (const event of decoder.push(text.decode())) yield event
    for (const event of decoder.flush()) yield event
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
