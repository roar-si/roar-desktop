import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import type { IncomingHttpHeaders } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  connectionTokens,
  fromH2Headers,
  fromNodeHeaders,
  headerValue,
  headerValues,
  isEventStream,
  isWebSocketUpgrade,
  removeHeader,
  replaceHostHeader,
  setHeader,
  statusHasBody,
  stripHopByHop,
  stripRoarHeaders,
  toH2Headers,
  toNodeHeaders
} from '../../src/main/network/headers'
import { bodyFromText, charsetOf, emptyBody, isTextual, prepareBody, textOf } from '../../src/main/network/body'
import { MessageCollector } from '../../src/main/network/messages'
import { SseTap, type SseEvent } from '../../src/main/network/sse'
import { FrameTap, type TappedMessage } from '../../src/main/network/websocket'
import type { NetworkHeader } from '../../src/shared/network'

const header = (name: string, value: string): NetworkHeader => ({ name, value })

describe('header handling', () => {
  it('reads names without regard to case and returns every repeated value', () => {
    const headers = [header('Accept', 'text/html'), header('accept', 'application/json')]
    expect(headerValue(headers, 'ACCEPT')).toBe('text/html')
    expect(headerValues(headers, 'accept')).toEqual(['text/html', 'application/json'])
    expect(headerValue(headers, 'missing')).toBeNull()
  })

  it('replaces the first occurrence and removes later duplicates', () => {
    const headers = [header('X-Test', 'one'), header('Other', 'x'), header('x-test', 'two')]
    setHeader(headers, 'X-Test', 'three')
    expect(headers).toEqual([header('X-Test', 'three'), header('Other', 'x')])
    setHeader(headers, 'New', 'value')
    expect(headers.at(-1)).toEqual(header('New', 'value'))
  })

  it('removes every occurrence and reports whether anything was removed', () => {
    const headers = [header('X-A', '1'), header('x-a', '2'), header('B', '3')]
    expect(removeHeader(headers, 'X-A')).toBe(true)
    expect(headers).toEqual([header('B', '3')])
    expect(removeHeader(headers, 'X-A')).toBe(false)
  })

  it('reads the tokens named by every Connection header', () => {
    const headers = [header('Connection', 'keep-alive, X-Custom'), header('connection', 'TE')]
    expect(connectionTokens(headers)).toEqual(['keep-alive', 'x-custom', 'te'])
  })

  it('strips connection-specific headers and those a Connection header names', () => {
    const headers = [
      header('Connection', 'keep-alive, X-Custom'),
      header('Keep-Alive', 'timeout=5'),
      header('X-Custom', 'value'),
      header('Content-Type', 'text/plain'),
      header('Transfer-Encoding', 'chunked')
    ]
    expect(stripHopByHop(headers)).toEqual([header('Content-Type', 'text/plain')])
  })

  it('keeps the handshake headers only when asked', () => {
    const headers = [header('Connection', 'Upgrade'), header('Upgrade', 'websocket'), header('Keep-Alive', '5'), header('Host', 'example.com')]
    expect(stripHopByHop(headers, true)).toEqual([header('Connection', 'Upgrade'), header('Upgrade', 'websocket'), header('Host', 'example.com')])
  })

  it('builds Node request headers: cookies joined, set-cookie listed, single values last-wins', () => {
    const node = toNodeHeaders([
      header('Cookie', 'a=1'),
      header('cookie', 'b=2'),
      header('Set-Cookie', 'x=1'),
      header('set-cookie', 'y=2'),
      header('X-Test', 'one'),
      header('x-test', 'two'),
      header('Accept-Encoding', 'gzip'),
      header('accept-encoding', 'br')
    ])
    expect(node['Cookie']).toBe('a=1; b=2')
    expect(node['Set-Cookie']).toEqual(['x=1', 'y=2'])
    expect(node['X-Test']).toEqual(['one', 'two'])
    expect(node['Accept-Encoding']).toBe('br')
  })

  it('reads HTTP/2 headers without pseudo-headers', () => {
    const raw = {
      ':method': 'GET',
      ':path': '/',
      'content-type': 'text/plain',
      'set-cookie': ['a=1', 'b=2'],
      'x-empty': undefined
    } as unknown as IncomingHttpHeaders
    expect(fromH2Headers(raw)).toEqual([
      header('content-type', 'text/plain'),
      header('set-cookie', 'a=1'),
      header('set-cookie', 'b=2')
    ])
  })

  it('reads Node incoming headers, splitting repeated values', () => {
    const raw = { 'x-test': ['one', 'two'], accept: 'text/html' } as IncomingHttpHeaders
    expect(fromNodeHeaders(raw)).toEqual([header('x-test', 'one'), header('x-test', 'two'), header('accept', 'text/html')])
  })

  it('builds HTTP/2 headers with lowercase names and no connection headers', () => {
    const result = toH2Headers([
      header('Host', 'example.com'),
      header('Connection', 'keep-alive'),
      header('X-Test', 'one'),
      header('x-test', 'two'),
      header('Cookie', 'a=1'),
      header('cookie', 'b=2')
    ])
    expect(result).toEqual({ host: 'example.com', 'x-test': ['one', 'two'], cookie: 'a=1; b=2' })
  })

  it('recognises an event stream whatever its case and parameters', () => {
    expect(isEventStream([header('Content-Type', 'Text/Event-Stream; charset=utf-8')])).toBe(true)
    expect(isEventStream([header('Content-Type', 'text/plain')])).toBe(false)
    expect(isEventStream([])).toBe(false)
  })

  it("removes Roar's own headers and reports the first tab", () => {
    const result = stripRoarHeaders([
      header('X-Roar-Tab', 'first'),
      header('x-roar-tab', 'second'),
      header('x-roar-flow', 'f_1'),
      header('Accept', '*/*')
    ])
    expect(result.tabId).toBe('first')
    expect(result.headers).toEqual([header('Accept', '*/*')])
    expect(stripRoarHeaders([header('Accept', '*/*')])).toEqual({ headers: [header('Accept', '*/*')], tabId: null })
  })

  it('accepts a WebSocket upgrade only when both headers agree', () => {
    expect(isWebSocketUpgrade([header('Upgrade', 'websocket'), header('Connection', 'keep-alive, Upgrade')])).toBe(true)
    expect(isWebSocketUpgrade([header('Upgrade', 'websocket')])).toBe(false)
    expect(isWebSocketUpgrade([header('Upgrade', 'h2c'), header('Connection', 'Upgrade')])).toBe(false)
  })

  it('replaces Host with the URL authority, including a non-default port', () => {
    const headers = [header('Host', 'old.example')]
    replaceHostHeader(headers, new URL('http://example.com:8080/path'))
    expect(headers).toEqual([header('host', 'example.com:8080')])
  })

  it('knows which statuses carry a body', () => {
    expect(statusHasBody(200)).toBe(true)
    expect(statusHasBody(101)).toBe(false)
    expect(statusHasBody(204)).toBe(false)
    expect(statusHasBody(205)).toBe(false)
    expect(statusHasBody(304)).toBe(false)
  })
})

