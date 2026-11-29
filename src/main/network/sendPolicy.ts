import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type {
  CredentialPolicy,
  NetworkCredentialSource,
  NetworkDestinationClass,
  NetworkHeader,
  NetworkSendApprovalReason,
  NetworkSendSecurity,
  NetworkServerInfo
} from '@shared/network'

/**
 * The control plane's half of the `network_send` boundary.
 *
 * A send may replay a captured request, so it starts with the credentials that
 * request carried. Sending those credentials to another origin is exactly the
 * exfiltration path a prompt-injected agent would use. The decision — whether
 * the destination is safe, whether the credentials may travel, and whether a
 * person has to say yes — is the network engine's (`internal/security`,
 * `internal/send`): it resolves the host, classifies every address, pins the
 * connection, mints the approval token and spends it when it executes. This
 * module holds what the control plane needs around that decision: the plan as
 * the approval dialog and the flow record read it, the same address and
 * credential classifications the engine uses (held to one shared corpus,
 * `tests/fixtures/send-policy.json`), the key an approval is bound to, and the
 * record of a person's rule moving browser traffic to another origin.
 *
 * Roar never strips a credential on its own. The caller chooses `preserve`,
 * `omit` or `replace`; when the choice is required and missing, the engine
 * refuses the send instead of guessing.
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
 * A user-authored rule that moves a captured request to another origin is the
 * person's own decision, so the engine does not hold it for approval. The flow
 * still records the move — where it went, how sensitive that destination is,
 * and which credentials travelled with it — so the UI can warn about it. Null
 * when the request kept its origin.
 */
export async function ruleOriginSecurity(
  original: URL,
  moved: URL,
  originalHeaders: NetworkHeader[],
  headers: NetworkHeader[],
  server: NetworkServerInfo | null
): Promise<NetworkSendSecurity | null> {
  const baselineOrigin = original.origin
  const finalOrigin = moved.origin
  if (baselineOrigin === finalOrigin) return null
  const credentialHeaders = credentialHeaderNames(headers)
  if (moved.username !== '' || moved.password !== '') credentialHeaders.push('url-userinfo')
  let addresses: string[] = []
  if (server?.address) addresses = [server.address]
  else {
    // Nothing connected; classify what the name resolves to now.
    try {
      addresses = (await resolveDestination(moved.hostname)).map((entry) => entry.address)
    } catch {
      addresses = []
    }
  }
  return {
    originChanged: true,
    baselineOrigin,
    finalOrigin,
    // An address that could not be determined is not known to be public.
    destinationClass: addresses.length > 0 ? worstDestinationClass(addresses) : 'reserved',
    credentialPolicy: credentialHeaders.length > 0 ? 'preserve' : null,
    credentialHeaders,
    credentialSource: credentialSourceOf({ original: originalHeaders, final: headers, explicitNames: new Set(), originalUrl: original, finalUrl: moved }),
    approval: 'not-required',
    redirectChain: [finalOrigin],
    pinnedAddress: server?.address ?? null
  }
}
