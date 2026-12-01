import { z } from 'zod'

/**
 * The contract between Roar's control plane and the prowl daemon: a privileged
 * Go process that owns transparent interception, the protocol stack and live
 * capture. TypeScript keeps the certificate authority, the history, the
 * masking and the approvals; the daemon never sees a path, a shell command or
 * an unvalidated address.
 *
 * Every message is JSON-RPC 2.0 with a 4-byte big-endian length prefix, at most
 * 8 MiB per frame; bodies travel in 256 KiB chunks. The daemon validates every
 * request against these schemas' Go counterparts and answers a refusal with a
 * typed error code the control plane reports as-is.
 *
 * Nothing here mentions a pipe path or a socket path by contract: the daemon
 * owns its endpoint, and the control plane asks the platform module for it so a
 * relocated install still connects.
 */

/* ───────────── Protocol ───────────── */

/**
 * Bumped when a message's meaning changes in a way an older peer would misread.
 * Version 2 is the protocol stack: the daemon terminates TLS with leaves it asks
 * the control plane for (`ca.leaf`, a request the daemon sends), runs rules and
 * breakpoints, serves the explicit proxy listener, and reports full HTTP flows.
 * Version 3 is QUIC, HTTP/3, DNS and UDP: `quic.trust`, connection rules,
 * QUIC/DNS/datagram facts on flows, migration updates, and diagnostics that
 * name their kind and host. Version 4 moves `network_send` into the daemon:
 * `send.plan`, `send.authorize`, `send.upload` and `send.execute`, with
 * approval tokens the daemon itself mints and verifies. An older daemon would
 * leave a send unchecked by the component that executes it, so the versions
 * must agree.
 */
export const PROWL_PROTOCOL_VERSION = 4

/** One message's maximum size, matching the daemon's frame limit. */
export const PROWL_MAX_FRAME = 8 * 1024 * 1024

/** The largest body slice the daemon sends in one message. */
export const PROWL_BODY_CHUNK = 256 * 1024

/**
 * The attack surface, named. `system.hello` reports which of these the running
 * daemon actually has, so the UI shows what is real rather than what is
 * planned: a capability that is absent is a boundary the person is told about.
 */
export const prowlCapabilitySchema = z.enum([
  /** Reads packets from a TUN device on this platform. */
  'tun',
  /** Can install and restore routes. */
  'routes',
  /** Splits traffic by original destination through gVisor. */
  'netstack',
  /** Can terminate TLS with a leaf from the control plane's authority. */
  'tls',
  /** HTTP/1.1 downstream and upstream. */
  'http1',
  /** HTTP/2 downstream and upstream. */
  'http2',
  /** HTTP/3 and QUIC downstream and upstream. */
  'http3',
  /** DNS interception on UDP and TCP port 53. */
  'dns',
  /** Non-DNS, non-QUIC UDP relay. */
  'udp',
  /** Live packet capture to pcapng. */
  'capture',
  /** Device packet capture: WinDivert, BPF or AF_PACKET. */
  'device',
  /** Native process attribution for a flow. */
  'processes',
  /** Watches interface, route, VPN and sleep changes. */
  'netmon',
  /** Runs an explicit HTTP proxy listener for proxy mode. */
  'proxy',
  /** Can add the authority to the system trust store. */
  'trust',
  /** Executes network_send itself: plans it, verifies its approval token, re-checks its destination. */
  'send'
])
export type ProwlCapability = z.infer<typeof prowlCapabilitySchema>

export const prowlPlatformSchema = z.enum(['windows', 'macos', 'linux'])
export type ProwlPlatform = z.infer<typeof prowlPlatformSchema>

/** The daemon's own state. `degraded` means capture runs without the control plane's CA or rules. */
export const prowlEngineStateSchema = z.enum(['idle', 'starting', 'running', 'degraded', 'stopping', 'failed'])
export type ProwlEngineState = z.infer<typeof prowlEngineStateSchema>

/** How traffic reached the daemon. */
export const prowlFlowSourceSchema = z.enum(['transparent', 'proxy', 'device'])
export type ProwlFlowSource = z.infer<typeof prowlFlowSourceSchema>

/** The notification name every pushed event travels under. */
export const PROWL_EVENT_METHOD = 'events.push'

/* ───────────── Errors ───────────── */

/**
 * The refusals the daemon raises. The control plane maps each to a diagnostic
 * whose text says what the person can change.
 */
export const PROWL_ERROR_CODES = [
  'E_NO_PRIVILEGE',
  'E_TUN',
  'E_ROUTE_CONFLICT',
  'E_VPN_DETECTED',
  'E_PIPE_AUTH',
  'E_PROTOCOL',
  'E_CA_UNAVAILABLE',
  'E_CAPTURE',
  'E_UNAVAILABLE',
  'E_INVALID_ARGUMENT',
  'E_STOPPED',
  'E_ALREADY_RUNNING',
  'E_NOT_FOUND',
  'E_SEND_POLICY_REQUIRED',
  'E_SEND_APPROVAL_REQUIRED',
  'E_APPROVAL_INVALID',
  'E_SEND_BLOCKED',
  'E_SEND_DNS',
  'E_SEND_UPSTREAM'
] as const
export type ProwlErrorCode = (typeof PROWL_ERROR_CODES)[number]

export const prowlErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z
    .object({
      code: z.string(),
      detail: z.record(z.string(), z.unknown()).optional()
    })
    .optional()
})
export type ProwlErrorPayload = z.infer<typeof prowlErrorSchema>

/** Thrown when the daemon answers a request with an error. */
export class ProwlError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly prowlCode: ProwlErrorCode | string | null,
    readonly detail: Record<string, unknown>
  ) {
    super(message)
    this.name = 'ProwlError'
  }

  /** The typed code, when the daemon supplied one. */
  get type(): ProwlErrorCode | null {
    return PROWL_ERROR_CODES.includes(this.prowlCode as ProwlErrorCode) ? (this.prowlCode as ProwlErrorCode) : null
  }
}

/* ───────────── Handshake ───────────── */

export const prowlHelloResultSchema = z.object({
  protocol: z.number().int(),
  /** The daemon's own version, independent of the app's. */
  version: z.string().max(64),
  platform: prowlPlatformSchema,
  arch: z.string().max(32),
  /** The hostname the daemon runs on, for diagnosing a stale connection. */
  host: z.string().max(255),
  capabilities: z.array(prowlCapabilitySchema),
  /** The OS account the daemon runs as, such as `SYSTEM` or `root`. */
  privilege: z.object({ elevated: z.boolean(), user: z.string().max(128) }),
  /** The absolute path of the running executable, so a stale install is visible. */
  executable: z.string().max(4096),
  startedAt: z.number().int()
})
export type ProwlHelloResult = z.infer<typeof prowlHelloResultSchema>

