/**
 * Reads WebSocket frames as they pass through the proxy without changing them.
 * A tap sees each direction's byte stream, reassembles fragmented messages and
 * reports text, binary descriptions and close frames. Compression is disabled
 * during the handshake, so a text frame is readable text here; a frame larger
 * than the capture bound is counted and skipped rather than buffered.
 */

export type TapDirection = 'up' | 'down'

export interface TappedMessage {
  direction: TapDirection
  kind: 'text' | 'binary' | 'close'
  text: string
  bytes: number
  truncated: boolean
}

export interface FrameTapOptions {
  onMessage: (message: TappedMessage) => void
  /** Called when the byte stream is not valid WebSocket framing. */
  onError?: (message: string) => void
  maxMessageBytes?: number
  maxBufferBytes?: number
}

interface MessageState {
  buffer: Buffer
  fragments: Buffer[]
  fragmentBytes: number
  fragmentOpcode: 1 | 2 | null
  fragmentTruncated: boolean
  fragmentTotal: number
  /** A payload larger than the bound is discarded as it arrives. */
  skipRemaining: number
  /** The opcode of the discarded frame; 0 continues the message already in progress. */
  skipOpcode: 0 | 1 | 2 | null
  skipFin: boolean
  skipTotal: number
}

const DEFAULT_MAX_MESSAGE = 64 * 1024
const DEFAULT_MAX_BUFFER = 1024 * 1024

function initialState(): MessageState {
  return {
    buffer: Buffer.alloc(0),
    fragments: [],
    fragmentBytes: 0,
    fragmentOpcode: null,
    fragmentTruncated: false,
    fragmentTotal: 0,
    skipRemaining: 0,
    skipOpcode: null,
    skipFin: false,
    skipTotal: 0
  }
}

function unmask(payload: Buffer, mask: Buffer): Buffer {
  const out = Buffer.allocUnsafe(payload.length)
  for (let index = 0; index < payload.length; index++) out[index] = payload[index]! ^ mask[index & 3]!
  return out
}

function describeBinary(bytes: number): string {
  return `Binary message, ${bytes} byte${bytes === 1 ? '' : 's'}.`
}

export class FrameTap {
  private readonly states: Record<TapDirection, MessageState> = { up: initialState(), down: initialState() }
  private readonly maxMessage: number
  private readonly maxBuffer: number

  constructor(private readonly options: FrameTapOptions) {
    this.maxMessage = Math.max(1024, options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE)
    this.maxBuffer = Math.max(this.maxMessage * 2, options.maxBufferBytes ?? DEFAULT_MAX_BUFFER)
  }

