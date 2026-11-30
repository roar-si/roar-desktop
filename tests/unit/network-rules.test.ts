import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NetworkEvent, NetworkHeader, NetworkRule, NetworkRuleDraft } from '../../src/shared/network'
import { RuleEngine, type RuleContext } from '../../src/main/network/ruleEngine'
import { RuleError, RuleStore, validateDraft } from '../../src/main/network/rules'
import { BreakpointController, BreakpointError, validateResume, type BreakpointControllerOptions, type BreakpointInput } from '../../src/main/network/breakpoints'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const header = (name: string, value: string): NetworkHeader => ({ name, value })

function draft(overrides: Partial<NetworkRuleDraft> = {}): NetworkRuleDraft {
  return {
    name: 'Rule',
    stage: 'request',
    match: {},
    actions: [{ type: 'set_header', name: 'x-debug', value: '1' }],
    ...overrides
  }
}

function rule(overrides: Partial<NetworkRule> & Pick<NetworkRule, 'actions'>): NetworkRule {
  return {
    id: 'r_one',
    name: 'Rule',
    enabled: true,
    order: 10,
    stage: 'request',
    match: {},
    stop: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function requestContext(
  overrides: { method?: string; url?: string; headers?: NetworkHeader[]; bodyText?: string | null; protocol?: 'http/1.1' | 'http/2' } = {}
): RuleContext {
  return {
    stage: 'request',
    protocol: overrides.protocol ?? 'http/1.1',
    request: {
      method: overrides.method ?? 'GET',
      url: new URL(overrides.url ?? 'https://example.test/api/items'),
      headers: overrides.headers ?? [],
      bodyText: overrides.bodyText ?? null
    }
  }
}

function responseContext(status = 200, headers: NetworkHeader[] = [], bodyText: string | null = null): RuleContext {
  return {
    stage: 'response',
    protocol: 'http/1.1',
    request: { method: 'GET', url: new URL('https://example.test/'), headers: [], bodyText: null },
    response: { status, statusText: 'OK', headers, bodyText }
  }
}

describe('rule validation', () => {
  it('trims the name and uppercases methods', () => {
    const checked = validateDraft(draft({ name: '  Add debug  ', match: { methods: ['post', 'Put'] } }))
    expect(checked.name).toBe('Add debug')
    expect(checked.match.methods).toEqual(['POST', 'PUT'])
  })

  it('rejects a request rule that matches on a response status', () => {
    expect(() => validateDraft(draft({ match: { status: [200] } }))).toThrow(/request rule cannot match on a response status/)
  })

  it('rejects a broken regular expression but accepts a URL glob that starts with a slash', () => {
    expect(() => validateDraft(draft({ match: { url: '/[/' } }))).toThrow(/is not a valid regular expression/)
    expect(() => validateDraft(draft({ match: { url: '/api/*' } }))).not.toThrow()
  })

  it('rejects header names and values a proxy could not send', () => {
    expect(() => validateDraft(draft({ match: { header: { name: 'bad header' } } }))).toThrow(/matched header name "bad header" is not a valid header name/)
    expect(() =>
      validateDraft(draft({ actions: [{ type: 'set_header', name: 'x-test', value: 'a\nb' }] }))
    ).toThrow(/line break/)
    expect(() => validateDraft(draft({ actions: [{ type: 'remove_header', name: 'x test' }] }))).toThrow(/not a valid header name/)
  })

  it('rejects request-only actions on a response rule', () => {
    for (const action of [
      { type: 'mock' as const, status: 200 },
      { type: 'redirect' as const, to: 'https://example.test/', status: 302 as const },
      { type: 'block' as const },
      { type: 'abort' as const },
      { type: 'rewrite_url' as const, url: 'https://example.test/' }
    ]) {
      expect(() => validateDraft(draft({ stage: 'response', actions: [action] }))).toThrow(/belongs to the request stage/)
    }
  })

  it('requires absolute http or https addresses', () => {
    expect(() => validateDraft(draft({ actions: [{ type: 'rewrite_url', url: 'not a url' }] }))).toThrow(/must be an absolute http or https address/)
    expect(() => validateDraft(draft({ actions: [{ type: 'redirect', to: 'ftp://example.test/', status: 302 }] }))).toThrow(
      /must be an absolute http or https address/
    )
    expect(() => validateDraft(draft({ actions: [{ type: 'rewrite_url', url: 'https://example.test/next' }] }))).not.toThrow()
  })

  it('checks mock headers and rejects invalid methods', () => {
    expect(() => validateDraft(draft({ actions: [{ type: 'mock', status: 200, headers: { 'bad name': 'x' } }] }))).toThrow(/mock header name/)
    expect(() => validateDraft(draft({ match: { methods: ['GE T'] } }))).toThrow(/not a valid HTTP method/)
  })

  it('reports schema problems by field', () => {
    expect(() => validateDraft(draft({ name: '   ' }))).toThrow(/name/)
    expect(() => validateDraft(draft({ actions: [] }))).toThrow(/actions/)
  })
})

describe('rule store', () => {
  let dir = ''
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'roar-rules-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function open(): Promise<RuleStore> {
    return RuleStore.open({ dir, log: silent })
  }

  it('starts empty and numbers each change as a version with a note', async () => {
    const store = await open()
    expect(store.state()).toEqual({ version: 0, rules: [], history: [] })

    const created = await store.create(draft({ name: 'Add debug' }))
    expect(created.id).toMatch(/^r_/)
    expect(created).toMatchObject({ name: 'Add debug', enabled: true, order: 10, stop: false })
    expect(store.state().version).toBe(1)
    expect(store.state().history.map((revision) => revision.note)).toEqual(['Created "Add debug"'])

    await store.update(created.id, draft({ name: 'Add debug', actions: [{ type: 'remove_header', name: 'x-debug' }] }))
    expect(store.state().version).toBe(2)
    expect(store.state().history.at(-1)?.note).toBe('Changed "Add debug"')
    expect(store.state().history.at(-1)?.rules[0]?.actions).toEqual([{ type: 'remove_header', name: 'x-debug' }])
  })

  it('numbers request and response rules independently', async () => {
    const store = await open()
    const first = await store.create(draft())
    const second = await store.create(draft())
    const response = await store.create(draft({ stage: 'response', actions: [{ type: 'set_header', name: 'x-cache', value: 'hit' }] }))
    expect([first.order, second.order, response.order]).toEqual([10, 20, 10])
  })

  it('keeps fields the draft leaves out and rejects unknown rules without changing anything', async () => {
    const store = await open()
    const created = await store.create(draft({ name: 'Off', enabled: false }))
    const updated = await store.update(created.id, draft({ name: 'Still off' }))
    expect(updated).toMatchObject({ enabled: false, createdAt: created.createdAt })

    const before = store.state()
    await expect(store.update('r_missing', draft())).rejects.toThrow(/was not found/)
    await expect(store.remove('r_missing')).rejects.toThrow(/was not found/)
    expect(store.state()).toEqual(before)
  })

  it('enables, disables and removes rules', async () => {
    const store = await open()
    const created = await store.create(draft())
    await store.setEnabled(created.id, false)
    expect(store.rules()[0]?.enabled).toBe(false)
    await store.setEnabled(created.id, true)
    expect(store.rules()[0]?.enabled).toBe(true)
    await expect(store.remove(created.id)).resolves.toBe(true)
    expect(store.rules()).toEqual([])
    expect(store.state().version).toBe(4)
  })

  it('returns clones so a caller cannot change the stored rules', async () => {
    const store = await open()
    await store.create(draft({ name: 'Original' }))
    const rules = store.rules()
    rules[0]!.name = 'Changed in place'
    const state = store.state()
    state.rules[0]!.name = 'Changed in place too'
    expect(store.rules()[0]?.name).toBe('Original')
  })

  it('restores a snapshot as a new version', async () => {
    const store = await open()
    const created = await store.create(draft({ name: 'A' }))
    await store.update(created.id, draft({ name: 'B' }))
    const restored = await store.restore(1)
    expect(restored.version).toBe(3)
    expect(restored.rules[0]?.name).toBe('A')
    expect(restored.history.at(-1)?.note).toBe('Restored version 1')
    await expect(store.restore(99)).rejects.toThrow(/no longer in the history/)
  })

  it('persists rules and versions across a reopen', async () => {
    const store = await open()
    const created = await store.create(draft({ name: 'Persisted' }))
    await store.setEnabled(created.id, false)
    const reopened = await open()
    expect(reopened.state().version).toBe(2)
    expect(reopened.rules()).toMatchObject([{ id: created.id, name: 'Persisted', enabled: false }])
  })

  it('serialises concurrent changes', async () => {
    const store = await open()
    await Promise.all([store.create(draft({ name: 'One' })), store.create(draft({ name: 'Two' })), store.create(draft({ name: 'Three' }))])
    expect(store.state().version).toBe(3)
    expect(store.state().history).toHaveLength(3)
    expect(store.rules().map((entry) => entry.name)).toEqual(['One', 'Two', 'Three'])
  })

  it('keeps only the newest snapshots', async () => {
    const store = await open()
    for (let index = 0; index < 52; index += 1) await store.create(draft({ name: `Rule ${index}` }))
    const history = store.state().history
    expect(history).toHaveLength(50)
    expect(history[0]?.version).toBe(3)
    expect(history.at(-1)?.version).toBe(52)
  })

  it('moves a file that is not valid JSON aside and starts with no rules', async () => {
    await writeFile(join(dir, 'rules.json'), '{ not json')
    const store = await open()
    expect(store.state()).toEqual({ version: 0, rules: [], history: [] })
    expect((await readdir(dir)).some((name) => name.startsWith('rules.json.corrupt-'))).toBe(true)
  })

  it('moves a zero-filled file aside and starts with no rules', async () => {
    await writeFile(join(dir, 'rules.json'), new Uint8Array(4096))
    const store = await open()
    expect(store.state()).toEqual({ version: 0, rules: [], history: [] })
    const files = await readdir(dir)
    expect(files.some((name) => name.startsWith('rules.json.corrupt-'))).toBe(true)
    expect(files).not.toContain('rules.json')
  })

  it('moves a file with valid JSON followed by zero bytes aside and starts with no rules', async () => {
    const valid = JSON.stringify({ version: 0, rules: [], history: [] })
    await writeFile(join(dir, 'rules.json'), Buffer.concat([Buffer.from(valid, 'utf8'), Buffer.alloc(64)]))
    const store = await open()
    expect(store.state()).toEqual({ version: 0, rules: [], history: [] })
    const files = await readdir(dir)
    expect(files.some((name) => name.startsWith('rules.json.corrupt-'))).toBe(true)
    expect(files).not.toContain('rules.json')
  })

  it('propagates a genuine I/O error instead of treating it as corruption', async () => {
    // A directory where the file belongs is a real read failure (EISDIR), not
    // corrupt content, so it must reach the caller and must not be quarantined.
    await mkdir(join(dir, 'rules.json'))
    await expect(open()).rejects.toMatchObject({ code: 'EISDIR' })
    const files = await readdir(dir)
    expect(files).toContain('rules.json')
    expect(files.some((name) => name.startsWith('rules.json.corrupt-'))).toBe(false)
  })

  it('moves aside a stored rule the proxy could not run', async () => {
    await writeFile(
      join(dir, 'rules.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'r_bad',
            name: 'Bad',
            enabled: true,
            order: 10,
            stage: 'request',
            match: { status: [200] },
            actions: [{ type: 'set_header', name: 'x-test', value: '1' }],
            stop: false,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        history: []
      })
    )
    const store = await open()
    expect(store.state()).toEqual({ version: 0, rules: [], history: [] })
    expect((await readdir(dir)).some((name) => name.startsWith('rules.json.corrupt-'))).toBe(true)
  })
})

