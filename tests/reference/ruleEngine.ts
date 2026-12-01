import { isConnectionRule, type NetworkHeader, type NetworkRule, type NetworkRuleAction, type NetworkRuleTrace } from '../../src/shared/network'
import { headerValue, removeHeader, replaceHostHeader, setHeader } from '../../src/main/network/headers'
import { RuleError } from '../../src/main/network/rules'

/**
 * The TypeScript rule engine, kept as the conformance reference — not part of
 * the app. Rules run in the network engine (`native/prowl/internal/rules`);
 * this implementation generates the corpus that engine is held to
 * (`native/prowl/internal/rules/testdata/conformance.json`, written and
 * checked by `tests/unit/network-rule-conformance.test.ts`).
 *
 * Applies rules to one request or response, in order, and explains every
 * decision. Matching sees the request as earlier rules left it: a rewritten
 * address, a replaced header or a new body is what the next rule matches.
 * Actions that answer without the server (mock, redirect, block, abort) end the
 * stage; a breakpoint pauses it and continues after the person or the agent
 * lets it go.
 */

export interface MutableRequest {
  method: string
  url: URL
  headers: NetworkHeader[]
  /** The decoded request body, when it is text. */
  bodyText: string | null
}

export interface MutableResponse {
  status: number
  statusText: string
  headers: NetworkHeader[]
  /** The decoded response body, when it is text. */
  bodyText: string | null
}

export interface RuleContext {
  stage: 'request' | 'response'
  protocol: 'http/1.1' | 'http/2' | 'http/3'
  request: MutableRequest
  response?: MutableResponse
  /**
   * Called for a breakpoint action; the callback may change the context before
   * returning. It may also set `terminal` to end the stage the way a mock or an
   * abort action would.
   */
  onBreakpoint?: (rule: NetworkRule, trace: NetworkRuleTrace, context: RuleContext) => Promise<void>
  /** Set by a breakpoint callback to end the stage. */
  terminal?: RuleTerminal | null
}

export type RuleTerminal = 'mock' | 'redirect' | 'block' | 'abort'

export interface RuleResult {
  trace: NetworkRuleTrace[]
  /** Names of rules that changed something. */
  matched: string[]
  changed: boolean
  terminal: RuleTerminal | null
  stopped: boolean
}

interface Matcher {
  test(value: string): boolean
  describe: string
}

interface CompiledRule {
  rule: NetworkRule
  url: Matcher | null
  hosts: Matcher[]
  header: { name: string; value: Matcher | null } | null
  methods: Set<string>
  statuses: Set<number>
  protocols: Set<string>
}

export interface RuleEngineOptions {
  sleep?: (ms: number) => Promise<void>
}

function glob(pattern: string, ignoreCase: boolean): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, ignoreCase ? 'i' : '')
}

