import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NetworkHeader, NetworkMessage } from '../../src/shared/network'
import { FlowStore, FlowStoreError, type FlowStart, type FlowStoreOptions } from '../../src/main/network/flowStore'
import { PacketStore, PacketError, networkView, parseCapture, tcpSegment } from '../../src/main/network/packets'
import type { CapturedBody } from '../../src/main/network/body'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const header = (name: string, value: string): NetworkHeader => ({ name, value })
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls a condition that is settled in the background, such as a file deletion. */
async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!(await check())) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('Timed out waiting for a condition.')
    await pause(10)
  }
}

function captured(data: Buffer, overrides: Partial<CapturedBody> = {}): CapturedBody {
  return {
    data,
    size: data.length,
    truncated: false,
    encoding: null,
    contentType: 'text/plain',
    decoded: true,
    binary: false,
    charset: null,
    ...overrides
  }
}

function flowStart(sessionId: string, overrides: Partial<FlowStart> = {}): FlowStart {
  return {
    sessionId,
    protocol: 'http/1.1',
    scheme: 'https',
    method: 'GET',
    url: 'https://example.test/',
    host: 'example.test',
    port: 443,
    requestHeaders: [],
    clientAddress: '127.0.0.1',
    clientPort: 50000,
    serverAddress: '93.184.216.34',
    serverPort: 443,
    ...overrides
  }
}

let dir = ''
const open: FlowStore[] = []

async function flowStore(overrides: Partial<FlowStoreOptions> = {}): Promise<FlowStore> {
  const store = await FlowStore.open({ dir, log: silent, maxFlows: 1_000, maxTotalBytes: 10 * 1024 * 1024, keepSessions: 10, ...overrides })
  open.push(store)
  return store
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-flows-'))
})
afterEach(async () => {
  for (const store of open.splice(0)) {
    try {
      store.close()
    } catch {
      // Already closed by the test.
    }
  }
  await rm(dir, { recursive: true, force: true })
})

