import { z } from 'zod'
import type {
  BreakpointResume,
  NetworkBodyInfo,
  NetworkBodyRequest,
  NetworkBreakpoint,
  NetworkCapturePacket,
  NetworkCapturePage,
  NetworkCertificateInfo,
  NetworkDiagnostic,
  NetworkFlowDetail,
  NetworkFlowQuery,
  NetworkFlowSummary,
  NetworkHeader,
  NetworkLiveCapture,
  NetworkPacketCapture,
  NetworkPacketSummary,
  NetworkRule,
  NetworkRuleAction,
  NetworkRuleDraft,
  NetworkRuleMatch,
  NetworkRuleState,
  NetworkRuleTrace,
  NetworkSendRequest,
  NetworkSendSecurity,
  NetworkStatus
} from '@shared/network'
import { maskUrl } from '../browser/policy'
import { isCredentialHeader } from '../network/sendPolicy'
import type { NetworkService } from '../network/service'
import { NetworkServiceError } from '../network/service'
import type { ToolDefinition } from '../providers/types'
import type { ApprovalAnswer, ApprovalAsk } from './index'
import { redactSecrets, secretFileReason } from './policy'
import { bool, int, object, str, strings } from './toolSchema'

/**
 * The agent's network tools. They operate Roar's local capture environment:
 * start and stop it, read flows and body ranges, send and replay requests,
 * compare exchanges, manage the ordered rules, answer breakpoints and import
 * packet captures. The service masks credential-shaped values before anything
 * reaches these tools, and the output is bounded so a large body or capture is
 * read in ranges rather than copied into the context.
 */

/** What the tools need from the network environment (the main process's NetworkService). */
export interface NetworkAccess {
  service: NetworkService
  /** The user lets the agent use the network tools (Settings → Network → Agent). */
  settings(): { enabled: boolean }
}

export interface NetworkToolContext {
  resultLimit: number
  /**
   * Asks the person to approve a rule that can move requests or their
   * credentials; absent means such a rule is refused, never saved unasked.
   */
  approve?: (ask: ApprovalAsk) => Promise<ApprovalAnswer>
}

export interface NetworkOutcome {
  output: string
  isError: boolean
}

const DEFAULT_FLOWS = 50
const MAX_FLOWS = 200
const DEFAULT_BODY_BYTES = 4_000
const MAX_BODY_BYTES = 65_536
const MAX_BINARY_PREVIEW = 2_000
const DEFAULT_PACKET_CONNECTIONS = 50
const MAX_PACKET_CONNECTIONS = 500
const MAX_TRACE_ENTRIES = 30
const MAX_MESSAGES = 20
const MAX_BREAKPOINT_BODY = 2_000

const idField = z.string().min(1).max(64)

const ruleMatchInput = z.object({
  methods: z.array(z.string().trim().min(1).max(20)).max(20).optional(),
  url: z.string().max(8192).optional(),
  hosts: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
  header: z.object({ name: z.string().trim().min(1).max(200), value: z.string().max(4000).optional() }).optional(),
  status: z.array(z.number().int().min(100).max(599)).max(50).optional(),
  body_contains: z.string().max(10_000).optional(),
  protocols: z.array(z.enum(['http/1.1', 'http/2', 'http/3', 'tcp', 'udp', 'quic', 'dns'])).max(7).optional()
})

const ruleActionInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('set_header'), name: z.string().trim().min(1).max(200), value: z.string().max(20_000) }),
  z.object({ type: z.literal('remove_header'), name: z.string().trim().min(1).max(200) }),
  z.object({ type: z.literal('rewrite_url'), url: z.string().trim().min(1).max(8192) }),
  z.object({
    type: z.literal('redirect'),
    to: z.string().trim().min(1).max(8192),
    status: z.union([z.literal(301), z.literal(302), z.literal(307), z.literal(308)]).optional()
  }),
  z.object({ type: z.literal('block'), reason: z.string().max(2000).optional() }),
  z.object({ type: z.literal('abort') }),
  z.object({
    type: z.literal('mock'),
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string().max(200), z.string().max(20_000)).optional(),
    body: z.string().max(2_000_000).optional(),
    mime_type: z.string().max(200).optional()
  }),
  z.object({ type: z.literal('delay'), ms: z.number().int().min(0).max(300_000) }),
  z.object({ type: z.literal('set_body'), body: z.string().max(2_000_000), mime_type: z.string().max(200).optional() }),
  z.object({ type: z.literal('breakpoint') }),
  z.object({ type: z.literal('passthrough') })
])

const breakpointMockInput = z.object({
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string().max(200), z.string().max(20_000)).optional(),
  body: z.string().max(2_000_000).optional(),
  mime_type: z.string().max(200).optional()
})

export const networkInputs = {
  network_status: z.object({}),
  network_capture: z.object({
    action: z.enum(['start', 'stop', 'clear', 'new_session', 'sessions', 'delete_session', 'export_har', 'start_live', 'stop_live', 'list_captures', 'read_capture', 'export_capture']),
    session_id: idField.optional(),
    name: z.string().trim().max(200).optional(),
    confirm: z.boolean().optional(),
    capture_id: idField.optional(),
    lan: z.boolean().optional(),
    protocol: z.string().trim().max(16).optional(),
    transport: z.string().trim().max(16).optional(),
    address: z.string().trim().max(64).optional(),
    port: z.number().int().min(0).max(65_535).optional(),
    direction: z.enum(['inbound', 'outbound']).optional(),
    flow_id: idField.optional(),
    offset: z.number().int().min(0).max(100_000_000).optional(),
    limit: z.number().int().min(1).max(500).optional()
  }),
  network_flows: z.object({
    flow_id: idField.optional(),
    search: z.string().max(2000).optional(),
    methods: z.array(z.string().trim().min(1).max(20)).max(20).optional(),
    status: z.enum(['all', 'success', 'redirect', 'client-error', 'server-error', 'failed', 'pending']).optional(),
    host: z.string().trim().min(1).max(300).optional(),
    since: z.number().int().min(0).optional(),
    session_id: idField.optional(),
    tab_id: idField.optional(),
    changed: z.boolean().optional(),
    protocol: z.string().trim().max(16).optional(),
    transport: z.string().trim().max(16).optional(),
    source: z.string().trim().max(16).optional(),
    pid: z.number().int().min(0).optional(),
    capture_id: idField.optional(),
    limit: z.number().int().min(1).max(MAX_FLOWS).optional()
  }),
  network_body: z.object({
    flow_id: idField,
    part: z.enum(['request', 'response']),
    offset: z.number().int().min(0).optional(),
    length: z.number().int().min(1).max(MAX_BODY_BYTES).optional()
  }),
  network_send: z.object({
    method: z.string().trim().min(1).max(20).optional(),
    url: z.string().trim().min(1).max(8192).optional(),
    headers: z.record(z.string().max(200), z.string().max(20_000)).optional(),
    body: z.string().max(2_000_000).optional(),
    body_base64: z.string().max(4_000_000).optional(),
    apply_rules: z.boolean().optional(),
    replay_of: idField.optional(),
    timeout_ms: z.number().int().min(1_000).max(300_000).optional(),
    credential_policy: z.enum(['preserve', 'omit', 'replace']).optional(),
    credential_justification: z.string().trim().max(2_000).optional(),
    replacement_headers: z.record(z.string().max(200), z.string().max(20_000)).optional(),
    redirect_policy: z.enum(['manual', 'follow']).optional(),
    redirect_credential_policy: z.enum(['preserve', 'omit', 'replace', 'ask']).optional()
  }),
  network_compare: z.object({ a: idField, b: idField }),
  network_rules: z.object({
    action: z.enum(['list', 'history', 'validate', 'create', 'update', 'enable', 'disable', 'remove', 'restore']),
    rule_id: idField.optional(),
    version: z.number().int().min(1).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    stage: z.enum(['request', 'response']).optional(),
    match: ruleMatchInput.optional(),
    actions: z.array(ruleActionInput).min(1).max(50).optional(),
    enabled: z.boolean().optional(),
    order: z.number().int().min(0).max(100_000).optional(),
    stop: z.boolean().optional(),
    note: z.string().max(500).optional()
  }),
  network_breakpoints: z.object({
    action: z.enum(['list', 'resume', 'clear']),
    breakpoint_id: idField.optional(),
    url: z.string().trim().min(1).max(8192).optional(),
    headers: z.array(z.object({ name: z.string().min(1).max(200), value: z.string().max(20_000) })).max(500).optional(),
    remove_headers: z.array(z.string().min(1).max(200)).max(500).optional(),
    body: z.string().max(2_000_000).optional(),
    mock: breakpointMockInput.optional(),
    drop: z.boolean().optional()
  }),
  network_packets: z.object({
    action: z.enum(['list', 'show', 'import', 'remove', 'clear', 'export', 'query', 'follow_flow']),
    id: idField.optional(),
    path: z.string().trim().min(1).max(4096).optional(),
    limit: z.number().int().min(1).max(MAX_PACKET_CONNECTIONS).optional(),
    confirm: z.boolean().optional(),
    capture_id: idField.optional(),
    flow_id: idField.optional(),
    protocol: z.string().trim().max(16).optional(),
    transport: z.string().trim().max(16).optional(),
    address: z.string().trim().max(64).optional(),
    port: z.number().int().min(0).max(65_535).optional(),
    direction: z.enum(['inbound', 'outbound']).optional(),
    offset: z.number().int().min(0).max(100_000_000).optional()
  })
} as const

export type NetworkToolName = keyof typeof networkInputs

export const NETWORK_TOOLS = Object.keys(networkInputs) as NetworkToolName[]

