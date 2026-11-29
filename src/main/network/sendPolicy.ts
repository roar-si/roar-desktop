import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type {
  CredentialPolicy,
  NetworkCredentialSource,
  NetworkDestinationClass,
  NetworkHeader,
  NetworkSendApprovalReason,
  NetworkSendSecurity
} from '@shared/network'
import type { NetworkSendPolicySettings } from '@shared/schemas'
import { removeHeader, setHeader } from './headers'

/**
 * The security boundary for `network_send`.
 *
 * A send may replay a captured request, so it starts with the credentials that
 * request carried. Sending those credentials to another origin is exactly the
 * exfiltration path a prompt-injected agent would use. This module decides,
 * before anything leaves the process, whether the destination is safe, whether
 * the credentials may travel, and whether a person has to say yes. It resolves
 * the host once, classifies every address it answered with, and returns the
 * address list the connection is pinned to, so a second DNS answer cannot move
 * the request somewhere else.
 *
 * Roar never strips a credential on its own. The caller chooses `preserve`,
 * `omit` or `replace`; when the choice is required and missing, the send is
 * refused instead of guessed at.
 */

/** Header names that always carry credentials, however they are spelled. */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-auth-key',
  'x-access-token',
  'x-access-key',
  'x-refresh-token',
  'x-session-token',
  'x-csrf-token',
  'x-xsrf-token',
  'csrf-token',
  'x-amz-security-token',
  'x-goog-api-key',
  'x-api-token',
  'x-secret',
  'x-secret-key'
])

/**
 * A conservative second net for names that read like credentials. A false
 * positive only asks for an explicit policy; a false negative would leak one.
 * `sec-websocket-key` is a handshake nonce and deliberately does not match.
 */
const CREDENTIAL_PATTERN = /(^|-)(auth|authorization|token|secret|password|passwd|credential|api-?key|cookie)(-|$)/i

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

const CLASS_RANK: Record<NetworkDestinationClass, number> = {
  public: 0,
  reserved: 1,
  private: 2,
  loopback: 3,
  'link-local': 4,
  metadata: 5
}

export interface ResolvedAddress {
  address: string
  family: number
}

export type ResolveDestination = (host: string) => Promise<ResolvedAddress[]>

export interface SendPolicyRequest {
  credentialPolicy?: CredentialPolicy
  credentialJustification?: string
  replacementHeaders?: Record<string, string>
}

export interface SendPolicyInput {
  method: string
  url: URL
  headers: NetworkHeader[]
  /**
   * Where the credentials started: the stored flow's address for a replay, or
   * the address the caller asked for, so a rule that moves the request is an
   * origin change. Null means the final URL is its own baseline.
   */
  baselineUrl: string | null
  /**
   * For a redirect hop, the origin the credentials were last approved for. A
   * same-origin hop needs no new approval; the record's `baselineOrigin` still
   * reports where the credentials were captured.
   */
  approvalBaselineUrl?: string | null
  request: SendPolicyRequest
  settings: NetworkSendPolicySettings
  /** Where the credential-shaped headers came from. */
  credentialSource: NetworkCredentialSource
  /** A rule or a redirect changed the request, so an approval says so. */
  cause?: 'send' | 'rule' | 'redirect'
  /**
   * An address set to use instead of resolving. A redirect hop on the same
   * origin passes the addresses the current hop is already pinned to: the host
   * did not change, so resolving it again could only move the connection to an
   * address nobody approved.
   */
  addresses?: string[]
  /** Injected in tests; the system resolver otherwise. */
  resolve?: ResolveDestination
}

export interface SendPlan {
  /**
   * The daemon's id for a plan it holds. Present only when the daemon decided
   * the send: execution then names this plan and nothing else.
   */
  planId?: string
  method: string
  url: URL
  headers: NetworkHeader[]
  baselineOrigin: string
  finalOrigin: string
  originChanged: boolean
  destinationClass: NetworkDestinationClass
  /** Every address the host resolved to, all classified. */
  addresses: string[]
  /** The address a connection is pinned to when the resolver answered with one. */
  pinnedAddress: string | null
  credentialHeaders: string[]
  credentialPolicy: CredentialPolicy | null
  credentialSource: NetworkCredentialSource
  justification: string | null
  approvalReason: NetworkSendApprovalReason | null
  requiresApproval: boolean
  highRisk: boolean
  /** SHA-256 of the decision, which an approval token is bound to. */
  hash: string
  security: NetworkSendSecurity
}

