import { rename } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import {
  CONNECTION_RULE_PROTOCOLS,
  isConnectionRule,
  networkRuleDraftSchema,
  networkRuleSchema,
  parseNetworkUrl,
  type NetworkRule,
  type NetworkRuleAction,
  type NetworkRuleDraft,
  type NetworkRuleMatch,
  type NetworkRuleRevision,
  type NetworkRuleState
} from '@shared/network'
import { privateDir } from '../agent/output'
import type { Logger } from '../logger'
import { CorruptFileError, readJson, writeJsonAtomic, newId } from '../store/atomic'

/**
 * Rules are kept in one JSON file, versioned as a whole: every change stores a
 * snapshot with a note, and restoring a version is itself a new version. A rule
 * that would not work â€” a bad regular expression, a header name with a space, a
 * response action on a request rule â€” is rejected before it is stored, so a
 * running proxy never meets a rule it cannot apply.
 */

const MAX_HISTORY = 50
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const REQUEST_ONLY: NetworkRuleAction['type'][] = ['rewrite_url', 'redirect', 'block', 'abort', 'mock']

export class RuleError extends Error {}

const revisionSchema = z.object({
  version: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  note: z.string().max(1000),
  rules: z.array(networkRuleSchema)
})

const stateSchema = z.object({
  version: z.number().int().nonnegative(),
  rules: z.array(networkRuleSchema),
  history: z.array(revisionSchema)
})

export interface RuleStoreOptions {
  dir: string
  log: Logger
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function regexFrom(pattern: string): RegExp | null {
  if (pattern.length < 2 || !pattern.startsWith('/')) return null
  const end = pattern.lastIndexOf('/')
  if (end <= 0) return null
  const flags = pattern.slice(end + 1)
  // `/api/*` is a URL glob, not a regular expression with an invalid flag.
  if (flags && !/^[dgimsuvy]+$/.test(flags)) return null
  try {
    return new RegExp(pattern.slice(1, end), flags)
  } catch (error) {
    throw new RuleError(`"${pattern}" is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function checkHeaderName(name: string, where: string): void {
  if (!HEADER_NAME.test(name)) throw new RuleError(`${where} "${name}" is not a valid header name.`)
}

function checkHeaderValue(value: string, where: string): void {
  if (/[\r\n]/.test(value)) throw new RuleError(`${where} contains a line break, which a header value cannot hold.`)
}

function checkMatch(match: NetworkRuleMatch, stage: 'request' | 'response'): void {
  if (stage === 'request' && match.status?.length) {
    throw new RuleError('A request rule cannot match on a response status. Move the rule to the response stage or remove the status condition.')
  }
  if (match.url) regexFrom(match.url)
  if (match.header) {
    checkHeaderName(match.header.name, 'The matched header name')
    if (match.header.value) regexFrom(match.header.value)
  }
  for (const method of match.methods ?? []) {
    if (!/^[A-Za-z!#$%&'*+\-.^_`|~]+$/.test(method)) throw new RuleError(`"${method}" is not a valid HTTP method.`)
  }
}

function checkAction(action: NetworkRuleAction, stage: 'request' | 'response'): void {
  if (stage === 'response' && REQUEST_ONLY.includes(action.type)) {
    throw new RuleError(`A ${action.type.replace('_', ' ')} action belongs to the request stage.`)
  }
  switch (action.type) {
    case 'set_header':
      checkHeaderName(action.name, 'The header name')
      checkHeaderValue(action.value, `The value for ${action.name}`)
      break
    case 'remove_header':
      checkHeaderName(action.name, 'The header name')
      break
    case 'rewrite_url':
      if (!parseNetworkUrl(action.url)) throw new RuleError(`The rewritten address "${action.url}" must be an absolute http or https address.`)
      break
    case 'redirect':
      if (!parseNetworkUrl(action.to)) throw new RuleError(`The redirect address "${action.to}" must be an absolute http or https address.`)
      if (action.status === undefined) throw new RuleError('A redirect needs a status.')
      break
    case 'mock':
      for (const [name, value] of Object.entries(action.headers ?? {})) {
        checkHeaderName(name, 'The mock header name')
        checkHeaderValue(value, `The mock header ${name}`)
      }
      if (action.mimeType) checkHeaderValue(action.mimeType, 'The mock content type')
      break
    case 'set_body':
      if (action.mimeType) checkHeaderValue(action.mimeType, 'The content type')
      break
    case 'delay':
    case 'block':
    case 'abort':
    case 'breakpoint':
      break
    case 'passthrough':
      throw new RuleError('Passthrough applies to connections before any HTTP exists; set the rule\'s protocols to tcp or quic.')
  }
}