describe('flow store', () => {
  it('records an exchange with headers, bodies, TLS and messages', async () => {
    const store = await flowStore()
    const session = store.startSession('First')
    expect(session).toMatchObject({ name: 'First', endedAt: null, flows: 0, bytes: 0 })

    const { flow } = store.insert(
      flowStart(session.id, { method: 'POST', url: 'https://example.test/api?q=1', requestHeaders: [header('content-type', 'application/json')] })
    )
    expect(flow).toMatchObject({ seq: 1, sessionId: session.id, method: 'POST', host: 'example.test', port: 443 })
    expect(flow.status).toBeUndefined()

    const message: NetworkMessage = { seq: 1, at: 10, direction: 'down', kind: 'text', text: 'hello', bytes: 5, truncated: false }
    const finished = await store.finish(flow.id, {
      status: 201,
      statusText: 'Created',
      responseHeaders: [header('content-type', 'application/json')],
      requestBody: captured(Buffer.from('{"a":1}'), { contentType: 'application/json' }),
      responseBody: captured(Buffer.from('{"ok":true}'), { contentType: 'application/json' }),
      tls: {
        version: 'TLSv1.3',
        cipher: 'TLS_AES_128_GCM_SHA256',
        alpn: 'h2',
        upstreamProtocol: 'http/1.1',
        upstreamReused: false,
        upstreamSubject: 'CN=example.test',
        verificationError: null
      },
      messages: [message]
    })
    expect(finished.flow).toMatchObject({ status: 201, statusText: 'Created', responseBytes: 11, mimeType: 'application/json' })
    expect(finished.flow?.durationMs).toBeGreaterThanOrEqual(0)

    const detail = store.detail(flow.id)!
    expect(detail.requestHeaders).toEqual([header('content-type', 'application/json')])
    expect(detail.responseHeaders).toEqual([header('content-type', 'application/json')])
    expect(detail.client).toMatchObject({ address: '127.0.0.1', port: 50000 })
    expect(detail.server).toEqual({ address: '93.184.216.34', port: 443 })
    expect(detail.bodies.request).toMatchObject({ stored: 7, truncated: false, binary: false, contentType: 'application/json' })
    expect(detail.bodies.response).toMatchObject({ size: 11, stored: 11 })
    expect(detail.tls).toMatchObject({ version: 'TLSv1.3', upstreamProtocol: 'http/1.1' })
    expect(detail.messages).toEqual([message])
    expect(detail.rewritten).toBe(false)

    const range = await store.body({ flowId: flow.id, part: 'response', offset: 1, length: 4 })
    expect(range).toMatchObject({ offset: 1, length: 4, total: 11, text: '"ok"', truncated: true, binary: false, redacted: false })
    const whole = await store.body({ flowId: flow.id, part: 'request' })
    expect(whole).toMatchObject({ offset: 0, length: 7, total: 7, text: '{"a":1}', truncated: false })

    const raw = await store.rawRequest(flow.id)
    expect(raw).toMatchObject({ method: 'POST', url: 'https://example.test/api?q=1', bodyDecoded: true, bodyTruncated: false, contentType: 'application/json' })
    expect(raw?.body?.toString('utf8')).toBe('{"a":1}')
    expect(raw?.headers).toEqual([header('content-type', 'application/json')])
  })

  it('keeps binary and undecoded bodies out of the text path', async () => {
    const store = await flowStore()
    const session = store.startSession('Binary')
    const { flow } = store.insert(flowStart(session.id))
    await store.finish(flow.id, {
      status: 200,
      responseBody: captured(Buffer.from([0, 1, 2, 255]), { binary: true, contentType: 'application/octet-stream' }),
      requestBody: captured(Buffer.from('abc'), { decoded: false })
    })
    const response = await store.body({ flowId: flow.id, part: 'response' })
    expect(response).toMatchObject({ binary: true, text: null, base64: 'AAEC/w==', contentType: 'application/octet-stream' })
    const request = await store.body({ flowId: flow.id, part: 'request' })
    expect(request).toMatchObject({ binary: true, text: null, base64: 'YWJj' })
  })

  it('pages text on character boundaries and reports the displayed size', async () => {
    const store = await flowStore()
    const session = store.startSession('Unicode')
    const { flow } = store.insert(flowStart(session.id))
    const text = 'aa€b'
    await store.finish(flow.id, { status: 200, responseBody: captured(Buffer.from(text, 'utf8'), { contentType: 'text/plain; charset=utf-8' }) })

    // The first range asks for three bytes but must stop before the three-byte
    // euro sign, so no replacement character is produced.
    const first = await store.body({ flowId: flow.id, part: 'response', offset: 0, length: 3 })
    expect(first).toMatchObject({ offset: 0, length: 2, total: 6, text: 'aa', truncated: true })
    const second = await store.body({ flowId: flow.id, part: 'response', offset: first.offset + first.length, length: 3 })
    expect(second).toMatchObject({ offset: 2, length: 3, total: 6, text: '€', truncated: true })
    const third = await store.body({ flowId: flow.id, part: 'response', offset: second.offset + second.length, length: 3 })
    expect(third).toMatchObject({ offset: 5, length: 1, total: 6, text: 'b', truncated: false })
    expect(first.text! + second.text! + third.text!).toBe(text)
    expect(first.text!.includes('�')).toBe(false)

    // A range shorter than the character it starts in returns that character
    // whole, so a caller asking for one byte at a time still makes progress.
    const narrow = await store.body({ flowId: flow.id, part: 'response', offset: 2, length: 1 })
    expect(narrow).toMatchObject({ offset: 2, length: 3, text: '€' })
    // An offset inside a character moves forward to the next character.
    const inside = await store.body({ flowId: flow.id, part: 'response', offset: 3, length: 3 })
    expect(inside).toMatchObject({ offset: 5, length: 1, text: 'b' })
  })

  it('masks a credential that spans a range boundary before the range is cut', async () => {
    const store = await flowStore()
    const session = store.startSession('Masked')
    const { flow } = store.insert(flowStart(session.id))
    const secret = 'SECRET-TOKEN'
    const text = `${'a'.repeat(63_997)}${secret}${'b'.repeat(20)}`
    await store.finish(flow.id, { status: 200, responseBody: captured(Buffer.from(text), { contentType: 'text/plain' }) })
    const mask = (value: string): string => value.replaceAll(secret, '[hidden]')

    // The secret begins at 63,997 and the chunk ends at 64,000, so a per-chunk
    // mask would see only its first three characters in this range and the rest
    // in the next one, and neither range would replace it.
    let offset = 0
    let shown = ''
    let redacted = false
    for (let index = 0; index < 10; index += 1) {
      const range = await store.body({ flowId: flow.id, part: 'response', offset, length: 64_000 }, mask)
      shown += range.text ?? ''
      redacted = redacted || range.redacted
      offset = range.offset + range.length
      if (offset >= range.total) break
    }
    expect(shown).not.toContain(secret)
    expect(shown).toContain('[hidden]')
    expect(redacted).toBe(true)
    expect(shown).toHaveLength(text.length - secret.length + '[hidden]'.length)

    // Turning masking off for the next read must return the stored text, not
    // the masked copy held from the previous range.
    const raw = await store.body({ flowId: flow.id, part: 'response', offset: 63_990, length: 30 })
    expect(raw.text).toContain(secret)
    expect(raw.redacted).toBe(false)
  })

  it('reports a body that is missing or unknown with an actionable error', async () => {
    const store = await flowStore()
    const session = store.startSession('Missing')
    const { flow } = store.insert(flowStart(session.id))
    await store.finish(flow.id, { status: 200, responseBody: captured(Buffer.from('body')) })
    await unlink(join(dir, 'bodies', `${flow.id}.response.bin`))
    await expect(store.body({ flowId: flow.id, part: 'response' })).rejects.toThrow(/missing from disk/)
    await expect(store.body({ flowId: flow.id, part: 'request' })).rejects.toThrow(/has no request body/)
    await expect(store.body({ flowId: 'f_missing', part: 'request' })).rejects.toThrow(/was not found/)
    await expect(store.finish('f_missing', { status: 200 })).resolves.toEqual({ flow: null, removed: [] })
  })

  it('lists newest first and filters by host, method, status, search, tab and change', async () => {
    const store = await flowStore()
    const session = store.startSession('Filters')
    const first = store.insert(flowStart(session.id, { url: 'https://a.test/one', host: 'a.test', startedAt: 1_000 })).flow
    const second = store.insert(flowStart(session.id, { method: 'POST', url: 'https://b.test/two', host: 'b.test', tabId: 'tab_1', startedAt: 2_000 })).flow
    const third = store.insert(flowStart(session.id, { url: 'https://a.test/three', host: 'a.test', startedAt: 3_000 })).flow
    await store.finish(first.id, { status: 200 })
    await store.finish(second.id, { status: 404, rules: ['Block it'], mocked: true })
    await store.finish(third.id, { error: 'The connection failed.' })

    const all = store.list({})
    expect(all.flows.map((flow) => flow.seq)).toEqual([1, 2, 3])
    expect(all).toMatchObject({ latest: 3, total: 3 })
    expect(store.list({ host: 'A.TEST' }).total).toBe(2)
    expect(store.list({ methods: ['post'] }).flows.map((flow) => flow.id)).toEqual([second.id])
    expect(store.list({ status: 'success' }).total).toBe(1)
    expect(store.list({ status: 'client-error' }).total).toBe(1)
    expect(store.list({ status: 'failed' }).flows.map((flow) => flow.id)).toEqual([third.id])
    expect(store.list({ search: 'two' }).total).toBe(1)
    expect(store.list({ search: '/three$/' }).total).toBe(1)
    // A global expression must give the same answer for every URL it is asked
    // about; test() advances lastIndex, which would skip the third host.
    expect(store.list({ search: '/test/gi' }).total).toBe(3)
    expect(store.list({ search: '/test/gi' }).total).toBe(3)
    expect(store.list({ search: 'nothing here' }).total).toBe(0)
    expect(() => store.list({ search: '/[/' })).toThrow(FlowStoreError)
    expect(store.list({ since: 1 }).flows.map((flow) => flow.seq)).toEqual([2, 3])
    expect(store.list({ tabId: 'tab_1' }).total).toBe(1)
    expect(store.list({ changed: true }).flows.map((flow) => flow.id)).toEqual([second.id])
    expect(store.list({ limit: 1 })).toMatchObject({ total: 3 })
    expect(store.list({ limit: 1 }).flows).toHaveLength(1)
  })

  it('prunes the oldest flows and their bodies when the count is reached', async () => {
    const store = await flowStore({ maxFlows: 2 })
    const session = store.startSession('Bounded')
    const first = store.insert(flowStart(session.id)).flow
    await store.finish(first.id, { status: 200, responseBody: captured(Buffer.from('one')) })
    const firstBody = join(dir, 'bodies', `${first.id}.response.bin`)
    await expect(readFile(firstBody, 'utf8')).resolves.toBe('one')
    store.insert(flowStart(session.id))
    const third = store.insert(flowStart(session.id))
    expect(third.removed).toEqual([first.id])
    expect(store.summary(first.id)).toBeNull()
    expect(store.stats()).toMatchObject({ flows: 2, dropped: 1 })
    // The removed flow's body must not outlive its metadata; insert schedules
    // the deletion off the request path.
    await eventually(async () => !(await readdir(join(dir, 'bodies'))).includes(`${first.id}.response.bin`))
  })

  it('prunes the oldest body-bearing flows to stay under the byte budget', async () => {
    const store = await flowStore({ maxTotalBytes: 10 })
    const session = store.startSession('Bytes')
    const first = store.insert(flowStart(session.id)).flow
    await store.finish(first.id, { status: 200, responseBody: captured(Buffer.alloc(8, 1)) })
    const firstBody = join(dir, 'bodies', `${first.id}.response.bin`)
    await expect(readFile(firstBody)).resolves.toEqual(Buffer.alloc(8, 1))
    const second = store.insert(flowStart(session.id)).flow
    const finished = await store.finish(second.id, { status: 200, responseBody: captured(Buffer.alloc(8, 2)) })
    expect(finished.removed).toContain(first.id)
    // finish waits for the body deletion, so the file is gone when it returns.
    await expect(readFile(firstBody)).rejects.toThrow()
    expect(store.summary(first.id)).toBeNull()
    expect(store.stats().bytes).toBeLessThanOrEqual(10)
    expect(store.stats().dropped).toBeGreaterThanOrEqual(1)
  })

  it('keeps only the newest sessions and removes the flows of the ones it drops', async () => {
    const store = await flowStore({ keepSessions: 2 })
    const first = store.startSession('A')
    const flow = store.insert(flowStart(first.id)).flow
    await pause(5)
    store.startSession('B')
    await pause(5)
    store.startSession('C')
    expect(store.sessions().map((session) => session.name)).toEqual(['C', 'B'])
    expect(store.summary(flow.id)).toBeNull()
    expect(() => store.deleteSession(first.id)).toThrow(/no longer exists/)
  })

  it('refuses to delete the open session and deletes a finished one', async () => {
    const store = await flowStore()
    const session = store.startSession('Open')
    const { flow } = store.insert(flowStart(session.id))
    await store.finish(flow.id, { status: 200 })
    expect(() => store.deleteSession(session.id)).toThrow(/current session cannot be deleted/)
    store.endSession()
    expect(store.currentSession()?.id).toBe(session.id)
    expect(store.deleteSession(session.id)).toEqual([flow.id])
    expect(store.summary(flow.id)).toBeNull()
    expect(store.sessions()).toEqual([])
  })

  it('marks flows interrupted by a stop as failed when the history reopens', async () => {
    const store = await flowStore()
    const session = store.startSession('Interrupted')
    const { flow } = store.insert(flowStart(session.id))
    store.close()
    const reopened = await flowStore()
    const summary = reopened.summary(flow.id)
    expect(summary?.error).toBe('Roar stopped before this exchange completed')
    expect(summary?.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('clears a session and updates live fields', async () => {
    const store = await flowStore()
    const session = store.startSession('Live')
    const { flow } = store.insert(flowStart(session.id))
    expect(store.updateLive(flow.id, { process: { pid: 42, name: 'chrome.exe' } })?.process).toEqual({ pid: 42, name: 'chrome.exe' })
    store.updateLive(flow.id, { pausedAt: 'request' })
    store.updateLive(flow.id, {
      messages: [{ seq: 1, at: 5, direction: 'up', kind: 'event', text: 'data: x', bytes: 7, truncated: false }]
    })
    const detail = store.detail(flow.id)!
    expect(detail.pausedAt).toBe('request')
    expect(detail.messages).toHaveLength(1)
    expect(detail.client.process).toEqual({ pid: 42, name: 'chrome.exe' })

    expect(store.clear(session.id)).toEqual([flow.id])
    expect(store.stats().flows).toBe(0)
    expect(store.summary(flow.id)).toBeNull()
  })

  it('finds the flows that used an upstream connection', async () => {
    const store = await flowStore()
    const session = store.startSession('Upstream')
    const { flow } = store.insert(flowStart(session.id))
    await store.finish(flow.id, { status: 200, upstreamLocalPort: 5555, server: { address: '93.184.216.34', port: 443 } })
    expect(store.flowsForUpstream(5555, 443)).toEqual([{ id: flow.id, startedAt: expect.any(Number), endedAt: expect.any(Number), serverAddress: '93.184.216.34' }])
    expect(store.flowsForUpstream(5555, 80)).toEqual([])
    expect(store.flowsForUpstream(0, 443)).toEqual([])
  })

  it('filters the flow list by protocol, transport, source and process', async () => {
    const store = await flowStore()
    const session = store.startSession('Filters')
    const web = store.insert(flowStart(session.id)).flow
    const dns = store.insert(
      flowStart(session.id, { protocol: 'dns', transport: 'udp', source: 'transparent', url: 'dns://resolver.test', host: 'resolver.test' })
    ).flow
    store.updateLive(dns.id, { process: { pid: 4242, name: 'resolver' } })
    store.updateLive(web.id, { process: { pid: 9181, name: 'app' } })

    const byProtocol = store.list({ protocol: 'dns' })
    expect(byProtocol.flows.map((entry) => entry.id)).toEqual([dns.id])
    const byTransport = store.list({ transport: 'udp' })
    expect(byTransport.flows.map((entry) => entry.id)).toEqual([dns.id])
    const bySource = store.list({ source: 'transparent' })
    expect(bySource.flows.map((entry) => entry.id)).toEqual([dns.id])
    const byPid = store.list({ pid: 9181 })
    expect(byPid.flows.map((entry) => entry.id)).toEqual([web.id])
    // An impossible process id matches nothing rather than everything.
    expect(store.list({ pid: -1 })).toEqual({ flows: [], latest: expect.any(Number), total: 0 })
  })

  it('removes body files no flow references', async () => {
    const store = await flowStore()
    const session = store.startSession('Cleanup')
    const { flow } = store.insert(flowStart(session.id))
    await store.finish(flow.id, { status: 200, responseBody: captured(Buffer.from('kept')) })
    await writeFile(join(dir, 'bodies', 'orphan.request.bin'), 'orphan')
    await store.cleanup()
    const files = await readdir(join(dir, 'bodies'))
    expect(files).toContain(`${flow.id}.response.bin`)
    expect(files).not.toContain('orphan.request.bin')
  })

  it('applies new limits at once', async () => {
    const store = await flowStore()
    const session = store.startSession('Limits')
    for (let index = 0; index < 3; index += 1) store.insert(flowStart(session.id))
    const removed = store.configure({ maxFlows: 1, maxTotalBytes: 1_000_000, keepSessions: 10 })
    expect(removed).toHaveLength(2)
    expect(store.stats().flows).toBe(1)
  })

  it('exports HAR with masked values, cookies and Roar metadata', async () => {
    const store = await flowStore()
    const session = store.startSession('HAR')
    const { flow } = store.insert(
      flowStart(session.id, {
        method: 'POST',
        url: 'https://example.test/secret/path?q=secret',
        requestHeaders: [header('authorization', 'Bearer secret'), header('cookie', 'a=1; b=2')]
      })
    )
    await store.finish(flow.id, {
      status: 200,
      responseHeaders: [
        header('content-type', 'text/plain'),
        header('set-cookie', 'sid=abc; Path=/; HttpOnly; Secure; Expires=Wed, 21 Oct 2026 07:28:00 GMT')
      ],
      requestBody: captured(Buffer.from('secret body')),
      responseBody: captured(Buffer.from('secret reply')),
      ruleTrace: [{ ruleId: 'r_one', name: 'Pause', matched: true, reasons: ['secret reason'], actions: ['secret action'] }]
    })
    const { json, flows } = await store.exportHar({
      redact: {
        url: (url) => url.replaceAll('secret', '[hidden]'),
        headers: (headers) => headers.map((entry) => (entry.name.toLowerCase() === 'authorization' ? header(entry.name, '[hidden]') : entry)),
        text: (value) => value.replaceAll('secret', '[hidden]')
      }
    })
    expect(flows).toBe(1)
    const har = JSON.parse(json) as {
      log: {
        version: string
        creator: { name: string }
        entries: Array<{
          request: { url: string; headers: NetworkHeader[]; cookies: unknown[]; postData: { text: string } }
          response: { status: number; cookies: Array<Record<string, unknown>>; content: { text: string } }
          _roar: { id: string; ruleTrace: Array<{ reasons: string[]; actions: string[] }> }
        }>
      }
    }
    expect(har.log.version).toBe('1.2')
    expect(har.log.creator.name).toBe('Roar')
    const entry = har.log.entries[0]!
    expect(entry.request.url).toBe('https://example.test/[hidden]/path?q=[hidden]')
    expect(entry.request.headers).toEqual([header('authorization', '[hidden]'), header('cookie', 'a=1; b=2')])
    expect(entry.request.cookies).toEqual([{ name: 'a', value: '1' }, { name: 'b', value: '2' }])
    expect(entry.request.postData.text).toBe('[hidden] body')
    expect(entry.response.content.text).toBe('[hidden] reply')
    expect(entry.response.cookies).toEqual([{ name: 'sid', value: 'abc', path: '/', httpOnly: true, secure: true, expires: '2026-10-21T07:28:00.000Z' }])
    expect(entry._roar.id).toBe(flow.id)
    expect(entry._roar.ruleTrace).toEqual([{ ruleId: 'r_one', name: 'Pause', matched: true, reasons: ['[hidden] reason'], actions: ['[hidden] action'] }])
  })

  it('writes a binary HAR body as base64', async () => {
    const store = await flowStore()
    const session = store.startSession('HAR binary')
    const { flow } = store.insert(flowStart(session.id))
    await store.finish(flow.id, { status: 200, responseBody: captured(Buffer.from([0, 255]), { binary: true, contentType: 'image/png' }) })
    const { json } = await store.exportHar({ redact: { url: (url) => url, headers: (headers) => headers, text: (text) => text } })
    const entry = (JSON.parse(json) as { log: { entries: Array<{ response: { content: { text: string; encoding: string; mimeType: string } } }> } }).log.entries[0]!
    expect(entry.response.content).toMatchObject({ text: 'AP8=', encoding: 'base64', mimeType: 'image/png' })
  })

  it('moves an unreadable history aside instead of deleting it', async () => {
    await writeFile(join(dir, 'flows.db'), 'this is not a database')
    const store = await flowStore()
    expect(store.stats().flows).toBe(0)
    expect((await readdir(dir)).some((name) => name.startsWith('flows.db.corrupt-'))).toBe(true)
  })

  it('moves a history written for a different schema aside and starts fresh', async () => {
    // What a newer build leaves behind: a sound file whose schema this one
    // cannot know, must not read, and must not lose the launch over. (Older
    // schemas are migrated forward instead; see the migration tests.)
    const foreign = new DatabaseSync(join(dir, 'flows.db'))
    foreign.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    foreign.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema', '99')
    foreign.close()

    const store = await flowStore()
    expect(store.stats().flows).toBe(0)
    expect((await readdir(dir)).some((name) => name.startsWith('flows.db.schema-99-'))).toBe(true)

    // The fresh history it started is a normal one: it reopens cleanly.
    const reopened = await flowStore()
    expect(reopened.stats().flows).toBe(0)
  })
})

/* ───────────── Schema history ───────────── */

/** The flows table exactly as version 1 of the history wrote it. */
const V1_FLOWS = `
CREATE TABLE flows (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  protocol TEXT NOT NULL,
  scheme TEXT NOT NULL,
  method TEXT NOT NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  status INTEGER,
  status_text TEXT,
  request_headers TEXT NOT NULL DEFAULT '[]',
  response_headers TEXT NOT NULL DEFAULT '[]',
  request_bytes INTEGER NOT NULL DEFAULT 0,
  response_bytes INTEGER NOT NULL DEFAULT 0,
  body_bytes INTEGER NOT NULL DEFAULT 0,
  mime_type TEXT,
  tab_id TEXT,
  pid INTEGER,
  process_name TEXT,
  rules TEXT NOT NULL DEFAULT '[]',
  rule_trace TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  mocked INTEGER NOT NULL DEFAULT 0,
  websocket INTEGER NOT NULL DEFAULT 0,
  sse INTEGER NOT NULL DEFAULT 0,
  replay_of TEXT,
  client_address TEXT NOT NULL,
  client_port INTEGER NOT NULL,
  server_address TEXT NOT NULL,
  server_port INTEGER NOT NULL,
  tls TEXT,
  bodies TEXT NOT NULL DEFAULT '{}',
  messages TEXT NOT NULL DEFAULT '[]',
  upstream_local_port INTEGER,
  paused_at TEXT,
  rewritten INTEGER NOT NULL DEFAULT 0,
  changed INTEGER NOT NULL DEFAULT 0
)`

const V1_FLOW_ID = 'flow-from-v1'

/**
 * Writes a history file the way an older Roar left it: the version-1 table, a
 * session, one captured exchange, and the version marker.
 */
function writeHistory(version: string, flows = V1_FLOWS): void {
  const db = new DatabaseSync(join(dir, 'flows.db'))
  try {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)')
    db.exec(flows)
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema', version)
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('seq', '1')
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('dropped', '0')
    db.prepare('INSERT INTO sessions (id, name, started_at, ended_at) VALUES (?, ?, ?, ?)').run('session-1', 'Captured before the upgrade', 1_000, 2_000)
    const withProcess = /\bpid INTEGER/.test(flows)
    db.prepare(
      `INSERT INTO flows (id, seq, session_id, started_at, ended_at, duration_ms, protocol, scheme, method, url, host, port,
        status, status_text, request_headers, response_headers, request_bytes, response_bytes, client_address, client_port,
        server_address, server_port${withProcess ? ', pid, process_name' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${withProcess ? ', ?, ?' : ''})`
    ).run(
      ...([
        V1_FLOW_ID,
        1,
        'session-1',
        1_000,
        1_050,
        50,
        'http/1.1',
        'https',
        'GET',
        'https://example.test/hello',
        'example.test',
        443,
        200,
        'OK',
        JSON.stringify([{ name: 'accept', value: '*/*' }]),
        JSON.stringify([{ name: 'content-type', value: 'text/plain' }]),
        120,
        42,
        '127.0.0.1',
        50_000,
        '93.184.216.34',
        443,
        ...(withProcess ? [4_242, 'roar'] : [])
      ] as Array<string | number>)
    )
  } finally {
    db.close()
  }
}

function columns(): string[] {
  const db = new DatabaseSync(join(dir, 'flows.db'))
  try {
    return (db.prepare('PRAGMA table_info(flows)').all() as Array<Record<string, unknown>>).map((column) => String(column['name'])).sort()
  } finally {
    db.close()
  }
}

describe('schema history', () => {
  it('reads a version 1 history, adds the security column and keeps its exchange', async () => {
    writeHistory('1')
    expect(columns()).not.toContain('security')

    const store = await flowStore()
    expect(columns()).toContain('security')
    const detail = store.detail(V1_FLOW_ID)
    expect(detail).toMatchObject({
      id: V1_FLOW_ID,
      seq: 1,
      sessionId: 'session-1',
      method: 'GET',
      url: 'https://example.test/hello',
      status: 200,
      requestBytes: 120,
      responseBytes: 42,
      process: { pid: 4_242, name: 'roar' }
    })
    // A row from before the daemon reads as what it was: a TCP exchange the
    // proxy decrypted.
    expect(detail).toMatchObject({ transport: 'tcp', source: 'proxy', inspection: 'decrypted', protocol: 'http/1.1' })
    // The row predates the security record; nothing is invented for it.
    expect(detail?.security).toBeUndefined()
    expect(store.summary(V1_FLOW_ID)?.security).toBeUndefined()
    // And the file now says it is current, so the migration does not run again.
    const db = new DatabaseSync(join(dir, 'flows.db'))
    try {
      expect((db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value).toBe('5')
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'flows'").all() as Array<{ name: string }>).map((row) => row.name)
      expect(indexes).toEqual(expect.arrayContaining(['flows_pid', 'flows_protocol', 'flows_capture']))
    } finally {
      db.close()
    }
  })

  it('writes a security record into a migrated history and reads it back', async () => {
    writeHistory('1')
    const store = await flowStore()
    const session = store.startSession('After the upgrade')
    const { flow } = store.insert(flowStart(session.id, { url: 'https://api.test/login', host: 'api.test' }))
    const security = {
      originChanged: true,
      baselineOrigin: 'https://app.test',
      finalOrigin: 'https://api.test',
      destinationClass: 'public' as const,
      credentialPolicy: 'omit' as const,
      credentialHeaders: ['authorization'],
      credentialSource: 'stored' as const,
      approval: 'approved' as const,
      redirectChain: ['https://app.test', 'https://api.test'],
      pinnedAddress: '93.184.216.34'
    }
    await store.finish(flow.id, { status: 200, security })

    expect(store.detail(flow.id)?.security).toEqual(security)
    expect(store.summary(flow.id)?.security).toEqual(security)
    // The migrated row still reads beside the new one.
    expect(store.detail(V1_FLOW_ID)?.status).toBe(200)
  })

  it('adds any column a table predates without rewriting its rows', async () => {
    // A table from before the process and rule-trace columns existed.
    writeHistory(
      '1',
      V1_FLOWS.replace(/\n\s*pid INTEGER,/, '').replace(/\n\s*process_name TEXT,/, '').replace(/\n\s*rule_trace TEXT NOT NULL DEFAULT '\[\]',/, '')
    )
    expect(columns()).not.toContain('rule_trace')

    const store = await flowStore()
    expect(columns()).toEqual(expect.arrayContaining(['pid', 'process_name', 'rule_trace', 'rewritten', 'changed', 'security']))
    const detail = store.detail(V1_FLOW_ID)
    expect(detail).toMatchObject({ id: V1_FLOW_ID, url: 'https://example.test/hello', status: 200 })
    expect(detail?.process).toBeUndefined()
    expect(detail?.ruleTrace).toEqual([])
  })

  it('records a daemon flow with its transport, source, inspection and native process', async () => {
    const store = await flowStore()
    const session = store.startSession('Transparent')
    const { flow } = store.insert({
      ...flowStart(session.id, { url: 'tcp://203.0.113.7:22', host: '203.0.113.7', port: 22 }),
      protocol: 'tcp',
      scheme: '',
      transport: 'tcp',
      source: 'transparent',
      inspection: 'passthrough',
      process: { pid: 77, name: 'ssh', path: '/usr/bin/ssh', user: 'dev', source: 'procfs', status: 'resolved' }
    })
    expect(flow).toMatchObject({ protocol: 'tcp', scheme: '', transport: 'tcp', source: 'transparent', inspection: 'passthrough' })
    expect(flow.process).toEqual({ pid: 77, name: 'ssh', path: '/usr/bin/ssh', user: 'dev', source: 'procfs', status: 'resolved' })
    store.updateLive(flow.id, { process: { pid: 78, name: 'scp', source: 'procfs', status: 'resolved' } })
    await store.finish(flow.id, { protocol: 'tcp', inspection: 'passthrough', error: 'connection reset' })
    const detail = store.detail(flow.id)
    expect(detail).toMatchObject({ protocol: 'tcp', inspection: 'passthrough', error: 'connection reset', process: { pid: 78, name: 'scp' } })
  })

  it('reads a protocol it does not know as HTTP/1.1 rather than casting it', async () => {
    const store = await flowStore()
    const session = store.startSession('Odd')
    const { flow } = store.insert(flowStart(session.id))
    const db = new DatabaseSync(join(dir, 'flows.db'))
    try {
      db.prepare("UPDATE flows SET protocol = 'gopher', transport = 'carrier-pigeon' WHERE id = ?").run(flow.id)
    } finally {
      db.close()
    }
    expect(store.summary(flow.id)).toMatchObject({ protocol: 'http/1.1', transport: 'tcp' })
  })

  it('keeps a history from a newer version aside, never reads or deletes it, and starts fresh', async () => {
    writeHistory('6')
    const store = await flowStore()
    expect(store.stats().flows).toBe(0)
    const names = await readdir(dir)
    // Not mistaken for corruption: the file is kept intact under its schema.
    expect(names.some((name) => name.startsWith('flows.db.schema-6-'))).toBe(true)
    // And it is not migrated, so it is not backed up as if it were.
    expect(names.some((name) => name.includes('-backup-'))).toBe(false)
    expect(names.some((name) => name.includes('.corrupt-'))).toBe(false)
  })

  it('copies an older history aside, whole, before migrating it', async () => {
    writeHistory('1')
    const store = await flowStore()
    expect(store.detail(V1_FLOW_ID)?.status).toBe(200)
    const backups = (await readdir(dir)).filter((name) => name.startsWith('flows.db.schema-1-backup-'))
    expect(backups).toHaveLength(1)
    // The copy is the history as it was: the version-1 table and its exchange,
    // untouched by the migration that followed.
    const copy = new DatabaseSync(join(dir, backups[0]!))
    try {
      expect((copy.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value).toBe('1')
      const names = (copy.prepare('PRAGMA table_info(flows)').all() as Array<Record<string, unknown>>).map((column) => String(column['name']))
      expect(names).not.toContain('security')
      expect(names).not.toContain('capture_id')
      expect((copy.prepare('SELECT url FROM flows WHERE id = ?').get(V1_FLOW_ID) as { url: string }).url).toBe('https://example.test/hello')
    } finally {
      copy.close()
    }
    // Opening the migrated history again takes no second copy.
    store.close()
    open.splice(open.indexOf(store), 1)
    await flowStore()
    expect((await readdir(dir)).filter((name) => name.includes('-backup-'))).toHaveLength(1)
  })

  it('upgrades a schema 4 history with the capture and signer columns, and records both', async () => {
    writeHistory('4')
    const store = await flowStore()
    expect(columns()).toEqual(expect.arrayContaining(['capture_id', 'process_signer']))
    expect(store.detail(V1_FLOW_ID)?.captureId).toBeUndefined()
    const session = store.startSession('after the upgrade')
    const { flow } = store.insert({
      sessionId: session.id,
      protocol: 'http/2',
      scheme: 'https',
      method: 'GET',
      url: 'https://api.test/x',
      host: 'api.test',
      port: 443,
      requestHeaders: [],
      clientAddress: '10.0.0.2',
      clientPort: 51_000,
      serverAddress: '93.184.216.34',
      serverPort: 443,
      source: 'transparent',
      captureId: 'cap-0001',
      process: { pid: 77, name: 'chrome.exe', path: 'C:/Program Files/Google/Chrome/chrome.exe', signer: 'Google LLC', source: 'ip-helper', status: 'resolved' }
    })
    expect(flow.captureId).toBe('cap-0001')
    expect(flow.process?.signer).toBe('Google LLC')
    expect(store.list({ captureId: 'cap-0001' }).flows.map((entry) => entry.id)).toEqual([flow.id])
    expect(store.list({ captureId: 'cap-other' }).flows).toEqual([])
    // A signer that arrives with late attribution is kept too.
    store.updateLive(flow.id, { process: { pid: 78, name: 'late.exe', signer: 'Example Inc', source: 'ip-helper', status: 'resolved' } })
    expect(store.detail(flow.id)?.process?.signer).toBe('Example Inc')
  })

  it('keeps a history with a version marker that is not a number aside', async () => {
    writeHistory('current')
    const store = await flowStore()
    expect(store.stats().flows).toBe(0)
    expect((await readdir(dir)).some((name) => name.startsWith('flows.db.schema-current-'))).toBe(true)
  })

  it('starts fresh when a history has no version marker', async () => {
    const db = new DatabaseSync(join(dir, 'flows.db'))
    try {
      db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)')
      db.exec(V1_FLOWS)
    } finally {
      db.close()
    }
    const store = await flowStore()
    expect(columns()).toContain('security')
    expect(store.stats().flows).toBe(0)
  })
})

/* ───────────── Packet captures ───────────── */

function ipv4Bytes(address: string): Buffer {
  return Buffer.from(address.split('.').map(Number))
}

function ipv6Bytes(address: string): Buffer {
  const groups = address.split(':')
  const bytes = Buffer.alloc(16)
  groups.forEach((group, index) => bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2))
  return bytes
}

interface TcpFrame {
  src: string
  srcPort: number
  dst: string
  dstPort: number
  flags?: number
  payload?: number
}

const SYN = 0x02
const ACK = 0x10
const PSH = 0x08
const FIN = 0x01
const RST = 0x04

function ethernetFrame(options: TcpFrame): Buffer {
  const payload = options.payload ?? 0
  const ethernet = Buffer.alloc(14)
  ethernet.writeUInt16BE(0x0800, 12)
  const ip = Buffer.alloc(20)
  ip[0] = 0x45
  ip.writeUInt16BE(40 + payload, 2)
  ip.writeUInt16BE(0x4000, 6)
  ip[8] = 64
  ip[9] = 6
  ipv4Bytes(options.src).copy(ip, 12)
  ipv4Bytes(options.dst).copy(ip, 16)
  return Buffer.concat([ethernet, ip, tcpHeader(options), Buffer.alloc(payload)])
}

function tcpHeader(options: TcpFrame): Buffer {
  const tcp = Buffer.alloc(20)
  tcp.writeUInt16BE(options.srcPort, 0)
  tcp.writeUInt16BE(options.dstPort, 2)
  tcp[12] = 0x50
  tcp[13] = options.flags ?? PSH | ACK
  tcp.writeUInt16BE(65535, 14)
  return tcp
}

function ipv6Frame(options: TcpFrame): Buffer {
  const payload = options.payload ?? 0
  const ethernet = Buffer.alloc(14)
  ethernet.writeUInt16BE(0x86dd, 12)
  const ip = Buffer.alloc(40)
  ip[0] = 0x60
  ip.writeUInt16BE(payload + 20, 4)
  ip[6] = 6
  ip[7] = 64
  ipv6Bytes(options.src).copy(ip, 8)
  ipv6Bytes(options.dst).copy(ip, 24)
  return Buffer.concat([ethernet, ip, tcpHeader(options), Buffer.alloc(payload)])
}

function pcap(frames: Array<{ at: number; frame: Buffer }>): Buffer {
  const header = Buffer.alloc(24)
  header.writeUInt32BE(0xa1b2c3d4, 0)
  header.writeUInt16BE(2, 4)
  header.writeUInt16BE(4, 6)
  header.writeUInt32BE(65_535, 16)
  header.writeUInt32BE(1, 20)
  const records = frames.map(({ at, frame }) => {
    const record = Buffer.alloc(16)
    const seconds = Math.floor(at / 1_000)
    record.writeUInt32BE(seconds, 0)
    record.writeUInt32BE(Math.round((at - seconds * 1_000) * 1_000), 4)
    record.writeUInt32BE(frame.length, 8)
    record.writeUInt32BE(frame.length, 12)
    return Buffer.concat([record, frame])
  })
  return Buffer.concat([header, ...records])
}

function pcapngBlock(type: number, body: Buffer): Buffer {
  const padded = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)])
  const block = Buffer.alloc(12 + padded.length)
  block.writeUInt32BE(type, 0)
  block.writeUInt32BE(block.length, 4)
  padded.copy(block, 8)
  block.writeUInt32BE(block.length, block.length - 4)
  return block
}