/** Calls that only read captured data; they run alongside the other reads of a turn. */
export function networkCallReadsOnly(name: string, input: Record<string, unknown>): boolean {
  if (name === 'network_status' || name === 'network_flows' || name === 'network_body' || name === 'network_compare') return true
  if (name === 'network_rules') return input['action'] === 'list' || input['action'] === 'history' || input['action'] === 'validate'
  if (name === 'network_breakpoints') return input['action'] === 'list'
  if (name === 'network_packets') return input['action'] === 'list' || input['action'] === 'show' || input['action'] === 'query' || input['action'] === 'follow_flow'
  if (name === 'network_capture') return input['action'] === 'list_captures' || input['action'] === 'read_capture'
  return false
}

export function networkDefinitions(): ToolDefinition[] {
  return [
    {
      name: 'network_status',
      description:
        "Roar's network environment: whether capture is running and how — the network engine serving it (the machine's helper with transparent interception, or a proxy listener on loopback), the tunnel interface, the helper's install and version state, what is decrypted (including QUIC), the certificate authority and its trust, whether Roar's browser and the system proxy are routed, the current session, flow and byte counts, live packet capture, the history limits, rules, flows waiting at breakpoints, and the most recent diagnostics. Start here before capturing, and when a request the user expected is missing.",
      parameters: object({}, [])
    },
    {
      name: 'network_capture',
      description:
        "Control local capture. start begins the proxy, starts a session and routes Roar's browser through it (the system proxy only when the user enabled it in Settings); stop keeps every captured flow. new_session ends the current session and starts another while capture continues; sessions lists them; delete_session removes one and its flows and needs confirm: true. clear removes flows: session_id clears that session, while clearing every session needs confirm: true. export_har writes the captured flows to a HAR file in Roar's exports folder with credential-shaped values hidden. start_live begins a live pcapng capture through the privileged daemon — of the tunnel when transparent interception runs, or of the machine's devices (with captureMode set to device in Settings) even without it; stop_live ends it, list_captures lists the files, read_capture returns a filtered window of a capture's decoded packets correlated to flows (flow_id narrows to one flow's own packets), and export_capture writes the raw pcapng. Everything stays on this computer.",
      parameters: object(
        {
          action: {
            type: 'string',
            enum: ['start', 'stop', 'clear', 'new_session', 'sessions', 'delete_session', 'export_har', 'start_live', 'stop_live', 'list_captures', 'read_capture', 'export_capture'],
            description: 'What to do.'
          },
          session_id: str('The session to clear, delete or export.'),
          name: str('new_session: a name for the session (default: the time it started).'),
          confirm: bool('Confirm a destructive clear or delete.'),
          capture_id: str('read_capture/export_capture: the live capture id from list_captures.'),
          lan: bool('start_live: capture on-link LAN unicast and DNS too (default from Settings).'),
          protocol: str('read_capture: only tcp, udp, dns, quic or icmp packets.'),
          transport: str('read_capture: only tcp, udp, quic or icmp packets.'),
          address: str('read_capture: only packets whose source or destination is this address.'),
          port: int('read_capture: only packets whose source or destination port matches.'),
          direction: { type: 'string', enum: ['inbound', 'outbound'], description: 'read_capture: only packets in this direction.' },
          flow_id: str('read_capture: only packets the capture joined to this flow.'),
          offset: int('read_capture: the matching packet index to start at.'),
          limit: int('read_capture: packets to return (default 100, at most 500).')
        },
        ['action']
      )
    },
    {
      name: 'network_flows',
      description:
        'Captured HTTP flows. Without flow_id: a list of matching flows, oldest first, with number, id, method, status, duration, size, protocol and address, plus flags for rules, mocks, WebSocket, SSE, replays, the browser tab and the process that made the request. Filters: search (text the address contains, or /regex/), methods, status, host, since (a sequence number), session_id, tab_id, changed (only flows a rule changed or mocked), protocol, transport (tcp, udp, quic or icmp), source (proxy, transparent or device), pid (only flows of one process), limit (default 50, at most 200). With flow_id: one flow in full — request and response headers, TLS, connection, process, body sizes, rule match trace and WebSocket/SSE messages. Addresses and credential header values are hidden. Use network_body for body content.',
      parameters: object(
        {
          flow_id: str('A flow id from the list, for that flow in full.'),
          search: str('Text the address contains, or /regular expression/.'),
          methods: strings('Only these methods, such as ["GET", "POST"].'),
          status: { type: 'string', enum: ['all', 'success', 'redirect', 'client-error', 'server-error', 'failed', 'pending'], description: 'Which statuses. Default all.' },
          host: str('Only this host.'),
          since: int('Only flows after this sequence number.'),
          session_id: str('Only flows of this session.'),
          tab_id: str("Only requests from this Roar browser tab."),
          changed: bool('Only flows a rule changed or mocked.'),
          protocol: str('Only flows speaking this application protocol, such as http/2, http/3 or dns.'),
          transport: str('Only flows on this transport: tcp, udp, quic or icmp.'),
          source: str('Only flows from this source: proxy, transparent or device.'),
          pid: int('Only flows attributed to this process id.'),
          capture_id: str('Only flows that started while this live capture file was recording (an id from network_capture list_captures).'),
          limit: int('Most flows to list (default 50, at most 200).')
        },
        []
      )
    },
    {
      name: 'network_body',
      description:
        "Read a range of a flow's request or response body. Text is returned as text; binary as base64. offset and length select the range: the default length is 4000 bytes and the maximum 65536. The result states the stored size, whether more remains, and how to continue, so a large body is read in ranges rather than copied into the context. Credential-shaped values are hidden before the text is returned.",
      parameters: object(
        {
          flow_id: str('The flow whose body to read.'),
          part: { type: 'string', enum: ['request', 'response'], description: 'Which body.' },
          offset: int('Byte offset to start at (default 0).'),
          length: int('Bytes to return (default 4000, at most 65536).')
        },
        ['flow_id', 'part']
      )
    },
    {
      name: 'network_send',
      description:
        "Send an HTTP request through Roar's network stack, recorded as a flow. url and method are required unless replay_of names an existing flow, whose address, method and headers are the starting point; headers, body (UTF-8) or body_base64 add to or replace them. apply_rules (default true) runs the request and response rules, so mocks, redirects, rewrites and breakpoints apply.\n\nCredentials (Authorization, Cookie, x-api-key and similar): a replay keeps them automatically only for the origin they were captured from. To send them anywhere else you must choose credential_policy — preserve (send them; needs credential_justification), omit (send without them) or replace (send replacement_headers instead). Without a policy, a request that would change origin fails with E_SEND_POLICY_REQUIRED and sends nothing. Roar never strips credentials on its own.\n\nDestinations that are not on the public internet (private, loopback, link-local, cloud metadata) pause for the person's approval in a dialog; link-local and metadata addresses also need an explicit acknowledgement. If nobody answers before the configured wait it is refused. A refusal is final: do not retry it through another address or tool.\n\nWhen Roar's network daemon runs, the daemon decides and executes the send itself: it applies the rules (a rule that moves the request to another origin with credentials pauses for the person, reason rule-rewrite), classifies every address the host resolves to, and accepts the request only with the one-time approval it issued for exactly that request. It looks the host up again immediately before connecting and refuses one that now points somewhere more sensitive. Roar's own proxy port is never reachable.\n\nredirect_policy is manual by default, so a 3xx is returned as the response. With follow, every hop is re-checked; a hop to another origin re-asks you (or the person, with redirect_credential_policy ask) what to do with credentials.\n\nThe result reports status, response headers, a bounded masked body preview, timing, the new flow id, the rules that changed the exchange, and a Security section: baseline and final origin, destination class, credential policy and headers, who approved it, the redirect chain and the pinned address. Read the Security section before reporting success — an omitted credential is usually why a response is 401 or 403.",
      parameters: object(
        {
          method: str('The HTTP method. Required unless replay_of supplies it.'),
          url: str('An absolute http or https address. Required unless replay_of supplies it.'),
          headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Headers to add or replace.' },
          body: str('A UTF-8 request body.'),
          body_base64: str('A base64 request body, for binary payloads.'),
          apply_rules: bool('Run the rules (default true).'),
          replay_of: str('A flow id to base the request on.'),
          timeout_ms: int('How long to wait for the response (default 60000, at most 300000).'),
          credential_policy: {
            type: 'string',
            enum: ['preserve', 'omit', 'replace'],
            description: 'What to do with credential-shaped headers when the origin changes or the caller supplies credentials: preserve, omit, or replace.'
          },
          credential_justification: str('Why the credentials are needed. Required when credential_policy is preserve and the origin changes.'),
          replacement_headers: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'The credential headers to send instead, when credential_policy is replace.'
          },
          redirect_policy: {
            type: 'string',
            enum: ['manual', 'follow'],
            description: 'manual (default) returns a 3xx as the response; follow re-checks and sends each hop.'
          },
          redirect_credential_policy: {
            type: 'string',
            enum: ['preserve', 'omit', 'replace', 'ask'],
            description: 'Credentials on a redirect to another origin: ask (default, the person chooses), preserve, omit or replace.'
          }
        },
        []
      )
    },
    {
      name: 'network_compare',
      description:
        'Compare two captured flows: response status, response headers, response bodies (a byte comparison of what was stored) and timing. Use it before and after a change, or to see what a rule changed. Credential header values are hidden, so a difference in a hidden value is not visible here.',
      parameters: object({ a: str('The first flow id.'), b: str('The second flow id.') }, ['a', 'b'])
    },
    {
      name: 'network_rules',
      description:
        'Manage the ordered rules that rewrite, redirect, block, mock, delay or pause traffic. list shows every rule in the order it runs, with its conditions and actions; history shows the saved versions; validate checks a draft without saving it; create and update save one (a complete draft: name, stage, match, actions); enable and disable; remove; restore replaces the whole set with a saved version. Every change is versioned and takes effect immediately. A rule with an empty match matches every exchange, so give it conditions unless that is intended. Matching sees the exchange as earlier rules left it, and the flow detail records why each rule did or did not match. A rule with rewrite_url, redirect, or a set_header of a credential header (Authorization, Cookie, x-api-key and similar) can send traffic or credentials somewhere the client did not address them, so create and update hold it until the person approves it; if they deny it, it is not saved and you must not recreate it another way.',
      parameters: object(
        {
          action: {
            type: 'string',
            enum: ['list', 'history', 'validate', 'create', 'update', 'enable', 'disable', 'remove', 'restore'],
            description: 'What to do.'
          },
          rule_id: str('The rule for update, enable, disable and remove.'),
          version: int('restore: the saved version to restore.'),
          name: str('create and update: the rule name.'),
          stage: { type: 'string', enum: ['request', 'response'], description: 'create and update: which stage the rule applies to.' },
          match: {
            type: 'object',
            description: 'create and update: the conditions, all of which must match. An empty object matches every exchange.',
            properties: {
              methods: strings('Uppercase methods; empty matches every method.'),
              url: str('A URL glob (* and ?) or /regular expression/.'),
              hosts: strings('Host globs, matched case-insensitively.'),
              header: {
                type: 'object',
                description: 'A request header that must be present (and, with value, match).',
                properties: { name: str('The header name.'), value: str('A glob or /regular expression/ the value must match.') },
                required: ['name']
              },
              status: { type: 'array', items: { type: 'integer' }, description: 'Response statuses; response rules only.' },
              body_contains: str('Text the request or response body must contain.'),
              protocols: {
                type: 'array',
                items: { type: 'string', enum: ['http/1.1', 'http/2', 'http/3', 'tcp', 'udp', 'quic', 'dns'] },
                description:
                  'HTTP protocols (empty matches all three) make an HTTP rule. Connection protocols (tcp, udp, quic, dns) make a connection rule, which decides a connection or DNS query before any HTTP exists: it matches only hosts (server name, DNS name or address) and url (tcp://host:port/, udp://host:port/, quic://host:port/, dns://name/TYPE), and its actions are passthrough (tcp, quic: relay without decryption), block, abort, redirect (to an IP and port, or dns://ip for DNS) and, for dns, mock (body lists the answer addresses). A rule names one kind, never both.'
              }
            },
            required: []
          },
          actions: {
            type: 'array',
            description: 'What the rule does, in order. mock, redirect, block and abort answer without the server and end the stage.',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['set_header', 'remove_header', 'rewrite_url', 'redirect', 'block', 'abort', 'mock', 'delay', 'set_body', 'breakpoint', 'passthrough']
                },
                name: str('set_header and remove_header: the header name.'),
                value: str('set_header: the header value.'),
                url: str('rewrite_url: the new absolute http or https address.'),
                to: str('redirect: where the client is sent (HTTP), or the IP and port a connection or DNS query goes to instead (connection rules).'),
                status: int('redirect: 301, 302, 307 or 308 (HTTP rules only). mock: the response status (ignored for DNS).'),
                reason: str('block: the message returned to the client.'),
                headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'mock: response headers.' },
                body: str('mock and set_body: the body. A DNS mock lists the answer IP addresses, separated by commas or spaces.'),
                mime_type: str('mock and set_body: the content type.'),
                ms: int('delay: milliseconds to wait (0 to 300000).')
              },
              required: ['type']
            }
          },
          enabled: bool('create and update: whether the rule starts enabled (default true).'),
          order: int('create and update: lower runs first (default: after the last rule).'),
          stop: bool('Stop evaluating later rules of this stage after this one matches.'),
          note: str('A note for the saved version.')
        },
        ['action']
      )
    },
    {
      name: 'network_breakpoints',
      description:
        'Flows paused by a breakpoint rule. list shows each held flow with its headers, a body preview and when it expires (120 s by default, after which the exchange ends). resume lets one continue, optionally changing the address (request stage), setting or removing headers, replacing the body, answering with a mock (request stage) or replacing the response (response stage), or dropping the exchange. headers is a change, not a replacement: every other header stays as it is, so masked values are never written back. clear releases every held flow, and each ends without continuing.',
      parameters: object(
        {
          action: { type: 'string', enum: ['list', 'resume', 'clear'], description: 'What to do.' },
          breakpoint_id: str('resume: the breakpoint id from list.'),
          url: str('resume: a new absolute address (request stage only).'),
          headers: {
            type: 'array',
            description: 'resume: headers to set or replace; others are left alone.',
            items: { type: 'object', properties: { name: str('The header name.'), value: str('The new value.') }, required: ['name', 'value'] }
          },
          remove_headers: strings('resume: header names to remove.'),
          body: str('resume: a new request or response body.'),
          mock: {
            type: 'object',
            description: 'resume: answer without the server (request) or replace the response (response).',
            properties: {
              status: int('The response status.'),
              headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Response headers.' },
              body: str('The response body.'),
              mime_type: str('The response content type.')
            },
            required: ['status']
          },
          drop: bool('resume: fail the exchange instead of continuing.')
        },
        ['action']
      )
    },
    {
      name: 'network_packets',
      description:
        "Packet captures correlated with captured flows. list shows the imported captures; show lists their TCP connections with RTT, SYN/FIN/RST counts and the flow ids each carried; import reads a file from disk; export writes a JSON copy in Roar's exports folder; remove deletes one; clear deletes every capture and needs confirm: true. query reads packets from a live capture the daemon wrote (capture_id from network_capture list_captures) with protocol, transport, address, port and direction filters. follow_flow finds the live-capture packets whose 5-tuple and time matched one flow id, using capture_id or the newest capture. Imported captures are read from the file; live packets are decoded by the daemon and correlated to flows by 5-tuple and time.",
      parameters: object(
        {
          action: { type: 'string', enum: ['list', 'show', 'import', 'remove', 'clear', 'export', 'query', 'follow_flow'], description: 'What to do.' },
          id: str('The imported capture for show, remove or export.'),
          path: str('import: the absolute path of a .pcap or .pcapng file.'),
          limit: int('show/query: most rows to list (default 50, at most 500).'),
          confirm: bool('clear: confirm deleting every capture.'),
          capture_id: str('query/follow_flow: the live capture id. follow_flow defaults to the newest capture.'),
          flow_id: str('follow_flow: the flow whose packets to find.'),
          protocol: str('query: only tcp, udp, dns, quic or icmp packets.'),
          transport: str('query: only tcp, udp, quic or icmp packets.'),
          address: str('query: only packets whose source or destination is this address.'),
          port: int('query: only packets whose source or destination port matches.'),
          direction: { type: 'string', enum: ['inbound', 'outbound'], description: 'query: only packets in this direction.' },
          offset: int('query: the matching packet index to start at.')
        },
        ['action']
      )
    }
  ]
}