describe('body preparation', () => {
  it('reads a charset label, quoted or not', () => {
    expect(charsetOf('text/html; charset=UTF-8')).toBe('utf-8')
    expect(charsetOf('text/html; charset="ISO-8859-1"')).toBe('iso-8859-1')
    expect(charsetOf('text/html')).toBeNull()
    expect(charsetOf(null)).toBeNull()
  })

  it('judges text by declared type first and bytes second', () => {
    expect(isTextual('text/html', Buffer.alloc(0))).toBe(true)
    expect(isTextual('application/json', Buffer.from('{}'))).toBe(true)
    expect(isTextual('application/vnd.api+json', Buffer.from('{}'))).toBe(true)
    expect(isTextual('image/png', Buffer.from('not really'))).toBe(false)
    expect(isTextual(null, Buffer.from([0x68, 0x00, 0x69]))).toBe(false)
    expect(isTextual(null, Buffer.from([0xff, 0xfe]))).toBe(false)
    expect(isTextual(null, Buffer.from('plain words'))).toBe(true)
  })

  it('decodes text with the named charset and falls back to UTF-8', () => {
    expect(textOf(Buffer.from([0xe9]), 'iso-8859-1')).toBe('é')
    expect(textOf(Buffer.from('héllo'), 'utf-8')).toBe('héllo')
    expect(textOf(Buffer.from('héllo'), 'x-unknown-charset')).toBe('héllo')
  })

  it('inflates a gzip body and records the encoding it arrived in', async () => {
    const text = 'a response body that was compressed'
    const raw = gzipSync(Buffer.from(text))
    const body = await prepareBody(raw, { contentType: 'text/plain; charset=utf-8', contentEncoding: 'gzip', limit: 4096 })
    expect(body.data.toString('utf8')).toBe(text)
    expect(body.decoded).toBe(true)
    expect(body.binary).toBe(false)
    expect(body.truncated).toBe(false)
    expect(body.encoding).toBe('gzip')
    expect(body.size).toBe(raw.length)
    expect(body.charset).toBe('utf-8')
  })

  it('inflates deflate and brotli bodies', async () => {
    const text = 'deflated content'
    const deflated = await prepareBody(deflateSync(Buffer.from(text)), { contentType: 'text/plain', contentEncoding: 'deflate', limit: 4096 })
    expect(deflated.data.toString('utf8')).toBe(text)
    const brotli = await prepareBody(brotliCompressSync(Buffer.from(text)), { contentType: 'text/plain', contentEncoding: 'br', limit: 4096 })
    expect(brotli.data.toString('utf8')).toBe(text)
  })

  it('keeps a compressed body it cannot inflate and marks it binary', async () => {
    const raw = gzipSync(Buffer.from('hello'))
    const body = await prepareBody(raw, { contentType: 'text/plain', contentEncoding: 'gzip', truncated: true, limit: 4096 })
    expect(body.data).toEqual(raw)
    expect(body.decoded).toBe(false)
    expect(body.binary).toBe(true)
    expect(body.truncated).toBe(true)
  })

  it('keeps the decoded prefix of a compressed stream that ends early', async () => {
    const text = 'a body whose compressed stream was cut before its trailer'
    const whole = gzipSync(Buffer.from(text))
    // The deflate data is complete but the eight-byte trailer is missing, so
    // the stream yields the text and then fails. The text is usable and the
    // body must be marked cut rather than presented as complete.
    const body = await prepareBody(whole.subarray(0, whole.length - 8), {
      contentType: 'text/plain; charset=utf-8',
      contentEncoding: 'gzip',
      limit: 4096
    })
    expect(body.decoded).toBe(true)
    expect(body.truncated).toBe(true)
    expect(body.binary).toBe(false)
    expect(body.data.length).toBeGreaterThan(0)
    expect(text.startsWith(body.data.toString('utf8'))).toBe(true)
  })

  it('keeps the raw bytes of a stream that cannot be read at all', async () => {
    const raw = Buffer.from('this is not a gzip stream')
    const body = await prepareBody(raw, { contentType: 'text/plain', contentEncoding: 'gzip', limit: 4096 })
    expect(body.decoded).toBe(false)
    expect(body.binary).toBe(true)
    expect(body.data).toEqual(raw)
    expect(body.truncated).toBe(false)
  })

  it('marks an unknown content coding as undecoded', async () => {
    const raw = Buffer.from('plain bytes')
    const body = await prepareBody(raw, { contentType: 'text/plain', contentEncoding: 'zstd', limit: 4096 })
    expect(body.decoded).toBe(false)
    expect(body.binary).toBe(true)
    expect(body.data).toEqual(raw)
  })

  it('cuts a body at the limit but records how much arrived', async () => {
    const body = await prepareBody(Buffer.from('abcdef'), { contentType: 'text/plain', receivedBytes: 5000, limit: 3 })
    expect(body.data.toString('utf8')).toBe('abc')
    expect(body.size).toBe(5000)
    expect(body.truncated).toBe(true)
    expect(body.binary).toBe(false)
  })

  it('builds text bodies for rules and empty bodies for bodiless responses', () => {
    const written = bodyFromText('hello', 'text/plain', 3)
    expect(written.data.toString('utf8')).toBe('hel')
    expect(written.size).toBe(5)
    expect(written.truncated).toBe(true)
    expect(written.binary).toBe(false)

    const empty = emptyBody('application/json')
    expect(empty).toMatchObject({ size: 0, truncated: false, decoded: true, binary: false, contentType: 'application/json' })
    expect(empty.data.length).toBe(0)
  })
})