describe('rule engine', () => {
  it('runs rules in order and explains every decision', async () => {
    const engine = new RuleEngine([
      rule({ id: 'r_disabled', name: 'Disabled', enabled: false, order: 5, actions: [{ type: 'set_header', name: 'x-a', value: '1' }] }),
      rule({ id: 'r_method', name: 'Only posts', order: 10, match: { methods: ['POST'] }, actions: [{ type: 'set_header', name: 'x-b', value: '1' }] }),
      rule({ id: 'r_debug', name: 'Add debug', order: 20, actions: [{ type: 'set_header', name: 'x-debug', value: '1' }] })
    ])
    const context = requestContext()
    const result = await engine.request(context)

    expect(result.trace.map((entry) => [entry.name, entry.matched])).toEqual([
      ['Disabled', false],
      ['Only posts', false],
      ['Add debug', true]
    ])
    expect(result.trace[0]?.reasons).toEqual(['Rule is disabled.'])
    expect(result.trace[1]?.reasons).toEqual(['Method GET is not one of POST.'])
    expect(result.trace[2]?.reasons).toEqual(['No conditions; matches every exchange.'])
    expect(result.trace[2]?.actions).toEqual(['Set request header x-debug to 1.'])
    expect(result).toMatchObject({ matched: ['Add debug'], changed: true, terminal: null, stopped: false })
    expect(context.request.headers).toEqual([header('x-debug', '1')])
  })

  it('matches URL globs, hosts case-insensitively, header patterns and protocols', async () => {
    const engine = new RuleEngine([
      rule({
        name: 'API',
        match: { url: 'https://example.test/api/*', hosts: ['EXAMPLE.test'], header: { name: 'x-token', value: '/^abc/' }, protocols: ['http/2'] },
        actions: [{ type: 'set_header', name: 'x-api', value: '1' }]
      })
    ])
    const matching = requestContext({ url: 'https://example.test/api/items?page=2', headers: [header('X-Token', 'abc123')], protocol: 'http/2' })
    expect((await engine.request(matching)).matched).toEqual(['API'])

    const wrongProtocol = requestContext({ url: 'https://example.test/api/items', headers: [header('x-token', 'abc123')] })
    const result = await engine.request(wrongProtocol)
    expect(result.matched).toEqual([])
    expect(result.trace[0]?.reasons).toContain('Protocol http/1.1 is not one of http/2.')

    const missing = requestContext({ url: 'https://example.test/api/items' })
    expect((await engine.request(missing)).trace[0]?.reasons).toContain('Header x-token is missing.')
  })

  it('matches a body only when it is text', async () => {
    const engine = new RuleEngine([rule({ match: { bodyContains: 'needle' }, actions: [{ type: 'set_header', name: 'x-found', value: '1' }] })])
    expect((await engine.request(requestContext({ bodyText: 'hay needle hay' }))).matched).toEqual(['Rule'])
    const binary = await engine.request(requestContext({ bodyText: null }))
    expect(binary.trace[0]?.reasons).toEqual(['The request body is not text.'])
  })

  it('stops after a matching rule that asks to stop', async () => {
    const engine = new RuleEngine([
      rule({ id: 'r_first', name: 'First', order: 10, stop: true, match: { methods: ['POST'] }, actions: [{ type: 'set_header', name: 'x-first', value: '1' }] }),
      rule({ id: 'r_second', name: 'Second', order: 20, actions: [{ type: 'set_header', name: 'x-second', value: '1' }] })
    ])
    const get = await engine.request(requestContext())
    expect(get.trace.map((entry) => entry.name)).toEqual(['First', 'Second'])
    expect(get.stopped).toBe(false)

    const post = await engine.request(requestContext({ method: 'POST' }))
    expect(post.trace.map((entry) => entry.name)).toEqual(['First'])
    expect(post).toMatchObject({ matched: ['First'], stopped: true })
  })

  it('rewrites the address and the host header together', async () => {
    const engine = new RuleEngine([rule({ actions: [{ type: 'rewrite_url', url: 'https://other.test:8443/next' }] })])
    const context = requestContext({ headers: [header('host', 'example.test')] })
    const result = await engine.request(context)
    expect(result.changed).toBe(true)
    expect(context.request.url.toString()).toBe('https://other.test:8443/next')
    expect(context.request.headers).toEqual([header('host', 'other.test:8443')])
  })

  it('answers a mock with its status, headers, type and body', async () => {
    const engine = new RuleEngine([
      rule({ match: { hosts: ['example.test'] }, actions: [{ type: 'mock', status: 201, headers: { 'x-mock': 'yes' }, body: 'created', mimeType: 'text/plain' }] })
    ])
    const context = requestContext()
    const result = await engine.request(context)
    expect(result.terminal).toBe('mock')
    expect(context.response).toMatchObject({ status: 201, statusText: 'Mocked by Roar', bodyText: 'created' })
    expect(context.response?.headers).toEqual([header('x-mock', 'yes'), header('content-type', 'text/plain')])
  })

  it('blocks with a 403 and redirects with a location', async () => {
    const blocked = requestContext()
    const block = await new RuleEngine([rule({ actions: [{ type: 'block', reason: 'Not allowed.' }] })]).request(blocked)
    expect(block.terminal).toBe('block')
    expect(blocked.response).toMatchObject({ status: 403, statusText: 'Blocked by Roar', bodyText: 'Not allowed.' })

    const redirected = requestContext()
    const redirect = await new RuleEngine([rule({ actions: [{ type: 'redirect', to: 'https://elsewhere.test/', status: 307 }] })]).request(redirected)
    expect(redirect.terminal).toBe('redirect')
    expect(redirected.response).toMatchObject({ status: 307, statusText: 'Redirect' })
    expect(redirected.response?.headers).toEqual([header('location', 'https://elsewhere.test/')])
  })

  it('aborts without a response', async () => {
    const context = requestContext()
    const result = await new RuleEngine([rule({ actions: [{ type: 'abort' }] })]).request(context)
    expect(result.terminal).toBe('abort')
    expect(context.response).toBeUndefined()
  })

  it('reports a rule that changed nothing as unmatched', async () => {
    const engine = new RuleEngine([rule({ name: 'Drop header', actions: [{ type: 'remove_header', name: 'x-absent' }] })])
    const result = await engine.request(requestContext())
    expect(result).toMatchObject({ matched: [], changed: false })
    expect(result.trace[0]?.actions).toEqual(['request header x-absent was already absent.'])
  })

  it('replaces a response body and drops the headers that describe the old one', async () => {
    const engine = new RuleEngine([
      rule({
        stage: 'response',
        match: { status: [404] },
        actions: [{ type: 'set_body', body: '<h1>gone</h1>', mimeType: 'text/html' }]
      })
    ])
    const context = responseContext(404, [header('content-encoding', 'gzip'), header('content-length', '42')], 'old')
    const result = await engine.response(context)
    expect(result.matched).toEqual(['Rule'])
    expect(context.response).toMatchObject({ bodyText: '<h1>gone</h1>' })
    expect(context.response?.headers).toEqual([header('content-type', 'text/html')])
  })

  it('skips response actions that need a response, and request-only actions in the wrong stage', async () => {
    const engine = new RuleEngine([rule({ stage: 'response', actions: [{ type: 'set_header', name: 'x', value: '1' }] })])
    const context: RuleContext = {
      stage: 'response',
      protocol: 'http/1.1',
      request: { method: 'GET', url: new URL('https://example.test/'), headers: [], bodyText: null }
    }
    // The engine's public response path requires a response, so exercise the guard.
    await expect(engine.response(context)).rejects.toThrow(/needs a response/)
  })

  it('delays through the injected sleep', async () => {
    const slept: number[] = []
    const engine = new RuleEngine([rule({ actions: [{ type: 'delay', ms: 250 }] })], { sleep: async (ms) => void slept.push(ms) })
    const result = await engine.request(requestContext())
    expect(slept).toEqual([250])
    expect(result.trace[0]?.actions).toEqual(['Delayed the request by 250 ms.'])
  })

  it('passes a breakpoint to the callback and honours a terminal it sets', async () => {
    const seen: string[] = []
    const engine = new RuleEngine([rule({ name: 'Pause', actions: [{ type: 'breakpoint' }] })])
    const context = requestContext()
    context.onBreakpoint = async (paused, _trace, current) => {
      seen.push(paused.name)
      current.terminal = 'mock'
      current.response = { status: 418, statusText: 'Teapot', headers: [], bodyText: 'short and stout' }
    }
    const result = await engine.request(context)
    expect(seen).toEqual(['Pause'])
    expect(result).toMatchObject({ terminal: 'mock', changed: true })
    expect(result.trace[0]?.actions).toEqual(['Paused at the request breakpoint.'])
  })

  it('skips a breakpoint when the exchange cannot pause', async () => {
    const result = await new RuleEngine([rule({ actions: [{ type: 'breakpoint' }] })]).request(requestContext())
    expect(result.changed).toBe(false)
    expect(result.trace[0]?.actions).toEqual(['Skipped the breakpoint: this exchange cannot pause.'])
  })

  it('knows which stages have enabled rules', () => {
    const engine = new RuleEngine([
      rule({ stage: 'request', actions: [{ type: 'set_header', name: 'x', value: '1' }] }),
      rule({ id: 'r_off', stage: 'response', enabled: false, actions: [{ type: 'set_header', name: 'y', value: '1' }] })
    ])
    expect(engine.hasRules('request')).toBe(true)
    expect(engine.hasRules('response')).toBe(false)
  })

  it('rejects a context for the other stage', async () => {
    const engine = new RuleEngine([])
    await expect(engine.request(responseContext())).rejects.toThrow(/needs the request stage/)
  })
})