function sectionHeader(): Buffer {
  const body = Buffer.alloc(16)
  body.writeUInt32BE(0x1a2b3c4d, 0)
  body.writeUInt16BE(1, 4)
  body.writeBigUInt64BE(0xffffffffffffffffn, 8)
  return pcapngBlock(0x0a0d0d0a, body)
}

function interfaceDescription(resolution?: number): Buffer {
  const body = Buffer.alloc(8)
  body.writeUInt16BE(1, 0)
  body.writeUInt32BE(65_535, 4)
  if (resolution === undefined) return pcapngBlock(1, body)
  const option = Buffer.alloc(4)
  option.writeUInt16BE(9, 0)
  option.writeUInt16BE(1, 2)
  const value = Buffer.alloc(4)
  value[0] = resolution
  return pcapngBlock(1, Buffer.concat([body, option, value]))
}

function enhancedPacket(frame: Buffer, at: number, exponent = 6): Buffer {
  const units = BigInt(Math.round(at * 10 ** (exponent - 3)))
  const body = Buffer.alloc(20)
  body.writeUInt32BE(0, 0)
  body.writeUInt32BE(Number(units >> 32n), 4)
  body.writeUInt32BE(Number(units & 0xffffffffn), 8)
  body.writeUInt32BE(frame.length, 12)
  body.writeUInt32BE(frame.length, 16)
  return pcapngBlock(6, Buffer.concat([body, frame]))
}