export const prowlStatusResultSchema = z.object({
  state: prowlEngineStateSchema,
  /** The TUN interface, when it exists. */
  interface: z.string().max(64).nullish(),
  /** The addresses the TUN carries. */
  addresses: z.array(z.string().max(64)).max(64).default([]),
  /** The routes currently installed through the TUN. */
  routes: z
    .array(
      z.object({
        network: z.string().max(64),
        via: z.string().max(64),
        metric: z.number().int().nullish()
      })
    )
    .max(256)
    .default([]),
  /** The interface upstream sockets are bound to, so the daemon does not intercept itself. */
  bypassInterface: z.string().max(64).nullish(),
  /** Where DNS questions go, as the OS sees it. */
  resolvers: z.array(z.string().max(128)).max(32).default([]),
  /** Flows started since the daemon started; not the history length. */
  flows: z.number().int().min(0),
  /** Bytes the TUN read and wrote, for a throughput sanity check. */
  bytes: z.object({ in: z.number().int().min(0), out: z.number().int().min(0) }),
  /** Packets dropped under load and why. A nonzero count is a performance boundary. */
  drops: z.object({ tun: z.number().int().min(0), queue: z.number().int().min(0) }),
  /** The CA the daemon holds, when one was supplied. */
  ca: z.object({ fingerprint: z.string().max(128), expiresAt: z.number().int() }).nullish(),
  /** Why the engine is not running at full strength, one message per cause. */
  diagnostics: z.array(z.string().max(2_000)).max(64).default([]),
  /** How long the control plane has been silent; the daemon fails open on its own. */
  heartbeat: z.object({ lastAt: z.number().int().nullish(), lost: z.boolean() }),
  /** Where the explicit proxy listener accepts, when it runs. */
  proxy: z.object({ host: z.string().max(64), port: z.number().int().min(1).max(65_535) }).nullish()
})
export type ProwlStatusResult = z.infer<typeof prowlStatusResultSchema>

/* ───────────── Certificate leaves ───────────── */

/**
 * A leaf certificate for one host. The daemon caches these and asks the control
 * plane when it needs one it does not have; a flow that cannot get one is
 * passthrough, never blocked.
 */
export const prowlLeafRequestSchema = z.object({
  /** The SNI the client asked for, or an empty string when it sent none. */
  host: z.string().max(255),
  /** The IP a client connected to, for a leaf with an IP SAN. */
  address: z.string().max(64).optional(),
  /** The ALPN protocols the client offered, so the daemon terminates the one it will serve. */
  alpn: z.array(z.string().max(32)).max(8).optional()
})
export type ProwlLeafRequest = z.infer<typeof prowlLeafRequestSchema>

export const prowlLeafResultSchema = z.object({
  /** PEM certificate chain, leaf first. */
  certificate: z.string().max(64_000),
  /** PEM private key; a single stable key is shared by every Roar leaf. */
  key: z.string().max(8_000),
  /** base64(SHA-256(SubjectPublicKeyInfo DER)), for Chrome's SPKI switch. */
  spki: z.string().max(128),
  expiresAt: z.number().int(),
  /** The leaf's serial, for diagnostics. */
  serial: z.string().max(128)
})
export type ProwlLeafResult = z.infer<typeof prowlLeafResultSchema>

/* ───────────── Rules ───────────── */

/**
 * A rule as the daemon applies it. The control plane owns authoring,
 * versioning and the history; this is the compiled snapshot the daemon runs,
 * so both sides agree on the engine's input and never on its state.
 */
export const prowlRuleSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(200),
  order: z.number().int(),
  /** A disabled rule stays in the snapshot so the trace can say it was disabled. */
  enabled: z.boolean().default(true),
  /** Breaks ties between rules of equal order, as the reference engine's sort does. */
  createdAt: z.number().int().default(0),
  stage: z.enum(['request', 'response']),
  match: z.object({
    methods: z.array(z.string().max(20)).max(32).default([]),
    url: z.string().max(8_192).optional(),
    hosts: z.array(z.string().max(300)).max(64).default([]),
    header: z.object({ name: z.string().max(200), value: z.string().max(20_000).optional() }).optional(),
    status: z.array(z.number().int()).max(64).default([]),
    bodyContains: z.string().max(10_000).optional(),
    protocols: z.array(z.string().max(20)).max(16).default([])
  }),
  actions: z
    .array(
      z.object({
        type: z.string().max(32),
        name: z.string().max(200).optional(),
        value: z.string().max(20_000).optional(),
        url: z.string().max(8_192).optional(),
        to: z.string().max(8_192).optional(),
        status: z.number().int().optional(),
        /** Sent as a JSON object; the daemon keeps JavaScript's property order. */
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().max(2_000_000).optional(),
        mimeType: z.string().max(200).optional(),
        ms: z.number().int().optional(),
        reason: z.string().max(2_000).optional()
      })
    )
    .max(32),
  stop: z.boolean().default(false)
})
export type ProwlRule = z.infer<typeof prowlRuleSchema>

export const prowlRulesUpdateParamsSchema = z.object({
  version: z.number().int().min(0),
  rules: z.array(prowlRuleSchema).max(500)
})
export type ProwlRulesUpdateParams = z.infer<typeof prowlRulesUpdateParamsSchema>

/* ───────────── Flow events ───────────── */

const flowId = z.string().min(1).max(64)

/** What a QUIC connection exposes: from its Initial without decryption, and its migrations. */
export const prowlQuicInfoSchema = z.object({
  version: z.string().max(16),
  dcid: z.string().max(64),
  scid: z.string().max(64),
  alpn: z.string().max(32),
  zeroRtt: z.boolean(),
  migrated: z.boolean(),
  migrationCount: z.number().int().min(0),
  connectionId: z.string().max(64)
})
export type ProwlQuicInfo = z.infer<typeof prowlQuicInfoSchema>

/** A DNS exchange's question and answer (or a DNS-over-HTTPS exchange's). */
export const prowlDnsInfoSchema = z.object({
  qname: z.string().max(255),
  qtype: z.string().max(16),
  rcode: z.string().max(32),
  answers: z.array(z.string().max(300)).max(64),
  doh: z.boolean(),
  echPresent: z.boolean()
})
export type ProwlDnsInfo = z.infer<typeof prowlDnsInfoSchema>

