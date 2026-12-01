import { z } from 'zod'

/**
 * Roar's network environment, as the main process, the agent and the UI share
 * it. Roar's network engine intercepts traffic — the whole machine through the
 * network helper's tunnel, or what is routed to its loopback proxy listener —
 * records every exchange and connection as a flow, applies the ordered rules,
 * and can hold a flow at a breakpoint for the agent or the person to inspect
 * and change.
 *
 * Everything here is local: the proxy listener binds loopback only, bodies are
 * kept in Roar's private data folder, and values that look like credentials
 * are hidden before a flow is shown or returned to the agent.
 */

/** The proxy binds loopback only: no other machine can use it. */
export const NETWORK_PROXY_HOST = '127.0.0.1'

/** A tab header Roar's browser adds to each request, stripped by the proxy before forwarding. */
export const TAB_HEADER = 'x-roar-tab'
/** The flow id the proxy adds to each response, so the browser's network panel can name the flow. */
export const FLOW_HEADER = 'x-roar-flow'

export type NetworkState = 'stopped' | 'starting' | 'running' | 'failed'

export interface NetworkCertificateInfo {
  /** The certificate's subject, such as "CN=Roar Network CA". */
  subject: string
  /** SHA-256 fingerprint of the DER certificate, lowercase hex. */
  fingerprint: string
  /** The certificate's serial number, hexadecimal. */
  serial: string
  notBefore: number
  notAfter: number
  /**
   * The authority is in an operating system trust store the account's
   * applications consult: the Windows current-user (`user`) or Local Machine
   * (`machine`) Root store, the macOS login keychain (`login`), or the Linux
   * user's NSS store (`nss`). Null when none holds it — machine-wide trust is
   * reported separately by the helper's `systemTrust`.
   */
  trusted: boolean
  /** Where trust was found, when it was. */
  trustStore: 'user' | 'machine' | 'login' | 'nss' | null
  /** What installing trust would do on this platform, for the UI and the agent. */
  installHint: string
}

export interface NetworkSystemProxyState {
  /** The operating system is sending traffic through Roar's proxy. */
  enabled: boolean
  /** Roar can control the system proxy on this platform. */
  supported: boolean
  /** The platform service Roar changed, such as "Wi-Fi" on macOS. */
  detail: string | null
  error: string | null
}

export interface NetworkCaptureState {
  flows: number
  /** Bytes of captured bodies on disk. */
  bytes: number
  sessionId: string | null
  sessionName: string | null
  startedAt: number | null
  /** Flows that were not kept because a limit was reached. */
  dropped: number
}

/**
 * The engine side of the environment: the one serving interception, or the
 * installed helper while nothing serves. Null means no helper is installed
 * and capture is stopped; the per-account engine runs only while it serves.
 */
export interface NetworkEngineStatus {
  /**
   * Which engine this is: the machine-wide helper (transparent interception
   * and its proxy listener), or the per-account engine the app starts to
   * serve proxy mode when the helper cannot.
   */
  kind: 'helper' | 'account'
  /** The control channel to the engine is up and handshaken. */
  connected: boolean
  /** Interception is running through this engine. */
  active: boolean
  /** The daemon's own lifecycle state, when known. */
  state: 'idle' | 'starting' | 'running' | 'degraded' | 'stopping' | 'failed' | null
  /** The daemon's version, from the handshake. */
  version: string | null
  /** What the daemon build can do; a missing entry is a boundary, not an error. */
  capabilities: string[]
  /** The tunnel interface, while interception is on. */
  interface: string | null
  /** Flows the daemon has started since it began intercepting. */
  flows: number
}

/**
 * The network helper as an installed component: whether this app carries one,
 * whether one is installed and reachable, and whether its version is the one
 * transparent interception requires (the app's own).
 */
export interface NetworkHelperStatus {
  /** This app carries a helper it can install on this platform. */
  bundled: boolean
  /** An install token was found, so a helper is installed for this machine. */
  installed: boolean
  /** The control channel to it is up. */
  connected: boolean
  /** Its version, from the handshake, when connected. */
  version: string | null
  /** The version transparent interception requires; null when no policy applies (a development build). */
  expected: string | null
  /** How the two versions relate; null until a handshake. */
  compatibility: 'compatible' | 'outdated' | 'newer' | 'unversioned' | null
  /** What the person should do, when anything. */
  remedy: string | null
  /** Roar's authority is trusted machine-wide (every account), when that can be read. */
  systemTrust: boolean | null
}