const CLIENT = { src: '10.0.0.5', srcPort: 50_000, dst: '93.184.216.34', dstPort: 443 }
const SERVER = { src: '93.184.216.34', srcPort: 443, dst: '10.0.0.5', dstPort: 50_000 }

function handshake(): Array<{ at: number; frame: Buffer }> {
  return [
    { at: 0, frame: ethernetFrame({ ...CLIENT, flags: SYN }) },
    { at: 20, frame: ethernetFrame({ ...SERVER, flags: SYN | ACK }) },
    { at: 21, frame: ethernetFrame({ ...CLIENT, flags: ACK }) },
    { at: 50, frame: ethernetFrame({ ...CLIENT, flags: PSH | ACK, payload: 100 }) },
    { at: 60, frame: ethernetFrame({ ...SERVER, flags: PSH | ACK, payload: 500 }) },
    { at: 70, frame: ethernetFrame({ ...CLIENT, flags: FIN | ACK }) }
  ]
}

describe('packet parsing', () => {
  it('reads a TCP connection with its handshake, counts and round-trip time', () => {
    const parsed = parseCapture(pcap(handshake()))
    expect(parsed).toMatchObject({ format: 'pcap', packets: 6, firstAt: 0, lastAt: 70, truncated: false })
    expect(parsed.bytes).toBe(6 * 54 + 600)
    expect(parsed.connections).toHaveLength(1)
    expect(parsed.connections[0]).toEqual({
      key: '10.0.0.5:50000 -> 93.184.216.34:443',
      clientAddress: '10.0.0.5',
      clientPort: 50_000,
      serverAddress: '93.184.216.34',
      serverPort: 443,
      packets: 6,
      bytes: 840,
      firstAt: 0,
      lastAt: 70,
      rttMs: 20,
      syn: 2,
      fin: 1,
      reset: 0,
      transport: 'tcp',
      protocol: 'tcp'
    })
  })

  it('names the client from the port when no handshake was captured', () => {
    const parsed = parseCapture(pcap([{ at: 0, frame: ethernetFrame({ ...SERVER, flags: ACK, payload: 10 }) }]))
    expect(parsed.connections[0]).toMatchObject({ clientAddress: '10.0.0.5', clientPort: 50_000, serverPort: 443 })
  })

  it('counts a reset and separates connections by port pair', () => {
    const parsed = parseCapture(
      pcap([
        { at: 0, frame: ethernetFrame({ ...CLIENT, flags: RST }) },
        { at: 10, frame: ethernetFrame({ src: '10.0.0.5', srcPort: 50_001, dst: '93.184.216.34', dstPort: 443, flags: PSH | ACK }) }
      ])
    )
    expect(parsed.connections).toHaveLength(2)
    expect(parsed.connections[0]).toMatchObject({ clientPort: 50_000, reset: 1 })
    expect(parsed.connections[1]).toMatchObject({ clientPort: 50_001, reset: 0 })
  })

  it('reads IPv6 and VLAN-tagged frames', () => {
    const v6 = ipv6Frame({
      src: '2001:0db8:0000:0000:0000:0000:0000:0001',
      srcPort: 50_000,
      dst: '2001:0db8:0000:0000:0000:0000:0000:0002',
      dstPort: 443,
      flags: SYN
    })
    expect(parseCapture(pcap([{ at: 0, frame: v6 }])).connections[0]).toMatchObject({
      clientAddress: '2001:db8:0:0:0:0:0:1',
      serverAddress: '2001:db8:0:0:0:0:0:2'
    })

    const inner = ethernetFrame({ ...CLIENT, flags: SYN })
    const vlan = Buffer.concat([inner.subarray(0, 12), Buffer.from([0x81, 0x00, 0x00, 0x64]), inner.subarray(12)])
    expect(parseCapture(pcap([{ at: 0, frame: vlan }])).connections[0]).toMatchObject({ clientPort: 50_000 })
  })

  it('understands the link layers it claims to', () => {
    const ip = ethernetFrame({ ...CLIENT }).subarray(14)
    expect(networkView(101, ip)).toEqual({ version: 4, offset: 0 })
    expect(networkView(0, Buffer.concat([Buffer.from([2, 0, 0, 0]), ip]))).toEqual({ version: 4, offset: 4 })
    expect(networkView(1, Buffer.alloc(10))).toBeNull()
    expect(networkView(999, ip)).toBeNull()
    const segment = tcpSegment(networkView(101, ip)!, ip, 0)
    expect(segment).toMatchObject({ sourcePort: 50_000, destinationPort: 443 })
    // A UDP packet is not a TCP segment.
    const udp = Buffer.from(ip)
    udp[9] = 17
    expect(tcpSegment(networkView(101, udp)!, udp, 0)).toBeNull()
  })

  it('reads pcapng with its interface and microsecond timestamps', () => {
    const data = Buffer.concat([
      sectionHeader(),
      interfaceDescription(),
      enhancedPacket(ethernetFrame({ ...CLIENT, flags: SYN }), 1_500),
      enhancedPacket(ethernetFrame({ ...SERVER, flags: SYN | ACK }), 1_520)
    ])
    const parsed = parseCapture(data)
    expect(parsed).toMatchObject({ format: 'pcapng', packets: 2, firstAt: 1_500, lastAt: 1_520 })
    expect(parsed.connections[0]).toMatchObject({ clientPort: 50_000, rttMs: 20 })
  })

  it('honours a nanosecond timestamp resolution', () => {
    const data = Buffer.concat([
      sectionHeader(),
      interfaceDescription(9),
      enhancedPacket(ethernetFrame({ ...CLIENT, flags: SYN }), 1_500, 9),
      enhancedPacket(ethernetFrame({ ...SERVER, flags: SYN | ACK }), 1_520, 9)
    ])
    const parsed = parseCapture(data)
    expect(parsed).toMatchObject({ firstAt: 1_500, lastAt: 1_520 })
    expect(parsed.connections[0]?.rttMs).toBe(20)
  })

  it('reports a capture that ends mid-record as truncated', () => {
    const whole = pcap(handshake())
    const parsed = parseCapture(whole.subarray(0, whole.length - 20))
    expect(parsed.truncated).toBe(true)
    expect(parsed.packets).toBe(5)
  })

  it('rejects files that are not captures with a plain explanation', () => {
    expect(() => parseCapture(Buffer.alloc(2))).toThrow(/too short to be a packet capture/)
    expect(() => parseCapture(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0]))).toThrow(/too short to be a pcap capture/)
    expect(() => parseCapture(Buffer.alloc(24))).toThrow(/not a pcap capture/)
    const badMarker = Buffer.alloc(12)
    badMarker.writeUInt32BE(0x0a0d0d0a, 0)
    badMarker.writeUInt32BE(12, 4)
    expect(() => parseCapture(badMarker)).toThrow(/byte-order marker is missing/)
    const unknownInterface = Buffer.concat([sectionHeader(), enhancedPacket(ethernetFrame({ ...CLIENT }), 0)])
    expect(() => parseCapture(unknownInterface)).toThrow(/names an interface that was never described/)
  })

  it('rejects an implausible packet length', () => {
    const data = Buffer.concat([pcap([]), Buffer.alloc(16)])
    data.writeUInt32BE(17 * 1024 * 1024, 24 + 8)
    expect(() => parseCapture(data)).toThrow(/not a plausible capture/)
  })
})