/** A UDP relay's datagram records. */
export const prowlDatagramsSchema = z.object({
  sent: z.number().int().min(0),
  received: z.number().int().min(0),
  dropped: z.number().int().min(0),
  dtls: z.boolean()
})
export type ProwlDatagrams = z.infer<typeof prowlDatagramsSchema>

const prowlEndpointSchema = z.object({ address: z.string().max(64), port: z.number().int().min(0).max(65_535) })

/**
 * A flow as the daemon first reports it. The control plane assigns the final
 * id, keeps the history and masks values; the daemon names the flow so later
 * updates and breakpoints address the same one.
 */
export const prowlFlowStartSchema = z.object({
  /** The daemon's id for this flow. */
  id: flowId,
  source: prowlFlowSourceSchema,
  protocol: z.enum(['http/1.1', 'http/2', 'http/3', 'websocket', 'sse', 'tcp', 'udp', 'dns', 'icmp']),
  transport: z.enum(['tcp', 'udp', 'quic', 'icmp']),
  /** The request's scheme, or '' while no application protocol is identified — a raw TCP or UDP relay has none. */
  scheme: z.enum(['http', 'https', '']),
  method: z.string().max(20),
  url: z.string().max(8_192),
  host: z.string().max(300),
  port: z.number().int().min(0).max(65_535),
  /** The client side of the intercepted connection, as the daemon saw it. */
  client: z.object({ address: z.string().max(64), port: z.number().int().min(0).max(65_535) }),
  /** The destination, before a rule or a redirect changed it. */
  server: z.object({ address: z.string().max(64), port: z.number().int().min(0).max(65_535) }),
  startedAt: z.number().int(),
  /** What the daemon can inspect: decrypted, metadata only, or blind. */
  inspection: z.enum(['decrypted', 'metadata-only', 'passthrough']),
  /** The process, when attribution finished in time; absent means unresolved. */
  process: z
    .object({
      pid: z.number().int().min(0),
      name: z.string().max(260),
      path: z.string().max(4_096).optional(),
      user: z.string().max(128).optional(),
      /** The publisher whose valid signature the executable carries. */
      signer: z.string().max(512).optional(),
      source: z.enum(['ip-helper', 'etw', 'libproc', 'procfs', 'lsof', 'ebpf', 'unresolved']),
      status: z.enum(['resolved', 'unresolved'])
    })
    .optional(),
  /** QUIC connection facts, for an h3 or QUIC flow. */
  quic: prowlQuicInfoSchema.optional(),
  /** DNS facts, for a DNS flow. */
  dns: prowlDnsInfoSchema.optional(),
  /** The request headers as the client sent them, with Roar's own tab and flow headers removed. */
  requestHeaders: z.array(z.object({ name: z.string().max(200), value: z.string().max(20_000) })).max(500).default([]),
  /** The Roar browser tab that sent the request, read from the tab header the daemon strips. */
  tabId: z.string().max(200).optional(),
  /** The live capture file that was recording when the flow started. */
  captureId: z.string().min(1).max(64).optional()
})
export type ProwlFlowStart = z.infer<typeof prowlFlowStartSchema>

/**
 * The rest of a flow: TCP bytes may be replaced, so a bounded copy of the
 * request and response travel here rather than being read by the daemon from a
 * file the control plane names.
 */
const prowlBodySchema = z.object({
  data: z.string().max(24_000_000),
  encoding: z.enum(['utf8', 'base64']),
  size: z.number().int().min(0),
  truncated: z.boolean(),
  contentType: z.string().max(2_000).nullish(),
  contentEncoding: z.string().max(200).nullish(),
  replaced: z.boolean().default(false),
  /** Bytes the daemon holds for `flows.body`, when the body was too large to travel inline in `data`. */
  stored: z.number().int().min(0).default(0)
})
export type ProwlBody = z.infer<typeof prowlBodySchema>

/** One WebSocket message or SSE event the daemon tapped. */
export const prowlMessageSchema = z.object({
  seq: z.number().int().min(0),
  at: z.number().int(),
  direction: z.enum(['up', 'down']),
  kind: z.enum(['text', 'binary', 'event', 'open', 'close', 'notice']),
  text: z.string().max(70_000),
  bytes: z.number().int().min(0),
  truncated: z.boolean()
})
export type ProwlMessage = z.infer<typeof prowlMessageSchema>

/** A held exchange, so the person or the agent can decide what it carries from here. Values are unmasked; the control plane masks them. */
export const prowlBreakpointDetailSchema = z.object({
  flowId: flowId,
  method: z.string().max(20),
  url: z.string().max(8_192),
  status: z.number().int().nullish(),
  headers: z.array(z.object({ name: z.string().max(200), value: z.string().max(20_000) })).max(500),
  body: z.string().max(16_777_216).nullable(),
  bodyTruncated: z.boolean(),
  reason: z.string().max(2_000),
  expiresAt: z.number().int()
})
export type ProwlBreakpointDetail = z.infer<typeof prowlBreakpointDetailSchema>