/* ───────────── Formatting ───────────── */

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return '-'
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

function formatTime(at: number): string {
  return new Date(at).toISOString()
}

function formatRemaining(expiresAt: number, now = Date.now()): string {
  return `${Math.max(0, Math.round((expiresAt - now) / 1000))} s`
}

function headerLines(headers: NetworkHeader[]): string[] {
  return headers.length > 0 ? headers.map((header) => `  ${header.name}: ${header.value}`) : ['  (none)']
}

function bodyInfo(info: NetworkBodyInfo | null): string {
  if (!info) return 'none'
  const size = info.truncated ? `${formatBytes(info.stored)} stored of ${formatBytes(info.size)} (cut at the capture limit)` : formatBytes(info.size)
  return `${size} · ${info.contentType ?? 'unknown type'}${info.encoding ? ` · ${info.encoding}` : ''}${info.binary ? ' · binary' : ''}`
}

function flowFlags(flow: NetworkFlowSummary): string[] {
  const flags: string[] = []
  if (flow.mocked) flags.push('mocked')
  if (flow.websocket) flags.push('websocket')
  if (flow.sse) flags.push('sse')
  if (flow.replayOf) flags.push(`replay of ${flow.replayOf}`)
  if (flow.rules.length > 0) flags.push(`rules: ${flow.rules.join(', ')}`)
  if (flow.tabId) flags.push(`tab ${flow.tabId}`)
  if (flow.process) flags.push(`pid ${flow.process.pid} ${flow.process.name}`)
  if (flow.error) flags.push(`error: ${flow.error}`)
  return flags
}

function flowLine(flow: NetworkFlowSummary): string {
  const status = flow.status !== undefined ? `${flow.status}${flow.statusText ? ` ${flow.statusText}` : ''}` : 'pending'
  const flags = flowFlags(flow)
  return `#${flow.seq} ${flow.id} ${flow.method} ${status} ${formatDuration(flow.durationMs)} ${formatBytes(flow.requestBytes + flow.responseBytes)} ${flow.protocol} ${flow.url}${flags.length > 0 ? `  [${flags.join('; ')}]` : ''}`
}

function formatTrace(trace: NetworkRuleTrace[]): string[] {
  if (trace.length === 0) return ['Rule trace: no rule was evaluated for this stage.']
  const lines = [`Rule trace (${trace.length} rule${trace.length === 1 ? '' : 's'} evaluated):`]
  for (const entry of trace.slice(0, MAX_TRACE_ENTRIES)) {
    const reasons = entry.reasons.join(' ')
    if (entry.matched) lines.push(`  matched ${entry.name} (${entry.ruleId}): ${reasons} ${entry.actions.join(' ')}`.trim())
    else lines.push(`  skipped ${entry.name} (${entry.ruleId}): ${reasons}`.trim())
  }
  if (trace.length > MAX_TRACE_ENTRIES) lines.push(`  … ${trace.length - MAX_TRACE_ENTRIES} more rules.`)
  return lines
}