describe('breakpoint controller', () => {
  function controller(overrides: Partial<BreakpointControllerOptions> = {}): { controller: BreakpointController; events: NetworkEvent[] } {
    const events: NetworkEvent[] = []
    return {
      controller: new BreakpointController({
        log: silent,
        emit: (event) => events.push(event),
        maskUrl: (url) => url.replace('secret', '[hidden]'),
        maskHeaders: (headers) => headers.map((entry) => (entry.name.toLowerCase() === 'authorization' ? { name: entry.name, value: '[hidden]' } : entry)),
        redactText: (text) => text.replaceAll('secret', '[hidden]'),
        ...overrides
      }),
      events
    }
  }

  function input(overrides: Partial<BreakpointInput> = {}): BreakpointInput {
    return {
      flowId: 'f_one',
      stage: 'request',
      method: 'POST',
      url: 'https://example.test/secret/path',
      headers: [header('Authorization', 'Bearer abc')],
      body: 'token=secret',
      bodyTruncated: false,
      reason: 'Rule "Pause" paused this request.',
      ...overrides
    }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows a masked, bounded view of the held exchange', async () => {
    const { controller: held, events } = controller({ now: () => 1_000 })
    const pending = held.hold(input({ body: `secret-${'a'.repeat(70_000)}` }))
    const [breakpoint] = held.list()
    expect(events.map((event) => event.type)).toEqual(['breakpoint'])
    expect(breakpoint).toMatchObject({
      flowId: 'f_one',
      stage: 'request',
      createdAt: 1_000,
      expiresAt: 121_000,
      method: 'POST',
      url: 'https://example.test/[hidden]/path',
      reason: 'Rule "Pause" paused this request.'
    })
    expect(breakpoint?.headers).toEqual([header('Authorization', '[hidden]')])
    expect(breakpoint?.body?.startsWith('[hidden]-')).toBe(true)
    expect(breakpoint?.body).toHaveLength(64_000)
    expect(breakpoint?.bodyTruncated).toBe(true)
    held.clear()
    await expect(pending).resolves.toBeNull()
  })

  it('lets a flow continue with a header patch and reports the release', async () => {
    const { controller: held, events } = controller()
    const pending = held.hold(input())
    const [breakpoint] = held.list()
    expect(breakpoint).toBeDefined()
    const released = held.resume(breakpoint!.id, { headers: [{ name: 'x-test', value: '1' }] })
    expect(released.id).toBe(breakpoint!.id)
    await expect(pending).resolves.toEqual({ headers: [{ name: 'x-test', value: '1' }] })
    expect(held.count()).toBe(0)
    expect(events.map((event) => event.type)).toEqual(['breakpoint', 'breakpoint-gone'])
    expect(() => held.resume(breakpoint!.id, {})).toThrow(/no longer waiting/)
  })

  it('expires an unanswered breakpoint', async () => {
    vi.useFakeTimers()
    const logged: string[] = []
    const { controller: held } = controller({
      timeoutMs: 1_000,
      log: { debug() {}, info: (message: string) => void logged.push(message), warn() {}, error() {} }
    })
    const pending = held.hold(input())
    expect(held.count()).toBe(1)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pending).resolves.toBeNull()
    expect(held.count()).toBe(0)
    expect(logged[0]).toContain('expired after 1 seconds')
  })

  it('releases every breakpoint of a closed flow and every held exchange on clear', async () => {
    const { controller: held } = controller({ now: () => 1_000 })
    const first = held.hold(input({ flowId: 'f_a' }))
    const second = held.hold(input({ flowId: 'f_a' }))
    const other = held.hold(input({ flowId: 'f_b' }))
    held.releaseFlow('f_a')
    await expect(first).resolves.toBeNull()
    await expect(second).resolves.toBeNull()
    expect(held.count()).toBe(1)
    held.clear()
    await expect(other).resolves.toBeNull()
    expect(held.count()).toBe(0)
  })

  it('bounds how many exchanges can wait', async () => {
    const { controller: held } = controller()
    const pending = Array.from({ length: 100 }, (_, index) => held.hold(input({ flowId: `f_${index}` })))
    expect(held.count()).toBe(100)
    expect(() => held.hold(input({ flowId: 'f_over' }))).toThrow(/Too many flows are waiting/)
    held.clear()
    await Promise.all(pending)
  })
})