function checkRule(stage: 'request' | 'response', match: NetworkRuleMatch, actions: NetworkRuleAction[]): void {
  const protocols = match.protocols ?? []
  const connection = protocols.some((protocol) => CONNECTION_RULE_PROTOCOLS.includes(protocol))
  const http = protocols.some((protocol) => !CONNECTION_RULE_PROTOCOLS.includes(protocol))
  if (connection && http) {
    throw new RuleError('A rule matches either HTTP exchanges (http/1.1, http/2, http/3) or connections (tcp, udp, quic, dns), not both. Split it into two rules.')
  }
  if (isConnectionRule(match)) {
    checkConnectionRule(stage, match, actions)
    return
  }
  checkMatch(match, stage)
  for (const action of actions) checkAction(action, stage)
}

/** A connection rule's checks, word for word the daemon's (internal/rules/connection.go). */
function checkConnectionRule(stage: 'request' | 'response', match: NetworkRuleMatch, actions: NetworkRuleAction[]): void {
  if (stage !== 'request') {
    throw new RuleError('A connection rule (tcp, udp, quic, dns) runs when the connection opens, so it belongs to the request stage.')
  }
  if (match.methods?.length || match.header || match.status?.length || match.bodyContains !== undefined) {
    throw new RuleError('A connection rule can match only hosts and the address; methods, headers, statuses and bodies belong to HTTP rules.')
  }
  if (match.url) regexFrom(match.url)
  for (const host of match.hosts ?? []) regexFrom(host)
  const dns = (match.protocols ?? []).includes('dns')
  for (const action of actions) {
    switch (action.type) {
      case 'passthrough':
      case 'block':
      case 'abort':
        break
      case 'redirect':
        if (!connectionTarget(action.to)) {
          throw new RuleError(`The connection redirect target "${action.to}" must be an IP address and port, such as 192.0.2.10:5353 or dns://9.9.9.9.`)
        }
        break
      case 'mock':
        if (!dns) throw new RuleError('A mock answer applies to DNS; add dns to the rule\'s protocols.')
        for (const field of (action.body ?? '').split(/[\s,]+/).filter(Boolean)) {
          if (!isIP(field)) throw new RuleError(`A DNS mock answer lists IP addresses; "${field}" is not one.`)
        }
        break
      default:
        throw new RuleError(`A connection rule can pass a connection through, block or abort it, redirect it, or (for DNS) answer it; ${action.type.replace('_', ' ')} belongs to HTTP rules.`)
    }
  }
}

/** Reads a connection redirect target the way the daemon does: `ip:port`, `[ip6]:port`, a bare IP (port 53), or with a `udp://`, `tcp://` or `dns://` prefix. */
export function connectionTarget(to: string): { address: string; port: number } | null {
  let text = to.trim()
  const scheme = /^([a-z]+):\/\//i.exec(text)
  if (scheme) text = text.slice(scheme[0].length).replace(/\/$/, '')
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(text)
  if (bracketed && isIP(bracketed[1]!)) return portOf(bracketed[1]!, bracketed[2]!)
  const lastColon = text.lastIndexOf(':')
  if (lastColon > 0 && isIP(text.slice(0, lastColon)) === 4) return portOf(text.slice(0, lastColon), text.slice(lastColon + 1))
  const bare = text.replace(/^\[|\]$/g, '')
  if (isIP(bare)) return { address: bare, port: 53 }
  return null
}