export interface NetworkStatus {
  state: NetworkState
  proxy: { host: string; port: number } | null
  ca: NetworkCertificateInfo | null
  /** Roar's own browser profile is routed through the proxy. */
  browserProxied: boolean
  systemProxy: NetworkSystemProxyState
  capture: NetworkCaptureState
  limits: { maxFlows: number; maxBodyBytes: number; maxTotalBytes: number }
  /** Flows waiting at a breakpoint. */
  paused: number
  /** Rules that are enabled and therefore applied. */
  rules: number
  /** Whether the agent may use the network tools. */
  agent: boolean
  error: string | null
  /** The daemon, when the service is wired to one. */
  engine: NetworkEngineStatus | null
  /** The daemon's live packet captures, when it has any. Null without a daemon. */
  liveCapture: NetworkLiveCaptureState | null
  helper: NetworkHelperStatus
}

export interface NetworkLiveCaptureState {
  active: boolean
  files: number
  bytes: number
  packets: number
  drops: number
}

export interface NetworkSession {
  id: string
  name: string
  startedAt: number
  endedAt: number | null
  flows: number
  bytes: number
}

export interface NetworkHeader {
  name: string
  value: string
}

export interface NetworkProcessInfo {
  pid: number
  name: string
  /** The executable, when the attribution source reports it. */
  path?: string
  /** The account the process runs as. */
  user?: string
  /**
   * The publisher whose valid signature the executable carries: the
   * Authenticode subject on Windows, the codesign authority on macOS. Absent
   * when the file is unsigned, before the engine's background check finished,
   * and on Linux, whose executables carry no signature.
   */
  signer?: string
  /** How the process was found: the daemon's native source, or the proxy's own lookup. */
  source?: 'ip-helper' | 'etw' | 'libproc' | 'procfs' | 'lsof' | 'ebpf' | 'unresolved' | 'proxy'
  /** Whether attribution found the process; an unresolved flow still records that it tried. */
  status?: 'resolved' | 'unresolved'
}

/** The application protocol a flow carried. */
export type NetworkProtocol = 'http/1.1' | 'http/2' | 'http/3' | 'websocket' | 'sse' | 'tcp' | 'udp' | 'dns' | 'icmp'

export const NETWORK_PROTOCOLS: readonly NetworkProtocol[] = ['http/1.1', 'http/2', 'http/3', 'websocket', 'sse', 'tcp', 'udp', 'dns', 'icmp']

/** The transport under the protocol. */
export type NetworkTransport = 'tcp' | 'udp' | 'quic' | 'icmp'

/** How a flow reached Roar: through the explicit proxy, or intercepted transparently by the daemon. */
export type NetworkFlowSource = 'proxy' | 'transparent' | 'device'

/** What Roar could see of a flow: everything, connection facts only, or nothing but bytes. */
export type NetworkInspection = 'decrypted' | 'metadata-only' | 'passthrough'

/** What a QUIC connection exposes: from its first packets without decryption, and its migrations. */
export interface NetworkQuicInfo {
  /** The QUIC version: 1, 2, or a hex value. */
  version: string
  /** The client's original destination and source connection IDs, hex. */
  dcid: string
  scid: string
  /** The application protocol: negotiated when Roar terminated the connection, otherwise the one offered. */
  alpn: string
  /** The connection used 0-RTT (early data). */
  zeroRtt: boolean
  /** The client moved to a new address during the connection. */
  migrated: boolean
  migrationCount: number
  /** Identifies the connection across its flows and migrations. */
  connectionId: string
}

/** A DNS exchange's question and answer. */
export interface NetworkDnsInfo {
  qname: string
  qtype: string
  /** NOERROR, NXDOMAIN, SERVFAIL…; empty when there was no answer. */
  rcode: string
  /** One line per answer record, such as `A 192.0.2.1` or `HTTPS 1 . alpn=h3,h2 ech`. */
  answers: string[]
  /** The exchange was DNS over HTTPS. */
  doh: boolean
  /** An HTTPS record carried an Encrypted Client Hello configuration (it is never removed). */
  echPresent: boolean
}

/** A UDP relay's datagram records. */
export interface NetworkDatagramInfo {
  sent: number
  received: number
  /** Datagrams the bounded queues dropped under load. */
  dropped: number
  /** The first datagram was DTLS, relayed without decryption. */
  dtls: boolean
}

/* ───────────── Sending safely ───────────── */

/**
 * What happens to credential-shaped request headers when a send replays a
 * captured request or is asked to carry credentials to another origin. The
 * agent chooses; Roar never strips a credential on its own.
 */
export type CredentialPolicy = 'preserve' | 'omit' | 'replace'

/**
 * Where the credential-shaped headers a send carries came from: the captured
 * request, the caller, or a network rule that added or changed them.
 */
export type NetworkCredentialSource = 'none' | 'stored' | 'explicit' | 'rule'

/** How sensitive the resolved destination is. Only `public` is unrestricted. */
export type NetworkDestinationClass = 'public' | 'private' | 'loopback' | 'link-local' | 'metadata' | 'reserved'