function formatDetail(flow: NetworkFlowDetail): string {
  const lines = [flowLine(flow), `Started: ${formatTime(flow.startedAt)} · ${flow.scheme}`]
  const client = [`${flow.client.address}:${flow.client.port}`]
  if (flow.client.tabId) client.push(`tab ${flow.client.tabId}`)
  if (flow.client.process) {
    const process = flow.client.process
    client.push(`pid ${process.pid} ${process.name}${process.signer ? ` (signed by ${process.signer})` : ''}`)
  }
  lines.push(`Client: ${client.join(' · ')}`)
  if (flow.captureId) lines.push(`Live capture: ${flow.captureId} (read its packets with network_packets action=query capture_id=${flow.captureId} flow_id=${flow.id})`)
  lines.push(`Server: ${flow.server.address}:${flow.server.port}${flow.upstreamLocalPort !== null ? ` · upstream local port ${flow.upstreamLocalPort}` : ''}`)
  if (flow.tls) {
    const parts = [
      flow.tls.version ?? 'version unknown',
      flow.tls.cipher ?? 'cipher unknown',
      flow.tls.alpn ? `client ${flow.tls.alpn}` : '',
      flow.tls.upstreamProtocol ? `upstream ${flow.tls.upstreamProtocol}` : '',
      flow.tls.upstreamReused ? 'upstream reused' : '',
      flow.tls.upstreamSubject ? `server certificate ${flow.tls.upstreamSubject}` : '',
      flow.tls.verificationError ? `server certificate rejected: ${flow.tls.verificationError}` : ''
    ].filter(Boolean)
    lines.push(`TLS: ${parts.join(' · ')}`)
  } else {
    lines.push('TLS: none (plain HTTP)')
  }
  if (flow.pausedAt) lines.push(`Paused at the ${flow.pausedAt} breakpoint.`)
  if (flow.rewritten) lines.push('A rule or breakpoint replaced the request or response body.')
  if (flow.error) lines.push(`Error: ${flow.error}`)
  lines.push('', 'Request headers:', ...headerLines(flow.requestHeaders))
  lines.push('', 'Response headers:', ...headerLines(flow.responseHeaders))
  lines.push('', `Bodies: request ${bodyInfo(flow.bodies.request)}; response ${bodyInfo(flow.bodies.response)}`)
  if (flow.messages.length > 0) {
    const shown = flow.messages.slice(-MAX_MESSAGES)
    lines.push('', `Messages (${flow.messages.length} total, the newest ${shown.length}):`)
    for (const message of shown) {
      const direction = message.direction === 'up' ? 'up' : 'down'
      const cut = message.truncated ? ' (cut)' : ''
      lines.push(`  ${direction} #${message.seq} ${message.kind} ${formatBytes(message.bytes)}${cut} ${message.text.slice(0, 400)}`)
    }
  }
  lines.push('', ...formatTrace(flow.ruleTrace))
  return redactSecrets(lines.join('\n'))
}

function formatCertificate(ca: NetworkCertificateInfo | null): string {
  if (!ca) return 'Certificate: not created yet; it is created when capture starts.'
  const where = ca.trusted
    ? ca.trustStore === 'user'
      ? 'the current user store'
      : ca.trustStore === 'machine'
        ? 'the local machine store'
        : ca.trustStore === 'login'
          ? 'the login keychain'
          : ca.trustStore === 'nss'
            ? 'the user NSS store'
            : 'the system store'
    : null
  const trust = where ? `trusted (${where})` : 'not trusted — it is in neither this account\'s nor the machine\'s trust store'
  return `Certificate: ${ca.subject} · SHA-256 ${ca.fingerprint} · ${trust} · valid until ${formatTime(ca.notAfter).slice(0, 10)}`
}

function formatStatus(status: NetworkStatus): string {
  const lines: string[] = []
  lines.push(
    status.state === 'running'
      ? 'Network capture: running'
      : status.state === 'starting'
        ? 'Network capture: starting'
        : status.state === 'failed'
          ? 'Network capture: failed'
          : 'Network capture: stopped'
  )
  if (status.error) lines.push(`Error: ${status.error}`)
  lines.push(...formatEngine(status))
  if (status.proxy) lines.push(`Proxy: ${status.proxy.host}:${status.proxy.port} (loopback only)`)
  lines.push(`Roar's browser: ${status.browserProxied ? 'routed through the proxy' : 'not routed through the proxy'}`)
  lines.push(
    `System proxy: ${status.systemProxy.enabled ? `on${status.systemProxy.detail ? ` (${status.systemProxy.detail})` : ''}` : status.systemProxy.supported ? 'off' : 'not supported on this platform'}${status.systemProxy.error ? ` — ${status.systemProxy.error}` : ''}`
  )
  lines.push(formatCertificate(status.ca))
  if (status.ca && !status.ca.trusted) lines.push(`  ${status.ca.installHint}`)
  const capture = status.capture
  lines.push(
    `Capture: ${capture.sessionName ? `session ${JSON.stringify(capture.sessionName)} (${capture.sessionId})` : 'no session'}${capture.startedAt !== null ? ` since ${formatTime(capture.startedAt)}` : ''} · ${capture.flows} flow${capture.flows === 1 ? '' : 's'} · ${formatBytes(capture.bytes)} on disk${capture.dropped > 0 ? ` · ${capture.dropped} dropped at a limit` : ''}`
  )
  if (status.liveCapture) {
    const live = status.liveCapture
    lines.push(
      `Live packet capture: ${live.active ? 'recording' : live.files > 0 ? 'stopped' : 'not started'} · ${live.files} file${live.files === 1 ? '' : 's'} · ${live.packets} packets · ${formatBytes(live.bytes)}${live.drops > 0 ? ` · ${live.drops} dropped` : ''}`
    )
  }
  lines.push(`Rules: ${status.rules} enabled`)
  lines.push(`Waiting at breakpoints: ${status.paused}`)
  lines.push(`Agent access: ${status.agent ? 'on' : 'off (Settings → Network → Agent)'}`)
  lines.push(`Limits: ${status.limits.maxFlows} flows · ${formatBytes(status.limits.maxBodyBytes)} per body · ${formatBytes(status.limits.maxTotalBytes)} total`)
  return lines.join('\n')
}

/** The engine serving capture, what it can see, and the helper as an installed component. */
function formatEngine(status: NetworkStatus): string[] {
  const lines: string[] = []
  const engine = status.engine
  const transparent = Boolean(engine?.active && engine.interface)
  if (engine?.active) {
    const who = engine.kind === 'helper' ? 'the network helper' : 'the per-account engine'
    lines.push(
      `Engine: ${who}${engine.version ? ` ${engine.version}` : ''} · ${transparent ? `transparent interception through ${engine.interface}` : 'proxy mode'} · ${engine.connected ? 'connected' : 'reconnecting'} · ${engine.flows} flow${engine.flows === 1 ? '' : 's'} since it started`
    )
    lines.push(
      transparent
        ? "Sees: every application's TCP, UDP, DNS and QUIC, whatever its proxy settings; HTTPS and HTTP/3 decrypted where the client trusts Roar (Roar's browser and the Chrome Roar starts always do; Roar's own AI providers are always relayed whole); other QUIC as metadata only."
        : 'Sees: only applications that use the proxy (Roar\'s browser when routed, the system when the system proxy is on, anything pointed at it). DNS, QUIC and other TCP/UDP are not seen in proxy mode.'
    )
  } else if (status.state === 'running') {
    lines.push('Engine: none is serving, so nothing is being captured.')
  }
  const helper = status.helper
  if (helper.installed) {
    lines.push(
      `Network helper: installed · ${helper.connected ? 'connected' : 'not connected'}${helper.version ? ` · version ${helper.version}` : ''}${helper.compatibility && helper.compatibility !== 'compatible' ? ` (${helper.compatibility})` : ''}${helper.systemTrust === null ? '' : helper.systemTrust ? ' · Roar trusted machine-wide' : ' · Roar not trusted machine-wide'}`
    )
  } else {
    lines.push(`Network helper: not installed${helper.bundled ? ' (the user can install it from the Network panel → Setup for transparent interception)' : ''}`)
  }
  if (helper.remedy) lines.push(`  ${helper.remedy}`)
  return lines
}

function formatDiagnostics(diagnostics: NetworkDiagnostic[]): string {
  if (diagnostics.length === 0) return 'No diagnostics have been recorded.'
  const newest = [...diagnostics].reverse().slice(0, 10)
  const lines = [`Recent diagnostics (newest first; ${diagnostics.length} recorded):`]
  for (const entry of newest) {
    const host = entry.host ? ` ${entry.host}` : ''
    lines.push(`  [${entry.severity}] ${entry.kind}${host}: ${entry.message}${entry.detail ? ` — ${entry.detail}` : ''}`)
  }
  return redactSecrets(lines.join('\n'))
}

function describeMatch(match: NetworkRuleMatch): string {
  const parts: string[] = []
  if (match.methods?.length) parts.push(`methods ${match.methods.join(', ')}`)
  if (match.url) parts.push(`url ${match.url}`)
  if (match.hosts?.length) parts.push(`hosts ${match.hosts.join(', ')}`)
  if (match.header) parts.push(`header ${match.header.name}${match.header.value ? ` matching ${match.header.value}` : ' present'}`)
  if (match.status?.length) parts.push(`status ${match.status.join(', ')}`)
  if (match.bodyContains !== undefined) parts.push(`body contains ${JSON.stringify(match.bodyContains.slice(0, 120))}`)
  if (match.protocols?.length) parts.push(`protocols ${match.protocols.join(', ')}`)
  return parts.length > 0 ? parts.join(' · ') : 'every exchange (no conditions)'
}