describe('packet store', () => {
  const stores: PacketStore[] = []

  async function packetStore(overrides: { now?: () => number; maxCaptures?: number; correlate?: (connection: { serverPort: number }) => string[] } = {}): Promise<PacketStore> {
    const store = await PacketStore.open({ dir, log: silent, ...overrides })
    stores.push(store)
    return store
  }

  it('imports a capture, persists it and lists it newest first', async () => {
    let now = 100
    const store = await packetStore({ now: () => now })
    const first = await store.importBuffer(pcap(handshake()), '  first capture  ')
    expect(first.summary).toMatchObject({ name: 'first capture', format: 'pcap', packets: 6, connections: 1, importedAt: 100 })
    now = 200
    const second = await store.importBuffer(pcap([{ at: 0, frame: ethernetFrame({ ...CLIENT, flags: SYN }) }]), '')
    expect(second.summary.name).toBe('capture')
    expect(store.list().map((capture) => capture.id)).toEqual([second.summary.id, first.summary.id])

    const saved = JSON.parse(await readFile(join(dir, 'packets.json'), 'utf8')) as { version: number; captures: unknown[] }
    expect(saved.version).toBe(1)
    expect(saved.captures).toHaveLength(2)

    const reopened = await packetStore()
    expect(reopened.list().map((capture) => capture.id)).toEqual([second.summary.id, first.summary.id])
  })

  it('attaches the flows the correlator finds to each connection', async () => {
    const store = await packetStore({ correlate: (connection) => (connection.serverPort === 443 ? ['f_one'] : []) })
    const capture = await store.importBuffer(pcap(handshake()), 'correlated')
    expect(capture.connections[0]?.flowIds).toEqual(['f_one'])
    expect(store.list()[0]?.correlatedFlows).toBe(1)
    expect(store.get(capture.summary.id)?.summary.correlatedFlows).toBe(1)
  })

  it('keeps only the newest captures it is allowed', async () => {
    let now = 0
    const store = await packetStore({ now: () => now, maxCaptures: 2 })
    const ids: string[] = []
    for (const port of [50_000, 50_001, 50_002]) {
      now += 1
      ids.push((await store.importBuffer(pcap([{ at: 0, frame: ethernetFrame({ ...CLIENT, srcPort: port, flags: SYN }) }]), `capture ${port}`)).summary.id)
    }
    expect(store.list().map((capture) => capture.id)).toEqual([ids[2], ids[1]])
    expect(store.get(ids[0]!)).toBeNull()
  })

  it('removes and clears captures', async () => {
    const store = await packetStore()
    const capture = await store.importBuffer(pcap(handshake()), 'removable')
    await expect(store.remove(capture.summary.id)).resolves.toBe(true)
    await expect(store.remove(capture.summary.id)).resolves.toBe(false)
    expect(store.list()).toEqual([])
    await store.importBuffer(pcap(handshake()), 'again')
    await store.clear()
    expect(store.list()).toEqual([])
  })

  it('imports from a file and refuses a path that is not a file', async () => {
    const store = await packetStore()
    const file = join(dir, 'capture.pcap')
    await writeFile(file, pcap(handshake()))
    const capture = await store.importFile(file)
    expect(capture.summary).toMatchObject({ name: 'capture.pcap', packets: 6 })
    await expect(store.importFile(dir)).rejects.toThrow(PacketError)
    await expect(store.importFile(dir)).rejects.toThrow(/not a file/)
  })

  it('moves an unreadable packet store aside', async () => {
    await writeFile(join(dir, 'packets.json'), '{ not json')
    const store = await packetStore({ now: () => 12_345 })
    expect(store.list()).toEqual([])
    expect(await readdir(dir)).toContain('packets.json.corrupt-12345')
  })
})