describe('message collection', () => {
  const at = (): number => 1_000

  it('keeps messages in order with their own sequence numbers', () => {
    const collector = new MessageCollector(at)
    collector.push({ direction: 'down', kind: 'open', text: 'WebSocket open', bytes: 0, truncated: false })
    collector.push({ direction: 'up', kind: 'text', text: 'hello', bytes: 5, truncated: false })
    const snapshot = collector.snapshot()
    expect(snapshot.map((message) => [message.seq, message.kind, message.text])).toEqual([
      [1, 'open', 'WebSocket open'],
      [2, 'text', 'hello']
    ])
    expect(collector.finish()).toHaveLength(2)
  })

  it('shortens one long message instead of letting it take the budget', () => {
    const collector = new MessageCollector(at, { maxTextBytes: 256 })
    collector.push({ direction: 'up', kind: 'text', text: 'x'.repeat(300), bytes: 300, truncated: false })
    const [message] = collector.snapshot()
    expect(message!.text).toBe(`${'x'.repeat(256)}\n[message truncated; 300 bytes]`)
    expect(message!.truncated).toBe(true)
  })

  it('drops the oldest messages and adds one notice to the final list', () => {
    const collector = new MessageCollector(at, { maxMessages: 2 })
    for (const text of ['one', 'two', 'three']) {
      collector.push({ direction: 'down', kind: 'text', text, bytes: text.length, truncated: false })
    }
    expect(collector.snapshot().map((message) => message.text)).toEqual(['two', 'three'])
    const finished = collector.finish()
    expect(finished.map((message) => message.text)).toEqual([
      'two',
      'three',
      '1 earlier message was dropped to keep this capture within its bound.'
    ])
    expect(finished.at(-1)).toMatchObject({ kind: 'notice', truncated: true })
    // Finishing again does not add a second notice.
    expect(collector.finish()).toHaveLength(3)
  })

  it('counts dropped messages in the notice', () => {
    const collector = new MessageCollector(at, { maxMessages: 1 })
    for (const text of ['one', 'two', 'three']) {
      collector.push({ direction: 'down', kind: 'text', text, bytes: text.length, truncated: false })
    }
    expect(collector.finish().at(-1)?.text).toBe('2 earlier messages were dropped to keep this capture within its bound.')
  })

  it('also bounds the total text kept', () => {
    const collector = new MessageCollector(at, { maxTextBytes: 256, maxBytes: 300 })
    collector.push({ direction: 'down', kind: 'text', text: 'a'.repeat(200), bytes: 200, truncated: false })
    collector.push({ direction: 'down', kind: 'text', text: 'b'.repeat(200), bytes: 200, truncated: false })
    expect(collector.snapshot().map((message) => message.text)).toEqual(['b'.repeat(200)])
    expect(collector.finish().at(-1)?.text).toBe('1 earlier message was dropped to keep this capture within its bound.')
  })
})