export class SendPolicyError extends Error {
  constructor(
    message: string,
    readonly code: 'E_SEND_POLICY_REQUIRED' | 'E_SEND_DNS',
    readonly detail: { credentialHeaders?: string[]; baselineOrigin?: string; finalOrigin?: string } = {}
  ) {
    super(message)
    this.name = 'SendPolicyError'
  }
}

export function isCredentialHeader(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return CREDENTIAL_HEADERS.has(lower) || CREDENTIAL_PATTERN.test(lower)
}

/** The credential-shaped header names present in a list, lowercased and unique. */
export function credentialHeaderNames(headers: NetworkHeader[]): string[] {
  const names: string[] = []
  for (const header of headers) {
    const lower = header.name.toLowerCase()
    if (isCredentialHeader(lower) && !names.includes(lower)) names.push(lower)
  }
  return names
}

/** Whether two header lists carry the same credential headers with the same values, in order. */
export function sameCredentialHeaders(left: NetworkHeader[], right: NetworkHeader[]): boolean {
  const names = new Set([...credentialHeaderNames(left), ...credentialHeaderNames(right)])
  for (const name of names) {
    const leftValues = left.filter((header) => header.name.toLowerCase() === name).map((header) => header.value)
    const rightValues = right.filter((header) => header.name.toLowerCase() === name).map((header) => header.value)
    if (leftValues.length !== rightValues.length) return false
    for (let index = 0; index < leftValues.length; index += 1) {
      if (leftValues[index] !== rightValues[index]) return false
    }
  }
  return true
}

export interface CredentialSourceInput {
  /** The headers before any rule ran: the captured request plus the caller's own. */
  original: NetworkHeader[]
  /** The headers about to be sent. */
  final: NetworkHeader[]
  /** Lowercased names the caller supplied explicitly. */
  explicitNames: ReadonlySet<string>
  originalUrl: URL
  finalUrl: URL
}

/**
 * Where the credentials a request is about to carry came from. The caller's
 * own credentials win, then a rule that added or changed them, then the
 * captured request.
 */
export function credentialSourceOf(input: CredentialSourceInput): NetworkCredentialSource {
  const names = credentialHeaderNames(input.final)
  const originalUserinfo = input.originalUrl.username !== '' || input.originalUrl.password !== ''
  const finalUserinfo = input.finalUrl.username !== '' || input.finalUrl.password !== ''
  if (names.length === 0 && !finalUserinfo) return 'none'
  if ((finalUserinfo && originalUserinfo) || names.some((name) => input.explicitNames.has(name))) return 'explicit'
  const ruleUserinfo = finalUserinfo && (input.finalUrl.username !== input.originalUrl.username || input.finalUrl.password !== input.originalUrl.password)
  if (ruleUserinfo || !sameCredentialHeaders(input.original, input.final)) return 'rule'
  return 'stored'
}

/** `scheme://host[:port]`, lowercased, without userinfo or a default port. */
export function originOf(url: URL): string {
  return url.origin
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function normalizeHost(value: string): string {
  const trimmed = value.trim().toLowerCase().replace(/\.$/, '')
  return stripBrackets(trimmed)
}

/** A host is allowlisted by exact name, `.suffix` or `*.suffix`; IP literals must match exactly. */
export function isAllowlistedHost(host: string, allowlist: string[]): boolean {
  const target = normalizeHost(host)
  if (!target) return false
  for (const raw of allowlist) {
    const entry = normalizeHost(raw)
    if (!entry) continue
    if (entry === target) return true
    if (isIP(target) !== 0 || isIP(entry) !== 0) continue
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1)
      if (target.endsWith(suffix) && target.length > suffix.length) return true
    } else if (entry.startsWith('.')) {
      if (target.endsWith(entry) && target.length > entry.length) return true
    }
  }
  return false
}

function ipv4Class(address: string): NetworkDestinationClass {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return 'reserved'
  const [a, b, c, d] = parts as [number, number, number, number]
  if (a === 169 && b === 254) {
    // The instance-metadata services of AWS, GCP, Azure, DigitalOcean and ECS.
    if (c === 169 && d === 254) return 'metadata'
    if (c === 170 && d === 2) return 'metadata'
    return 'link-local'
  }
  // Alibaba Cloud and Oracle Cloud metadata.
  if (address === '100.100.100.200' || address === '192.0.0.192') return 'metadata'
  if (a === 127) return 'loopback'
  if (a === 10) return 'private'
  if (a === 172 && b >= 16 && b <= 31) return 'private'
  if (a === 192 && b === 168) return 'private'
  // Carrier-grade NAT is shared address space, not a public destination.
  if (a === 100 && b >= 64 && b <= 127) return 'private'
  if (a === 0) return 'reserved'
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved'
  if (a === 198 && (b === 18 || b === 19)) return 'reserved'
  if (a === 198 && b === 51 && c === 100) return 'reserved'
  if (a === 203 && b === 0 && c === 113) return 'reserved'
  if (a >= 224) return 'reserved'
  return 'public'
}

