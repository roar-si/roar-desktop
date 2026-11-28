import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { NetworkHeader, NetworkRule, NetworkRuleAction, NetworkRuleMatch } from '../../src/shared/network'
import { prowlRulesUpdateParamsSchema } from '../../src/shared/prowl'
import { RuleEngine, type MutableResponse, type RuleContext } from '../../src/main/network/ruleEngine'
import { removeHeader, replaceHostHeader, setHeader } from '../../src/main/network/headers'
import { toProwlRules } from '../../src/main/network/engine/rules'

/**
 * The rule conformance corpus. The TypeScript engine is the reference; the
 * daemon's Go engine (native/prowl/internal/rules) must produce exactly the
 * same trace, the same matched rules and the same request and response for
 * every case. This test owns the corpus file: it runs every case through the
 * reference engine and requires the stored expectations to equal what it
 * computes, so the file can never drift from the reference. The Go test reads
 * the same file and requires the Go engine to agree.
 *
 * Regenerate after adding a case: ROAR_UPDATE_CONFORMANCE=1 npx vitest run tests/unit/network-rule-conformance.test.ts
 */

const CORPUS = join(import.meta.dirname, '..', '..', 'native', 'prowl', 'internal', 'rules', 'testdata', 'conformance.json')

interface CaseRequest {
  method: string
  url: string
  headers: NetworkHeader[]
  bodyText: string | null
}

interface CaseResponse {
  status: number
  statusText: string
  headers: NetworkHeader[]
  bodyText: string | null
}

/** What a breakpoint does when the case's rules pause, applied identically by both harnesses. */
interface BreakpointScript {
  url?: string
  setHeaders?: NetworkHeader[]
  removeHeaders?: string[]
  body?: string
  mock?: CaseResponse
  terminal?: 'abort' | 'mock'
}

interface CaseInput {
  name: string
  stage: 'request' | 'response'
  protocol: 'http/1.1' | 'http/2' | 'http/3'
  rules: NetworkRule[]
  request: CaseRequest
  response?: CaseResponse
  breakpoint?: BreakpointScript
}

interface CaseExpected {
  trace: unknown[]
  matched: string[]
  changed: boolean
  terminal: string | null
  stopped: boolean
  request: CaseRequest
  response: CaseResponse | null
  sleeps: number[]
  breakpoints: Array<{ rule: string; stage: string }>
}

let nextId = 0
function rule(stage: 'request' | 'response', match: NetworkRuleMatch, actions: NetworkRuleAction[], extra: Partial<NetworkRule> = {}): NetworkRule {
  nextId++
  return {
    id: `r_${String(nextId).padStart(4, '0')}`,
    name: extra.name ?? `Rule ${nextId}`,
    enabled: true,
    order: 10,
    stage,
    match,
    actions,
    stop: false,
    createdAt: 1_700_000_000_000 + nextId,
    updatedAt: 1_700_000_000_000 + nextId,
    ...extra
  }
}

const h = (name: string, value: string): NetworkHeader => ({ name, value })

function get(url: string, headers: NetworkHeader[] = [], bodyText: string | null = null, method = 'GET'): CaseRequest {
  const host = new URL(url).host
  return { method, url, headers: [h('host', host), ...headers], bodyText }
}

function ok(status = 200, headers: NetworkHeader[] = [h('content-type', 'text/plain')], bodyText: string | null = 'hello'): CaseResponse {
  return { status, statusText: status === 200 ? 'OK' : 'Status', headers, bodyText }
}

function request(name: string, rules: NetworkRule[], req: CaseRequest, extra: Partial<CaseInput> = {}): CaseInput {
  return { name, stage: 'request', protocol: 'http/1.1', rules, request: req, ...extra }
}

function response(name: string, rules: NetworkRule[], req: CaseRequest, res: CaseResponse, extra: Partial<CaseInput> = {}): CaseInput {
  return { name, stage: 'response', protocol: 'http/1.1', rules, request: req, response: res, ...extra }
}