describe('server-sent events', () => {
  function tap(options: { maxEventBytes?: number } = {}): { events: SseEvent[]; tap: SseTap } {
    const events: SseEvent[] = []
    return { events, tap: new SseTap({ onEvent: (event) => events.push(event), ...options }) }
  }

  it('reads a complete event and renders its fields', () => {
    const { events, tap: parser } = tap()
    parser.push(Buffer.from('event: tick\nid: 7\nretry: 2500\ndata: one\ndata: two\n\n'))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event: 'tick',
      id: '7',
      retry: 2500,
      data: 'one\ntwo',
      text: 'event: tick\nid: 7\nretry: 2500\ndata: one\ntwo',
      truncated: false
    })
  })

  it('names an unlabelled event "message" and ignores comments', () => {
    const { events, tap: parser } = tap()
    parser.push(Buffer.from(': keepalive\n\ndata: hi\n\n'))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ event: 'message', id: null, retry: null, data: 'hi', text: 'event: message\ndata: hi' })
  })

  it('waits for the second half of a CRLF split across chunks', () => {
    const { events, tap: parser } = tap()
    parser.push(Buffer.from('data: a\r'))
    expect(events).toHaveLength(0)
    parser.push(Buffer.from('\ndata: b\r\n\r\n'))
    expect(events).toHaveLength(1)
    expect(events[0]!.data).toBe('a\nb')
  })

  it('dispatches an event that ended without its blank line', () => {
    const { events, tap: parser } = tap()
    parser.push(Buffer.from('data: late'))
    parser.end()
    expect(events).toHaveLength(1)
    expect(events[0]!.data).toBe('late')
  })

  it('rejects an id with a NUL and a non-numeric retry', () => {
    const { events, tap: parser } = tap()
    parser.push(Buffer.from('id: a\u0000b\nretry: 12x\ndata: x\n\n'))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ id: null, retry: null })
  })

  it('bounds a single event and marks it truncated', () => {
    const { events, tap: parser } = tap({ maxEventBytes: 1024 })
    parser.push(Buffer.from(`data: ${'a'.repeat(1500)}\n\n`))
    expect(events).toHaveLength(1)
    expect(events[0]!.data).toHaveLength(1024)
    expect(events[0]!.truncated).toBe(true)
    expect(events[0]!.text.endsWith('[event truncated at the capture bound]')).toBe(true)
  })
})

