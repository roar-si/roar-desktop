import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type ChatParams, type ModelInfo, type ProviderProtocol } from '../../src/shared/schemas'
import { adapterFor } from '../../src/main/providers'
import { ProviderError, type LoadedAttachment, type NormalizedMessage, type StreamRequest } from '../../src/main/providers/types'
import type { ResolvedProvider } from '../../src/main/store/config'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

let mock: MockServer

beforeAll(async () => {
  mock = await startMockServer()
})
afterAll(async () => {
  await mock.close()
})

function provider(protocol: ProviderProtocol, overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  return {
    id: `p-${protocol}`,
    name: protocol,
    protocol,
    baseUrl: mock.urls[protocol],
    enabled: true,
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [],
    createdAt: 0,
    apiKey: KEYS[protocol],
    headers: {},
    ...overrides
  }
}

function request(modelId: string, messages: NormalizedMessage[], params: Partial<ChatParams> = {}, model?: ModelInfo, system = ''): StreamRequest {
  return { modelId, model, system, messages, params: { ...DEFAULT_PARAMS, ...params } }
}

const user = (content: string, attachments: LoadedAttachment[] = []): NormalizedMessage => ({ role: 'user', content, attachments })

async function collect(target: ResolvedProvider, input: StreamRequest, signal = new AbortController().signal) {
  let text = ''
  let reasoning = ''
  const usages: unknown[] = []
  const result = await adapterFor(target.protocol).stream({ provider: target, fetch: globalThis.fetch, signal }, input, (event) => {
    if (event.type === 'text') text += event.delta
    else if (event.type === 'reasoning') reasoning += event.delta
    else usages.push(event.usage)
  })
  return { text, reasoning, usages, result }
}

const png: LoadedAttachment = {
  meta: { id: 'img1', name: 'pixel.png', mimeType: 'image/png', size: 4, kind: 'image' },
  data: Buffer.from([0x89, 0x50, 0x4e, 0x47])
}
const pdf: LoadedAttachment = {
  meta: { id: 'pdf1', name: 'doc.pdf', mimeType: 'application/pdf', size: 8, kind: 'pdf' },
  data: Buffer.from('%PDF-1.7')
}
const notes: LoadedAttachment = {
  meta: { id: 'txt1', name: 'notes.md', mimeType: 'text/plain', size: 5, kind: 'text' },
  data: Buffer.from('# hi!')
}