function regexFrom(pattern: string): RegExp | null {
  if (pattern.length < 2 || !pattern.startsWith('/')) return null
  const end = pattern.lastIndexOf('/')
  if (end <= 0) return null
  const flags = pattern.slice(end + 1)
  if (flags && !/^[dgimsuvy]+$/.test(flags)) return null
  try {
    return new RegExp(pattern.slice(1, end), flags)
  } catch (error) {
    throw new RuleError(`"${pattern}" is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function matcher(pattern: string, ignoreCase: boolean): Matcher {
  const regex = regexFrom(pattern)
  if (regex) {
    return {
      test(value) {
        if (regex.global || regex.sticky) regex.lastIndex = 0
        return regex.test(value)
      },
      describe: pattern
    }
  }
  const compiled = glob(pattern, ignoreCase)
  return { test: (value) => compiled.test(value), describe: pattern }
}

function responseHeaders(response: MutableResponse): NetworkHeader[] {
  return response.headers
}

function describeMethods(methods: Set<string>): string {
  return [...methods].join(', ')
}

function compile(rule: NetworkRule): CompiledRule {
  return {
    rule,
    url: rule.match.url ? matcher(rule.match.url, false) : null,
    hosts: (rule.match.hosts ?? []).map((host) => matcher(host, true)),
    header: rule.match.header
      ? { name: rule.match.header.name, value: rule.match.header.value ? matcher(rule.match.header.value, false) : null }
      : null,
    methods: new Set((rule.match.methods ?? []).map((method) => method.toUpperCase())),
    statuses: new Set(rule.match.status ?? []),
    protocols: new Set(rule.match.protocols ?? [])
  }
}

export class RuleEngine {
  private compiled: CompiledRule[] = []
  private readonly sleep: (ms: number) => Promise<void>

  constructor(rules: NetworkRule[], options: RuleEngineOptions = {}) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.setRules(rules)
  }

  setRules(rules: NetworkRule[]): void {
    try {
      this.compiled = [...rules]
        .sort((left, right) => left.order - right.order || left.createdAt - right.createdAt || left.id.localeCompare(right.id))
        .map(compile)
    } catch (error) {
      throw new RuleError(`A rule could not be prepared: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Whether any enabled rule applies to a stage, so the proxy can stream untouched bodies. */
  hasRules(stage: 'request' | 'response'): boolean {
    return this.compiled.some((compiled) => compiled.rule.stage === stage && compiled.rule.enabled)
  }

  async request(context: RuleContext): Promise<RuleResult> {
    if (context.stage !== 'request') throw new Error('A request evaluation needs the request stage.')
    return this.run(context)
  }

  async response(context: RuleContext): Promise<RuleResult> {
    if (context.stage !== 'response') throw new Error('A response evaluation needs the response stage.')
    if (!context.response) throw new Error('A response evaluation needs a response.')
    return this.run(context)
  }

  private async run(context: RuleContext): Promise<RuleResult> {
    const trace: NetworkRuleTrace[] = []
    const matched: string[] = []
    let changed = false
    let terminal: RuleTerminal | null = null
    let stopped = false
    for (const compiled of this.compiled) {
      // A connection rule decides connections, never exchanges.
      if (compiled.rule.stage !== context.stage || isConnectionRule(compiled.rule.match)) continue
      const entry: NetworkRuleTrace = { ruleId: compiled.rule.id, name: compiled.rule.name, matched: false, reasons: [], actions: [] }
      if (!compiled.rule.enabled) {
        entry.reasons.push('Rule is disabled.')
        trace.push(entry)
        continue
      }
      const reasons: string[] = []
      let matches = true
      const note = (ok: boolean, reason: string): void => {
        reasons.push(reason)
        if (!ok) matches = false
      }
      if (compiled.methods.size > 0) {
        const ok = compiled.methods.has(context.request.method.toUpperCase())
        note(ok, `Method ${context.request.method.toUpperCase()} ${ok ? 'is' : 'is not'} one of ${describeMethods(compiled.methods)}.`)
      }
      if (compiled.url) {
        const value = context.request.url.toString()
        const ok = compiled.url.test(value)
        note(ok, `Address ${ok ? 'matches' : 'does not match'} ${compiled.url.describe}.`)
      }
      if (compiled.hosts.length > 0) {
        const host = context.request.url.hostname.toLowerCase()
        const ok = compiled.hosts.some((hostMatcher) => hostMatcher.test(host))
        note(ok, `Host ${host} ${ok ? 'matches' : 'does not match'} ${compiled.hosts.map((hostMatcher) => hostMatcher.describe).join(' or ')}.`)
      }
      if (compiled.header) {
        const value = headerValue(context.request.headers, compiled.header.name)
        if (value === null) {
          note(false, `Header ${compiled.header.name} is missing.`)
        } else if (!compiled.header.value) {
          note(true, `Header ${compiled.header.name} is present.`)
        } else {
          const ok = compiled.header.value.test(value)
          note(ok, `Header ${compiled.header.name} ${ok ? 'matches' : 'does not match'} ${compiled.header.value.describe}.`)
        }
      }
      if (compiled.statuses.size > 0) {
        if (!context.response) {
          note(false, 'A status condition needs a response.')
        } else {
          const ok = compiled.statuses.has(context.response.status)
          note(ok, `Status ${context.response.status} ${ok ? 'is' : 'is not'} one of ${[...compiled.statuses].join(', ')}.`)
        }
      }
      if (compiled.rule.match.bodyContains !== undefined) {
        const body = context.stage === 'request' ? context.request.bodyText : context.response?.bodyText
        if (body === null || body === undefined) {
          note(false, `The ${context.stage} body is not text.`)
        } else {
          const ok = body.includes(compiled.rule.match.bodyContains)
          note(ok, `The ${context.stage} body ${ok ? 'contains' : 'does not contain'} the configured text.`)
        }
      }
      if (compiled.protocols.size > 0) {
        const ok = compiled.protocols.has(context.protocol)
        note(ok, `Protocol ${context.protocol} ${ok ? 'is' : 'is not'} one of ${[...compiled.protocols].join(', ')}.`)
      }
      if (reasons.length === 0) {
        reasons.push('No conditions; matches every exchange.')
        matches = true
      }
      entry.reasons = reasons
      if (!matches) {
        trace.push(entry)
        continue
      }
      entry.matched = true
      let applied = false
      for (const action of compiled.rule.actions) {
        const result = await this.apply(action, compiled.rule, context, entry)
        applied = applied || result.applied
        changed = changed || result.applied
        if (result.terminal) {
          terminal = result.terminal
          break
        }
      }
      if (applied) matched.push(compiled.rule.name)
      trace.push(entry)
      if (terminal) break
      if (compiled.rule.stop) {
        stopped = true
        break
      }
    }
    return { trace, matched, changed, terminal, stopped }
  }

  private async apply(
    action: NetworkRuleAction,
    rule: NetworkRule,
    context: RuleContext,
    trace: NetworkRuleTrace
  ): Promise<{ applied: boolean; terminal: RuleTerminal | null }> {
    const stage = context.stage
    const headers = stage === 'response' ? (context.response ? responseHeaders(context.response) : null) : context.request.headers
    switch (action.type) {
      case 'set_header': {
        if (!headers) {
          trace.actions.push(`Skipped setting ${action.name}: there is no ${stage}.`)
          return { applied: false, terminal: null }
        }
        setHeader(headers, action.name, action.value)
        trace.actions.push(`Set ${stage} header ${action.name} to ${action.value}.`)
        return { applied: true, terminal: null }
      }
      case 'remove_header': {
        if (!headers) {
          trace.actions.push(`Skipped removing ${action.name}: there is no ${stage}.`)
          return { applied: false, terminal: null }
        }
        const removed = removeHeader(headers, action.name)
        trace.actions.push(removed ? `Removed ${stage} header ${action.name}.` : `${stage} header ${action.name} was already absent.`)
        return { applied: removed, terminal: null }
      }
      case 'rewrite_url': {
        if (stage !== 'request') {
          trace.actions.push('Skipped rewriting the address: that action belongs to the request stage.')
          return { applied: false, terminal: null }
        }
        try {
          const url = new URL(action.url)
          if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http and https are accepted')
          context.request.url = url
          replaceHostHeader(context.request.headers, url)
          trace.actions.push(`Rewrote the address to ${url.origin}${url.pathname}.`)
          return { applied: true, terminal: null }
        } catch (error) {
          trace.actions.push(`Skipped rewriting the address: ${error instanceof Error ? error.message : String(error)}.`)
          return { applied: false, terminal: null }
        }
      }
      case 'redirect': {
        if (stage !== 'request') {
          trace.actions.push('Skipped the redirect: that action belongs to the request stage.')
          return { applied: false, terminal: null }
        }
        const status = action.status ?? 302
        context.response = {
          status,
          statusText: 'Redirect',
          headers: [{ name: 'location', value: action.to }],
          bodyText: ''
        }
        trace.actions.push(`Answered with a ${status} redirect to ${action.to}.`)
        return { applied: true, terminal: 'redirect' }
      }
      case 'block': {
        if (stage !== 'request') {
          trace.actions.push('Skipped the block: that action belongs to the request stage.')
          return { applied: false, terminal: null }
        }
        context.response = {
          status: 403,
          statusText: 'Blocked by Roar',
          headers: [{ name: 'content-type', value: 'text/plain; charset=utf-8' }],
          bodyText: action.reason?.trim() || 'Blocked by a Roar rule.'
        }
        trace.actions.push('Blocked the request with a 403 response.')
        return { applied: true, terminal: 'block' }
      }
      case 'abort': {
        if (stage !== 'request') {
          trace.actions.push('Skipped the abort: that action belongs to the request stage.')
          return { applied: false, terminal: null }
        }
        trace.actions.push('Aborted the connection without a response.')
        return { applied: true, terminal: 'abort' }
      }
      case 'mock': {
        if (stage !== 'request') {
          trace.actions.push('Skipped the mock: that action belongs to the request stage.')
          return { applied: false, terminal: null }
        }
        const mockHeaders: NetworkHeader[] = Object.entries(action.headers ?? {}).map(([name, value]) => ({ name, value }))
        if (action.mimeType && !mockHeaders.some((header) => header.name.toLowerCase() === 'content-type')) {
          mockHeaders.push({ name: 'content-type', value: action.mimeType })
        }
        context.response = {
          status: action.status,
          statusText: 'Mocked by Roar',
          headers: mockHeaders,
          bodyText: action.body ?? ''
        }
        trace.actions.push(`Answered with a mock ${action.status} response.`)
        return { applied: true, terminal: 'mock' }
      }
      case 'delay': {
        await this.sleep(action.ms)
        trace.actions.push(`Delayed the ${stage} by ${action.ms} ms.`)
        return { applied: true, terminal: null }
      }
      case 'set_body': {
        if (stage === 'response') {
          if (!context.response) {
            trace.actions.push('Skipped replacing the response body: there is no response.')
            return { applied: false, terminal: null }
          }
          context.response.bodyText = action.body
          removeHeader(context.response.headers, 'content-encoding')
          removeHeader(context.response.headers, 'content-length')
          if (action.mimeType) setHeader(context.response.headers, 'content-type', action.mimeType)
        } else {
          context.request.bodyText = action.body
          removeHeader(context.request.headers, 'content-encoding')
          removeHeader(context.request.headers, 'content-length')
          if (action.mimeType) setHeader(context.request.headers, 'content-type', action.mimeType)
        }
        trace.actions.push(`Replaced the ${stage} body with ${Buffer.byteLength(action.body, 'utf8')} bytes.`)
        return { applied: true, terminal: null }
      }
      case 'breakpoint': {
        if (!context.onBreakpoint) {
          trace.actions.push('Skipped the breakpoint: this exchange cannot pause.')
          return { applied: false, terminal: null }
        }
        trace.actions.push(`Paused at the ${stage} breakpoint.`)
        await context.onBreakpoint(rule, trace, context)
        return { applied: true, terminal: context.terminal ?? null }
      }
      case 'passthrough':
        // Validation keeps passthrough on connection rules, which never reach
        // an exchange; reaching here would be a rule the store let through.
        trace.actions.push('Skipped the passthrough: it applies to connections, not exchanges.')
        return { applied: false, terminal: null }
    }
  }
}
