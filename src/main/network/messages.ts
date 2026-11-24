import type { NetworkMessage } from '@shared/network'

/**
 * Collects WebSocket and SSE messages for one flow. A stream can produce
 * thousands of messages, so both the number of messages and the text kept for
 * them are bounded; the oldest are dropped first and one notice records how
 * many were lost. One long message is shortened rather than allowed to take
 * the whole budget.
 */

export interface MessageInput {
  direction: 'up' | 'down'
  kind: NetworkMessage['kind']
  text: string
  bytes: number
  truncated: boolean
}

export interface MessageCollectorOptions {
  maxMessages?: number
  maxTextBytes?: number
  maxBytes?: number
}

const DEFAULT_MAX_MESSAGES = 5000
const DEFAULT_MAX_TEXT = 8 * 1024
const DEFAULT_MAX_BYTES = 1024 * 1024

export class MessageCollector {
  private list: NetworkMessage[] = []
  private bytes = 0
  private seq = 0
  private dropped = 0
  private noticeAdded = false
  private readonly now: () => number
  private readonly maxMessages: number
  private readonly maxText: number
  private readonly maxBytes: number

  constructor(now: () => number, options: MessageCollectorOptions = {}) {
    this.now = now
    this.maxMessages = Math.max(1, options.maxMessages ?? DEFAULT_MAX_MESSAGES)
    this.maxText = Math.max(256, options.maxTextBytes ?? DEFAULT_MAX_TEXT)
    this.maxBytes = Math.max(this.maxText, options.maxBytes ?? DEFAULT_MAX_BYTES)
  }

  push(message: MessageInput): void {
    const shortened = message.text.length > this.maxText
    const text = shortened
      ? `${message.text.slice(0, this.maxText)}\n[message truncated; ${message.bytes} bytes]`
      : message.text
    this.list.push({
      seq: ++this.seq,
      at: this.now(),
      direction: message.direction,
      kind: message.kind,
      text,
      bytes: message.bytes,
      truncated: message.truncated || shortened
    })
    this.bytes += Buffer.byteLength(text, 'utf8')
    while (this.list.length > this.maxMessages || this.bytes > this.maxBytes) {
      const dropped = this.list.shift()
      if (!dropped) break
      this.bytes -= Buffer.byteLength(dropped.text, 'utf8')
      this.dropped++
    }
  }

  /** The messages captured so far, without the dropped-message notice. */
  snapshot(): NetworkMessage[] {
    return this.list
  }

  /** The final list, including one notice when messages had to be dropped. */
  finish(): NetworkMessage[] {
    if (this.dropped > 0 && !this.noticeAdded) {
      this.noticeAdded = true
      const dropped = this.dropped
      this.list.push({
        seq: ++this.seq,
        at: this.now(),
        direction: 'down',
        kind: 'notice',
        text: `${dropped} earlier message${dropped === 1 ? ' was' : 's were'} dropped to keep this capture within its bound.`,
        bytes: 0,
        truncated: true
      })
    }
    return this.list
  }
}