  push(direction: TapDirection, chunk: Buffer): void {
    if (chunk.length === 0) return
    const state = this.states[direction]
    if (state.skipRemaining > 0) {
      this.consumeSkipped(state, direction, chunk)
      return
    }
    state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk])
    if (state.buffer.length > this.maxBuffer) {
      this.options.onError?.('The WebSocket frame buffer grew past its bound; messages were not captured.')
      state.buffer = Buffer.alloc(0)
      this.resetMessage(state)
      return
    }
    this.drain(state, direction)
  }

  private consumeSkipped(state: MessageState, direction: TapDirection, chunk: Buffer): void {
    const take = Math.min(state.skipRemaining, chunk.length)
    state.skipRemaining -= take
    state.skipTotal += take
    if (state.skipRemaining > 0) return
    this.completeSkip(state, direction)
    const rest = chunk.subarray(take)
    if (rest.length > 0) {
      state.buffer = rest
      this.drain(state, direction)
    }
  }

  /**
   * Ends a frame whose payload was discarded. A data frame starts or ends a
   * message as usual, but the message is reported as truncated; a continuation
   * finishes the message whose earlier fragments are still held.
   */
  private completeSkip(state: MessageState, direction: TapDirection): void {
    const opcode = state.skipOpcode
    const fin = state.skipFin
    const total = state.skipTotal
    state.skipOpcode = null
    state.skipFin = false
    state.skipTotal = 0
    if (opcode === null) return
    if (opcode === 0) {
      if (state.fragmentOpcode === null) {
        this.options.onError?.('A WebSocket continuation frame arrived without a message to continue.')
        return
      }
      state.fragmentTotal += total
      state.fragmentTruncated = true
      if (fin) this.finishFragments(state, direction)
      return
    }
    if (state.fragmentOpcode !== null) {
      this.options.onError?.('A new WebSocket message began before the previous one ended; the earlier message was dropped.')
      this.resetMessage(state)
    }
    if (fin) {
      this.emitSkipped(direction, opcode, total)
      return
    }
    state.fragmentTruncated = true
    state.fragmentOpcode = opcode
    state.fragmentTotal = total
  }

  private drain(state: MessageState, direction: TapDirection): void {
    for (;;) {
      if (state.skipRemaining > 0) return
      const buffer = state.buffer
      if (buffer.length < 2) return
      const first = buffer[0]!
      const second = buffer[1]!
      const fin = (first & 0x80) !== 0
      const rsv = first & 0x70
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const high = buffer.readUInt32BE(2)
        const low = buffer.readUInt32BE(6)
        if (high > 0x1f_ffff) {
          this.options.onError?.('A WebSocket frame declared a payload larger than can be handled; capture stopped for this direction.')
          state.buffer = Buffer.alloc(0)
          this.resetMessage(state)
          return
        }
        length = high * 0x1_0000_0000 + low
        offset = 10
      }
      const maskOffset = offset
      if (masked) offset += 4
      if (buffer.length < offset) return
      if (rsv !== 0) {
        this.options.onError?.('A compressed WebSocket frame was seen; message capture needs an uncompressed handshake.')
        state.buffer = Buffer.alloc(0)
        this.resetMessage(state)
        return
      }
      const control = opcode >= 0x8
      if (control && (!fin || length > 125)) {
        this.options.onError?.('A WebSocket control frame was fragmented or too large; capture stopped for this direction.')
        state.buffer = Buffer.alloc(0)
        this.resetMessage(state)
        return
      }
      if (length > this.maxMessage) {
        // Discard the payload without holding it; the header is consumed now.
        const available = Math.min(length, buffer.length - offset)
        state.buffer = buffer.subarray(offset + available)
        state.skipRemaining = length - available
        state.skipOpcode = opcode === 0 || opcode === 1 || opcode === 2 ? opcode : null
        state.skipFin = fin
        state.skipTotal = available
        if (state.skipRemaining === 0) this.completeSkip(state, direction)
        continue
      }
      if (buffer.length < offset + length) return
      const payload = masked ? unmask(buffer.subarray(offset, offset + length), buffer.subarray(maskOffset, maskOffset + 4)) : buffer.subarray(offset, offset + length)
      state.buffer = buffer.subarray(offset + length)
      this.frame(state, direction, fin, opcode, payload)
    }
  }

  private frame(state: MessageState, direction: TapDirection, fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      let code = 1005
      let reason = ''
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0)
        reason = payload.subarray(2).toString('utf8')
      }
      this.options.onMessage({
        direction,
        kind: 'close',
        text: reason ? `Close ${code}: ${reason}` : `Close ${code}`,
        bytes: payload.length,
        truncated: false
      })
      this.resetMessage(state)
      return
    }
    if (opcode === 0x9 || opcode === 0xa) return
    if (opcode === 0x0) {
      if (state.fragmentOpcode === null) {
        this.options.onError?.('A WebSocket continuation frame arrived without a message to continue.')
        return
      }
      this.addFragment(state, payload)
      if (fin) this.finishFragments(state, direction)
      return
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (state.fragmentOpcode !== null) {
        this.options.onError?.('A new WebSocket message began before the previous one ended; the earlier message was dropped.')
        this.resetMessage(state)
      }
      if (fin) {
        this.emitPayload(direction, opcode, payload, false)
      } else {
        state.fragmentOpcode = opcode
        this.addFragment(state, payload)
      }
      return
    }
    this.options.onError?.(`A WebSocket frame used an unknown opcode (${opcode}).`)
  }

  private addFragment(state: MessageState, payload: Buffer): void {
    state.fragmentTotal += payload.length
    if (state.fragmentTruncated) return
    if (state.fragmentBytes + payload.length > this.maxMessage) {
      state.fragmentTruncated = true
      return
    }
    state.fragments.push(payload)
    state.fragmentBytes += payload.length
  }

  private finishFragments(state: MessageState, direction: TapDirection): void {
    const opcode = state.fragmentOpcode ?? 1
    const total = state.fragmentTotal
    const truncated = state.fragmentTruncated
    const payload = Buffer.concat(state.fragments)
    this.resetMessage(state)
    this.emitPayload(direction, opcode, payload, truncated, total)
  }

  private emitPayload(direction: TapDirection, opcode: number, payload: Buffer, truncated: boolean, total = payload.length): void {
    if (opcode === 0x1) {
      const text = payload.toString('utf8')
      this.options.onMessage({
        direction,
        kind: 'text',
        text: truncated ? `${text.slice(0, this.maxMessage)}\n[message truncated; ${total} bytes]` : text,
        bytes: total,
        truncated
      })
      return
    }
    this.options.onMessage({
      direction,
      kind: 'binary',
      text: truncated ? `Binary message, ${total} bytes; only the first ${payload.length} bytes were kept.` : describeBinary(total),
      bytes: total,
      truncated
    })
  }

  private emitSkipped(direction: TapDirection, opcode: 1 | 2, total: number): void {
    this.options.onMessage({
      direction,
      kind: opcode === 1 ? 'text' : 'binary',
      text: opcode === 1 ? `Text message of ${total} bytes was larger than the capture bound.` : `Binary message of ${total} bytes was larger than the capture bound.`,
      bytes: total,
      truncated: true
    })
  }

  private resetMessage(state: MessageState): void {
    state.fragments = []
    state.fragmentBytes = 0
    state.fragmentOpcode = null
    state.fragmentTruncated = false
    state.fragmentTotal = 0
  }
}