export type NetworkSendApprovalState = 'not-required' | 'approved' | 'denied' | 'timeout'

export type NetworkSendApprovalReason = 'cross-origin' | 'explicit-credentials' | 'unsafe-destination' | 'rule-rewrite' | 'redirect'

/** What a send did with credentials and where it went, recorded with the flow. */
export interface NetworkSendSecurity {
  /** The final origin differs from the origin the credentials were captured from. */
  originChanged: boolean
  /** The stored flow's origin, or the final origin when the send has no stored baseline. */
  baselineOrigin: string
  finalOrigin: string
  destinationClass: NetworkDestinationClass
  /** The policy the caller chose, or `preserve` when same-origin replay needed none. */
  credentialPolicy: CredentialPolicy | null
  /** Names of the credential-shaped headers the send carried or withheld. */
  credentialHeaders: string[]
  credentialSource: NetworkCredentialSource
  approval: NetworkSendApprovalState
  /** Every origin the send visited, starting with the first destination. */
  redirectChain: string[]
  /** The address actually connected to, so a later DNS answer cannot change it. */
  pinnedAddress: string | null
  /**
   * Which component decided and executed the send. `daemon` is the privileged
   * network engine: it planned the send itself, verified its approval token,
   * and re-checked the destination immediately before connecting. `service`
   * is Roar's own process, used when no daemon serves. Absent on records made
   * before the daemon executed sends.
   */
  executor?: NetworkSendExecutor
}

/** The component that decided and executed a send. */
export type NetworkSendExecutor = 'daemon' | 'service'

/** A send waiting for a person's decision. It does not run until this is answered. */
export interface NetworkSendApprovalRequest {
  id: string
  method: string
  /** The address as it would be sent, with credential-shaped query values hidden. */
  url: string
  baselineOrigin: string
  finalOrigin: string
  destinationClass: NetworkDestinationClass
  /** Every address the host resolved to; all of them were classified. */
  addresses: string[]
  credentialPolicy: CredentialPolicy | null
  credentialHeaders: string[]
  credentialSource: NetworkCredentialSource
  /** The agent's explanation, when it supplied one. */
  justification: string | null
  reason: NetworkSendApprovalReason
  /** A link-local or metadata destination, which needs an explicit acknowledgement. */
  highRisk: boolean
  /** The person may choose to keep or omit credentials for a redirect hop. */
  allowCredentialChoice: boolean
  redirectChain: string[]
  createdAt: number
  expiresAt: number
}

export interface NetworkSendApprovalDecision {
  approved: boolean
  /** Required to approve a link-local or metadata destination. */
  acknowledgeHighRisk?: boolean
  /** The choice for a redirect hop whose policy was `ask`. */
  credentialPolicy?: CredentialPolicy
}

export interface NetworkFlowSummary {
  id: string
  seq: number
  sessionId: string
  startedAt: number
  /** From the first byte of the request to the last byte of the response. */
  durationMs?: number
  protocol: NetworkProtocol
  /** The request's scheme; empty for a raw relay with no application protocol. */
  scheme: 'http' | 'https' | ''
  transport: NetworkTransport
  source: NetworkFlowSource
  inspection: NetworkInspection
  method: string
  /** The address, with credential-shaped query values hidden. */
  url: string
  host: string
  port: number
  status?: number
  statusText?: string
  requestBytes: number
  responseBytes: number
  mimeType?: string
  /** The Roar browser tab that made the request, when the request came from it. */
  tabId?: string
  process?: NetworkProcessInfo
  /** Rules that matched and changed something, by name. */
  rules: string[]
  error?: string
  /** The response came from a rule (a mock, block or redirect) rather than the server. */
  mocked?: boolean
  websocket?: boolean
  /** The response is a Server-Sent Events stream. */
  sse?: boolean
  /** This exchange was sent by network_send from another flow. */
  replayOf?: string
  /** Where a sent exchange went and what it did with credentials. */
  security?: NetworkSendSecurity
  /** QUIC connection facts, for an HTTP/3 or QUIC flow. */
  quic?: NetworkQuicInfo
  /** The question and answer, for a DNS flow or a DNS-over-HTTPS exchange. */
  dns?: NetworkDnsInfo
  /** Datagram records, for a UDP relay. */
  datagrams?: NetworkDatagramInfo
  /** The live capture file that was recording when the flow started, so its packets are one step away. */
  captureId?: string
}

export interface NetworkBodyInfo {
  /** Bytes of the body as it travelled. */
  size: number
  /** Bytes kept on disk (at most the capture limit). */
  stored: number
  truncated: boolean
  /** Content-Encoding the bytes are in, such as gzip or br. */
  encoding: string | null
  contentType: string | null
  /** The body is not text (an image, a font, a protobuf…). */
  binary: boolean
}

