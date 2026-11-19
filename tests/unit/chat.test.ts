import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type ChatEvent, type ChatRequest } from '../../src/shared/schemas'
import { ChatManager } from '../../src/main/chat'
import type { Logger } from '../../src/main/logger'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }

let mock: MockServer
let dir: string
let config: ConfigStore
let attachments: AttachmentStore
let manager: ChatManager

beforeAll(async () => {
  mock = await startMockServer()
})
afterAll(async () => {
  await mock.close()
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-chat-'))
  config = new ConfigStore(dir, vault, silent)
  await config.load()
  attachments = new AttachmentStore(join(dir, 'attachments'))
  manager = new ChatManager(config, attachments, globalThis.fetch, silent)
  await config.saveProvider({
    id: 'openai1',
    name: 'Mock OpenAI',
    protocol: 'openai',
    baseUrl: mock.urls.openai,
    enabled: true,
    headers: {},
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [],
    createdAt: 1,
    apiKey: KEYS.openai
  })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function chatRequest(content: string, overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: 'openai1',
    modelId: 'mock-gpt',
    system: '',
    messages: [{ role: 'user', content }],
    params: { ...DEFAULT_PARAMS },
    ...overrides
  }
}

describe('ChatManager', () => {
  it('streams events and ends with done', async () => {
    const events: ChatEvent[] = []
    await manager.run(chatRequest('long reply'), (event) => events.push(event))
    const text = events.filter((event) => event.type === 'text').map((event) => (event.type === 'text' ? event.delta : '')).join('')
    expect(text).toContain('Paragraph 60 of a long streamed answer.')
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(events.some((event) => event.type === 'usage')).toBe(true)
    // Deltas are coalesced: far fewer IPC messages than streamed chunks.
    expect(events.filter((event) => event.type === 'text').length).toBeLessThan(text.length / 7)
  })

  it('reads attachments from disk for user messages', async () => {
    const file = await attachments.importData('spec.txt', '', new TextEncoder().encode('SPEC BODY'))
    await manager.run(chatRequest('with file', { messages: [{ role: 'user', content: 'with file', attachments: [file] }] }), () => {})
    expect(mock.log.at(-1)?.body.messages[0].content).toContain('SPEC BODY')
  })

  it('reports a stop as an aborted finish, not an error', async () => {
    const request = chatRequest('slow reply please slow reply')
    const events: ChatEvent[] = []
    const run = manager.run(request, (event) => {
      events.push(event)
      if (event.type === 'text') manager.stop(request.requestId)
    })
    await run
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'aborted' })
  })

  it('reports provider failures as error events with the status', async () => {
    const events: ChatEvent[] = []
    await manager.run(chatRequest('trigger server error'), (event) => events.push(event))
    expect(events.at(-1)).toMatchObject({ type: 'error', status: 400, message: expect.stringContaining('Mock rejected') })
  })

  it('reports a missing or disabled provider clearly', async () => {
    const events: ChatEvent[] = []
    await manager.run(chatRequest('x', { providerId: 'missing' }), (event) => events.push(event))
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('no longer exists') })
  })

  it('completes a request to plain text', async () => {
    await expect(manager.complete(chatRequest('complete me'))).resolves.toBe('Echo: complete me')
  })

  it('tests a provider by listing models and stores them', async () => {
    const { result, provider } = await manager.test('openai1')
    expect(result.ok).toBe(true)
    expect(result.message).toContain('2 models')
    expect(provider?.models.map((model) => model.id)).toEqual(['mock-gpt', 'mock-reasoner'])
  })

  it('reports a bad key from the test without trying a chat', async () => {
    await config.saveProvider({ ...config.getState().providers[0]!, apiKey: 'wrong' })
    const { result } = await manager.test('openai1')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('Incorrect API key')
  })

  it('falls back to a one-token chat when the endpoint has no model list', async () => {
    const current = config.getState().providers[0]!
    // A base whose /models 404s but whose chat endpoint works is simulated by a
    // manual model on a provider whose list call fails with a non-auth error.
    await config.saveProvider({ ...current, baseUrl: `${mock.urls.openai}/../v1`, models: [{ id: 'mock-gpt', custom: true }] })
    const { result } = await manager.test('openai1')
    expect(result.ok).toBe(true)
  })
})