export const prowlFlowFinishSchema = z.object({
  id: flowId,
  endedAt: z.number().int(),
  status: z.number().int().nullish(),
  statusText: z.string().max(200).nullish(),
  requestHeaders: z.array(z.object({ name: z.string().max(200), value: z.string().max(20_000) })).max(500).default([]),
  responseHeaders: z.array(z.object({ name: z.string().max(200), value: z.string().max(20_000) })).max(500).default([]),
  requestBytes: z.number().int().min(0),
  responseBytes: z.number().int().min(0),
  mimeType: z.string().max(200).nullish(),
  tls: z
    .object({
      version: z.string().max(32).nullish(),
      cipher: z.string().max(128).nullish(),
      alpn: z.string().max(32).nullish(),
      upstreamProtocol: z.enum(['http/1.1', 'http/2', 'http/3']).nullish(),
      upstreamReused: z.boolean(),
      upstreamSubject: z.string().max(500).nullish(),
      verificationError: z.string().max(2_000).nullish()
    })
    .nullish(),
  /** Where the upstream socket actually connected. */
  server: z.object({ address: z.string().max(64), port: z.number().int() }).nullish(),
  /** The upstream connection's local port, which packet captures correlate with. */
  upstreamLocalPort: z.number().int().nullish(),
  /** The rules that matched, in the order they ran. */
  rules: z.array(z.string().max(200)).max(64).default([]),
  ruleTrace: z
    .array(
      z.object({
        ruleId: z.string().max(64),
        name: z.string().max(200),
        matched: z.boolean(),
        reasons: z.array(z.string().max(2_000)).max(32),
        actions: z.array(z.string().max(2_000)).max(32)
      })
    )
    .max(64)
    .default([]),
  error: z.string().max(2_000).nullish(),
  mocked: z.boolean().default(false),
  websocket: z.boolean().default(false),
  sse: z.boolean().default(false),
  rewritten: z.boolean().default(false),
  /**
   * The request and response bodies, each at most the capture limit. The bytes
   * are as they travelled — still compressed when the message was — and the
   * control plane decodes them for reading exactly as it decodes a body its own
   * proxy captured. `replaced` marks a body a rule or breakpoint wrote: UTF-8
   * text, never compressed.
   */
  bodies: z
    .object({
      request: prowlBodySchema.nullish(),
      response: prowlBodySchema.nullish()
    })
    .default({}),
  /** WebSocket messages and Server-Sent Events, bounded. */
  messages: z.array(prowlMessageSchema).max(5_000).default([]),
  /** Where the request was actually sent, when a rule or a breakpoint moved it. */
  finalUrl: z.string().max(8_192).nullish(),
  /** What the daemon ended up able to see, when it differs from the start. */
  inspection: z.enum(['decrypted', 'metadata-only', 'passthrough']).nullish(),
  /** The application protocol the exchange ended up speaking, when it differs from the start. */
  protocol: z.enum(['http/1.1', 'http/2', 'http/3', 'websocket', 'sse', 'tcp', 'udp', 'dns', 'icmp']).nullish(),
  /** A QUIC flow's facts at its end: migration is only final then. */
  quic: prowlQuicInfoSchema.nullish(),
  /** A DNS exchange's answer, or a DNS-over-HTTPS exchange's. */
  dns: prowlDnsInfoSchema.nullish(),
  /** A UDP relay's datagram records. */
  datagrams: prowlDatagramsSchema.nullish(),
  /** A QUIC flow's client endpoint at its end, when the client migrated while it ran. */
  client: prowlEndpointSchema.nullish()
})
export type ProwlFlowFinish = z.infer<typeof prowlFlowFinishSchema>

/* ───────────── Events ───────────── */

/**
 * Every notification the daemon pushes. Sequence numbers are per daemon run;
 * on reconnect the control plane asks for the events after the last one it saw,
 * and a gap is reported as incomplete rather than hidden.
 */
export const prowlEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('flow-started'), seq: z.number().int(), flow: prowlFlowStartSchema }),
  z.object({ type: z.literal('flow-finished'), seq: z.number().int(), flow: prowlFlowFinishSchema }),
  z.object({
    type: z.literal('flow-updated'),
    seq: z.number().int(),
    id: flowId,
    process: prowlFlowStartSchema.shape.process,
    /** A WebSocket's messages so far, while the socket is open. */
    messages: z.array(prowlMessageSchema).max(5_000).optional(),
    /** A QUIC flow's facts after its client migrated, and the client's new endpoint. */
    quic: prowlQuicInfoSchema.optional(),
    client: prowlEndpointSchema.optional()
  }),
  z.object({ type: z.literal('state'), seq: z.number().int(), status: prowlStatusResultSchema }),
  z.object({
    type: z.literal('diagnostic'),
    seq: z.number().int(),
    level: z.enum(['info', 'warning', 'error']),
    message: z.string().max(4_000),
    /** What kind of condition this is, so the control plane can offer its fix. */
    kind: z.enum(['pinning', 'tls-upstream', 'mtls', 'ech', 'quic', 'dns', 'trust', 'security', 'capture']).optional(),
    /** The host it concerns. */
    host: z.string().max(300).optional()
  }),
  z.object({ type: z.literal('routes-changed'), seq: z.number().int(), status: prowlStatusResultSchema }),
  z.object({ type: z.literal('network-changed'), seq: z.number().int(), reason: z.string().max(200) }),
  z.object({ type: z.literal('breakpoint'), seq: z.number().int(), id: flowId, stage: z.enum(['request', 'response']), breakpoint: prowlBreakpointDetailSchema }),
  /** A held exchange stopped waiting without the control plane's decision: its client left, it timed out, or interception stopped. */
  z.object({ type: z.literal('breakpoint-released'), seq: z.number().int(), id: flowId }),
  z.object({ type: z.literal('capture'), seq: z.number().int(), id: z.string().max(64), state: z.enum(['started', 'stopped']), path: z.string().max(4_096).nullish() })
])
export type ProwlEvent = z.infer<typeof prowlEventSchema>

/* ───────────── Requests the control plane sends ───────────── */

export const prowlHelloParamsSchema = z.object({
  /** The control plane's protocol version, so the daemon can refuse a mismatch. */
  protocol: z.number().int(),
  /** The app's version, for the diagnostics panel. */
  clientVersion: z.string().max(64),
  /** The per-install token the installer wrote; the daemon compares it in constant time. */
  token: z.string().min(1).max(512)
})
export type ProwlHelloParams = z.infer<typeof prowlHelloParamsSchema>

export const prowlStartParamsSchema = z.object({
  /** Capture through the TUN. Without it the daemon runs proxy mode only. */
  transparent: z.boolean(),
  /** Write pcapng as traffic flows. */
  capture: z.boolean(),
  /** Capture on-link LAN unicast and DNS, not just internet destinations. */
  captureLan: z.boolean(),
  /** Where pcapng files go, inside a directory the installer created for the daemon. */
  captureDir: z.string().max(4_096).nullish(),
  /** Intercept QUIC. Off means QUIC flows are metadata only, never blocked. */
  quic: z.boolean(),
  /** Intercept DNS on port 53. */
  dns: z.boolean(),
  /** The largest body kept per exchange. */
  bodyLimit: z.number().int().min(1_024).max(16_777_216),
  /** Terminate TLS with leaves from the control plane's authority; off relays every TLS connection blind. */
  decrypt: z.boolean(),
  /** Run the explicit HTTP proxy listener, on loopback only. Null runs none. */
  proxy: z.object({ host: z.enum(['127.0.0.1', '::1']), port: z.number().int().min(0).max(65_535) }).nullish(),
  /** Whether a request may use HTTP/3 upstream: `auto` only for an HTTP/3 client, `always` also for one whose origin advertised h3. */
  upstreamHttp3: z.enum(['auto', 'always', 'never']).optional(),
  /** The client processes whose QUIC may be terminated; every other client's QUIC is relayed with its metadata. */
  quicTrust: z.array(z.object({ pid: z.number().int().min(1), path: z.string().min(1).max(4_096) })).max(64).optional(),
  /**
   * The process trees whose TLS may be terminated when `decryptScope` is
   * `trusted`: the app's own processes and the browsers it started with
   * Roar's pin. Every other client is relayed with its metadata.
   */
  tlsTrust: z.array(z.object({ pid: z.number().int().min(1), path: z.string().min(1).max(4_096) })).max(64).optional(),
  /**
   * Hosts always relayed without decryption, whatever the rules say: Roar's
   * own AI providers and service endpoints, so the app's connections never
   * depend on its capture.
   */
  protectedHosts: z.array(z.string().min(1).max(253)).max(64).optional(),
  /** Limits TLS termination: `trusted` only for the trees `tlsTrust` names; `all` (the default) for every client that accepts the leaf. */
  decryptScope: z.enum(['all', 'trusted']).optional()
})
export type ProwlStartParams = z.infer<typeof prowlStartParamsSchema>