export interface NetworkRuleTrace {
  ruleId: string
  name: string
  matched: boolean
  /** Why the rule did or did not match, one line per condition. */
  reasons: string[]
  /** What the rule did, such as `set request header x-debug=1`. */
  actions: string[]
}

export interface NetworkMessage {
  seq: number
  at: number
  direction: 'up' | 'down'
  /** WebSocket text/binary message, an SSE event, or a capture notice. */
  kind: 'text' | 'binary' | 'event' | 'open' | 'close' | 'notice'
  /** Text content, or a description of binary content. */
  text: string
  bytes: number
  truncated: boolean
}

export interface NetworkTlsInfo {
  version: string | null
  cipher: string | null
  /** The protocol negotiated with the client: h2 or http/1.1. */
  alpn: string | null
  /** The protocol used to the server. */
  upstreamProtocol: 'http/1.1' | 'http/2' | 'http/3' | null
  /** The upstream connection was reused rather than opened for this flow. */
  upstreamReused: boolean
  /** The server certificate's subject, when the handshake completed. */
  upstreamSubject: string | null
  /** Why the server certificate was rejected, when it was. */
  verificationError: string | null
}

export interface NetworkClientInfo {
  address: string
  port: number
  tabId?: string
  process?: NetworkProcessInfo
}

export interface NetworkServerInfo {
  address: string
  port: number
}

export interface NetworkFlowDetail extends NetworkFlowSummary {
  requestHeaders: NetworkHeader[]
  responseHeaders: NetworkHeader[]
  client: NetworkClientInfo
  server: NetworkServerInfo
  tls: NetworkTlsInfo | null
  ruleTrace: NetworkRuleTrace[]
  bodies: { request: NetworkBodyInfo | null; response: NetworkBodyInfo | null }
  messages: NetworkMessage[]
  /** The upstream connection's local port, which packet captures correlate with. */
  upstreamLocalPort: number | null
  /** A breakpoint is holding this flow. */
  pausedAt: 'request' | 'response' | null
  /** When set, the request or response body was replaced by a rule or breakpoint. */
  rewritten: boolean
}

/* ───────────── Rules ───────────── */

export type NetworkRuleAction =
  | { type: 'set_header'; name: string; value: string }
  | { type: 'remove_header'; name: string }
  | { type: 'rewrite_url'; url: string }
  /** HTTP: `to` is an http(s) address and `status` is required. Connection rules: `to` is an IP and port (or `dns://ip` for DNS). */
  | { type: 'redirect'; to: string; status?: 301 | 302 | 307 | 308 }
  | { type: 'block'; reason?: string }
  | { type: 'abort' }
  | { type: 'mock'; status: number; headers?: Record<string, string>; body?: string; mimeType?: string }
  | { type: 'delay'; ms: number }
  | { type: 'set_body'; body: string; mimeType?: string }
  | { type: 'breakpoint' }
  /** Connection rules (tcp, quic): relay the connection without decryption. */
  | { type: 'passthrough' }

export type NetworkRuleStage = 'request' | 'response'

export interface NetworkRuleMatch {
  /** Uppercase methods; empty matches every method. */
  methods?: string[]
  /** A URL glob (`*` and `?`) or a /regular expression/. */
  url?: string
  /** Host globs, matched case-insensitively against the request's host. */
  hosts?: string[]
  /** A request header must exist, and with `value`, match it as a glob or /regex/. */
  header?: { name: string; value?: string }
  /** Response statuses; only for response rules. */
  status?: number[]
  /** The request or response body (text) must contain this text. */
  bodyContains?: string
  /**
   * Which protocols. HTTP protocols (empty matches all three) make an HTTP
   * rule; connection protocols (tcp, udp, quic, dns) make a connection rule,
   * which decides a connection or DNS query before any HTTP exists: pass it
   * through, block or abort it, redirect it, or for DNS answer it (`mock`
   * with the addresses in `body`). A rule names one kind, never both.
   */
  protocols?: NetworkRuleProtocol[]
}

/** The protocols a rule can match. */
export type NetworkRuleProtocol = 'http/1.1' | 'http/2' | 'http/3' | 'tcp' | 'udp' | 'quic' | 'dns'
export const NETWORK_RULE_PROTOCOLS: readonly NetworkRuleProtocol[] = ['http/1.1', 'http/2', 'http/3', 'tcp', 'udp', 'quic', 'dns']
export const CONNECTION_RULE_PROTOCOLS: readonly NetworkRuleProtocol[] = ['tcp', 'udp', 'quic', 'dns']

/** A rule that decides connections rather than HTTP exchanges. */
export function isConnectionRule(match: Pick<NetworkRuleMatch, 'protocols'>): boolean {
  const protocols = match.protocols ?? []
  return protocols.length > 0 && protocols.every((protocol) => CONNECTION_RULE_PROTOCOLS.includes(protocol))
}