/** An IPv6 address as eight 16-bit groups, including a dotted-quad tail. */
function parseIpv6(input: string): number[] | null {
  const zone = input.indexOf('%')
  let address = (zone >= 0 ? input.slice(0, zone) : input).toLowerCase()
  if (!address.includes(':')) return null
  const lastColon = address.lastIndexOf(':')
  const tail = address.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = tail.split('.').map(Number)
    if (v4.length !== 4 || v4.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
    const high = ((v4[0]! << 8) | v4[1]!).toString(16)
    const low = ((v4[2]! << 8) | v4[3]!).toString(16)
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`
  }
  const halves = address.split('::')
  if (halves.length > 2) return null
  const parse = (part: string | undefined): number[] | null => {
    if (!part) return []
    const result: number[] = []
    for (const token of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null
      result.push(parseInt(token, 16))
    }
    return result
  }
  const head = parse(halves[0])
  if (!head) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const rest = parse(halves[1])
  if (!rest) return null
  const fill = 8 - head.length - rest.length
  if (fill < 1) return null
  return [...head, ...Array.from({ length: fill }, () => 0), ...rest]
}

function embeddedIpv4(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
}

function ipv6Class(address: string): NetworkDestinationClass {
  const groups = parseIpv6(address)
  if (!groups) return 'reserved'
  const [h0, h1, h2, h3, h4, h5, h6, h7] = groups as [number, number, number, number, number, number, number, number]
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0) {
    // IPv4-compatible and IPv4-mapped addresses carry an IPv4 destination.
    if (h5 === 0xffff || (h5 === 0 && !(h6 === 0 && (h7 === 0 || h7 === 1)))) {
      return ipv4Class(embeddedIpv4(h6, h7))
    }
    if (h5 === 0 && h6 === 0 && h7 === 1) return 'loopback'
    if (h5 === 0 && h6 === 0 && h7 === 0) return 'reserved'
  }
  // NAT64 maps an IPv4 destination into the well-known prefix.
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return ipv4Class(embeddedIpv4(h6, h7))
  // AWS instance metadata over IPv6.
  if (h0 === 0xfd00 && h1 === 0x0ec2 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 0x254) return 'metadata'
  if ((h0 & 0xffc0) === 0xfe80) return 'link-local'
  if ((h0 & 0xfe00) === 0xfc00) return 'private'
  if ((h0 & 0xff00) === 0xff00) return 'reserved'
  if (h0 === 0x2001 && h1 === 0x0db8) return 'reserved'
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return 'reserved'
  return 'public'
}

/** How sensitive an IP literal is. Only `public` may be reached without a decision. */
export function classifyAddress(address: string): NetworkDestinationClass {
  const bare = stripBrackets(address.trim())
  const withoutZone = bare.includes('%') ? bare.slice(0, bare.indexOf('%')) : bare
  const version = isIP(withoutZone)
  if (version === 4) return ipv4Class(withoutZone)
  if (version === 6) return ipv6Class(withoutZone)
  return 'reserved'
}

function worse(left: NetworkDestinationClass, right: NetworkDestinationClass): NetworkDestinationClass {
  return CLASS_RANK[right] > CLASS_RANK[left] ? right : left
}

/** The most sensitive class among a set of addresses; `public` only when every one is public. */
export function worstDestinationClass(addresses: string[]): NetworkDestinationClass {
  return addresses.map(classifyAddress).reduce(worse, 'public')
}

/** Resolves every A and AAAA record, in resolver order. */
export async function resolveDestination(host: string): Promise<ResolvedAddress[]> {
  const literal = stripBrackets(host)
  const version = isIP(literal)
  if (version !== 0) return [{ address: literal, family: version }]
  try {
    const results = await lookup(host, { all: true, verbatim: true })
    return results.map((result) => ({ address: result.address, family: result.family }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new SendPolicyError(`The address ${host} could not be resolved: ${message}`, 'E_SEND_DNS')
  }
}

function describeCredentials(names: string[], urlCredentials: boolean): string {
  const parts = [...names]
  if (urlCredentials) parts.push('URL userinfo')
  return parts.length === 0 ? 'no credentials' : `credentials (${parts.join(', ')})`
}

function checkReplacementHeaders(headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!TOKEN.test(name)) throw new SendPolicyError(`"${name}" is not a valid replacement header name.`, 'E_SEND_POLICY_REQUIRED')
    if (/[\r\n]/.test(value)) throw new SendPolicyError(`The replacement value for ${name} contains a line break.`, 'E_SEND_POLICY_REQUIRED')
  }
}

/**
 * A plan's destination, independent of its credential decision: method, URL
 * without userinfo, and every resolved address. An approval covers this and
 * nothing else, so a later plan cannot point somewhere the person did not see.
 */
export function destinationKeyOf(plan: SendPlan): string {
  const url = new URL(plan.url.toString())
  url.username = ''
  url.password = ''
  return createHash('sha256')
    .update(`${plan.method.toUpperCase()}\n${url.toString()}\n${[...plan.addresses].sort().join(',')}`)
    .digest('hex')
}

/**
 * Decides where a send goes and which credentials it carries. It resolves the
 * host once and returns a plan whose address list the connection is pinned to.
 * A missing choice is refused, never filled in.
 */
export async function evaluateSend(input: SendPolicyInput): Promise<SendPlan> {
  const url = new URL(input.url.toString())
  const baselineOrigin = input.baselineUrl ? originOf(new URL(input.baselineUrl)) : originOf(url)
  const approvalBaseline = input.approvalBaselineUrl ? originOf(new URL(input.approvalBaselineUrl)) : baselineOrigin
  const finalOrigin = originOf(url)
  const originChanged = baselineOrigin !== finalOrigin
  const approvalOriginChanged = approvalBaseline !== finalOrigin

  const headers = input.headers.map((header) => ({ name: header.name, value: header.value }))
  const headerCredentials = credentialHeaderNames(headers)
  const urlCredentials = url.username !== '' || url.password !== ''
  // The record names everything the request carried, so a withheld URL credential
  // is as visible as a withheld header.
  const carriedCredentials = urlCredentials ? [...headerCredentials, 'url-userinfo'] : [...headerCredentials]
  const carriesCredentials = carriedCredentials.length > 0
  const explicitCredentials = input.credentialSource === 'explicit' && carriesCredentials
  const needsPolicy = carriesCredentials && (approvalOriginChanged || explicitCredentials)

  let policy = input.request.credentialPolicy ?? null
  const justification = input.request.credentialJustification?.trim() || null
  // A rule rewrite or a redirect hop is decided by the person: the approval is
  // the decision, so a missing policy resolves to `preserve` and the dialog
  // shows exactly which credentials would travel. An agent-chosen policy still
  // wins, so `omit` can avoid the question altogether.
  const personDecides = input.cause === 'rule' || input.cause === 'redirect'
  if (needsPolicy && policy === null && personDecides) policy = 'preserve'

  if (needsPolicy && policy === null) {
    throw new SendPolicyError(
      `This request would send ${describeCredentials(headerCredentials, urlCredentials)} to ${finalOrigin}${originChanged ? `, which is not ${baselineOrigin}` : ''}. Choose credentialPolicy "preserve", "omit" or "replace"; Roar will not choose for you.`,
      'E_SEND_POLICY_REQUIRED',
      { credentialHeaders: carriedCredentials, baselineOrigin, finalOrigin }
    )
  }
  if (policy === null && carriesCredentials) policy = 'preserve'
  // A rule rewrite or a redirect hop is decided by the person, not explained by
  // the agent: the approval itself is the justification for carrying them on.
  if (needsPolicy && policy === 'preserve' && !justification && !personDecides) {
    throw new SendPolicyError(
      `Preserving ${describeCredentials(headerCredentials, urlCredentials)} for ${finalOrigin} needs a justification. Pass credentialJustification, or choose "omit" or "replace".`,
      'E_SEND_POLICY_REQUIRED',
      { credentialHeaders: carriedCredentials, baselineOrigin, finalOrigin }
    )
  }
  const replacementHeaders = input.request.replacementHeaders ?? {}
  if (policy === 'replace') {
    if (Object.keys(replacementHeaders).length === 0) {
      throw new SendPolicyError('A replace policy needs replacementHeaders.', 'E_SEND_POLICY_REQUIRED', {
        credentialHeaders: carriedCredentials,
        baselineOrigin,
        finalOrigin
      })
    }
    checkReplacementHeaders(replacementHeaders)
  }

  if (policy === 'omit' || policy === 'replace') {
    for (const name of headerCredentials) removeHeader(headers, name)
    url.username = ''
    url.password = ''
  }
  if (policy === 'replace') {
    for (const [name, value] of Object.entries(replacementHeaders)) setHeader(headers, name, value)
  }

  const sentCredentials = credentialHeaderNames(headers)
  if (url.username !== '' || url.password !== '') sentCredentials.push('url-userinfo')
  const credentialHeaders = [...carriedCredentials]
  for (const name of sentCredentials) if (!credentialHeaders.includes(name)) credentialHeaders.push(name)

  const host = stripBrackets(url.hostname)
  const literal = isIP(host)
  let resolved: ResolvedAddress[]
  if (input.addresses?.length) {
    // A caller-supplied set is already the answer for this host; resolving again
    // would reintroduce the second answer pinning exists to rule out.
    resolved = input.addresses.map((address) => ({ address, family: isIP(stripBrackets(address)) }))
  } else if (literal !== 0) {
    // An IP literal is its own answer. No resolver — the system's or an injected
    // one — is consulted, so nothing can map it to another address.
    resolved = [{ address: host, family: literal }]
  } else {
    try {
      resolved = await (input.resolve ?? resolveDestination)(host)
    } catch (error) {
      if (error instanceof SendPolicyError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new SendPolicyError(`The address ${host} could not be resolved: ${message}`, 'E_SEND_DNS')
    }
  }
  if (resolved.length === 0) {
    throw new SendPolicyError(`The address ${host} did not resolve to any IP address.`, 'E_SEND_DNS')
  }
  const addresses = resolved.map((entry) => entry.address)
  const destinationClass = worstDestinationClass(addresses)
  const pinnedAddress = addresses[0] ?? null

  // `allowPrivate` is the person's "this machine is my test bench" switch, so it
  // covers loopback too: a local server is exactly what it is for. Link-local and
  // cloud metadata stay separate, riskier switches.
  const optedIn =
    ((destinationClass === 'private' || destinationClass === 'loopback') && input.settings.allowPrivate) ||
    (destinationClass === 'link-local' && input.settings.allowLinkLocal) ||
    (destinationClass === 'metadata' && input.settings.allowMetadata)
  const highRisk = destinationClass === 'metadata' || destinationClass === 'link-local'
  // The allowlist names hosts a person trusts — a local test server, an internal
  // tool. It never reaches link-local or cloud metadata: a name that points at
  // 169.254.169.254 is an instance-credential endpoint however it is spelled, so
  // listing it must not become a way to reach it without the high-risk decision
  // those classes require. Only their own switches, or an approval with the
  // acknowledgement, allow them.
  const allowlisted = isAllowlistedHost(host, input.settings.allowlist)
  const allowlistCovers = allowlisted && !highRisk
  const unsafe = destinationClass !== 'public'
  const destinationNeedsApproval = unsafe && !allowlistCovers && !optedIn
  // Omitting or replacing credentials is an explicit choice, so it needs no
  // approval; preserving them on another origin is the risky path.
  const credentialNeedsApproval = needsPolicy && (policy === 'preserve' || policy === 'replace')

  let approvalReason: NetworkSendApprovalReason | null = null
  if (destinationNeedsApproval) approvalReason = 'unsafe-destination'
  else if (credentialNeedsApproval) {
    if (input.cause === 'rule') approvalReason = 'rule-rewrite'
    else if (input.cause === 'redirect') approvalReason = 'redirect'
    else approvalReason = explicitCredentials ? 'explicit-credentials' : 'cross-origin'
  }

  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        method: input.method.toUpperCase(),
        url: url.toString(),
        headers: headers.map((header) => [header.name.toLowerCase(), header.value]),
        baselineOrigin,
        finalOrigin,
        policy
      })
    )
    .digest('hex')

  const security: NetworkSendSecurity = {
    originChanged,
    baselineOrigin,
    finalOrigin,
    destinationClass,
    credentialPolicy: policy,
    credentialHeaders,
    credentialSource: input.credentialSource,
    approval: 'not-required',
    redirectChain: [finalOrigin],
    pinnedAddress,
    executor: 'service'
  }

  return {
    method: input.method,
    url,
    headers,
    baselineOrigin,
    finalOrigin,
    originChanged,
    destinationClass,
    addresses,
    pinnedAddress,
    credentialHeaders,
    credentialPolicy: policy,
    credentialSource: input.credentialSource,
    justification,
    approvalReason,
    requiresApproval: approvalReason !== null,
    highRisk,
    hash,
    security
  }
}