/**
 * Starts a live packet capture. It is separate from `system.start` because
 * watching packets and intercepting them are separate decisions: a person can
 * watch the device without changing how its traffic flows.
 */
export const prowlCaptureStartParamsSchema = z.object({
  /** Inside the directory the installer created for the daemon. */
  dir: z.string().max(4_096).optional(),
  /** Includes on-link LAN unicast, not only internet destinations. */
  lan: z.boolean().default(false),
  /** How packets are read: through the tunnel or from the device. */
  mode: z.enum(['tun', 'device']),
  /** Rotate the file at whichever limit comes first; 0 disables the limit. */
  rotateMb: z.number().int().min(0).max(1_048_576).default(0),
  rotateMinutes: z.number().int().min(0).max(10_080).default(0)
})
export type ProwlCaptureStartParams = z.infer<typeof prowlCaptureStartParamsSchema>

export const prowlTrustParamsSchema = z.object({
  /** PEM of the authority to add. The daemon never generates one. */
  certificate: z.string().min(1).max(64_000),
  /** Remove this authority instead of adding it. */
  remove: z.boolean().default(false)
})
export type ProwlTrustParams = z.infer<typeof prowlTrustParamsSchema>

/**
 * Replaces the client processes whose QUIC the daemon may terminate: managed
 * Chrome (started with Roar's SPKI pin) and the app's own browser. Every other
 * client's QUIC is relayed blind with its metadata.
 */
export const prowlQuicTrustParamsSchema = z.object({
  processes: z.array(z.object({ pid: z.number().int().min(1), path: z.string().min(1).max(4_096) })).max(64)
})
export type ProwlQuicTrustParams = z.infer<typeof prowlQuicTrustParamsSchema>

export const prowlQuicTrustResultSchema = z.object({ processes: z.number().int().min(0) })
export type ProwlQuicTrustResult = z.infer<typeof prowlQuicTrustResultSchema>

/**
 * Replaces the process trees whose TLS the daemon may terminate when the
 * start's decrypt scope is `trusted`: the same shape and the same caution as
 * the QUIC trust list.
 */
export const prowlTlsTrustParamsSchema = prowlQuicTrustParamsSchema
export type ProwlTlsTrustParams = z.infer<typeof prowlTlsTrustParamsSchema>

export const prowlTlsTrustResultSchema = prowlQuicTrustResultSchema
export type ProwlTlsTrustResult = z.infer<typeof prowlTlsTrustResultSchema>

export const prowlEventsSinceParamsSchema = z.object({
  /** The last sequence number the control plane saw; 0 means everything buffered. */
  seq: z.number().int().min(0)
})
export type ProwlEventsSinceParams = z.infer<typeof prowlEventsSinceParamsSchema>

/**
 * Releases a held exchange with the control plane's decision. It is a patch,
 * not a replacement — the same shape as the UI's breakpoint decision — so a
 * masked header shown to the person never overwrites the value it hid.
 */