describe('OpenAI-compatible adapter', () => {
  it('streams text, reasoning and usage', async () => {
    const { text, reasoning, usages, result } = await collect(provider('openai'), request('mock-reasoner', [user('hello there')]))
    expect(text).toBe('Echo: hello there')
    expect(reasoning).toBe('Let me think about this carefully. ')
    expect(usages).toEqual([{ inputTokens: 42, outputTokens: 17, reasoningTokens: undefined, cachedTokens: undefined }])
    expect(result.finishReason).toBe('stop')
  })

  it('builds the request body from params, provider settings and extra body', async () => {
    const target = provider('openai', { maxTokensParam: 'max_completion_tokens', extraBody: '{"user":"roar-test","temperature":0.1}' })
    await collect(target, request('mock-gpt', [user('body check')], { temperature: 0.4, topP: 0.9, maxTokens: 300, reasoningEffort: 'max' }, undefined, 'Be brief'))
    const body = mock.log.at(-1)!.body
    expect(body.messages[0]).toEqual({ role: 'system', content: 'Be brief' })
    expect(body.max_completion_tokens).toBe(300)
    expect(body.max_tokens).toBeUndefined()
    expect(body.reasoning_effort).toBe('high')
    expect(body.top_p).toBe(0.9)
    expect(body.stream_options).toEqual({ include_usage: true })
    // Extra body is applied last, so it can override anything.
    expect(body.temperature).toBe(0.1)
    expect(body.user).toBe('roar-test')
  })

  it('sends images and PDFs as content parts and inlines text files', async () => {
    await collect(provider('openai'), request('mock-gpt', [user('describe', [png, pdf, notes])]))
    const content = mock.log.at(-1)!.body.messages[0].content
    expect(content[0]).toEqual({ type: 'text', text: '<file name="notes.md">\n# hi!\n</file>\n\ndescribe' })
    expect(content[1].image_url.url).toBe(`data:image/png;base64,${png.data.toString('base64')}`)
    expect(content[2]).toEqual({ type: 'file', file: { filename: 'doc.pdf', file_data: `data:application/pdf;base64,${pdf.data.toString('base64')}` } })
  })

  it('maps a length stop', async () => {
    const { result } = await collect(provider('openai'), request('mock-gpt', [user('cut me off')]))
    expect(result.finishReason).toBe('length')
  })

  it('lists models', async () => {
    const models = await adapterFor('openai').listModels({ provider: provider('openai'), fetch: globalThis.fetch, signal: new AbortController().signal })
    expect(models.map((model) => model.id)).toEqual(['mock-gpt', 'mock-reasoner'])
  })

  it('reports an invalid key as a 401 with the provider message', async () => {
    const error = await collect(provider('openai', { apiKey: 'wrong' }), request('mock-gpt', [user('x')])).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(ProviderError)
    expect((error as ProviderError).status).toBe(401)
    expect((error as ProviderError).message).toContain('Incorrect API key provided.')
  })

  it('lets custom headers replace the default Authorization scheme', async () => {
    const target = provider('openai', { apiKey: '', headers: { authorization: `Bearer ${KEYS.openai}`, 'x-trace': 'abc' } })
    const { text } = await collect(target, request('mock-gpt', [user('header auth')]))
    expect(text).toBe('Echo: header auth')
    expect(mock.log.at(-1)!.headers['x-trace']).toBe('abc')
  })

  it('stops promptly when aborted mid-stream', async () => {
    const controller = new AbortController()
    let text = ''
    const started = Date.now()
    const pending = adapterFor('openai').stream(
      { provider: provider('openai'), fetch: globalThis.fetch, signal: controller.signal },
      request('mock-gpt', [user('slow reply please, slow reply')]),
      (event) => {
        if (event.type === 'text') {
          text += event.delta
          controller.abort()
        }
      }
    )
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(text.length).toBeGreaterThan(0)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('reports an unreachable server clearly', async () => {
    const error = await collect(provider('openai', { baseUrl: 'http://127.0.0.1:9/v1' }), request('mock-gpt', [user('x')])).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(ProviderError)
    expect((error as Error).message).toMatch(/Could not reach 127\.0\.0\.1:9/)
  })
})

describe('Anthropic adapter', () => {
  const claude: ModelInfo = { id: 'claude-mock', adaptiveThinking: true, budgetThinking: false, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], maxOutputTokens: 128000 }

  it('streams summarized thinking and text with usage, using adaptive thinking and effort', async () => {
    const { text, reasoning, usages, result } = await collect(
      provider('anthropic'),
      request('claude-mock', [user('hi claude')], { reasoningEffort: 'high', temperature: 0.5, topP: 0.8 }, claude, 'System here')
    )
    expect(text).toBe('Echo: hi claude')
    expect(reasoning).toBe('Considering the request. ')
    expect(result.finishReason).toBe('stop')
    expect(usages).toEqual([{ inputTokens: 40, outputTokens: 25, cachedTokens: 10 }])
    const body = mock.log.at(-1)!.body
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'high' })
    expect(body.max_tokens).toBe(64000)
    expect(body.system).toBe('System here')
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
  })

  it('omits thinking and effort for a model without those capabilities', async () => {
    const plain: ModelInfo = { id: 'claude-mock', adaptiveThinking: false, budgetThinking: false, effortLevels: [] }
    await collect(provider('anthropic'), request('claude-mock', [user('plain')], { reasoningEffort: 'high' }, plain))
    const body = mock.log.at(-1)!.body
    expect(body).not.toHaveProperty('thinking')
    expect(body).not.toHaveProperty('output_config')
    expect(body.max_tokens).toBe(8192)
  })

  it('sends images and PDFs as content blocks before the text', async () => {
    await collect(provider('anthropic'), request('claude-mock', [user('read these', [png, pdf, notes])], {}, claude))
    const content = mock.log.at(-1)!.body.messages[0].content
    expect(content.map((block: { type: string }) => block.type)).toEqual(['image', 'document', 'text'])
    expect(content[0].source).toEqual({ type: 'base64', media_type: 'image/png', data: png.data.toString('base64') })
    expect(content[1].source.media_type).toBe('application/pdf')
    expect(content[2].text).toBe('<file name="notes.md">\n# hi!\n</file>\n\nread these')
  })

  it('surfaces a refusal with its explanation', async () => {
    const { result } = await collect(provider('anthropic'), request('claude-mock', [user('please refuse')], {}, claude))
    expect(result).toEqual({ finishReason: 'refusal', detail: 'Mock refusal explanation.' })
  })

  it('accepts a base URL that already ends in /v1', async () => {
    const { text } = await collect(provider('anthropic', { baseUrl: `${mock.urls.anthropic}/v1/` }), request('claude-mock', [user('v1 base')], {}, claude))
    expect(text).toBe('Echo: v1 base')
  })

  it('lists models with capabilities', async () => {
    const models = await adapterFor('anthropic').listModels({ provider: provider('anthropic'), fetch: globalThis.fetch, signal: new AbortController().signal })
    expect(models).toEqual([
      {
        id: 'claude-mock',
        name: 'Claude Mock',
        contextWindow: 1000000,
        maxOutputTokens: 128000,
        vision: true,
        adaptiveThinking: true,
        budgetThinking: false,
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max']
      }
    ])
  })

  it('sends x-api-key to Anthropic-compatible gateways', async () => {
    await collect(provider('anthropic'), request('claude-mock', [user('gateway auth')], {}, claude))
    expect(mock.log.at(-1)!.headers['x-api-key']).toBe(KEYS.anthropic)
  })

  it('sends no credential at all for a keyless provider, never falling back to local credentials', async () => {
    const previous = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'local-machine-secret'
    try {
      const error = await collect(provider('anthropic', { apiKey: '' }), request('claude-mock', [user('keyless')], {}, claude)).catch(
        (failure: unknown) => failure
      )
      expect((error as ProviderError).status).toBe(401)
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previous
    }
    // The 401 is the mock rejecting the request; check what was actually sent.
    let seen: Headers | null = null
    const capture = (async (_url: unknown, init?: RequestInit) => {
      seen = new Headers(init?.headers)
      return new Response(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }), {
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    process.env.ANTHROPIC_API_KEY = 'local-machine-secret'
    try {
      await adapterFor('anthropic').listModels({ provider: provider('anthropic', { apiKey: '' }), fetch: capture, signal: new AbortController().signal })
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previous
    }
    expect(seen).not.toBeNull()
    expect(seen!.get('authorization')).toBeNull()
    expect(seen!.get('x-api-key')).toBeNull()
  })

  it('lets a keyless provider authenticate through a custom header', async () => {
    const { text } = await collect(
      provider('anthropic', { apiKey: '', headers: { 'x-api-key': KEYS.anthropic } }),
      request('claude-mock', [user('custom header')], {}, claude)
    )
    expect(text).toBe('Echo: custom header')
  })

  it('translates an authentication failure', async () => {
    const error = await collect(provider('anthropic', { apiKey: 'nope' }), request('claude-mock', [user('x')], {}, claude)).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(ProviderError)
    expect((error as ProviderError).status).toBe(401)
    expect((error as Error).message).toMatch(/Authentication failed/)
  })
})

describe('Gemini adapter', () => {
  it('streams thoughts and text, mapping roles and system instruction', async () => {
    const { text, reasoning, usages, result } = await collect(
      provider('gemini'),
      request(
        'gemini-mock',
        [user('first'), { role: 'assistant', content: 'earlier answer', attachments: [] }, user('gemini question')],
        { reasoningEffort: 'medium', temperature: 0.3, maxTokens: 500 },
        undefined,
        'Gemini system'
      )
    )
    expect(text).toBe('Echo: gemini question')
    expect(reasoning).toBe('Gemini is thinking. ')
    expect(result.finishReason).toBe('stop')
    expect(usages.at(-1)).toEqual({ inputTokens: 12, outputTokens: 25, reasoningTokens: 5, cachedTokens: undefined })
    const entry = mock.log.at(-1)!
    expect(entry.model).toBe('gemini-mock')
    expect(entry.body.contents.map((content: { role: string }) => content.role)).toEqual(['user', 'model', 'user'])
    expect(entry.body.systemInstruction).toEqual({ parts: [{ text: 'Gemini system' }] })
    expect(entry.body.generationConfig).toEqual({ temperature: 0.3, maxOutputTokens: 500, thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 } })
  })

  it('sends attachments as inline data', async () => {
    await collect(provider('gemini'), request('gemini-mock', [user('look', [png, pdf])]))
    const parts = mock.log.at(-1)!.body.contents[0].parts
    expect(parts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: png.data.toString('base64') } })
    expect(parts[1].inlineData.mimeType).toBe('application/pdf')
    expect(parts[2]).toEqual({ text: 'look' })
  })

  it('lists only models that can generate content', async () => {
    const models = await adapterFor('gemini').listModels({ provider: provider('gemini'), fetch: globalThis.fetch, signal: new AbortController().signal })
    expect(models).toEqual([{ id: 'gemini-mock', name: 'Gemini Mock', contextWindow: 1048576, maxOutputTokens: 65536 }])
  })

  it('reports an invalid key with the provider message', async () => {
    const error = await collect(provider('gemini', { apiKey: 'bad' }), request('gemini-mock', [user('x')])).catch((failure: unknown) => failure)
    expect((error as Error).message).toContain('API key not valid')
  })
})

it('rejects an extra body that is not a JSON object', async () => {
  const error = await collect(provider('openai', { extraBody: '[1,2]' }), request('mock-gpt', [user('x')])).catch((failure: unknown) => failure)
  expect((error as Error).message).toMatch(/extra body/)
})