function portOf(address: string, port: string): { address: string; port: number } | null {
  const value = Number(port)
  return Number.isInteger(value) && value > 0 && value < 65_536 ? { address, port: value } : null
}

/** Validates a draft and returns it with whitespace trimmed; throws an actionable RuleError. */
export function validateDraft(draft: NetworkRuleDraft): NetworkRuleDraft {
  const parsed = networkRuleDraftSchema.safeParse(draft)
  if (!parsed.success) {
    throw new RuleError(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'rule'}: ${issue.message}`).join('; '))
  }
  checkRule(parsed.data.stage, parsed.data.match, parsed.data.actions)
  return {
    ...parsed.data,
    name: parsed.data.name.trim(),
    match: {
      ...parsed.data.match,
      methods: parsed.data.match.methods?.map((method) => method.toUpperCase())
    }
  }
}

function validateStored(rule: NetworkRule): void {
  checkRule(rule.stage, rule.match, rule.actions)
}

export class RuleStore {
  private items: NetworkRule[]
  private history: NetworkRuleRevision[]
  private version: number
  private queue: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly path: string,
    state: NetworkRuleState
  ) {
    this.items = state.rules
    this.history = state.history
    this.version = state.version
    this.sort()
  }

  static async open(options: RuleStoreOptions): Promise<RuleStore> {
    await privateDir(options.dir)
    const path = join(options.dir, 'rules.json')
    let raw: unknown
    try {
      raw = await readJson(path)
    } catch (error) {
      // Malformed JSON and corrupted content (such as a zero-filled file left by
      // an unclean shutdown) are both recoverable: quarantine the file and start
      // empty. A genuine I/O failure still reaches the caller.
      if (!(error instanceof SyntaxError) && !(error instanceof CorruptFileError)) throw error
      raw = null
    }
    if (raw === undefined) return new RuleStore(path, { version: 0, rules: [], history: [] })
    const parsed = stateSchema.safeParse(raw)
    if (!parsed.success) {
      await quarantine(path)
      options.log.error('The rules file was not valid and was moved aside; Roar started with no rules', parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '))
      return new RuleStore(path, { version: 0, rules: [], history: [] })
    }
    try {
      const ids = new Set<string>()
      for (const rule of parsed.data.rules) {
        if (ids.has(rule.id)) throw new RuleError(`Two rules share the id ${rule.id}.`)
        ids.add(rule.id)
        validateStored(rule)
      }
      const newest = parsed.data.history.reduce((highest, revision) => Math.max(highest, revision.version), 0)
      if (parsed.data.version < newest) throw new RuleError('The rules version is older than its own history.')
    } catch (error) {
      await quarantine(path)
      options.log.error('The rules file held a rule that could not run and was moved aside; Roar started with no rules', error)
      return new RuleStore(path, { version: 0, rules: [], history: [] })
    }
    return new RuleStore(path, {
      version: parsed.data.version,
      rules: parsed.data.rules,
      history: parsed.data.history.slice(-MAX_HISTORY)
    })
  }

  state(): NetworkRuleState {
    return { version: this.version, rules: clone(this.sorted()), history: clone(this.history) }
  }

  rules(): NetworkRule[] {
    return clone(this.sorted())
  }

  async create(draft: NetworkRuleDraft, note?: string): Promise<NetworkRule> {
    const checked = validateDraft(draft)
    return this.mutate(note ?? `Created "${checked.name}"`, () => {
      const now = Date.now()
      const rule: NetworkRule = {
        id: newRuleId(),
        name: checked.name,
        enabled: checked.enabled ?? true,
        order: checked.order ?? this.nextOrder(checked.stage),
        stage: checked.stage,
        match: clone(checked.match),
        actions: clone(checked.actions),
        stop: checked.stop ?? false,
        createdAt: now,
        updatedAt: now
      }
      this.items.push(rule)
      this.sort()
      return clone(rule)
    })
  }

  async update(id: string, draft: NetworkRuleDraft, note?: string): Promise<NetworkRule> {
    const checked = validateDraft(draft)
    return this.mutate(note ?? `Changed "${checked.name}"`, () => {
      const index = this.items.findIndex((rule) => rule.id === id)
      if (index < 0) throw new RuleError(`Rule ${id} was not found. It may have been deleted.`)
      const current = this.items[index]!
      const updated: NetworkRule = {
        ...current,
        name: checked.name,
        enabled: checked.enabled ?? current.enabled,
        order: checked.order ?? current.order,
        stage: checked.stage,
        match: clone(checked.match),
        actions: clone(checked.actions),
        stop: checked.stop ?? current.stop,
        updatedAt: Date.now()
      }
      this.items[index] = updated
      this.sort()
      return clone(updated)
    })
  }

  async setEnabled(id: string, enabled: boolean): Promise<NetworkRule> {
    return this.mutate(enabled ? 'Enabled a rule' : 'Disabled a rule', () => {
      const rule = this.items.find((candidate) => candidate.id === id)
      if (!rule) throw new RuleError(`Rule ${id} was not found. It may have been deleted.`)
      rule.enabled = enabled
      rule.updatedAt = Date.now()
      return clone(rule)
    })
  }

  async remove(id: string, note?: string): Promise<boolean> {
    return this.mutate(note ?? 'Deleted a rule', () => {
      const index = this.items.findIndex((rule) => rule.id === id)
      if (index < 0) throw new RuleError(`Rule ${id} was not found. It may have been deleted.`)
      this.items.splice(index, 1)
      return true
    })
  }

  /** Restores a stored snapshot as a new version; the history itself is never rewritten. */
  async restore(version: number): Promise<NetworkRuleState> {
    const revision = this.history.find((entry) => entry.version === version)
    if (!revision) throw new RuleError(`Version ${version} is no longer in the history.`)
    await this.mutate(`Restored version ${version}`, () => {
      this.items = clone(revision.rules)
      this.sort()
    })
    return this.state()
  }

  private async mutate<T>(note: string, change: () => T): Promise<T> {
    return this.enqueue(async () => {
      const before = { version: this.version, rules: clone(this.items), history: clone(this.history) }
      let result: T
      try {
        result = change()
      } catch (error) {
        this.items = before.rules
        this.history = before.history
        this.version = before.version
        throw error
      }
      this.version += 1
      this.history.push({ version: this.version, at: Date.now(), note, rules: clone(this.sorted()) })
      if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY)
      try {
        await writeJsonAtomic(this.path, this.state())
      } catch (error) {
        this.items = before.rules
        this.history = before.history
        this.version = before.version
        throw new RuleError(`The rule change could not be saved: ${error instanceof Error ? error.message : String(error)}`)
      }
      return result
    })
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work)
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private sorted(): NetworkRule[] {
    return [...this.items].sort((left, right) => left.order - right.order || left.createdAt - right.createdAt || left.id.localeCompare(right.id))
  }

  private sort(): void {
    this.items = this.sorted()
  }

  private nextOrder(stage: 'request' | 'response'): number {
    const max = this.items.filter((rule) => rule.stage === stage).reduce((highest, rule) => Math.max(highest, rule.order), 0)
    if (max < 99_990) return max + 10
    // Orders are exhausted: renumber this stage in its current order.
    const staged = this.sorted().filter((rule) => rule.stage === stage)
    for (const [index, rule] of staged.entries()) rule.order = (index + 1) * 10
    return (staged.length + 1) * 10
  }
}

async function quarantine(path: string): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  await rename(path, `${path}.corrupt-${stamp}`)
}

/** A URL-safe id with the rule prefix, so it is recognisable in traces. */
function newRuleId(): string {
  return `r_${newId()}`
}