export const prowlBreakpointResumeParamsSchema = z.object({
  id: flowId,
  stage: z.enum(['request', 'response']),
  /** A new address; request stage only. */
  url: z.string().max(8_192).optional(),
  /** Headers to set, replacing every value of each name. */
  headers: z.array(z.object({ name: z.string().max(200), value: z.string().max(20_000) })).max(500).optional(),
  removeHeaders: z.array(z.string().max(200)).max(500).optional(),
  body: z.string().max(2_000_000).optional(),
  /** Answer the held exchange with a rule-like response instead of forwarding. */
  mock: z
    .object({
      status: z.number().int(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().max(2_000_000).optional(),
      mimeType: z.string().max(200).optional()
    })
    .optional(),
  /** Drop the connection instead of continuing it. */
  drop: z.boolean().default(false),
  /** End the exchange the way an unanswered breakpoint does. */
  expired: z.boolean().default(false),
  /** Answer 503 with this message: the control plane could not hold the exchange. */
  reject: z.string().max(2_000).optional()
})
export type ProwlBreakpointResumeParams = z.infer<typeof prowlBreakpointResumeParamsSchema>

/* ───────────── Results ───────────── */

/**
 * A replay from `events.since`. `truncated` means the requested sequence had
 * already fallen out of the buffer, so the control plane treats the gap as
 * incomplete rather than pretending it saw everything. Each event still has to
 * validate against `prowlEventSchema` on its own.
 */
export const prowlEventsSinceResultSchema = z.object({
  events: z.array(z.unknown()).max(10_000),
  oldest: z.number().int(),
  latest: z.number().int(),
  truncated: z.boolean()
})
export type ProwlEventsSinceResult = z.infer<typeof prowlEventsSinceResultSchema>

/** One self-check the daemon ran, and what it found. */
export const prowlDoctorCheckSchema = z.object({
  id: z.string().max(64),
  status: z.enum(['ok', 'warning', 'failed']),
  message: z.string().max(2_000),
  /** What the person can change, when the check did not pass. */
  fix: z.string().max(2_000).optional()
})
export type ProwlDoctorCheck = z.infer<typeof prowlDoctorCheckSchema>

export const prowlDoctorResultSchema = z.object({
  ok: z.boolean(),
  checks: z.array(prowlDoctorCheckSchema).max(64)
})
export type ProwlDoctorResult = z.infer<typeof prowlDoctorResultSchema>

/** Where the authority ended up after a trust instruction. */
export const prowlTrustResultSchema = z.object({
  installed: z.boolean(),
  store: z.string().max(128),
  fingerprint: z.string().max(128)
})
export type ProwlTrustResult = z.infer<typeof prowlTrustResultSchema>

export const prowlRulesUpdateResultSchema = z.object({
  version: z.number().int().min(0),
  accepted: z.number().int().min(0)
})
export type ProwlRulesUpdateResult = z.infer<typeof prowlRulesUpdateResultSchema>

export const prowlBreakpointInfoSchema = z.object({
  id: flowId,
  stage: z.enum(['request', 'response']),
  since: z.number().int()
})
export type ProwlBreakpointInfo = z.infer<typeof prowlBreakpointInfoSchema>

export const prowlBreakpointsResultSchema = z.object({
  breakpoints: z.array(prowlBreakpointInfoSchema).max(500)
})
export type ProwlBreakpointsResult = z.infer<typeof prowlBreakpointsResultSchema>

export const prowlCaptureInfoSchema = z.object({
  id: z.string().max(64),
  path: z.string().max(4_096),
  startedAt: z.number().int(),
  endedAt: z.number().int().nullish(),
  bytes: z.number().int().min(0),
  packets: z.number().int().min(0),
  drops: z.number().int().min(0),
  active: z.boolean(),
  /**
   * The daemon did not close this file: it stopped while the capture was
   * running. Its packets and times were read back from the file, its tail may
   * be cut short, and its drop count is unknown (reported as 0).
   */
  recovered: z.boolean().optional()
})
export type ProwlCaptureInfo = z.infer<typeof prowlCaptureInfoSchema>

export const prowlCapturesResultSchema = z.object({
  captures: z.array(prowlCaptureInfoSchema).max(1_000)
})
export type ProwlCapturesResult = z.infer<typeof prowlCapturesResultSchema>

/** The most packets one `capture.read` returns. */
export const PROWL_CAPTURE_READ_LIMIT = 1_000
/** The most raw bytes one `capture.export` chunk returns. */
export const PROWL_CAPTURE_EXPORT_CHUNK = 1024 * 1024

/**
 * Reads one window of a capture's decoded packets. The capture directory is the
 * daemon's, so the control plane reads packets here rather than by path.
 */
export const prowlCaptureReadParamsSchema = z.object({
  id: z.string().min(1).max(64),
  offset: z.number().int().min(0).max(100_000_000).default(0),
  limit: z.number().int().min(1).max(PROWL_CAPTURE_READ_LIMIT).default(200),
  /** Ask each packet in the window to carry its first bytes, base64. */
  raw: z.boolean().default(false)
})
export type ProwlCaptureReadParams = z.infer<typeof prowlCaptureReadParamsSchema>

export const prowlCaptureDnsSchema = z.object({
  qname: z.string().max(300),
  qtype: z.string().max(32),
  rcode: z.string().max(32),
  answers: z.array(z.string().max(300)).max(16)
})
export type ProwlCaptureDns = z.infer<typeof prowlCaptureDnsSchema>

export const prowlCaptureQuicSchema = z.object({
  version: z.string().max(32),
  dcid: z.string().max(64),
  scid: z.string().max(64)
})
export type ProwlCaptureQuic = z.infer<typeof prowlCaptureQuicSchema>

export const prowlCapturePacketSchema = z.object({
  index: z.number().int().min(0),
  at: z.number().int(),
  direction: z.enum(['inbound', 'outbound', 'unknown']).catch('unknown'),
  length: z.number().int().min(0),
  transport: z.string().max(16),
  protocol: z.string().max(16),
  source: z.string().max(64),
  sourcePort: z.number().int().min(0).max(65_535),
  destination: z.string().max(64),
  destinationPort: z.number().int().min(0).max(65_535),
  dns: prowlCaptureDnsSchema.optional(),
  quic: prowlCaptureQuicSchema.optional(),
  /** The flow the packet's own EPB comment named, when the daemon knew one. */
  flowId: z.string().max(64).optional(),
  /** The process the flow was attributed to, when the comment carried one. */
  pid: z.number().int().min(0).optional(),
  /** A TCP segment's flags, in the order an analyst reads them. */
  flags: z.array(z.string().max(8)).max(8).optional(),
  /** Which packet source captured this: tunnel, upstream or device. */
  origin: z.enum(['tunnel', 'upstream', 'device']).optional(),
  /** The daemon socket's own port on an upstream packet. */
  localPort: z.number().int().min(0).max(65_535).optional(),
  /** The packet's first bytes, base64, when the read or query asked for them. */
  raw: z.string().max(8_192).optional()
})
export type ProwlCapturePacket = z.infer<typeof prowlCapturePacketSchema>

/** One flow a capture recorded in its flows.jsonl sidecar. */
export const prowlCaptureFlowSchema = z.object({
  id: z.string().max(64),
  protocol: z.string().max(16),
  transport: z.string().max(16).optional(),
  client: z.string().max(80).optional(),
  server: z.string().max(80).optional(),
  host: z.string().max(255).optional(),
  pid: z.number().int().min(0).optional(),
  process: z.string().max(255).optional(),
  startedAt: z.number().int(),
  endedAt: z.number().int().optional(),
  sentBytes: z.number().int().min(0).optional(),
  receivedBytes: z.number().int().min(0).optional(),
  inspection: z.string().max(16).optional()
})
export type ProwlCaptureFlow = z.infer<typeof prowlCaptureFlowSchema>

export const prowlCaptureReadResultSchema = z.object({
  packets: z.array(prowlCapturePacketSchema).max(PROWL_CAPTURE_READ_LIMIT),
  nextOffset: z.number().int().min(0),
  done: z.boolean(),
  /** The file's own flow record, merged from its flows sidecar. */
  flows: z.array(prowlCaptureFlowSchema).max(50_000).default([])
})
export type ProwlCaptureReadResult = z.infer<typeof prowlCaptureReadResultSchema>

/** Filters a capture's packets. Offset and limit apply after filtering. */
export const prowlPacketsQueryParamsSchema = z.object({
  captureId: z.string().min(1).max(64),
  protocol: z.string().max(16).optional(),
  transport: z.string().max(16).optional(),
  address: z.string().max(64).optional(),
  port: z.number().int().min(0).max(65_535).optional(),
  direction: z.enum(['inbound', 'outbound']).optional(),
  sinceMs: z.number().int().min(0).optional(),
  untilMs: z.number().int().min(0).optional(),
  minLength: z.number().int().min(0).max(65_535).optional(),
  /** Match the flow id the packet's own EPB comment recorded. */
  flowId: z.string().max(64).optional(),
  /** Ask each matching packet to carry its first bytes, base64. */
  raw: z.boolean().optional(),
  offset: z.number().int().min(0).max(100_000_000).default(0),
  limit: z.number().int().min(1).max(PROWL_CAPTURE_READ_LIMIT).default(200)
})
export type ProwlPacketsQueryParams = z.infer<typeof prowlPacketsQueryParamsSchema>

export const prowlPacketsQueryResultSchema = z.object({
  packets: z.array(prowlCapturePacketSchema).max(PROWL_CAPTURE_READ_LIMIT),
  nextOffset: z.number().int().min(0),
  done: z.boolean(),
  scanned: z.number().int().min(0)
})
export type ProwlPacketsQueryResult = z.infer<typeof prowlPacketsQueryResultSchema>

/** Reads a window of a capture's raw pcapng bytes, base64. */
export const prowlCaptureExportParamsSchema = z.object({
  id: z.string().min(1).max(64),
  offset: z.number().int().min(0).default(0),
  length: z.number().int().min(1).max(PROWL_CAPTURE_EXPORT_CHUNK).default(PROWL_CAPTURE_EXPORT_CHUNK)
})
export type ProwlCaptureExportParams = z.infer<typeof prowlCaptureExportParamsSchema>

export const prowlCaptureExportResultSchema = z.object({
  data: z.string(),
  offset: z.number().int().min(0),
  total: z.number().int().min(0),
  done: z.boolean()
})
export type ProwlCaptureExportResult = z.infer<typeof prowlCaptureExportResultSchema>

export const prowlCaptureRemoveParamsSchema = z.object({ id: z.string().min(1).max(64) })
export type ProwlCaptureRemoveParams = z.infer<typeof prowlCaptureRemoveParamsSchema>

export const prowlCaptureRemoveResultSchema = z.object({ removed: z.boolean() })
export type ProwlCaptureRemoveResult = z.infer<typeof prowlCaptureRemoveResultSchema>

export const prowlProcessEntrySchema = z.object({
  pid: z.number().int().min(0),
  name: z.string().max(260),
  path: z.string().max(4_096).optional(),
  user: z.string().max(128).optional(),
  source: z.string().max(32)
})
export type ProwlProcessEntry = z.infer<typeof prowlProcessEntrySchema>

export const prowlProcessesResultSchema = z.object({
  processes: z.array(prowlProcessEntrySchema).max(2_048)
})
export type ProwlProcessesResult = z.infer<typeof prowlProcessesResultSchema>

/* ───────────── Flow bodies ───────────── */

/** The largest chunk one `flows.body` read returns. */
export const PROWL_BODY_READ = 256 * 1024

/**
 * Reads one chunk of a finished flow's body. Bodies never travel inside an
 * event: the finish event describes them, and the control plane reads them here
 * while it ingests the flow. Reading the last chunk releases the body.
 */
export const prowlFlowBodyParamsSchema = z.object({
  id: flowId,
  part: z.enum(['request', 'response']),
  offset: z.number().int().min(0),
  length: z.number().int().min(1).max(PROWL_BODY_READ)
})
export type ProwlFlowBodyParams = z.infer<typeof prowlFlowBodyParamsSchema>

export const prowlFlowBodyResultSchema = z.object({
  data: z.string().max(400_000),
  offset: z.number().int().min(0),
  total: z.number().int().min(0),
  done: z.boolean()
})
export type ProwlFlowBodyResult = z.infer<typeof prowlFlowBodyResultSchema>

/* ───────────── Sends ───────────── */

/**
 * `network_send`, executed by the daemon. The control plane assembles the
 * request it was asked for; `send.plan` applies the person's rules, decides the
 * credential policy and the destination, and holds the result. A plan that
 * needs a person's approval runs only with the one-time token `send.authorize`
 * mints for its exact hash, and `send.execute` names the plan and nothing else,
 * so what leaves the daemon is exactly what was planned and approved.
 */

/** The largest request body `send.plan` carries inline; a larger one goes by `send.upload` first. */
export const PROWL_SEND_INLINE_BODY = 1024 * 1024

const prowlSendHeaderSchema = z.object({ name: z.string().max(200), value: z.string().max(65_536) })
const prowlDestinationClassSchema = z.enum(['public', 'private', 'loopback', 'link-local', 'metadata', 'reserved'])

const prowlRuleTraceSchema = z
  .array(
    z.object({
      ruleId: z.string().max(64),
      name: z.string().max(200),
      matched: z.boolean(),
      reasons: z.array(z.string().max(2_000)).max(32),
      actions: z.array(z.string().max(2_000)).max(32)
    })
  )
  .max(128)

export const prowlSendPlanParamsSchema = z.object({
  method: z.string().trim().min(1).max(20),
  url: z.string().min(1).max(8_192),
  headers: z.array(prowlSendHeaderSchema).max(256),
  /** Inline base64 bytes, or the id of a completed upload. */
  body: z
    .object({ data: z.string().max(Math.ceil(PROWL_SEND_INLINE_BODY / 3) * 4).optional(), upload: z.string().min(1).max(64).optional() })
    .refine((value) => (value.data === undefined) !== (value.upload === undefined), { message: 'A body is inline data or an upload, exactly one.' })
    .optional(),
  requestRules: z.boolean(),
  responseRules: z.boolean(),
  baselineUrl: z.string().min(1).max(8_192).optional(),
  approvalBaselineUrl: z.string().min(1).max(8_192).optional(),
  explicitHeaders: z.array(z.string().max(200)).max(256),
  credentialSource: z.enum(['none', 'stored', 'explicit', 'rule']).optional(),
  cause: z.enum(['send', 'redirect']),
  credentialPolicy: z.enum(['preserve', 'omit', 'replace']).optional(),
  credentialJustification: z.string().max(2_000).optional(),
  replacementHeaders: z.array(prowlSendHeaderSchema).max(256).optional(),
  policy: z.object({
    allowlist: z.array(z.string().max(300)).max(200),
    allowPrivate: z.boolean(),
    allowLinkLocal: z.boolean(),
    allowMetadata: z.boolean()
  }),
  addresses: z.array(z.string().max(64)).max(64).optional(),
  fillHost: z.object({ replayHost: z.string().max(20_000).nullable() }).optional(),
  bodyLimit: z.number().int().min(1_024).max(16_777_216),
  refusePorts: z.array(z.number().int().min(1).max(65_535)).max(16).optional()
})
export type ProwlSendPlanParams = z.infer<typeof prowlSendPlanParamsSchema>

const prowlSendRequestViewSchema = z.object({ method: z.string().max(20), url: z.string().max(8_192), headers: z.array(prowlSendHeaderSchema).max(256) })

export const prowlSendPlanViewSchema = z.object({
  id: z.string().min(1).max(64),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  expiresAt: z.number().int(),
  cause: z.enum(['send', 'rule', 'redirect']),
  baselineOrigin: z.string().max(8_192),
  finalOrigin: z.string().max(8_192),
  originChanged: z.boolean(),
  destinationClass: prowlDestinationClassSchema,
  addresses: z.array(z.string().max(64)).min(1).max(64),
  pinnedAddress: z.string().max(64),
  credentialHeaders: z.array(z.string().max(200)).max(256),
  credentialPolicy: z.enum(['preserve', 'omit', 'replace']).nullable(),
  credentialSource: z.enum(['none', 'stored', 'explicit', 'rule']),
  justification: z.string().max(2_000).nullable(),
  approvalReason: z.enum(['unsafe-destination', 'cross-origin', 'explicit-credentials', 'rule-rewrite', 'redirect']).nullable(),
  requiresApproval: z.boolean(),
  highRisk: z.boolean()
})
export type ProwlSendPlanView = z.infer<typeof prowlSendPlanViewSchema>

export const prowlSendResponseSchema = z.object({
  status: z.number().int(),
  statusText: z.string().max(2_000),
  /** In wire order, names lowercased; a response may carry more fields than a request may. */
  headers: z.array(prowlSendHeaderSchema).max(1_000),
  body: z.object({
    /** Bytes the server sent, read or not. */
    size: z.number().int().min(0),
    /** Bytes held under `bodyId` for `flows.body`. */
    stored: z.number().int().min(0),
    truncated: z.boolean(),
    bodyId: z.string().max(64).optional(),
    /** The body a rule wrote, as text. */
    text: z.string().max(24_000_000).optional(),
    /** A read that failed partway; what was read is still held. */
    error: z.string().max(2_000).optional()
  }),
  mocked: z.boolean(),
  ruleTrace: prowlRuleTraceSchema,
  rules: z.array(z.string().max(200)).max(128),
  rewritten: z.boolean(),
  aborted: z.boolean()
})
export type ProwlSendResponse = z.infer<typeof prowlSendResponseSchema>

export const prowlSendPlanResultSchema = z.object({
  outcome: z.enum(['plan', 'local', 'aborted']),
  request: prowlSendRequestViewSchema,
  requestBody: z.object({ text: z.string().max(24_000_000) }).optional(),
  ruleTrace: prowlRuleTraceSchema,
  rules: z.array(z.string().max(200)).max(128),
  plan: prowlSendPlanViewSchema.optional(),
  local: prowlSendResponseSchema.optional()
})
export type ProwlSendPlanResult = z.infer<typeof prowlSendPlanResultSchema>

export const prowlSendAuthorizeParamsSchema = z.object({ planId: z.string().min(1).max(64), hash: z.string().regex(/^[0-9a-f]{64}$/) })
export type ProwlSendAuthorizeParams = z.infer<typeof prowlSendAuthorizeParamsSchema>

export const prowlSendAuthorizeResultSchema = z.object({ token: z.string().min(1).max(128), expiresAt: z.number().int() })
export type ProwlSendAuthorizeResult = z.infer<typeof prowlSendAuthorizeResultSchema>

export const prowlSendExecuteParamsSchema = z.object({
  planId: z.string().min(1).max(64),
  token: z.string().min(1).max(128).optional(),
  timeoutMs: z.number().int().min(1_000).max(300_000),
  followRedirects: z.boolean()
})
export type ProwlSendExecuteParams = z.infer<typeof prowlSendExecuteParamsSchema>

export const prowlSendExecuteResultSchema = z.object({
  response: prowlSendResponseSchema,
  tls: z
    .object({
      version: z.string().max(32).nullish(),
      cipher: z.string().max(128).nullish(),
      alpn: z.string().max(32).nullish(),
      upstreamProtocol: z.enum(['http/1.1', 'http/2', 'http/3']).nullish(),
      upstreamReused: z.boolean(),
      upstreamSubject: z.string().max(500).nullish(),
      verificationError: z.string().max(2_000).nullish()
    })
    .nullish(),
  server: prowlEndpointSchema.nullish(),
  localPort: z.number().int().nullish(),
  /** The destination's class as re-checked immediately before the connection opened. */
  destinationClass: prowlDestinationClassSchema,
  /** The host was looked up again at execution and the answer did not move it. */
  reresolved: z.boolean()
})
export type ProwlSendExecuteResult = z.infer<typeof prowlSendExecuteResultSchema>

export const prowlSendUploadParamsSchema = z.object({
  upload: z.string().min(1).max(64).optional(),
  offset: z.number().int().min(0),
  total: z.number().int().min(1).max(16_777_216),
  data: z.string().min(1).max(Math.ceil(PROWL_BODY_READ / 3) * 4)
})
export type ProwlSendUploadParams = z.infer<typeof prowlSendUploadParamsSchema>

export const prowlSendUploadResultSchema = z.object({ upload: z.string().min(1).max(64), received: z.number().int().min(0), complete: z.boolean() })
export type ProwlSendUploadResult = z.infer<typeof prowlSendUploadResultSchema>

/* ───────────── The method table ───────────── */

/**
 * Every method the daemon answers. A method not on this list is refused with
 * `E_INVALID_ARGUMENT` before any handler runs, so the attack surface is this
 * enumeration and nothing else.
 */
export const PROWL_METHODS = [
  'system.hello',
  'system.status',
  'system.start',
  'system.stop',
  'system.doctor',
  'system.heartbeat',
  'events.since',
  'ca.installTrust',
  'ca.uninstallTrust',
  'rules.update',
  'quic.trust',
  'breakpoints.resume',
  'breakpoints.clear',
  'capture.start',
  'capture.stop',
  'capture.list',
  'capture.read',
  'capture.export',
  'capture.remove',
  'packets.query',
  'processes.list',
  'flows.body',
  'send.upload',
  'send.plan',
  'send.authorize',
  'send.execute'
] as const
export type ProwlMethod = (typeof PROWL_METHODS)[number]

/**
 * Every method the daemon calls on the control plane over the same channel.
 * `ca.leaf` is how the daemon obtains a certificate for a host: the authority's
 * private key never leaves the control plane. The client answers nothing else,
 * so this enumeration is its whole surface toward the daemon.
 */
export const PROWL_CLIENT_METHODS = ['ca.leaf'] as const
export type ProwlClientMethod = (typeof PROWL_CLIENT_METHODS)[number]