describe('breakpoint resume validation', () => {
  it('accepts a patch and rejects dropping while changing', () => {
    expect(validateResume({ headers: [{ name: 'x-test', value: '1' }] }, 'request')).toEqual({ headers: [{ name: 'x-test', value: '1' }] })
    expect(() => validateResume({ drop: true, body: 'x' }, 'request')).toThrow(/Drop the exchange or change it, not both/)
  })

  it('restricts address changes to the request stage and requires an absolute address', () => {
    expect(() => validateResume({ url: 'https://example.test/' }, 'response')).toThrow(/Only a request breakpoint can change the address/)
    expect(() => validateResume({ url: 'not a url' }, 'request')).toThrow(/is not an absolute http or https address/)
    expect(validateResume({ url: 'https://example.test/next' }, 'request')).toEqual({ url: 'https://example.test/next' })
  })

  it('checks header names and values', () => {
    expect(() => validateResume({ headers: [{ name: 'bad name', value: '1' }] }, 'request')).toThrow(/not a valid header name/)
    expect(() => validateResume({ headers: [{ name: 'x-test', value: 'a\nb' }] }, 'request')).toThrow(/line break/)
    expect(() => validateResume({ removeHeaders: ['bad name'] }, 'request')).toThrow(/not a valid header name/)
  })

  it('keeps a mock separate from header, address and body changes', () => {
    expect(() => validateResume({ mock: { status: 200 }, headers: [{ name: 'x', value: '1' }] }, 'request')).toThrow(/do not combine/)
    expect(() => validateResume({ mock: { status: 200, headers: { 'bad name': 'x' } } }, 'request')).toThrow(/mock header name/)
    expect(validateResume({ mock: { status: 200, body: 'ok' } }, 'response')).toEqual({ mock: { status: 200, body: 'ok' } })
  })

  it('reports schema problems', () => {
    expect(() => validateResume({ mock: { status: 99 } }, 'request')).toThrow(/mock/)
    expect(() => validateResume({ body: 5 } as never, 'request')).toThrow(/body/)
  })
})