function cases(): CaseInput[] {
  nextId = 0
  const api = 'https://api.example.com/v1/users?id=7'
  return [
    request('no rules', [], get(api)),
    request('no conditions match everything', [rule('request', {}, [{ type: 'set_header', name: 'x-debug', value: '1' }])], get(api)),
    request('disabled rule is explained', [rule('request', {}, [{ type: 'abort' }], { enabled: false })], get(api)),
    request('other-stage rules are skipped', [rule('response', {}, [{ type: 'set_header', name: 'x', value: '1' }])], get(api)),
    request('method matches case-insensitively', [rule('request', { methods: ['post', 'get', 'GET'] }, [{ type: 'set_header', name: 'x-m', value: '1' }])], get(api)),
    request('method mismatch', [rule('request', { methods: ['POST', 'PUT'] }, [{ type: 'set_header', name: 'x-m', value: '1' }])], get(api)),
    request('url glob star', [rule('request', { url: 'https://api.example.com/*' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url glob question mark', [rule('request', { url: 'https://api.example.com/v?/users?id=7' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url glob is case-sensitive', [rule('request', { url: 'HTTPS://API.EXAMPLE.COM/*' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url glob escapes regex characters', [rule('request', { url: 'https://api.example.com/v1/users?id=(7)' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get('https://api.example.com/v1/users?id=(7)')),
    request('url glob path that looks like a regex', [rule('request', { url: '/api/*' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get('https://example.com/api/x')),
    request('url regex', [rule('request', { url: '/users\\?id=\\d+$/' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url regex with flags', [rule('request', { url: '/USERS/i' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url regex sticky must match at the start', [rule('request', { url: '/api\\./y' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url regex sticky at the start', [rule('request', { url: '/https:/y' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url regex global flag resets', [rule('request', { url: '/example/g' }, [{ type: 'set_header', name: 'x-u', value: '1' }]), rule('request', { url: '/example/g' }, [{ type: 'set_header', name: 'x-v', value: '1' }])], get(api)),
    request('url regex lookbehind', [rule('request', { url: '/(?<=v1\\/)users/' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url regex dollar does not match before a final newline', [rule('request', { url: '/id=7$/' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get(api)),
    request('url serialization: default port elided and host lowercased', [rule('request', { url: 'https://api.example.com/' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get('HTTPS://API.Example.COM:443')),
    request('url serialization: percent-encoding', [rule('request', { url: 'https://example.com/a%20b/*' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get('https://example.com/a b/c')),
    request('url serialization: non-default port kept', [rule('request', { url: 'http://example.com:8080/*' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get('http://example.com:8080/x')),
    request('url serialization: dot segments', [rule('request', { url: 'https://example.com/b/c' }, [{ type: 'set_header', name: 'x-u', value: '1' }])], get('https://example.com/a/../b/./c')),
    request('host glob case-insensitive', [rule('request', { hosts: ['*.EXAMPLE.com'] }, [{ type: 'set_header', name: 'x-h', value: '1' }])], get(api)),
    request('host list, second matches', [rule('request', { hosts: ['other.test', 'api.*'] }, [{ type: 'set_header', name: 'x-h', value: '1' }])], get(api)),
    request('host mismatch', [rule('request', { hosts: ['other.test', 'b.test'] }, [{ type: 'set_header', name: 'x-h', value: '1' }])], get(api)),
    request('host regex', [rule('request', { hosts: ['/^api\\./'] }, [{ type: 'set_header', name: 'x-h', value: '1' }])], get(api)),
    request('ipv6 host keeps brackets', [rule('request', { hosts: ['[::1]'] }, [{ type: 'set_header', name: 'x-h', value: '1' }])], get('http://[::1]:3000/x')),
    request('ipv4 host', [rule('request', { hosts: ['127.0.0.*'] }, [{ type: 'set_header', name: 'x-h', value: '1' }])], get('http://127.0.0.1/x')),
    request('header present', [rule('request', { header: { name: 'Authorization' } }, [{ type: 'set_header', name: 'x-a', value: '1' }])], get(api, [h('authorization', 'Bearer x')])),
    request('header missing', [rule('request', { header: { name: 'Authorization' } }, [{ type: 'set_header', name: 'x-a', value: '1' }])], get(api)),
    request('header value glob', [rule('request', { header: { name: 'accept', value: 'application/*' } }, [{ type: 'set_header', name: 'x-a', value: '1' }])], get(api, [h('Accept', 'application/json')])),
    request('header value glob is case-sensitive', [rule('request', { header: { name: 'accept', value: 'APPLICATION/*' } }, [{ type: 'set_header', name: 'x-a', value: '1' }])], get(api, [h('Accept', 'application/json')])),
    request('header value regex', [rule('request', { header: { name: 'accept', value: '/json/' } }, [{ type: 'set_header', name: 'x-a', value: '1' }])], get(api, [h('Accept', 'application/json')])),
    request('header uses first of duplicates', [rule('request', { header: { name: 'x-dup', value: 'second' } }, [{ type: 'set_header', name: 'x-a', value: '1' }])], get(api, [h('x-dup', 'first'), h('X-Dup', 'second')])),
    request('body contains', [rule('request', { bodyContains: 'needle' }, [{ type: 'set_header', name: 'x-b', value: '1' }])], get(api, [], 'hay needle hay', 'POST')),
    request('body does not contain', [rule('request', { bodyContains: 'needle' }, [{ type: 'set_header', name: 'x-b', value: '1' }])], get(api, [], 'hay', 'POST')),
    request('body not text', [rule('request', { bodyContains: 'needle' }, [{ type: 'set_header', name: 'x-b', value: '1' }])], get(api, [], null, 'POST')),
    request('empty bodyContains matches any text body', [rule('request', { bodyContains: '' }, [{ type: 'set_header', name: 'x-b', value: '1' }])], get(api, [], '', 'POST')),
    request('empty bodyContains fails a binary body', [rule('request', { bodyContains: '' }, [{ type: 'set_header', name: 'x-b', value: '1' }])], get(api, [], null, 'POST')),
    request('protocol h2 only', [rule('request', { protocols: ['http/2'] }, [{ type: 'set_header', name: 'x-p', value: '1' }])], get(api)),
    request('protocol h2 on h2', [rule('request', { protocols: ['http/2'] }, [{ type: 'set_header', name: 'x-p', value: '1' }])], get(api), { protocol: 'http/2' }),
    request('protocol h3 on h3', [rule('request', { protocols: ['http/3'] }, [{ type: 'set_header', name: 'x-p', value: '3' }])], get(api), { protocol: 'http/3' }),
    request('no protocols match h3', [rule('request', {}, [{ type: 'set_header', name: 'x-any', value: '1' }])], get(api), { protocol: 'http/3' }),
    request(
      'connection rules never run on exchanges',
      [
        rule('request', { protocols: ['tcp', 'quic'], hosts: ['api.*'] }, [{ type: 'passthrough' }]),
        rule('request', { protocols: ['dns'] }, [{ type: 'block' }]),
        rule('request', {}, [{ type: 'set_header', name: 'x-after', value: '1' }])
      ],
      get(api)
    ),
    request('every condition, one failing', [rule('request', { methods: ['GET'], url: '*users*', hosts: ['api.*'], header: { name: 'accept' }, protocols: ['http/1.1'] }, [{ type: 'set_header', name: 'x', value: '1' }])], get(api)),
    request('every condition passing', [rule('request', { methods: ['GET'], url: '*users*', hosts: ['api.*'], header: { name: 'accept' }, protocols: ['http/1.1'] }, [{ type: 'set_header', name: 'x', value: '1' }])], get(api, [h('accept', '*/*')])),
    request('set_header replaces every value, keeps first position', [rule('request', {}, [{ type: 'set_header', name: 'X-Dup', value: 'new' }])], get(api, [h('x-dup', 'a'), h('accept', '*/*'), h('x-dup', 'b')])),
    request('remove_header present', [rule('request', {}, [{ type: 'remove_header', name: 'Cookie' }])], get(api, [h('cookie', 'a=1'), h('cookie', 'b=2')])),
    request('remove_header absent', [rule('request', {}, [{ type: 'remove_header', name: 'cookie' }])], get(api)),
    request('rewrite_url changes host header', [rule('request', {}, [{ type: 'rewrite_url', url: 'http://staging.example.com:8080/v2/users?id=7#frag' }])], get(api)),
    request('rewrite then a later rule matches the new address', [rule('request', {}, [{ type: 'rewrite_url', url: 'https://mirror.example.com/x' }], { order: 1 }), rule('request', { hosts: ['mirror.example.com'] }, [{ type: 'set_header', name: 'x-mirror', value: '1' }], { order: 2 })], get(api)),
    request('redirect is terminal', [rule('request', {}, [{ type: 'redirect', to: 'https://example.com/login', status: 307 }, { type: 'set_header', name: 'x-after', value: '1' }]), rule('request', {}, [{ type: 'set_header', name: 'x-later', value: '1' }])], get(api)),
    request('block with default reason', [rule('request', {}, [{ type: 'block' }])], get(api)),
    request('block with blank reason', [rule('request', {}, [{ type: 'block', reason: '   ' }])], get(api)),
    request('block with reason trimmed', [rule('request', {}, [{ type: 'block', reason: '  Not here.  ' }])], get(api)),
    request('abort', [rule('request', {}, [{ type: 'abort' }])], get(api)),
    request('mock with headers and mime type', [rule('request', {}, [{ type: 'mock', status: 201, headers: { 'x-b': '2', 'x-a': '1' }, body: '{"ok":true}', mimeType: 'application/json' }])], get(api)),
    request('mock keeps JavaScript property order for numeric names', [rule('request', {}, [{ type: 'mock', status: 200, headers: { 'x-z': 'z', '10': 'ten', '2': 'two', 'x-a': 'a' } }])], get(api)),
    request('mock content-type wins over mime type', [rule('request', {}, [{ type: 'mock', status: 200, headers: { 'Content-Type': 'text/html' }, mimeType: 'application/json' }])], get(api)),
    request('mock without body', [rule('request', {}, [{ type: 'mock', status: 204 }])], get(api)),
    request('delay then header', [rule('request', {}, [{ type: 'delay', ms: 250 }, { type: 'set_header', name: 'x', value: '1' }])], get(api)),
    request('set_body request removes encoding and length', [rule('request', {}, [{ type: 'set_body', body: 'héllo ✓', mimeType: 'text/plain; charset=utf-8' }])], get(api, [h('content-encoding', 'gzip'), h('content-length', '12'), h('content-type', 'application/octet-stream')], null, 'POST')),
    request('set_body then bodyContains sees the new body', [rule('request', {}, [{ type: 'set_body', body: 'needle' }], { order: 1 }), rule('request', { bodyContains: 'needle' }, [{ type: 'set_header', name: 'x-found', value: '1' }], { order: 2 })], get(api, [], 'hay', 'POST')),
    request('stop ends the stage', [rule('request', {}, [{ type: 'set_header', name: 'x-1', value: '1' }], { order: 1, stop: true }), rule('request', {}, [{ type: 'set_header', name: 'x-2', value: '1' }], { order: 2 })], get(api)),
    request('stop on a rule that does not match does nothing', [rule('request', { hosts: ['nope'] }, [{ type: 'set_header', name: 'x-1', value: '1' }], { order: 1, stop: true }), rule('request', {}, [{ type: 'set_header', name: 'x-2', value: '1' }], { order: 2 })], get(api)),
    request('a matched rule that changes nothing is not in matched', [rule('request', {}, [{ type: 'remove_header', name: 'x-absent' }])], get(api)),
    request('order, then creation time, then id', [rule('request', {}, [{ type: 'set_header', name: 'x-order', value: 'b' }], { order: 5, createdAt: 2, id: 'r_b' }), rule('request', {}, [{ type: 'set_header', name: 'x-order', value: 'a' }], { order: 5, createdAt: 2, id: 'r_a' }), rule('request', {}, [{ type: 'set_header', name: 'x-order', value: 'first' }], { order: 1, createdAt: 9 })], get(api)),
    request('breakpoint skipped without a pause callback is not possible here: pauses and patches', [rule('request', {}, [{ type: 'breakpoint' }, { type: 'set_header', name: 'x-after', value: '1' }])], get(api, [h('x-remove', '1')]), { breakpoint: { setHeaders: [h('x-from-breakpoint', 'yes')], removeHeaders: ['x-remove'], body: 'patched', url: 'https://other.example.com/patched' } }),
    request('breakpoint abort', [rule('request', {}, [{ type: 'breakpoint' }, { type: 'set_header', name: 'x-after', value: '1' }])], get(api), { breakpoint: { terminal: 'abort' } }),
    request('breakpoint mock on request', [rule('request', {}, [{ type: 'breakpoint' }])], get(api), { breakpoint: { terminal: 'mock', mock: { status: 418, statusText: 'Answered by a breakpoint', headers: [h('content-type', 'text/plain')], bodyText: 'teapot' } } }),
    response('response status condition', [rule('response', { status: [404, 200, 200] }, [{ type: 'set_header', name: 'x-s', value: '1' }])], get(api), ok()),
    response('response status mismatch', [rule('response', { status: [500] }, [{ type: 'set_header', name: 'x-s', value: '1' }])], get(api), ok()),
    response('response set and remove header', [rule('response', {}, [{ type: 'set_header', name: 'cache-control', value: 'no-store' }, { type: 'remove_header', name: 'Set-Cookie' }])], get(api), ok(200, [h('set-cookie', 'a=1'), h('content-type', 'text/plain'), h('Set-Cookie', 'b=2')])),
    response('response set_body', [rule('response', {}, [{ type: 'set_body', body: '{"replaced":true}', mimeType: 'application/json' }])], get(api), ok(200, [h('content-type', 'text/plain'), h('content-encoding', 'br'), h('content-length', '5')])),
    response('response bodyContains', [rule('response', { bodyContains: 'hell' }, [{ type: 'set_header', name: 'x-c', value: '1' }])], get(api), ok()),
    response('response body binary', [rule('response', { bodyContains: 'hell' }, [{ type: 'set_header', name: 'x-c', value: '1' }])], get(api), ok(200, [h('content-type', 'image/png')], null)),
    response('response rule matches on request headers', [rule('response', { header: { name: 'x-trace' } }, [{ type: 'set_header', name: 'x-c', value: '1' }])], get(api, [h('x-trace', '1')]), ok()),
    response('response delay', [rule('response', {}, [{ type: 'delay', ms: 10 }])], get(api), ok()),
    response('response breakpoint patches the response', [rule('response', {}, [{ type: 'breakpoint' }])], get(api), ok(), { breakpoint: { setHeaders: [h('x-bp', '1')], body: 'from breakpoint' } }),
    response('response breakpoint mock replaces the response', [rule('response', {}, [{ type: 'breakpoint' }, { type: 'set_header', name: 'x-after', value: '1' }])], get(api), ok(), { breakpoint: { mock: { status: 503, statusText: 'Answered by a breakpoint', headers: [], bodyText: 'down' } } }),
    response('response breakpoint abort is terminal', [rule('response', {}, [{ type: 'breakpoint' }, { type: 'set_header', name: 'x-after', value: '1' }])], get(api), ok(), { breakpoint: { terminal: 'abort' } }),
    response('response stop', [rule('response', {}, [{ type: 'set_header', name: 'x-1', value: '1' }], { stop: true, order: 1 }), rule('response', {}, [{ type: 'set_header', name: 'x-2', value: '1' }], { order: 2 })], get(api), ok()),
    request('unicode in header values and bodies', [rule('request', { bodyContains: 'é' }, [{ type: 'set_header', name: 'x-u', value: 'ü ✓' }])], get('https://例え.テスト/パス', [], 'café', 'POST'))
  ]
}

function cloneRequest(req: CaseRequest): { method: string; url: URL; headers: NetworkHeader[]; bodyText: string | null } {
  return { method: req.method, url: new URL(req.url), headers: req.headers.map((x) => ({ ...x })), bodyText: req.bodyText }
}

async function run(input: CaseInput): Promise<CaseExpected> {
  const sleeps: number[] = []
  const breakpoints: Array<{ rule: string; stage: string }> = []
  const engine = new RuleEngine(input.rules, { sleep: async (ms) => { sleeps.push(ms) } })
  const req = cloneRequest(input.request)
  const res: MutableResponse | undefined = input.response
    ? { status: input.response.status, statusText: input.response.statusText, headers: input.response.headers.map((x) => ({ ...x })), bodyText: input.response.bodyText }
    : undefined
  const context: RuleContext = {
    stage: input.stage,
    protocol: input.protocol,
    request: req,
    response: res,
    onBreakpoint: async (paused, _trace, ctx) => {
      breakpoints.push({ rule: paused.name, stage: ctx.stage })
      const script = input.breakpoint
      if (!script) return
      if (script.mock) {
        const mock = { ...script.mock, headers: script.mock.headers.map((x) => ({ ...x })) }
        if (ctx.response) {
          ctx.response.status = mock.status
          ctx.response.statusText = mock.statusText
          ctx.response.headers = mock.headers
          ctx.response.bodyText = mock.bodyText
        } else {
          ctx.response = mock
        }
      }
      if (script.url !== undefined) {
        ctx.request.url = new URL(script.url)
        replaceHostHeader(ctx.request.headers, ctx.request.url)
      }
      const target = ctx.stage === 'request' ? ctx.request.headers : ctx.response?.headers
      if (target) {
        for (const name of script.removeHeaders ?? []) removeHeader(target, name)
        for (const header of script.setHeaders ?? []) setHeader(target, header.name, header.value)
      }
      if (script.body !== undefined) {
        if (ctx.stage === 'request') ctx.request.bodyText = script.body
        else if (ctx.response) ctx.response.bodyText = script.body
      }
      if (script.terminal) ctx.terminal = script.terminal
    }
  }
  const result = input.stage === 'request' ? await engine.request(context) : await engine.response(context)
  return {
    trace: result.trace,
    matched: result.matched,
    changed: result.changed,
    terminal: result.terminal,
    stopped: result.stopped,
    request: { method: context.request.method, url: context.request.url.toString(), headers: context.request.headers, bodyText: context.request.bodyText },
    response: context.response
      ? { status: context.response.status, statusText: context.response.statusText, headers: context.response.headers, bodyText: context.response.bodyText }
      : null,
    sleeps,
    breakpoints
  }
}

async function corpus(): Promise<unknown> {
  const built = []
  for (const input of cases()) {
    const snapshot = toProwlRules(1, input.rules)
    // The snapshot must satisfy the wire contract the daemon validates against.
    prowlRulesUpdateParamsSchema.parse(snapshot)
    built.push({ ...input, snapshot: snapshot.rules, expected: await run(input) })
  }
  return { comment: 'Generated by tests/unit/network-rule-conformance.test.ts from the TypeScript reference engine. Do not edit by hand.', cases: built }
}

describe('rule conformance corpus', () => {
  it('matches the reference engine exactly', async () => {
    const computed = `${JSON.stringify(await corpus(), null, 2)}\n`
    if (process.env['ROAR_UPDATE_CONFORMANCE'] === '1') {
      await writeFile(CORPUS, computed)
    }
    const stored = await readFile(CORPUS, 'utf8')
    expect(stored.replace(/\r\n/g, '\n')).toBe(computed)
  })

  it('covers every action and every condition', async () => {
    const all = cases()
    const actions = new Set(all.flatMap((input) => input.rules.flatMap((r) => r.actions.map((a) => a.type))))
    for (const type of ['set_header', 'remove_header', 'rewrite_url', 'redirect', 'block', 'abort', 'mock', 'delay', 'set_body', 'breakpoint']) {
      expect(actions.has(type as NetworkRuleAction['type'])).toBe(true)
    }
    const conditions = new Set(all.flatMap((input) => input.rules.flatMap((r) => Object.keys(r.match))))
    for (const key of ['methods', 'url', 'hosts', 'header', 'status', 'bodyContains', 'protocols']) expect(conditions.has(key)).toBe(true)
  })
})