function describeAction(action: NetworkRuleAction): string {
  switch (action.type) {
    case 'set_header':
      // A credential value is never echoed back, not even the one the agent wrote.
      return `set header ${action.name}=${isCredentialHeader(action.name) ? '(hidden)' : JSON.stringify(action.value.slice(0, 80))}`
    case 'remove_header':
      return `remove header ${action.name}`
    case 'rewrite_url':
      return `rewrite the address to ${maskUrl(action.url)}`
    case 'redirect':
      return action.status === undefined ? `redirect the connection to ${action.to}` : `redirect ${action.status} to ${maskUrl(action.to)}`
    case 'block':
      return `block${action.reason ? ` (${action.reason.slice(0, 80)})` : ''}`
    case 'abort':
      return 'abort the connection'
    case 'mock':
      return `mock ${action.status}${action.mimeType ? ` ${action.mimeType}` : ''}${action.body !== undefined ? ` with ${action.body.length} characters` : ''}`
    case 'delay':
      return `delay ${action.ms} ms`
    case 'set_body':
      return `replace the body with ${action.body.length} characters${action.mimeType ? ` (${action.mimeType})` : ''}`
    case 'breakpoint':
      return 'pause at a breakpoint'
    case 'passthrough':
      return 'pass the connection through without decryption'
  }
}

/**
 * What a rule could do that a person has to decide: send a request somewhere
 * the client did not address it, or attach a credential to it. A rule like that
 * is the agent choosing where traffic and its credentials go, so the agent may
 * only save one with the person's approval. Empty when the rule is safe to save.
 */
export function ruleApprovalRisks(draft: NetworkRuleDraft): string[] {
  const risks: string[] = []
  for (const action of draft.actions) {
    if (action.type === 'rewrite_url') risks.push(`Sends matching requests to ${maskUrl(action.url)} instead of where they were addressed, with their headers and credentials.`)
    else if (action.type === 'redirect') risks.push(`Redirects matching requests to ${maskUrl(action.to)}, so the client follows it to that address.`)
    else if (action.type === 'set_header' && isCredentialHeader(action.name)) risks.push(`Attaches the credential header ${action.name.toLowerCase()} to matching requests.`)
  }
  return [...new Set(risks)]
}

function formatRule(rule: NetworkRule): string {
  const flags = [rule.enabled ? 'enabled' : 'disabled', rule.stage]
  if (rule.stop) flags.push('stops later rules')
  return `#${rule.order} ${rule.id} ${JSON.stringify(rule.name)} · ${flags.join(' · ')}\n  match: ${describeMatch(rule.match)}\n  do: ${rule.actions.map(describeAction).join('; ')}`
}

function formatDraft(draft: NetworkRuleDraft): string {
  const flags = [draft.enabled === false ? 'disabled' : 'enabled', draft.stage]
  if (draft.stop) flags.push('stops later rules')
  return `${JSON.stringify(draft.name)} · ${flags.join(' · ')}\n  match: ${describeMatch(draft.match)}\n  do: ${draft.actions.map(describeAction).join('; ')}`
}

function formatRuleState(state: NetworkRuleState): string {
  const enabled = state.rules.filter((rule) => rule.enabled).length
  const lines = [`Rules version ${state.version}: ${state.rules.length} rule${state.rules.length === 1 ? '' : 's'} (${enabled} enabled), in the order they run.`]
  if (state.rules.length === 0) lines.push('No rules are defined. Create one with network_rules action create.')
  for (const rule of state.rules) lines.push('', formatRule(rule))
  if (state.history.length > 0) lines.push('', `${state.history.length} saved version${state.history.length === 1 ? '' : 's'} are kept (network_rules action history).`)
  return redactSecrets(lines.join('\n'))
}

function formatBreakpoint(held: NetworkBreakpoint): string {
  const status = held.status !== undefined ? ` → ${held.status}` : ''
  const lines = [
    `${held.id} · flow ${held.flowId} · ${held.method} ${held.url}${status} · ${held.stage} stage · expires in ${formatRemaining(held.expiresAt)} (${formatTime(held.expiresAt)})`
  ]
  if (held.reason) lines.push(`  rule: ${held.reason}`)
  lines.push('  headers:', ...held.headers.map((header) => `    ${header.name}: ${header.value}`))
  if (held.body !== null) lines.push(`  body${held.bodyTruncated ? ' (preview, cut)' : ''}: ${held.body.slice(0, MAX_BREAKPOINT_BODY)}`)
  return redactSecrets(lines.join('\n'))
}

function sessionLine(session: { id: string; name: string; startedAt: number; endedAt: number | null; flows: number; bytes: number }): string {
  return `${session.id} ${JSON.stringify(session.name)} · ${formatTime(session.startedAt)} → ${session.endedAt === null ? 'now' : formatTime(session.endedAt)} · ${session.flows} flows · ${formatBytes(session.bytes)}`
}

/** What a send did with credentials and where it went, for the agent's report. */
function formatSendSecurity(security: NetworkSendSecurity): string[] {
  const lines = ['Security:']
  if (security.originChanged) lines.push(`  Origin changed: ${security.baselineOrigin} → ${security.finalOrigin}`)
  else lines.push(`  Origin: ${security.finalOrigin}`)
  const destination = `${security.destinationClass}${security.pinnedAddress ? ` · connected to ${security.pinnedAddress}` : ''}`
  lines.push(`  Destination: ${destination}`)
  if (security.credentialHeaders.length === 0) {
    lines.push(`  Credentials: none${security.credentialPolicy ? ` (policy ${security.credentialPolicy})` : ''}`)
  } else {
    const policy = security.credentialPolicy ? ` · policy ${security.credentialPolicy}` : ''
    const source =
      security.credentialSource === 'stored'
        ? 'from the captured request'
        : security.credentialSource === 'explicit'
          ? 'supplied with this send'
          : security.credentialSource === 'rule'
            ? 'added or changed by a network rule'
            : 'source unknown'
    lines.push(`  Credentials: ${security.credentialHeaders.join(', ')} · ${source}${policy}`)
  }
  lines.push(`  Approval: ${security.approval}`)
  if (security.redirectChain.length > 1) lines.push(`  Redirect chain: ${security.redirectChain.join(' → ')}`)
  if (security.executor) {
    lines.push(
      `  Enforced by: ${security.executor === 'daemon' ? "Roar's network daemon (planned, token-verified and re-resolved before connecting)" : "Roar's own process (no network daemon is serving)"}`
    )
  }
  return lines
}

/**
 * The next step for a refused send. The message the service raises already says
 * what happened; this says what the agent can do about it, without inviting it
 * to route around the person's decision.
 */
function sendRefusalGuidance(error: NetworkServiceError): string {
  const headers = error.detail.credentialHeaders?.length ? error.detail.credentialHeaders.join(', ') : 'credential-shaped headers'
  switch (error.code) {
    case 'E_SEND_POLICY_REQUIRED':
      return `The request carries ${headers} and goes from ${error.detail.baselineOrigin ?? 'its origin'} to ${error.detail.finalOrigin ?? 'another origin'}. Nothing was sent. Choose credential_policy: preserve with credential_justification (the person must approve), omit (send without them), or replace with replacement_headers. Do not guess which one is right — preserve only when the destination is the same service, omit when the credentials are not the destination's.`
    case 'E_SEND_BLOCKED':
      return `${error.detail.destinationClass ? `The destination is ${error.detail.destinationClass}, which the send policy does not allow — if it was public when the send was decided, the host has since moved to this address. ` : ''}Nothing was sent. Choose a destination that is reachable under the policy, or ask the person to allow it in Settings → Network → Sending requests. Do not retry the same host hoping its address changes back.`
    case 'E_SEND_DNS':
      return 'The host did not resolve, so nothing was sent. Check the address; do not substitute an IP address you have not been given.'
    case 'E_APPROVAL_INVALID':
      return 'The approval no longer matched the request — it expired, was already used, or the request changed after the person saw it — so nothing was sent. Send the request again unchanged if it is still needed; the person will be asked again.'
    case 'E_APPROVAL_DENIED':
      return 'The person declined this send. It was not sent, and there is no approval to reuse. Ask them directly if you believe it should go ahead; do not retry the same request or try to reach the destination another way.'
    case 'E_APPROVAL_TIMEOUT':
      return 'Nobody answered the approval in time, so the request was refused and not sent. Ask again only when someone is present to approve it.'
    case 'E_APPROVAL_UNAVAILABLE':
      return 'A Roar window has to be open for the person to approve this send, and none was available. Tell them to open Roar and ask again.'
    default:
      return 'Nothing was sent.'
  }
}

function liveCaptureLine(capture: NetworkLiveCapture): string {
  const state = capture.active ? 'recording' : capture.endedAt ? `ended ${formatTime(capture.endedAt)}` : 'closed'
  const recovered = capture.recovered ? ' · recovered after an unclean stop' : ''
  return `${capture.id} ${JSON.stringify(capture.name)} · ${state} · ${capture.packets} packets · ${formatBytes(capture.bytes)} · ${capture.drops} dropped${recovered}`
}

function capturePacketLine(packet: NetworkCapturePacket): string {
  const tuple = `${packet.source || '?'}:${packet.sourcePort} → ${packet.destination || '?'}:${packet.destinationPort}`
  const dns = packet.dns
    ? ` · DNS ${packet.dns.qtype} ${packet.dns.qname} ${packet.dns.rcode}${packet.dns.answers.length > 0 ? ` [${packet.dns.answers.join(', ')}]` : ''}`
    : ''
  const quic = packet.quic ? ` · QUIC v${packet.quic.version} dcid ${packet.quic.dcid}` : ''
  const flags = packet.flags?.length ? ` · ${packet.flags.join('/')}` : ''
  const process = packet.pid ? ` · pid ${packet.pid}` : ''
  const flows = packet.flowIds.length > 0 ? ` · flows ${packet.flowIds.join(', ')}` : ''
  return `#${packet.index} ${formatTime(packet.at)} ${packet.direction} ${packet.protocol || packet.transport || 'raw'} ${tuple} ${formatBytes(packet.length)}${flags}${dns}${quic}${process}${flows}`
}