export interface NetworkRule {
  id: string
  name: string
  enabled: boolean
  /** Lower runs first. */
  order: number
  stage: NetworkRuleStage
  match: NetworkRuleMatch
  actions: NetworkRuleAction[]
  /** Stop evaluating later rules of this stage after this one matches. */
  stop: boolean
  createdAt: number
  updatedAt: number
}

export interface NetworkRuleRevision {
  version: number
  at: number
  note: string
  rules: NetworkRule[]
}

export interface NetworkRuleState {
  version: number
  rules: NetworkRule[]
  /** The newest snapshots, oldest first. */
  history: NetworkRuleRevision[]
}

/** The result of checking a rule draft without saving it. */
export interface NetworkRuleValidation {
  valid: boolean
  /** Why the draft would be rejected, or null when it is valid. */
  error: string | null
  /** The normalized draft, when valid. */
  rule: NetworkRuleDraft | null
}

const ruleActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('set_header'), name: z.string().trim().min(1).max(200), value: z.string().max(20_000) }),
  z.object({ type: z.literal('remove_header'), name: z.string().trim().min(1).max(200) }),
  z.object({ type: z.literal('rewrite_url'), url: z.string().trim().min(1).max(8192) }),
  z.object({ type: z.literal('redirect'), to: z.string().trim().min(1).max(8192), status: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).optional() }),
  z.object({ type: z.literal('block'), reason: z.string().max(2000).optional() }),
  z.object({ type: z.literal('abort') }),
  z.object({
    type: z.literal('mock'),
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string().max(200), z.string().max(20_000)).optional(),
    body: z.string().max(2_000_000).optional(),
    mimeType: z.string().max(200).optional()
  }),
  z.object({ type: z.literal('delay'), ms: z.number().int().min(0).max(300_000) }),
  z.object({ type: z.literal('set_body'), body: z.string().max(2_000_000), mimeType: z.string().max(200).optional() }),
  z.object({ type: z.literal('breakpoint') }),
  z.object({ type: z.literal('passthrough') })
])

const ruleMatchSchema = z.object({
  methods: z.array(z.string().trim().min(1).max(20)).max(20).optional(),
  url: z.string().max(8192).optional(),
  hosts: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
  header: z.object({ name: z.string().trim().min(1).max(200), value: z.string().max(4000).optional() }).optional(),
  status: z.array(z.number().int().min(100).max(599)).max(50).optional(),
  bodyContains: z.string().max(10_000).optional(),
  protocols: z.array(z.enum(['http/1.1', 'http/2', 'http/3', 'tcp', 'udp', 'quic', 'dns'])).max(7).optional()
})

/** What the UI and the agent submit to create or replace a rule. */
export const networkRuleDraftSchema = z.object({
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean().optional(),
  order: z.number().int().min(0).max(100_000).optional(),
  stage: z.enum(['request', 'response']),
  match: ruleMatchSchema,
  actions: z.array(ruleActionSchema).min(1).max(50),
  stop: z.boolean().optional()
})
export type NetworkRuleDraft = z.infer<typeof networkRuleDraftSchema>

export const networkRuleSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
  order: z.number().int().min(0).max(100_000),
  stage: z.enum(['request', 'response']),
  match: ruleMatchSchema,
  actions: z.array(ruleActionSchema).min(1).max(50),
  stop: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative()
})
export type NetworkRuleInput = z.infer<typeof networkRuleSchema>

/* ───────────── Breakpoints ───────────── */

export interface NetworkBreakpoint {
  id: string
  flowId: string
  stage: 'request' | 'response'
  createdAt: number
  expiresAt: number
  method: string
  url: string
  status?: number
  /** The request or response headers as they stand. */
  headers: NetworkHeader[]
  /** A text preview of the body, bounded and masked. */
  body: string | null
  bodyTruncated: boolean
  reason: string
}

/**
 * What a person or the agent changes before letting a paused flow continue.
 *
 * `headers` is a change, not a replacement: each named header is set or
 * replaced and every other header stays as it was. This matters because the
 * headers shown in a breakpoint are masked; copying them back wholesale would
 * write `[redacted]` over a real credential. Use `removeHeaders` to delete a
 * header. `mock` answers at the request stage and replaces the response at the
 * response stage.
 */
export const breakpointResumeSchema = z.object({
  /** Replace the URL (request stage only). */
  url: z.string().trim().min(1).max(8192).optional(),
  /** Headers to set or replace; others are left alone. */
  headers: z.array(z.object({ name: z.string().min(1).max(200), value: z.string().max(20_000) })).max(500).optional(),
  /** Header names to remove. */
  removeHeaders: z.array(z.string().min(1).max(200)).max(500).optional(),
  body: z.string().max(2_000_000).optional(),
  /** Answer without the server (request) or replace the response (response). */
  mock: z
    .object({ status: z.number().int().min(100).max(599), headers: z.record(z.string().max(200), z.string().max(20_000)).optional(), body: z.string().max(2_000_000).optional(), mimeType: z.string().max(200).optional() })
    .optional(),
  /** Fail the exchange instead of continuing. */
  drop: z.boolean().optional()
})
export type BreakpointResume = z.infer<typeof breakpointResumeSchema>