describe('WebSocket frame capture', () => {
  function frame(opcode: number, payload: Buffer, options: { fin?: boolean; mask?: boolean; rsv?: number } = {}): Buffer {
    const fin = options.fin ?? true
    const masked = options.mask ?? false
    const first = (fin ? 0x80 : 0) | ((options.rsv ?? 0) << 4) | opcode
    let header: Buffer
    if (payload.length < 126) {
      header = Buffer.from([first, (masked ? 0x80 : 0) | payload.length])
    } else if (payload.length < 65_536) {
      header = Buffer.alloc(4)
      header[0] = first
      header[1] = (masked ? 0x80 : 0) | 126
      header.writeUInt16BE(payload.length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = first
      header[1] = (masked ? 0x80 : 0) | 127
      header.writeUInt32BE(Math.floor(payload.length / 0x1_0000_0000), 2)
      header.writeUInt32BE(payload.length >>> 0, 6)
    }
    if (!masked) return Buffer.concat([header, payload])
    const key = Buffer.from([0x11, 0x22, 0x33, 0x44])
    const maskedPayload = Buffer.alloc(payload.length)
    for (let index = 0; index < payload.length; index++) maskedPayload[index] = payload[index]! ^ key[index & 3]!
    return Buffer.concat([header, key, maskedPayload])
  }

  function capture(options: { maxMessageBytes?: number; maxBufferBytes?: number } = {}): {
    messages: TappedMessage[]
    errors: string[]
    tap: FrameTap
  } {
    const messages: TappedMessage[] = []
    const errors: string[] = []
    const tap = new FrameTap({
      onMessage: (message) => messages.push(message),
      onError: (error) => errors.push(error),
      ...options
    })
    return { messages, errors, tap }
  }

  it('reads an unmasked text message', () => {
    const { messages, tap: parser } = capture()
    parser.push('up', frame(0x1, Buffer.from('hello')))
    expect(messages).toEqual([{ direction: 'up', kind: 'text', text: 'hello', bytes: 5, truncated: false }])
  })

  it('unmasks a client frame', () => {
    const { messages, tap: parser } = capture()
    parser.push('up', frame(0x1, Buffer.from('secret'), { mask: true }))
    expect(messages[0]).toMatchObject({ text: 'secret', bytes: 6 })
  })

  it('reads a 16-bit extended length', () => {
    const { messages, tap: parser } = capture()
    parser.push('down', frame(0x1, Buffer.from('a'.repeat(200))))
    expect(messages[0]).toMatchObject({ text: 'a'.repeat(200), bytes: 200 })
  })

  it('reassembles a fragmented message', () => {
    const { messages, tap: parser } = capture()
    parser.push('up', frame(0x1, Buffer.from('Hel'), { fin: false }))
    parser.push('up', frame(0x0, Buffer.from('lo '), { fin: false }))
    parser.push('up', frame(0x0, Buffer.from('world')))
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ text: 'Hello world', bytes: 11 })
  })

  it('ignores ping and pong', () => {
    const { messages, tap: parser } = capture()
    parser.push('up', frame(0x9, Buffer.from('ping')))
    parser.push('up', frame(0xa, Buffer.from('pong')))
    expect(messages).toHaveLength(0)
  })

  it('reports close frames with their code and reason', () => {
    const { messages, tap: parser } = capture()
    parser.push('down', frame(0x8, Buffer.from([0x03, 0xe8])))
    parser.push('down', frame(0x8, Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from('bye')])))
    parser.push('down', frame(0x8, Buffer.alloc(0)))
    expect(messages.map((message) => message.text)).toEqual(['Close 1000', 'Close 1000: bye', 'Close 1005'])
  })

  it('describes a binary message by its size', () => {
    const { messages, tap: parser } = capture()
    parser.push('down', frame(0x2, Buffer.from([1, 2, 3])))
    expect(messages[0]).toEqual({ direction: 'down', kind: 'binary', text: 'Binary message, 3 bytes.', bytes: 3, truncated: false })
  })

  it('skips a message larger than the bound without buffering it', () => {
    const { messages, errors, tap: parser } = capture({ maxMessageBytes: 1024 })
    parser.push('up', frame(0x1, Buffer.alloc(2000, 0x61)))
    expect(errors).toHaveLength(0)
    expect(messages).toEqual([
      { direction: 'up', kind: 'text', text: 'Text message of 2000 bytes was larger than the capture bound.', bytes: 2000, truncated: true }
    ])
  })

  it('keeps the prefix of a fragmented message that passes the bound', () => {
    const { messages, tap: parser } = capture({ maxMessageBytes: 1024 })
    parser.push('up', frame(0x1, Buffer.alloc(600, 0x61), { fin: false }))
    parser.push('up', frame(0x0, Buffer.alloc(600, 0x62)))
    expect(messages).toHaveLength(1)
    expect(messages[0]!.truncated).toBe(true)
    expect(messages[0]!.bytes).toBe(1200)
    expect(messages[0]!.text).toBe(`${'a'.repeat(600)}\n[message truncated; 1200 bytes]`)
  })

  it('keeps a fragmented message whole in the count when a later fragment is skipped', () => {
    const { messages, errors, tap: parser } = capture({ maxMessageBytes: 1024 })
    parser.push('up', frame(0x1, Buffer.alloc(600, 0x61), { fin: false }))
    // The final continuation is too large to buffer, so its payload is
    // discarded as it arrives; it still ends the message and contributes its
    // full length to the reported size.
    parser.push('up', frame(0x0, Buffer.alloc(2000, 0x62)))
    expect(errors).toHaveLength(0)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ direction: 'up', kind: 'text', bytes: 2600, truncated: true })
    expect(messages[0]!.text).toBe(`${'a'.repeat(600)}\n[message truncated; 2600 bytes]`)
  })

  it('finishes a fragmented message when the skipped continuation spans pushes', () => {
    const { messages, errors, tap: parser } = capture({ maxMessageBytes: 1024 })
    parser.push('up', frame(0x1, Buffer.alloc(600, 0x61), { fin: false }))
    const continuation = frame(0x0, Buffer.alloc(2000, 0x62))
    parser.push('up', continuation.subarray(0, 1000))
    expect(messages).toHaveLength(0)
    parser.push('up', continuation.subarray(1000))
    expect(errors).toHaveLength(0)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ bytes: 2600, truncated: true })
    expect(messages[0]!.text).toBe(`${'a'.repeat(600)}\n[message truncated; 2600 bytes]`)
  })

  it('reports an oversized continuation that has no message to continue', () => {
    const { messages, errors, tap: parser } = capture({ maxMessageBytes: 1024 })
    parser.push('up', frame(0x0, Buffer.alloc(2000, 0x62)))
    expect(messages).toHaveLength(0)
    expect(errors).toEqual(['A WebSocket continuation frame arrived without a message to continue.'])
  })

  it('stops capturing a direction whose framing is invalid', () => {
    const { messages, errors, tap: parser } = capture()
    parser.push('up', frame(0x1, Buffer.from('x'), { rsv: 1 }))
    expect(messages).toHaveLength(0)
    expect(errors).toEqual(['A compressed WebSocket frame was seen; message capture needs an uncompressed handshake.'])
    // The next valid frame is read normally.
    parser.push('up', frame(0x1, Buffer.from('ok')))
    expect(messages[0]?.text).toBe('ok')
  })

  it('reports a continuation without a message and a message begun mid-fragment', () => {
    const { messages, errors, tap: parser } = capture()
    parser.push('up', frame(0x0, Buffer.from('orphan')))
    expect(errors).toEqual(['A WebSocket continuation frame arrived without a message to continue.'])
    parser.push('up', frame(0x1, Buffer.from('a'), { fin: false }))
    parser.push('up', frame(0x1, Buffer.from('b')))
    expect(errors[1]).toBe('A new WebSocket message began before the previous one ended; the earlier message was dropped.')
    expect(messages.map((message) => message.text)).toEqual(['b'])
  })

  it('gives up when the byte buffer passes its bound', () => {
    const { messages, errors, tap: parser } = capture({ maxMessageBytes: 1024, maxBufferBytes: 2048 })
    parser.push('up', Buffer.alloc(3000))
    expect(messages).toHaveLength(0)
    expect(errors).toEqual(['The WebSocket frame buffer grew past its bound; messages were not captured.'])
  })
})