function formatCapturePackets(page: NetworkCapturePage, limit: number): string {
  if (page.packets.length === 0) {
    return `No packets matched (the daemon decoded ${page.scanned} packet${page.scanned === 1 ? '' : 's'}).`
  }
  const lines = [`Packets (${page.packets.length}${page.done ? '' : ', more available'}; ${page.scanned} decoded):`]
  for (const packet of page.packets.slice(0, limit)) lines.push(`  ${capturePacketLine(packet)}`)
  if (!page.done) lines.push(`  … next offset ${page.nextOffset}`)
  return lines.join('\n')
}

function packetLine(summary: NetworkPacketSummary): string {
  return `${summary.id} ${JSON.stringify(summary.name)} · ${summary.format} · ${summary.packets} packets · ${formatBytes(summary.bytes)} · ${formatTime(summary.firstAt)} → ${formatTime(summary.lastAt)} · ${summary.connections} connections · ${summary.correlatedFlows} correlated flows${summary.truncated ? ' · cut at the import limit' : ''}`
}

function formatPacketCapture(capture: NetworkPacketCapture, limit: number): string {
  const { summary, connections } = capture
  const lines = [packetLine(summary), '', `Connections (${connections.length} total${connections.length > limit ? `, the first ${limit} shown` : ''}):`]
  for (const connection of connections.slice(0, limit)) {
    const rtt = connection.rttMs === null ? 'RTT -' : `RTT ${connection.rttMs.toFixed(1)} ms`
    const flags = `SYN ${connection.syn} · FIN ${connection.fin} · RST ${connection.reset}`
    const flows = connection.flowIds.length > 0 ? ` · flows ${connection.flowIds.join(', ')}` : ''
    lines.push(`  ${connection.key} · ${connection.packets} packets · ${formatBytes(connection.bytes)} · ${rtt} · ${flags}${flows}`)
  }
  if (connections.length > limit) lines.push(`  … ${connections.length - limit} more connections; raise limit to see more (at most ${MAX_PACKET_CONNECTIONS}).`)
  return lines.join('\n')
}

/* ───────────── The tools ───────────── */

function mapAction(action: z.infer<typeof ruleActionInput>): NetworkRuleAction {
  switch (action.type) {
    case 'set_header':
      return { type: 'set_header', name: action.name, value: action.value }
    case 'remove_header':
      return { type: 'remove_header', name: action.name }
    case 'rewrite_url':
      return { type: 'rewrite_url', url: action.url }
    case 'redirect':
      return { type: 'redirect', to: action.to, ...(action.status !== undefined ? { status: action.status } : {}) }
    case 'block':
      return { type: 'block', ...(action.reason !== undefined ? { reason: action.reason } : {}) }
    case 'abort':
      return { type: 'abort' }
    case 'mock':
      return {
        type: 'mock',
        status: action.status,
        ...(action.headers ? { headers: action.headers } : {}),
        ...(action.body !== undefined ? { body: action.body } : {}),
        ...(action.mime_type ? { mimeType: action.mime_type } : {})
      }
    case 'delay':
      return { type: 'delay', ms: action.ms }
    case 'set_body':
      return { type: 'set_body', body: action.body, ...(action.mime_type ? { mimeType: action.mime_type } : {}) }
    case 'breakpoint':
      return { type: 'breakpoint' }
    case 'passthrough':
      return { type: 'passthrough' }
  }
}

/** The complete draft a create, update or validate needs; every part is explicit. */
function draftFrom(args: z.infer<typeof networkInputs.network_rules>): NetworkRuleDraft {
  if (!args.name) throw new NetworkServiceError('create and update need the rule name (name).')
  if (!args.stage) throw new NetworkServiceError('create and update need the stage: request or response.')
  if (!args.match) throw new NetworkServiceError('create and update need match. Pass {} only when the rule should match every exchange.')
  if (!args.actions || args.actions.length === 0) throw new NetworkServiceError('create and update need at least one action.')
  const match: NetworkRuleMatch = {
    ...(args.match.methods ? { methods: args.match.methods } : {}),
    ...(args.match.url !== undefined ? { url: args.match.url } : {}),
    ...(args.match.hosts ? { hosts: args.match.hosts } : {}),
    ...(args.match.header
      ? { header: { name: args.match.header.name, ...(args.match.header.value !== undefined ? { value: args.match.header.value } : {}) } }
      : {}),
    ...(args.match.status ? { status: args.match.status } : {}),
    ...(args.match.body_contains !== undefined ? { bodyContains: args.match.body_contains } : {}),
    ...(args.match.protocols ? { protocols: args.match.protocols } : {})
  }
  return {
    name: args.name,
    stage: args.stage,
    match,
    actions: args.actions.map(mapAction),
    ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
    ...(args.order !== undefined ? { order: args.order } : {}),
    ...(args.stop !== undefined ? { stop: args.stop } : {})
  }
}

export class NetworkTools {
  constructor(private readonly access: NetworkAccess) {}

  enabled(): boolean {
    return this.access.settings().enabled
  }

  private get service(): NetworkService {
    return this.access.service
  }

  async run(name: NetworkToolName, input: unknown, context: NetworkToolContext): Promise<NetworkOutcome> {
    if (!this.enabled()) return { output: 'The network tools are turned off for the agent in Settings → Network.', isError: true }
    try {
      return await this.dispatch(name, input, context)
    } catch (error) {
      if (error instanceof NetworkServiceError) return { output: error.message, isError: true }
      return { output: `The network environment could not do this: ${error instanceof Error ? error.message : String(error)}`, isError: true }
    }
  }

  private async dispatch(name: NetworkToolName, input: unknown, context: NetworkToolContext): Promise<NetworkOutcome> {
    switch (name) {
      case 'network_status':
        return await this.status()
      case 'network_capture':
        return await this.capture(input as z.infer<typeof networkInputs.network_capture>)
      case 'network_flows':
        return this.flows(input as z.infer<typeof networkInputs.network_flows>)
      case 'network_body':
        return await this.body(input as z.infer<typeof networkInputs.network_body>, context)
      case 'network_send':
        return await this.send(input as z.infer<typeof networkInputs.network_send>)
      case 'network_compare':
        return await this.compare(input as z.infer<typeof networkInputs.network_compare>)
      case 'network_rules':
        return await this.rules(input as z.infer<typeof networkInputs.network_rules>, context)
      case 'network_breakpoints':
        return this.breakpoints(input as z.infer<typeof networkInputs.network_breakpoints>)
      case 'network_packets':
        return await this.packets(input as z.infer<typeof networkInputs.network_packets>)
    }
    return { output: `Unknown network tool ${String(name)}`, isError: true }
  }

  private async status(): Promise<NetworkOutcome> {
    const status = await this.service.status()
    const lines = [formatStatus(status), '', formatDiagnostics(this.service.diagnostics())]
    if (status.state !== 'running') lines.push('', 'Capture is not running. Start it with network_capture action start.')
    return { output: lines.join('\n'), isError: false }
  }