/* ───────────── Packets ───────────── */

export interface NetworkPacketSummary {
  id: string
  name: string
  format: 'pcap' | 'pcapng'
  importedAt: number
  packets: number
  bytes: number
  firstAt: number
  lastAt: number
  connections: number
  /** Connections matched to captured flows. */
  correlatedFlows: number
  /** The capture ended at a bound before every packet was read. */
  truncated?: boolean
}

export interface NetworkPacketConnection {
  /** `clientIp:port -> serverIp:port`. */
  key: string
  clientAddress: string
  clientPort: number
  serverAddress: string
  serverPort: number
  packets: number
  bytes: number
  firstAt: number
  lastAt: number
  /** TCP handshake round-trip time, when the handshake is in the capture. */
  rttMs: number | null
  /** Packets with SYN, FIN and RST set. */
  syn: number
  fin: number
  reset: number
  /** tcp, udp, quic or icmp; absent in captures stored before transports were read. */
  transport?: 'tcp' | 'udp' | 'quic' | 'icmp'
  /** The packet-level classification: tcp, udp, dns, quic or icmp. */
  protocol?: string
  /** A DNS exchange's question and answer, when the connection is DNS. */
  dns?: NetworkCaptureDns
  /** A QUIC long header's connection facts, when the connection is QUIC. */
  quic?: NetworkCaptureQuic
  /** Flows this connection carried. */
  flowIds: string[]
}

export interface NetworkPacketCapture {
  summary: NetworkPacketSummary
  connections: NetworkPacketConnection[]
}

/* ───────────── Live captures ───────────── */

/**
 * One capture file the privileged daemon wrote. Live captures are packet
 * evidence kept by the daemon; the control plane reads them through the daemon
 * because their directory belongs to the service.
 */
export interface NetworkLiveCapture {
  id: string
  /** The file's name, without the daemon's directory. */
  name: string
  startedAt: number
  endedAt: number | null
  bytes: number
  packets: number
  drops: number
  active: boolean
  /** The daemon stopped mid-capture; its tail may be cut short. */
  recovered: boolean
}

export interface NetworkCaptureDns {
  qname: string
  qtype: string
  rcode: string
  answers: string[]
}

export interface NetworkCaptureQuic {
  version: string
  dcid: string
  scid: string
}

/** One decoded packet, with the flows its 5-tuple and time matched. */
export interface NetworkCapturePacket {
  index: number
  /** Wall-clock time in milliseconds, as the daemon reports it. */
  at: number
  direction: 'inbound' | 'outbound' | 'unknown'
  length: number
  transport: string
  protocol: string
  source: string
  sourcePort: number
  destination: string
  destinationPort: number
  dns?: NetworkCaptureDns
  quic?: NetworkCaptureQuic
  /**
   * The flow the packet's own EPB comment named, when the daemon knew one at
   * capture time. The rest of `flowIds` comes from the 5-tuple and time join.
   */
  flowId?: string
  /** The process the flow was attributed to, when the comment carried one. */
  pid?: number
  /** A TCP segment's flags, in the order an analyst reads them. */
  flags?: string[]
  /** Which packet source captured this: tunnel, upstream or device. */
  origin?: 'tunnel' | 'upstream' | 'device'
  /** The daemon socket's own port on an upstream packet. */
  localPort?: number
  /** The packet's first bytes, base64, when the query asked for them. */
  raw?: string
  flowIds: string[]
}

export interface NetworkCapturePage {
  packets: NetworkCapturePacket[]
  nextOffset: number
  done: boolean
  /** How many packets the daemon decoded to answer a filtered query. */
  scanned: number
}

/** Filters a capture's packets. Every field is optional. */
export interface NetworkCaptureQuery {
  protocol?: string
  transport?: string
  address?: string
  port?: number
  direction?: 'inbound' | 'outbound'
  sinceMs?: number
  untilMs?: number
  minLength?: number
  /** Match the flow id the packet's own EPB comment recorded. */
  flowId?: string
  /** Ask each matching packet to carry its first bytes, base64. */
  raw?: boolean
  offset?: number
  limit?: number
}

