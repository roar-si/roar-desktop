import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type ChatRequest } from '../../src/shared/schemas'
import { AgentRuntime } from '../../src/main/agent'
import { ChatManager } from '../../src/main/chat'
import type { Logger } from '../../src/main/logger'
import { AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { KEYS, startMockServer, type MockServer } from '../mock/server.mjs'

/**
 * A screenshot an earlier agent step took is sent back to the model with its
 * result on every later request — when the model accepts images, and only
 * from the agent's own output folder (a conversation can be imported from
 * elsewhere, naming any path).
 */

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const vault: Vault = { available: true, encrypt: (value) => value, decrypt: (value) => value }
const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')

let mock: MockServer
let dir = ''
let manager: ChatManager
let runtime: AgentRuntime
let inside = ''
let outside = ''

beforeAll(async () => {
  mock = await startMockServer()
  dir = await mkdtemp(join(tmpdir(), 'roar-browser-chat-'))
  const outputs = join(dir, 'outputs')
  await mkdir(join(outputs, 'conv', 'browser'), { recursive: true })
  inside = join(outputs, 'conv', 'browser', 'shot.png')
  outside = join(dir, 'private.png')
  await writeFile(inside, png)
  await writeFile(outside, Buffer.concat([png, Buffer.from('PRIVATE')]))
  const config = new ConfigStore(dir, vault, silent)
  await config.load()
  await config.saveProvider({
    id: 'p-anthropic',
    name: 'anthropic',
    protocol: 'anthropic',
    baseUrl: mock.urls.anthropic,
    enabled: true,
    headers: {},
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [{ id: 'claude-vision', vision: true }, { id: 'claude-text', vision: false }],
    createdAt: 1,
    apiKey: KEYS.anthropic
  })
  runtime = new AgentRuntime(silent, globalThis.fetch, undefined, {}, { outputs, memory: join(dir, 'memory') })
  manager = new ChatManager(config, new AttachmentStore(join(dir, 'attachments')), globalThis.fetch, silent, runtime)
})
afterAll(async () => {
  runtime.dispose()
  await mock.close()
  await rm(dir, { recursive: true, force: true })
})

function request(modelId: string, path: string): ChatRequest {
  return {
    requestId: `r${Math.random().toString(36).slice(2)}`,
    providerId: 'p-anthropic',
    modelId,
    system: '',
    params: { ...DEFAULT_PARAMS },
    agent: { cwd: dir, verify: false },
    messages: [
      { id: 'm1', role: 'user', content: 'check the page' },
      {
        id: 'm2',
        role: 'assistant',
        content: 'It renders.',
        rounds: [{ text: '', calls: [{ id: 'toolu_1', name: 'browser_screenshot', input: {}, output: 'Screenshot saved.', isError: false, images: [{ path, mimeType: 'image/png', width: 1, height: 1 }] }] }]
      },
      { id: 'm3', role: 'user', content: 'thanks' }
    ]
  }
}

async function sentResults(modelId: string, path: string): Promise<unknown> {
  await manager.run(request(modelId, path), () => undefined)
  const body = mock.log.at(-1)!.body as { messages: Array<{ role: string; content: unknown }> }
  const turn = body.messages.find((message) => Array.isArray(message.content) && (message.content as Array<{ type: string }>).some((block) => block.type === 'tool_result'))
  return (turn!.content as Array<{ type: string; content: unknown }>).find((block) => block.type === 'tool_result')!.content
}

describe('screenshots in later requests', () => {
  it('are sent to a model that accepts images', async () => {
    expect(await sentResults('claude-vision', inside)).toEqual([
      { type: 'text', text: 'Screenshot saved.' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }
    ])
  })

  it('are not sent to a model without image input', async () => {
    expect(await sentResults('claude-text', inside)).toBe('Screenshot saved.')
  })

  it('are never read from outside the agent output folder', async () => {
    expect(await sentResults('claude-vision', outside)).toBe('Screenshot saved.')
  })
})