  private async capture(args: z.infer<typeof networkInputs.network_capture>): Promise<NetworkOutcome> {
    switch (args.action) {
      case 'start': {
        const status = await this.service.start()
        return { output: `Network capture started.\n\n${formatStatus(status)}`, isError: false }
      }
      case 'stop': {
        const status = await this.service.stop()
        return { output: `Network capture stopped. Captured flows are kept.\n\n${formatStatus(status)}`, isError: false }
      }
      case 'new_session': {
        const session = await this.service.startSession(args.name?.trim() || undefined)
        return { output: `Started session ${JSON.stringify(session.name)} (${session.id}). The previous session ended; its flows are kept.`, isError: false }
      }
      case 'sessions': {
        const sessions = this.service.sessions()
        if (sessions.length === 0) return { output: 'No capture sessions yet. One starts when capture starts.', isError: false }
        return { output: ['Sessions (newest first):', ...sessions.map(sessionLine)].join('\n'), isError: false }
      }
      case 'delete_session': {
        if (!args.session_id) throw new NetworkServiceError('delete_session needs session_id.')
        if (args.confirm !== true) {
          throw new NetworkServiceError(`Deleting session ${args.session_id} removes its flows. Pass confirm: true to do it.`)
        }
        const result = await this.service.deleteSession(args.session_id)
        return { output: `Deleted session ${args.session_id} and ${result.removed} flow${result.removed === 1 ? '' : 's'}.`, isError: false }
      }
      case 'clear': {
        if (args.session_id === undefined && args.confirm !== true) {
          throw new NetworkServiceError('Clearing every session removes all captured flows. Pass session_id to clear one session, or confirm: true to clear every session.')
        }
        const result = await this.service.clearFlows(args.session_id)
        return {
          output: `Removed ${result.removed} flow${result.removed === 1 ? '' : 's'}${args.session_id ? ` from session ${args.session_id}` : ' from every session'}.`,
          isError: false
        }
      }
      case 'export_har': {
        const result = await this.service.exportHar(args.session_id ? { sessionId: args.session_id } : {})
        return { output: `Wrote ${result.flows} flow${result.flows === 1 ? '' : 's'} to ${result.path}. Credential-shaped values are hidden in the file.`, isError: false }
      }
      case 'start_live': {
        const captures = await this.service.startLiveCapture(args.lan === undefined ? {} : { lan: args.lan })
        const body = captures.length === 0 ? 'No files written yet; the first packet creates one.' : captures.map(liveCaptureLine).join('\n')
        return { output: `Live packet capture started.\n\n${body}`, isError: false }
      }
      case 'stop_live': {
        const captures = await this.service.stopLiveCapture()
        const file = captures.find((capture) => capture.active) ?? captures[0]
        return { output: `Live packet capture stopped${file ? `; the most recent file is ${file.id} (${file.packets} packets)` : ''}.`, isError: false }
      }
      case 'list_captures': {
        const captures = this.service.liveCaptures()
        if (captures.length === 0) {
          return { output: 'No live captures. network_capture action start_live records the tunnel through the privileged daemon.', isError: false }
        }
        return { output: ['Live captures (newest first):', ...captures.map(liveCaptureLine)].join('\n'), isError: false }
      }
      case 'read_capture': {
        if (!args.capture_id) throw new NetworkServiceError('read_capture needs capture_id from list_captures.')
        const page = await this.service.capturePackets(args.capture_id, {
          ...(args.protocol ? { protocol: args.protocol } : {}),
          ...(args.transport ? { transport: args.transport } : {}),
          ...(args.address ? { address: args.address } : {}),
          ...(args.port ? { port: args.port } : {}),
          ...(args.direction ? { direction: args.direction } : {}),
          ...(args.flow_id ? { flowId: args.flow_id } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          limit: Math.min(args.limit ?? 100, 500)
        })
        return { output: formatCapturePackets(page, args.limit ?? 100), isError: false }
      }
      case 'export_capture': {
        if (!args.capture_id) throw new NetworkServiceError('export_capture needs capture_id from list_captures.')
        const result = await this.service.exportLiveCapture(args.capture_id)
        return { output: `Wrote ${formatBytes(result.bytes)} of pcapng to ${result.path}.`, isError: false }
      }
    }
  }

  private flows(args: z.infer<typeof networkInputs.network_flows>): NetworkOutcome {
    if (args.flow_id) return { output: formatDetail(this.service.detail(args.flow_id)), isError: false }
    const query: NetworkFlowQuery = {
      ...(args.search ? { search: args.search } : {}),
      ...(args.methods?.length ? { methods: args.methods } : {}),
      ...(args.status ? { status: args.status } : {}),
      ...(args.host ? { host: args.host } : {}),
      ...(args.since !== undefined ? { since: args.since } : {}),
      ...(args.session_id ? { sessionId: args.session_id } : {}),
      ...(args.tab_id ? { tabId: args.tab_id } : {}),
      ...(args.changed !== undefined ? { changed: args.changed } : {}),
      ...(args.protocol ? { protocol: args.protocol } : {}),
      ...(args.transport ? { transport: args.transport } : {}),
      ...(args.source ? { source: args.source } : {}),
      ...(args.pid !== undefined ? { pid: args.pid } : {}),
      ...(args.capture_id ? { captureId: args.capture_id } : {}),
      limit: Math.min(args.limit ?? DEFAULT_FLOWS, MAX_FLOWS)
    }
    const page = this.service.listFlows(query)
    if (page.flows.length === 0) {
      return {
        output: 'No flows match this query. Check network_status: capture may be stopped, the flows may belong to another session, or they may be older than the history limit.',
        isError: false
      }
    }
    const shown = page.total > page.flows.length ? `the newest ${page.flows.length} of ${page.total} matching flows, oldest first` : `${page.total} matching flow${page.total === 1 ? '' : 's'}, oldest first`
    const lines = [`Showing ${shown}. Latest sequence: ${page.latest}.`, ...page.flows.map(flowLine)]
    lines.push('', 'Read one with network_flows flow_id; read a body with network_body; compare two with network_compare.')
    return { output: lines.join('\n'), isError: false }
  }

  private async body(args: z.infer<typeof networkInputs.network_body>, context: NetworkToolContext): Promise<NetworkOutcome> {
    // Leave room for the header and the continuation note inside the result budget.
    const requested = args.length ?? Math.min(DEFAULT_BODY_BYTES, Math.max(1_000, context.resultLimit - 1_000))
    const length = Math.min(requested, MAX_BODY_BYTES)
    const request: NetworkBodyRequest = {
      flowId: args.flow_id,
      part: args.part,
      ...(args.offset !== undefined ? { offset: args.offset } : {}),
      length
    }
    const result = await this.service.body(request)
    const header = `${result.flowId} ${result.part} body: bytes ${result.offset}–${result.offset + result.length} of ${result.total}${result.truncated ? ' (cut or more remains)' : ''} · ${result.contentType ?? 'unknown type'}${result.encoding ? ` · ${result.encoding}` : ''}${result.redacted ? ' · credential-shaped values hidden' : ''}`
    const more = result.offset + result.length < result.total
    const next = more ? `\n\n[Read more with offset: ${result.offset + result.length}.]` : ''
    if (result.text !== null) return { output: `${header}\n\n${result.text}${next}`, isError: false }
    if (result.base64 !== null) {
      if (result.length > MAX_BINARY_PREVIEW) {
        return {
          output: `${header}\n\nThe body is binary (${formatBytes(result.total)}). Request a range of at most ${MAX_BINARY_PREVIEW} bytes to see it as base64, or export the flows as HAR.${next}`,
          isError: false
        }
      }
      return { output: `${header}\n\n${result.base64}${next}`, isError: false }
    }
    return { output: `${header}\n\n(no body)`, isError: false }
  }

  private async send(args: z.infer<typeof networkInputs.network_send>): Promise<NetworkOutcome> {
    const request: NetworkSendRequest = {
      ...(args.method ? { method: args.method } : {}),
      ...(args.url ? { url: args.url } : {}),
      ...(args.headers ? { headers: args.headers } : {}),
      ...(args.body !== undefined ? { body: args.body } : {}),
      ...(args.body_base64 !== undefined ? { bodyBase64: args.body_base64 } : {}),
      ...(args.apply_rules !== undefined ? { applyRules: args.apply_rules } : {}),
      ...(args.replay_of ? { replayOf: args.replay_of } : {}),
      ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
      ...(args.credential_policy ? { credentialPolicy: args.credential_policy } : {}),
      ...(args.credential_justification ? { credentialJustification: args.credential_justification } : {}),
      ...(args.replacement_headers ? { replacementHeaders: args.replacement_headers } : {}),
      ...(args.redirect_policy ? { redirectPolicy: args.redirect_policy } : {}),
      ...(args.redirect_credential_policy ? { redirectCredentialPolicy: args.redirect_credential_policy } : {})
    }
    let result: Awaited<ReturnType<NetworkService['send']>>
    try {
      result = await this.service.send(request)
    } catch (error) {
      if (!(error instanceof NetworkServiceError) || error.code === null) throw error
      throw new NetworkServiceError(`${error.message}\n\n${sendRefusalGuidance(error)}`, error.code, error.detail)
    }
    const what = args.url ?? (args.replay_of ? `replay of ${args.replay_of}` : 'request')
    const lines = [
      `Sent ${args.method ?? 'request'} to ${what} → ${result.status} ${result.statusText} in ${formatDuration(result.durationMs)}${result.mocked ? ' (answered by a rule)' : ''}${result.rules.length > 0 ? ` · rules: ${result.rules.join(', ')}` : ''}`,
      `Flow: ${result.flowId}`,
      `Body: ${bodyInfo(result.body)}`,
      '',
      'Response headers:',
      ...headerLines(result.headers)
    ]
    if (result.security) lines.push('', ...formatSendSecurity(result.security))
    else lines.push('', 'Security: a rule answered, so nothing left Roar and no credentials were sent.')
    if (result.preview) lines.push('', 'Response preview:', result.preview)
    return { output: redactSecrets(lines.join('\n')), isError: false }
  }

  private async compare(args: z.infer<typeof networkInputs.network_compare>): Promise<NetworkOutcome> {
    const result = await this.service.compare(args.a, args.b)
    const lines = [`Comparing ${result.a} and ${result.b}`]
    lines.push(`Status: ${result.status.a ?? 'pending'} → ${result.status.b ?? 'pending'} (${result.status.same ? 'same' : 'different'})`)
    const differing = result.headers.filter((header) => !header.same)
    if (differing.length === 0) lines.push(`Headers: ${result.headers.length} compared, none differ.`)
    else {
      lines.push(`Headers that differ (${differing.length} of ${result.headers.length}):`)
      for (const header of differing) {
        const a = header.a.length > 0 ? header.a.join(', ') : '(absent)'
        const b = header.b.length > 0 ? header.b.join(', ') : '(absent)'
        lines.push(`  ${header.name}: ${a} → ${b}`)
      }
    }
    lines.push(`Body: ${result.body.same ? 'same' : 'different'} — ${result.body.note}`)
    lines.push(`Timing: ${formatDuration(result.timing.a)} → ${formatDuration(result.timing.b)}`)
    lines.push(`Note: ${result.note}`)
    return { output: redactSecrets(lines.join('\n')), isError: false }
  }

  /**
   * Holds a rule that can redirect traffic or attach credentials until the
   * person approves it. Returns the refusal to report, or null when the rule
   * may be saved.
   *
   * Scope (a confirmed decision): the gate covers `create` and `update`, the
   * only actions that write a rule's content. `enable` and `restore` do not
   * ask: they bring back a rule that already exists — written by the person,
   * or approved by them when the agent saved it — and add no content of the
   * agent's own.
   */
  private async approveRule(verb: 'Create' | 'Update', draft: NetworkRuleDraft, context: NetworkToolContext): Promise<NetworkOutcome | null> {
    const risks = ruleApprovalRisks(draft)
    if (risks.length === 0) return null
    const what = verb === 'Create' ? 'created' : 'updated'
    if (!context.approve) {
      return {
        output: `The rule was not ${what}: it can redirect requests or attach credentials, which needs the person's approval, and no one can approve it here. Ask the person to create it in Roar's Network rules instead.`,
        isError: true
      }
    }
    const answer = await context.approve({
      tool: 'network',
      command: `${verb} network rule ${formatDraft(draft)}`,
      cwd: `Roar network rules · version ${this.service.ruleState().version}`,
      risks
    })
    if (answer.approved) return null
    return {
      output: `The rule was not ${what}: ${answer.reason ?? 'the person did not approve it'}. Nothing changed. Do not recreate it another way; ask the person what they want.`,
      isError: true
    }
  }

  private async rules(args: z.infer<typeof networkInputs.network_rules>, context: NetworkToolContext): Promise<NetworkOutcome> {
    switch (args.action) {
      case 'list':
        return { output: formatRuleState(this.service.ruleState()), isError: false }
      case 'history': {
        const state = this.service.ruleState()
        if (state.history.length === 0) return { output: `Rules are at version ${state.version}; no earlier versions are kept.`, isError: false }
        const newest = [...state.history].reverse()
        const lines = [`Rules are at version ${state.version}. Saved versions (newest first):`]
        for (const revision of newest.slice(0, 20)) {
          lines.push(`  v${revision.version} · ${formatTime(revision.at)} · ${revision.rules.length} rules · ${revision.note || '(no note)'}`)
        }
        if (newest.length > 20) lines.push(`  … ${newest.length - 20} older versions.`)
        lines.push('Restore one with network_rules action restore, version N.')
        return { output: redactSecrets(lines.join('\n')), isError: false }
      }
      case 'validate': {
        const validation = this.service.validateRule(draftFrom(args))
        return validation.valid && validation.rule
          ? { output: `The rule is valid and would be saved as:\n${formatDraft(validation.rule)}`, isError: false }
          : { output: `The rule is not valid: ${validation.error}`, isError: true }
      }
      case 'create': {
        const draft = draftFrom(args)
        const refused = await this.approveRule('Create', draft, context)
        if (refused) return refused
        const rule = await this.service.createRule(draft, args.note)
        return { output: `Created rule ${rule.id} at version ${this.service.ruleState().version}. It takes effect immediately.\n\n${formatRule(rule)}`, isError: false }
      }
      case 'update': {
        if (!args.rule_id) throw new NetworkServiceError('update needs rule_id.')
        const draft = draftFrom(args)
        const refused = await this.approveRule('Update', draft, context)
        if (refused) return refused
        const rule = await this.service.updateRule(args.rule_id, draft, args.note)
        return { output: `Updated rule ${rule.id} at version ${this.service.ruleState().version}. It takes effect immediately.\n\n${formatRule(rule)}`, isError: false }
      }
      // Enabling or restoring brings back rules that already exist; neither asks
      // for approval (see approveRule for why).
      case 'enable':
      case 'disable': {
        if (!args.rule_id) throw new NetworkServiceError(`${args.action} needs rule_id.`)
        const rule = await this.service.setRuleEnabled(args.rule_id, args.action === 'enable')
        return { output: `${rule.enabled ? 'Enabled' : 'Disabled'} rule ${rule.id} at version ${this.service.ruleState().version}.\n\n${formatRule(rule)}`, isError: false }
      }
      case 'remove': {
        if (!args.rule_id) throw new NetworkServiceError('remove needs rule_id.')
        const removed = await this.service.removeRule(args.rule_id, args.note)
        return removed
          ? { output: `Removed rule ${args.rule_id} at version ${this.service.ruleState().version}. Earlier versions are kept (network_rules action history).`, isError: false }
          : { output: `There is no rule ${args.rule_id}; nothing was removed.`, isError: true }
      }
      case 'restore': {
        if (args.version === undefined) throw new NetworkServiceError('restore needs version.')
        const state = await this.service.restoreRules(args.version)
        return { output: `Restored the rules of version ${args.version} as version ${state.version}.\n\n${formatRuleState(state)}`, isError: false }
      }
    }
  }

  private breakpoints(args: z.infer<typeof networkInputs.network_breakpoints>): NetworkOutcome {
    switch (args.action) {
      case 'list': {
        const held = this.service.breakpoints()
        if (held.length === 0) return { output: 'No flows are waiting at a breakpoint.', isError: false }
        return { output: ['Flows waiting at breakpoints (each ends when it expires unless resumed):', ...held.map(formatBreakpoint)].join('\n\n'), isError: false }
      }
      case 'resume': {
        if (!args.breakpoint_id) throw new NetworkServiceError('resume needs breakpoint_id.')
        const decision: BreakpointResume = {
          ...(args.url ? { url: args.url } : {}),
          ...(args.headers ? { headers: args.headers } : {}),
          ...(args.remove_headers ? { removeHeaders: args.remove_headers } : {}),
          ...(args.body !== undefined ? { body: args.body } : {}),
          ...(args.mock
            ? {
                mock: {
                  status: args.mock.status,
                  ...(args.mock.headers ? { headers: args.mock.headers } : {}),
                  ...(args.mock.body !== undefined ? { body: args.mock.body } : {}),
                  ...(args.mock.mime_type ? { mimeType: args.mock.mime_type } : {})
                }
              }
            : {}),
          ...(args.drop !== undefined ? { drop: args.drop } : {})
        }
        const resumed = this.service.resumeBreakpoint(args.breakpoint_id, decision)
        const how = args.drop ? ' and the exchange was dropped' : args.mock ? ' with the mock' : ''
        return { output: `Resumed ${resumed.id}: ${resumed.method} ${resumed.url} (${resumed.stage} stage) continued${how}.`, isError: false }
      }
      case 'clear': {
        const count = this.service.breakpoints().length
        this.service.clearBreakpoints()
        return { output: `Released ${count} flow${count === 1 ? '' : 's'} waiting at breakpoints; each ended without continuing.`, isError: false }
      }
    }
  }

  private async packets(args: z.infer<typeof networkInputs.network_packets>): Promise<NetworkOutcome> {
    switch (args.action) {
      case 'list': {
        const captures = this.service.packets()
        if (captures.length === 0) {
          return {
            output:
              'No packet captures are imported. Capture with Wireshark or tcpdump, then import the .pcap or .pcapng file with network_packets action import. Live capture needs elevated privileges and is not offered.',
            isError: false
          }
        }
        return { output: ['Packet captures (newest first):', ...captures.map(packetLine), '', 'Show one with network_packets action show, id …'].join('\n'), isError: false }
      }
      case 'show': {
        if (!args.id) throw new NetworkServiceError('show needs the capture id.')
        const capture = this.service.packet(args.id)
        return { output: formatPacketCapture(capture, Math.min(args.limit ?? DEFAULT_PACKET_CONNECTIONS, MAX_PACKET_CONNECTIONS)), isError: false }
      }
      case 'import': {
        if (!args.path) throw new NetworkServiceError('import needs path: the .pcap or .pcapng file to read.')
        const secret = await secretFileReason(args.path)
        if (secret) throw new NetworkServiceError(`${args.path} is not available to the agent: ${secret}. Credential files are protected in every mode.`)
        const capture = await this.service.importPackets({ path: args.path })
        return {
          output: `Imported ${capture.summary.name} as ${capture.summary.id}: ${capture.summary.packets} packets, ${capture.summary.connections} connections, ${capture.summary.correlatedFlows} correlated with captured flows${capture.summary.truncated ? ' (the capture was cut at the import limit)' : ''}.`,
          isError: false
        }
      }
      case 'remove': {
        if (!args.id) throw new NetworkServiceError('remove needs the capture id.')
        const removed = await this.service.removePackets(args.id)
        return removed ? { output: `Removed packet capture ${args.id}.`, isError: false } : { output: `There is no packet capture ${args.id}; nothing was removed.`, isError: true }
      }
      case 'clear': {
        if (args.confirm !== true) throw new NetworkServiceError('Clearing removes every imported packet capture. Pass confirm: true to do it.')
        const count = this.service.packets().length
        await this.service.clearPackets()
        return { output: `Removed ${count} packet capture${count === 1 ? '' : 's'}.`, isError: false }
      }
      case 'export': {
        if (!args.id) throw new NetworkServiceError('export needs the capture id.')
        const result = await this.service.exportPackets(args.id)
        return { output: `Wrote ${result.packets} packets to ${result.path}.`, isError: false }
      }
      case 'query': {
        if (!args.capture_id) throw new NetworkServiceError('query needs capture_id from network_capture action list_captures.')
        const page = await this.service.capturePackets(args.capture_id, {
          ...(args.protocol ? { protocol: args.protocol } : {}),
          ...(args.transport ? { transport: args.transport } : {}),
          ...(args.address ? { address: args.address } : {}),
          ...(args.port ? { port: args.port } : {}),
          ...(args.direction ? { direction: args.direction } : {}),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          limit: Math.min(args.limit ?? 50, 500)
        })
        return { output: formatCapturePackets(page, args.limit ?? 50), isError: false }
      }
      case 'follow_flow': {
        if (!args.flow_id) throw new NetworkServiceError('follow_flow needs flow_id.')
        let captureId = args.capture_id
        if (!captureId) {
          await this.service.refreshCaptures()
          captureId = this.service.liveCaptures().find((capture) => capture.active)?.id ?? this.service.liveCaptures()[0]?.id
        }
        if (!captureId) return { output: 'No live captures exist. Start one with network_capture action start_live, then follow the flow.', isError: false }
        const matched: NetworkCapturePacket[] = []
        const budget = Math.min(args.limit ?? 500, 500)
        const maxScanned = 20_000
        let offset = 0
        let scanned = 0
        for (let page = 0; page < 40 && matched.length < budget && scanned < maxScanned; page++) {
          const result = await this.service.capturePackets(captureId, { offset, limit: 500 })
          scanned += result.packets.length
          matched.push(...result.packets.filter((packet) => packet.flowIds.includes(args.flow_id!)))
          if (result.done || result.packets.length === 0) break
          offset = result.nextOffset
        }
        if (matched.length === 0) {
          return {
            output: `No packets in capture ${captureId} matched flow ${args.flow_id} (${scanned} packet${scanned === 1 ? '' : 's'} scanned). The flow may predate the capture, have used another capture file, or carried no packets the daemon's 5-tuple correlation could join.`,
            isError: false
          }
        }
        return {
          output: [`Packets for flow ${args.flow_id} in capture ${captureId} (${matched.length}${matched.length >= budget ? `, first ${budget}` : ''}; ${scanned} scanned):`, ...matched.slice(0, budget).map((packet) => `  ${capturePacketLine(packet)}`)].join('\n'),
          isError: false
        }
      }
    }
  }
}