export const networkCaptureQuerySchema = z.object({
  protocol: z.string().max(16).optional(),
  transport: z.string().max(16).optional(),
  address: z.string().max(64).optional(),
  port: z.number().int().min(0).max(65_535).optional(),
  direction: z.enum(['inbound', 'outbound']).optional(),
  sinceMs: z.number().int().min(0).optional(),
  untilMs: z.number().int().min(0).optional(),
  minLength: z.number().int().min(0).max(65_535).optional(),
  flowId: z.string().max(64).optional(),
  raw: z.boolean().optional(),
  offset: z.number().int().min(0).max(100_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional()
})

/** What a person asked live capture to start with. */
export interface NetworkLiveCaptureStart {
  /** Capture on-link LAN unicast and DNS, not only internet destinations. */
  lan?: boolean
  rotateMb?: number
  rotateMinutes?: number
}

/* ───────────── Diagnostics ───────────── */

export type NetworkDiagnosticKind = 'trust' | 'pinning' | 'tls-upstream' | 'mtls' | 'ech' | 'quic' | 'dns' | 'proxy' | 'system-proxy' | 'capture' | 'security' | 'engine'

export interface NetworkDiagnostic {
  id: string
  at: number
  kind: NetworkDiagnosticKind
  severity: 'info' | 'warning' | 'error'
  /** The host the problem concerns, when it has one. */
  host?: string
  message: string
  /** What to try, or what it means. */
  detail?: string
}

/* ───────────── Queries and control ───────────── */

export interface NetworkFlowQuery {
  /** Text in the address, or /regular expression/. */
  search?: string
  methods?: string[]
  status?: 'all' | 'success' | 'redirect' | 'client-error' | 'server-error' | 'failed' | 'pending'
  host?: string
  /** Only flows after this sequence number. */
  since?: number
  sessionId?: string
  tabId?: string
  /** Only flows a rule changed or mocked. */
  changed?: boolean
  /** Only flows speaking this application protocol. */
  protocol?: string
  /** Only flows on this transport: tcp, udp, quic or icmp. */
  transport?: string
  /** Only flows from this source: proxy, transparent or device. */
  source?: string
  /** Only flows attributed to this process id. */
  pid?: number
  /** Only flows that started while this live capture file was recording. */
  captureId?: string
  limit?: number
}

export interface NetworkFlowPage {
  flows: NetworkFlowSummary[]
  /** The highest sequence number in the store, for the next `since`. */
  latest: number
  /** Flows in the store matching the query, before the limit. */
  total: number
}

export interface NetworkBodyRequest {
  flowId: string
  part: 'request' | 'response'
  /** Byte offset into the body as it travelled (after decoding, for display). */
  offset?: number
  /** Bytes to return; bounded by the service. */
  length?: number
}

export interface NetworkBodyResult {
  flowId: string
  part: 'request' | 'response'
  offset: number
  length: number
  total: number
  /** Text, when the body is text. */
  text: string | null
  /** Base64, when the body is binary. */
  base64: string | null
  truncated: boolean
  binary: boolean
  /** Credential-shaped values in the text were replaced before it was returned. */
  redacted: boolean
  contentType: string | null
  encoding: string | null
}

export interface NetworkSendRequest {
  /** Required unless `replayOf` supplies it. */
  method?: string
  /** Required unless `replayOf` supplies it; an absolute http or https address. */
  url?: string
  headers?: Record<string, string>
  /** A text body, sent as UTF-8. */
  body?: string
  /** Base64 body, for binary payloads. */
  bodyBase64?: string
  /** Send through the proxy's upstream machinery, applying request rules (default true). */
  applyRules?: boolean
  /** The flow this request is based on; its URL, method and headers are used unless overridden. */
  replayOf?: string
  timeoutMs?: number
  /**
   * What to do with credential-shaped headers. Required when the send changes
   * origin or carries credentials to an address they were not captured from;
   * same-origin replay defaults to `preserve`.
   */
  credentialPolicy?: CredentialPolicy
  /** Why the credentials are needed. Required when a cross-origin send preserves them. */
  credentialJustification?: string
  /** The credentials to send when `credentialPolicy` or `redirectCredentialPolicy` is `replace`. */
  replacementHeaders?: Record<string, string>
  /** Follow 3xx responses (default manual: the redirect is returned as the response). */
  redirectPolicy?: 'manual' | 'follow'
  /**
   * What to do with credentials on a redirect to another origin (default
   * `ask`: the person chooses). Same-origin redirects always preserve.
   */
  redirectCredentialPolicy?: CredentialPolicy | 'ask'
}

export interface NetworkSendResult {
  flowId: string
  status: number
  statusText: string
  headers: NetworkHeader[]
  body: NetworkBodyInfo | null
  /** The first part of the response body as text (masked), bounded. */
  preview: string
  durationMs: number
  /** A rule answered instead of the server. */
  mocked: boolean
  /** Rules that changed the exchange, by name. */
  rules: string[]
  /** Where the request went, which credentials it carried, and who approved it. Null when a rule answered. */
  security: NetworkSendSecurity | null
}

export interface NetworkCompareResult {
  a: string
  b: string
  status: { a: number | undefined; b: number | undefined; same: boolean }
  headers: Array<{ name: string; a: string[]; b: string[]; same: boolean }>
  /** The request or response bodies differ (after decoding to text where possible). */
  body: { same: boolean; a: NetworkBodyInfo | null; b: NetworkBodyInfo | null; note: string }
  timing: { a: number | undefined; b: number | undefined }
  /** What the comparison does not show, such as hidden credential values. */
  note: string
}

export type NetworkEvent =
  | { type: 'status'; status: NetworkStatus }
  | { type: 'flow'; flow: NetworkFlowSummary }
  | { type: 'flows-removed'; ids: string[] }
  | { type: 'breakpoint'; breakpoint: NetworkBreakpoint }
  | { type: 'breakpoint-gone'; id: string }
  | { type: 'diagnostic'; diagnostic: NetworkDiagnostic }
  | { type: 'rules'; version: number }
  | { type: 'packets' }
  /** The daemon's live capture list changed: one started, rotated or stopped. */
  | { type: 'captures' }
  | { type: 'cleared' }
  /** A send is waiting for the person's decision; it has not been sent. */
  | { type: 'send-approval'; approval: NetworkSendApprovalRequest }
  | { type: 'send-approval-gone'; id: string }

export interface NetworkPcapImport {
  /** A file the user picked; the main process reads it. */
  path?: string
  /** Raw bytes, when the renderer read the file itself. */
  data?: ArrayBuffer
  name?: string
}

/* ───────────── UI requests ───────────── */

/** The window's flow query, checked before the main process runs it. */
export const networkFlowQuerySchema = z.object({
  search: z.string().max(2_000).optional(),
  methods: z.array(z.string().trim().min(1).max(20)).max(20).optional(),
  status: z.enum(['all', 'success', 'redirect', 'client-error', 'server-error', 'failed', 'pending']).optional(),
  host: z.string().trim().min(1).max(300).optional(),
  since: z.number().int().min(0).optional(),
  sessionId: z.string().min(1).max(64).optional(),
  tabId: z.string().min(1).max(64).optional(),
  changed: z.boolean().optional(),
  protocol: z.string().trim().max(16).optional(),
  transport: z.string().trim().max(16).optional(),
  source: z.string().trim().max(16).optional(),
  pid: z.number().int().min(0).optional(),
  captureId: z.string().min(1).max(64).optional(),
  limit: z.number().int().min(1).max(1_000).optional()
})

export const networkBodyRequestSchema = z.object({
  flowId: z.string().min(1).max(64),
  part: z.enum(['request', 'response']),
  offset: z.number().int().min(0).optional(),
  length: z.number().int().min(1).max(1_000_000).optional()
})

export const networkSendRequestSchema = z
  .object({
    method: z.string().trim().min(1).max(20).optional(),
    url: z.string().trim().min(1).max(8_192).optional(),
    headers: z.record(z.string().max(200), z.string().max(20_000)).optional(),
    body: z.string().max(2_000_000).optional(),
    bodyBase64: z.string().max(4_000_000).optional(),
    applyRules: z.boolean().optional(),
    replayOf: z.string().min(1).max(64).optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    credentialPolicy: z.enum(['preserve', 'omit', 'replace']).optional(),
    credentialJustification: z.string().trim().max(2_000).optional(),
    replacementHeaders: z.record(z.string().max(200), z.string().max(20_000)).optional(),
    redirectPolicy: z.enum(['manual', 'follow']).optional(),
    redirectCredentialPolicy: z.enum(['preserve', 'omit', 'replace', 'ask']).optional()
  })
  .refine((value) => Boolean(value.replayOf || (value.url && value.method)), {
    message: 'Give a method and URL, or the id of a flow to replay.'
  })
  .superRefine((value, context) => {
    const replaces = value.credentialPolicy === 'replace' || value.redirectCredentialPolicy === 'replace'
    if (replaces && Object.keys(value.replacementHeaders ?? {}).length === 0) {
      context.addIssue({ code: 'custom', path: ['replacementHeaders'], message: 'A replace policy needs at least one replacement header.' })
    }
    if (value.replacementHeaders !== undefined && !replaces) {
      context.addIssue({
        code: 'custom',
        path: ['replacementHeaders'],
        message: 'Replacement headers are only used with credentialPolicy or redirectCredentialPolicy "replace".'
      })
    }
  })

export const networkSendApprovalDecisionSchema = z.object({
  approved: z.boolean(),
  acknowledgeHighRisk: z.boolean().optional(),
  credentialPolicy: z.enum(['preserve', 'omit', 'replace']).optional()
})

/** An address is accepted by network_send only when it is http or https. */
export function parseNetworkUrl(raw: string): URL | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}
