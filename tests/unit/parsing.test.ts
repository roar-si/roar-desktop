import { describe, expect, it } from 'vitest'
import { SseDecoder, parseSse } from '../../src/main/providers/sse'
import { ThinkTagSplitter } from '../../src/main/providers/think'
import { endpoint, extractErrorMessage } from '../../src/main/providers/http'
import { escapeCurrency, prepareMarkdown } from '../../src/renderer/src/lib/markdown'

describe('SseDecoder', () => {
  it('dispatches events on blank lines and joins multi-line data', () => {
    const decoder = new SseDecoder()
    const events = decoder.push('event: greet\ndata: hello\ndata: world\n\ndata: second\n\n')
    expect(events).toEqual([
      { event: 'greet', data: 'hello\nworld' },
      { event: null, data: 'second' }
    ])
  })

  it('handles CRLF and CR line endings, including a CRLF split across chunks', () => {
    const decoder = new SseDecoder()
    expect(decoder.push('data: a\r')).toEqual([])
    // The final lone CR could still be the start of a CRLF, so it is held back
    // until more data arrives or the stream ends.
    expect(decoder.push('\n\r\ndata: b\r\r')).toEqual([{ event: null, data: 'a' }])
    expect(decoder.push('data: c\r\n\r\n')).toEqual([
      { event: null, data: 'b' },
      { event: null, data: 'c' }
    ])
    const ending = new SseDecoder()
    expect(ending.push('data: d\r\r')).toEqual([])
    expect(ending.flush()).toEqual([{ event: null, data: 'd' }])
  })

  it('reassembles a line split mid-way and ignores comments and unknown fields', () => {
    const decoder = new SseDecoder()
    expect(decoder.push(': keep-alive\nda')).toEqual([])
    expect(decoder.push('ta: {"x":1}\nid: 7\nretry: 100\n')).toEqual([])
    expect(decoder.push('\n')).toEqual([{ event: null, data: '{"x":1}' }])
  })

  it('keeps a value without the optional space and a field without a colon', () => {
    const decoder = new SseDecoder()
    expect(decoder.push('data:tight\ndata\n\n')).toEqual([{ event: null, data: 'tight\n' }])
  })

  it('flushes an event that is not followed by a blank line', () => {
    const decoder = new SseDecoder()
    expect(decoder.push('data: tail')).toEqual([])
    expect(decoder.flush()).toEqual([{ event: null, data: 'tail' }])
  })

  it('decodes a byte stream with multi-byte characters split between chunks', async () => {
    const bytes = new TextEncoder().encode('data: héllo — 世界\n\n')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 3) controller.enqueue(bytes.slice(index, index + 3))
        controller.close()
      }
    })
    const events = []
    for await (const event of parseSse(body)) events.push(event)
    expect(events).toEqual([{ event: null, data: 'héllo — 世界' }])
  })
})

describe('ThinkTagSplitter', () => {
  const run = (chunks: string[]): { text: string; reasoning: string } => {
    const splitter = new ThinkTagSplitter()
    let text = ''
    let reasoning = ''
    for (const chunk of chunks) {
      const part = splitter.push(chunk)
      text += part.text
      reasoning += part.reasoning
    }
    const rest = splitter.flush()
    return { text: text + rest.text, reasoning: reasoning + rest.reasoning }
  }

  it('separates a leading think block even when tags are split across chunks', () => {
    expect(run(['  <th', 'ink>step one, ', 'step two</thi', 'nk>\n\nThe answer.'])).toEqual({
      reasoning: 'step one, step two',
      text: 'The answer.'
    })
  })

  it('passes ordinary text through untouched', () => {
    expect(run(['Hello ', 'world'])).toEqual({ text: 'Hello world', reasoning: '' })
  })

  it('only treats a block at the very start as reasoning', () => {
    expect(run(['Use the <think> tag ', 'like </think> this'])).toEqual({
      text: 'Use the <think> tag like </think> this',
      reasoning: ''
    })
  })

  it('keeps unterminated reasoning as reasoning', () => {
    expect(run(['<think>never closed'])).toEqual({ text: '', reasoning: 'never closed' })
  })

  it('does not swallow a short reply that merely starts like the tag', () => {
    expect(run(['<'])).toEqual({ text: '<', reasoning: '' })
  })
})

describe('endpoint', () => {
  it('joins paths without doubling slashes', () => {
    expect(endpoint('https://api.example.com/v1/', 'chat/completions')).toBe('https://api.example.com/v1/chat/completions')
    expect(endpoint('https://api.example.com/v1', '/models')).toBe('https://api.example.com/v1/models')
  })

  it('keeps query strings on the base (Azure-style api-version) and adds new ones', () => {
    expect(endpoint('https://x.openai.azure.com/openai/deployments/gpt?api-version=2025-01-01', 'chat/completions')).toBe(
      'https://x.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2025-01-01'
    )
    expect(endpoint('https://g.example.com/v1beta', 'models/m:streamGenerateContent', { alt: 'sse' })).toBe(
      'https://g.example.com/v1beta/models/m:streamGenerateContent?alt=sse'
    )
  })

  it('rejects an invalid base URL with a readable error', () => {
    expect(() => endpoint('not a url', 'models')).toThrow(/base URL is not valid/)
  })
})

describe('extractErrorMessage', () => {
  it('reads the error shapes providers use', () => {
    expect(extractErrorMessage({ error: { message: 'bad key' } })).toBe('bad key')
    expect(extractErrorMessage({ error: 'plain' })).toBe('plain')
    expect(extractErrorMessage([{ error: { message: 'gemini array' } }])).toBe('gemini array')
    expect(extractErrorMessage({ detail: 'fastapi style' })).toBe('fastapi style')
    expect(extractErrorMessage({})).toBeUndefined()
  })
})

describe('markdown preparation', () => {
  it('escapes currency but keeps inline math', () => {
    expect(escapeCurrency('It costs $5 to $10.')).toBe('It costs \\$5 to \\$10.')
    expect(escapeCurrency('Area is $x^2$ here')).toBe('Area is $x^2$ here')
    expect(escapeCurrency('$5 and $6$')).toBe('\\$5 and $6$')
  })

  it('converts \\( \\) and \\[ \\] delimiters', () => {
    expect(prepareMarkdown('Inline \\(a+b\\) done')).toBe('Inline $a+b$ done')
    expect(prepareMarkdown('\\[\nx = 1\n\\]')).toContain('$$\nx = 1\n$$')
  })

  it('never touches code', () => {
    const source = 'Cost $5\n\n```js\nconst price = `$${amount}`\n```\n\nand `$PATH`'
    const prepared = prepareMarkdown(source)
    expect(prepared).toContain('Cost \\$5')
    expect(prepared).toContain('const price = `$${amount}`')
    expect(prepared).toContain('`$PATH`')
  })
})
