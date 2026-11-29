import { open } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

import { privateDir } from '../agent/output'
import { redactSecrets } from '../agent/policy'
import { maskHeaders, maskUrl } from '../browser/policy'
import type { Logger } from '../logger'
import { newId, writeFileAtomic } from '../store/atomic'
import type { AppSettings, NetworkSettings } from '../../shared/schemas'
import type { NetworkEngineStatus, NetworkHelperStatus } from '../../shared/network'
import {
  NETWORK_PROXY_HOST,
  parseNetworkUrl,
  type BreakpointResume,
  type CredentialPolicy,
  type NetworkCredentialSource,
  type NetworkBodyInfo,
  type NetworkBodyRequest,
  type NetworkBodyResult,
  type NetworkCapturePage,
  type NetworkCapturePacket,
  type NetworkCaptureQuery,
  type NetworkCertificateInfo,
  type NetworkCompareResult,
  type NetworkDiagnostic,
  type NetworkEvent,
  type NetworkLiveCapture,
  type NetworkLiveCaptureStart,
  type NetworkFlowDetail,
  type NetworkFlowPage,
  type NetworkFlowQuery,
  type NetworkFlowSummary,
  type NetworkHeader,
  type NetworkPacketCapture,
  type NetworkPacketSummary,
  type NetworkPcapImport,
  type NetworkRule,
  type NetworkRuleDraft,
  type NetworkRuleState,
  type NetworkRuleTrace,
  type NetworkRuleValidation,
  type NetworkSendApprovalDecision,
  type NetworkSendApprovalRequest,
  type NetworkSendRequest,
  type NetworkSendResult,
  type NetworkSendSecurity,
  type NetworkServerInfo,
  type NetworkSession,
  type NetworkStatus,
  type NetworkSystemProxyState,
  type NetworkTlsInfo
} from '../../shared/network'
import { bodyFromText, emptyBody, prepareBody, textOf, type CapturedBody } from './body'
import { BreakpointController, BreakpointError } from './breakpoints'
import { CaptureStore } from './captureStore'
import { CertificateAuthority, CertificateError, systemRunner, type CommandRunner } from './certificates'
import { FlowStore, FlowStoreError, type FlowFinish, type FlowStart } from './flowStore'
import { contentTypeOf, headerValue, removeHeader, replaceHostHeader, setHeader, statusHasBody, stripRoarHeaders } from './headers'
import { PacketError, PacketStore, type ParsedConnection } from './packets'
import { normalizeAddress, ProcessResolver } from './processes'
import { isTlsFailure, NetworkProxy, tlsFailureMessage } from './proxy'
import { RuleEngine, type MutableRequest, type MutableResponse, type RuleContext } from './ruleEngine'
import { RuleError, RuleStore, validateDraft } from './rules'
import {
  credentialHeaderNames,
  classifyAddress,
  credentialSourceOf,
  evaluateSend,
  sameCredentialHeaders,
  SendPolicyError,
  type SendPlan,
  type SendPolicyRequest
} from './sendPolicy'
import {
  SendApprovalController,
  SendApprovalError,
  type SendApprovalGrant
} from './sendApproval'
import { SystemProxyController } from './systemProxy'
import { closeUpstreamAgents, executeUpstream, type UpstreamResponse, type UpstreamTls } from './upstream'
import { ProwlClient, type ProwlDial } from './engine/client'
import { DaemonIngest } from './engine/ingest'
import {
  bundledHelperAvailable,
  describeHelperMismatch,
  ElevationCancelledError,
  helperCompatibility,
  helperInstallArgs,
  runElevated,
  trustArgs,
  type BundledHelper,
  type HelperCompatibility
} from './engine/helper'
import { loadToken, ProwlLifecycle, resolveEndpoint } from './engine/lifecycle'
import { ProwlRequestRefusal } from './engine/rpc'
import { toProwlRules } from './engine/rules'
import { ProwlError, prowlLeafRequestSchema, PROWL_CAPTURE_EXPORT_CHUNK } from '../../shared/prowl'
import type {
  ProwlClientMethod,
  ProwlCapturePacket,
  ProwlEvent,
  ProwlHelloResult,
  ProwlLeafResult,
  ProwlSendExecuteResult,
  ProwlSendPlanParams,
  ProwlSendPlanResult,
  ProwlSendResponse,
  ProwlStatusResult
} from '../../shared/prowl'

/**
 * The network environment's main-process service: it owns the proxy, the
 * captured history, the ordered rules, breakpoints, certificates, packet
 * captures and the system proxy, and gives the IPC layer and the agent one
 * coherent, masked view of them.
 *
 * Masking happens here, at the boundary: the store keeps what was captured, so
 * evidence can be inspected, while every summary, detail, body range, send
 * result and HAR this service returns has credential-shaped values hidden.
 */

const MAX_PREVIEW_CHARS = 4_000
const MAX_EXPORT_FLOWS = 500
const MAX_EXPORT_BYTES = 64 * 1024 * 1024
const MAX_EXPORT_CANDIDATES = 1_000
const MAX_DIAGNOSTICS = 200
const MAX_DIAGNOSTIC_KEYS = 500
const DIAGNOSTIC_DEDUPE_MS = 10_000
const MIN_SEND_TIMEOUT_MS = 1_000
const DEFAULT_SEND_TIMEOUT_MS = 60_000
const MAX_SEND_TIMEOUT_MS = 300_000
const CORRELATION_SLACK_MS = 1_500
const MAX_CORRELATED_FLOWS = 50
const MAX_CORRELATION_CACHE = 20_000
/** How long a lost daemon has to come back before the service stops claiming interception. */
const ENGINE_LOST_GRACE_MS = 10_000

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/** What the network service needs from Roar's browser, implemented by BrowserManager. */
export interface NetworkBrowserIntegration {
  /** Routes the browser profiles through the proxy, or back to the system when null. */
  setNetworkProxy(proxy: { host: string; port: number } | null): Promise<void>
  /** Trusts only the leaves this authority issued, or restores Chromium's own verification. */
  setCertificateTrust(accepts: ((host: string, pem: string) => boolean) | null): void
  /**
   * Whether the daemon is terminating QUIC for trusted browsers. Chromium
   * accepts a certificate that is not from a public root over QUIC only for
   * origins forced onto QUIC, so the Chrome Roar starts is launched with QUIC
   * forced — and trusted — only while this is true, and relaunched when it
   * changes.
   */
  setQuicTermination?(active: boolean): void
}

export interface NetworkEngineOptions {
  /** The daemon's endpoint; defaults to this platform's install path. */
  endpoint?: string
  /** The per-install token; defaults to the environment override and the token file. */
  token?: string
  /** The app's version, reported to the daemon. */
  clientVersion?: string
  /** Test seam: dials the daemon instead of the platform endpoint. */
  dial?: ProwlDial
  /** Test seam: how long a lost daemon has to return before capture is rewritten. */
  lostGraceMs?: number
  /**
   * The helper version transparent interception requires — the app's own in a
   * packaged build. Unset (development, tests) applies no version policy.
   */
  expectedHelperVersion?: string
  /** The helper this app carries, which Setup installs or updates. */
  helper?: BundledHelper
  /** Run the helper from a private copy when elevating (an AppImage's mount is unreadable to root). */
  stageHelper?: boolean
}

export interface NetworkServiceOptions {
  /** Roar's user-data folder; the network environment lives in its `network` child. */
  dataDir: string
  log: Logger
  settings: () => AppSettings
  /** Sends a network event to the UI; called from the proxy, breakpoints and this service. */
  emit: (event: NetworkEvent) => void
  browser?: NetworkBrowserIntegration
  /** Saves `network.enabled` when the environment starts or stops from the agent or the UI. */
  persistSettings?: (patch: Partial<AppSettings>) => Promise<void>
  now?: () => number
  platform?: NodeJS.Platform
  runner?: CommandRunner
  processResolver?: ProcessResolver
  /** Whether a window can ask the person to approve a risky send. Without one, such a send is denied. */
  hasUi?: () => boolean
  /** The E2E seam; `src/main/index.ts` only enables it for an unpackaged build. */
  autoApproveSend?: boolean
  /** Injected in tests; the system resolver otherwise. */
  resolveDestination?: (host: string) => Promise<Array<{ address: string; family: number }>>
  /**
   * Connects the service to the prowl daemon. Without it, or without a token
   * the daemon would accept, the local proxy is the only capture path.
   */
  engine?: NetworkEngineOptions
}

/** A failure the agent can act on, not just display. */
export type NetworkServiceErrorCode =
  | 'E_SEND_POLICY_REQUIRED'
  | 'E_SEND_DNS'
  | 'E_SEND_BLOCKED'
  | 'E_APPROVAL_DENIED'
  | 'E_APPROVAL_TIMEOUT'
  | 'E_APPROVAL_UNAVAILABLE'
  | 'E_APPROVAL_INVALID'

export class NetworkServiceError extends Error {
  constructor(
    message: string,
    readonly code: NetworkServiceErrorCode | null = null,
    readonly detail: { credentialHeaders?: string[]; baselineOrigin?: string; finalOrigin?: string; destinationClass?: string } = {}
  ) {
    super(message)
    this.name = 'NetworkServiceError'
  }
}

interface BoundedRead {
  data: Buffer
  /** Bytes seen, including any beyond the kept limit. */
  total: number
  /** The body was longer than the limit or the connection failed before it ended. */
  truncated: boolean
  /** A stream failure; the data is what arrived before it. */
  error: Error | null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Turns a store, rule, breakpoint, packet or certificate failure into the service's error type. */
function serviceError(error: unknown): Error {
  if (error instanceof NetworkServiceError) return error
  if (error instanceof FlowStoreError || error instanceof RuleError || error instanceof BreakpointError || error instanceof PacketError || error instanceof CertificateError) {
    return new NetworkServiceError(error.message)
  }
  return error instanceof Error ? error : new Error(String(error))
}

function mbToBytes(mb: number): number {
  return mb * 1024 * 1024
}

function limitsOf(settings: NetworkSettings): NetworkStatus['limits'] {
  return {
    maxFlows: settings.historyFlows,
    maxBodyBytes: settings.bodyLimit,
    maxTotalBytes: mbToBytes(settings.historyMb)
  }
}

function sendTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SEND_TIMEOUT_MS
  return Math.max(MIN_SEND_TIMEOUT_MS, Math.min(Math.floor(value), MAX_SEND_TIMEOUT_MS))
}

function decodeBase64(value: string): Buffer {
  const compact = value.replace(/\s+/g, '')
  if (!BASE64.test(compact) || compact.length % 4 === 1) {
    throw new NetworkServiceError('The base64 body is not valid base64. Encode the bytes with standard base64 (A–Z, a–z, 0–9, +, / and optional = padding).')
  }
  return Buffer.from(compact, 'base64')
}

function checkHeaderName(name: string): void {
  if (!TOKEN.test(name)) throw new NetworkServiceError(`"${name}" is not a valid header name.`)
}

function checkHeaderValue(name: string, value: string): void {
  if (/[\r\n]/.test(value)) throw new NetworkServiceError(`The value for ${name} contains a line break, which a header value cannot hold.`)
}

/** The URL's host without the brackets an IPv6 literal carries. */
function hostOf(url: URL): string {
  const hostname = url.hostname
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function portOf(url: URL): number {
  if (url.port) return Number(url.port)
  return url.protocol === 'https:' ? 443 : 80
}

function bodyInfo(body: CapturedBody): NetworkBodyInfo {
  return {
    size: body.size,
    stored: body.data.length,
    truncated: body.truncated,
    encoding: body.encoding,
    contentType: body.contentType,
    binary: body.binary
  }
}

/** Stored metadata already has this shape; copying keeps the private fields out of the response. */
function bodyInfoOf(meta: NetworkBodyInfo): NetworkBodyInfo {
  return {
    size: meta.size,
    stored: meta.stored,
    truncated: meta.truncated,
    encoding: meta.encoding,
    contentType: meta.contentType,
    binary: meta.binary
  }
}

function tlsInfoOf(tls: UpstreamTls): NetworkTlsInfo {
  return {
    version: tls.version,
    cipher: tls.cipher,
    alpn: null,
    upstreamProtocol: tls.upstreamProtocol,
    upstreamReused: tls.upstreamReused,
    upstreamSubject: tls.upstreamSubject,
    verificationError: tls.verificationError
  }
}

/**
 * One hop's response, whichever component executed it. The service's own
 * executor streams the body from the socket; the daemon has already read it
 * (bounded) and holds it for `flows.body`, and has already run the response
 * rules when the hop is the one that answers last.
 */
interface SendHop {
  status: number
  statusText: string
  headers: NetworkHeader[]
  tls: NetworkTlsInfo | null
  upstreamLocalPort: number | null
  server: NetworkServerInfo | null
  read(limit: number, timeoutMs: number): Promise<BoundedRead>
  cancel(): void
  /** The daemon's response, with the response rules it ran; null when the service runs them. */
  engine: ProwlSendResponse | null
}

function hopFromUpstream(upstream: UpstreamResponse): SendHop {
  return {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
    tls: tlsInfoOf(upstream.tls),
    upstreamLocalPort: upstream.upstreamLocalPort,
    server: upstream.server,
    read: (limit, timeoutMs) => readBounded(upstream.stream, limit, timeoutMs),
    cancel: () => upstream.cancel(),
    engine: null
  }
}

function tlsInfoFromEngine(tls: ProwlSendExecuteResult['tls']): NetworkTlsInfo | null {
  if (!tls) return null
  return {
    version: tls.version ?? null,
    cipher: tls.cipher ?? null,
    alpn: tls.alpn ?? null,
    upstreamProtocol: tls.upstreamProtocol ?? null,
    upstreamReused: tls.upstreamReused,
    upstreamSubject: tls.upstreamSubject ?? null,
    verificationError: tls.verificationError ?? null
  }
}

/** A send the daemon decided, as the service's approval and record code reads a plan. */
function planFromEngine(result: ProwlSendPlanResult): SendPlan {
  const view = result.plan
  if (!view) throw new NetworkServiceError('The network daemon answered a send plan without a plan.')
  const security: NetworkSendSecurity = {
    originChanged: view.originChanged,
    baselineOrigin: view.baselineOrigin,
    finalOrigin: view.finalOrigin,
    destinationClass: view.destinationClass,
    credentialPolicy: view.credentialPolicy,
    credentialHeaders: [...view.credentialHeaders],
    credentialSource: view.credentialSource,
    approval: 'not-required',
    redirectChain: [view.finalOrigin],
    pinnedAddress: view.pinnedAddress,
    executor: 'daemon'
  }
  return {
    planId: view.id,
    method: result.request.method,
    url: new URL(result.request.url),
    headers: result.request.headers.map((header) => ({ name: header.name, value: header.value })),
    baselineOrigin: view.baselineOrigin,
    finalOrigin: view.finalOrigin,
    originChanged: view.originChanged,
    destinationClass: view.destinationClass,
    addresses: [...view.addresses],
    pinnedAddress: view.pinnedAddress,
    credentialHeaders: [...view.credentialHeaders],
    credentialPolicy: view.credentialPolicy,
    credentialSource: view.credentialSource,
    justification: view.justification,
    approvalReason: view.approvalReason,
    requiresApproval: view.requiresApproval,
    highRisk: view.highRisk,
    hash: view.hash,
    security
  }
}

/** A refusal the daemon's send boundary raised, in the service's terms. */
class EngineSendRefusal extends Error {
  constructor(
    readonly code: 'E_SEND_POLICY_REQUIRED' | 'E_SEND_DNS' | 'E_SEND_BLOCKED' | 'E_APPROVAL_INVALID',
    message: string,
    readonly detail: { credentialHeaders?: string[]; baselineOrigin?: string; finalOrigin?: string; destinationClass?: string } = {}
  ) {
    super(message)
    this.name = 'EngineSendRefusal'
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Maps the daemon's typed send refusals; anything else is not a decision and is reported as a failure. */
function engineRefusal(error: unknown): EngineSendRefusal | null {
  if (!(error instanceof ProwlError)) return null
  const detail = error.detail
  switch (error.prowlCode) {
    case 'E_SEND_POLICY_REQUIRED': {
      const names = Array.isArray(detail['credentialHeaders']) ? detail['credentialHeaders'].filter((name): name is string => typeof name === 'string') : undefined
      const baselineOrigin = stringField(detail['baselineOrigin'])
      const finalOrigin = stringField(detail['finalOrigin'])
      return new EngineSendRefusal('E_SEND_POLICY_REQUIRED', error.message, {
        ...(names ? { credentialHeaders: names } : {}),
        ...(baselineOrigin ? { baselineOrigin } : {}),
        ...(finalOrigin ? { finalOrigin } : {})
      })
    }
    case 'E_SEND_DNS':
      return new EngineSendRefusal('E_SEND_DNS', error.message)
    case 'E_SEND_BLOCKED': {
      const destinationClass = stringField(detail['destinationClass'])
      return new EngineSendRefusal('E_SEND_BLOCKED', error.message, destinationClass ? { destinationClass } : {})
    }
    case 'E_SEND_APPROVAL_REQUIRED':
    case 'E_APPROVAL_INVALID':
    case 'E_NOT_FOUND':
      return new EngineSendRefusal('E_APPROVAL_INVALID', error.message)
    default:
      return null
  }
}

const MAX_REDIRECTS = 10

/** Whether request headers announce a body: a non-zero length, or a transfer coding. */
function declaresBody(headers: NetworkHeader[]): boolean {
  const length = headerValue(headers, 'content-length')
  if (length !== null && length.trim() !== '' && Number(length.trim()) !== 0) return true
  return headerValue(headers, 'transfer-encoding') !== null
}

/** Whether the request is a redirect a client follows, and with which method and body. */
function redirectMethod(status: number, method: string): 'keep' | 'get' {
  if (status === 303) return 'get'
  if ((status === 301 || status === 302) && method === 'POST') return 'get'
  return 'keep'
}

function redirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

function networkEquals(left: NetworkSettings, right: NetworkSettings): boolean {
  return (
    left.enabled === right.enabled &&
    left.port === right.port &&
    left.captureHttps === right.captureHttps &&
    left.browserProxy === right.browserProxy &&
    left.systemProxy === right.systemProxy &&
    left.agent === right.agent &&
    left.bodyLimit === right.bodyLimit &&
    left.historyFlows === right.historyFlows &&
    left.historyMb === right.historyMb &&
    left.keepSessions === right.keepSessions &&
    left.redactHeaders === right.redactHeaders &&
    left.redactBodies === right.redactBodies
  )
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

function numberHeader(headers: NetworkHeader[], name: string): number | null {
  const value = headerValue(headers, name)
  if (value === null) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null
}

function isIpAddress(value: string): boolean {
  return isIP(value) !== 0
}

/**
 * A flow's server address is compared with the capture's address when both are
 * IP addresses. A hostname cannot be compared, so the port pair and time decide
 * in that case.
 */
function addressesCompatible(flowAddress: string, captureAddress: string): boolean {
  const left = normalizeAddress(flowAddress)
  const right = normalizeAddress(captureAddress)
  if (left === right) return true
  if (!isIpAddress(left) || !isIpAddress(right)) return true
  return false
}

function overlaps(startedAt: number, endedAt: number | null, firstAt: number, lastAt: number): boolean {
  const end = endedAt ?? Number.POSITIVE_INFINITY
  return startedAt <= lastAt + CORRELATION_SLACK_MS && end >= firstAt - CORRELATION_SLACK_MS
}

function fileStamp(at: number): string {
  return new Date(at).toISOString().replace(/[:.]/g, '-')
}

/**
 * Reads at most `limit` bytes and stops, so a large or endless response never
 * grows memory. A stream failure resolves with what arrived and the error, so
 * the flow can record the partial evidence.
 */
function readBounded(stream: Readable, limit: number, timeoutMs: number): Promise<BoundedRead> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let kept = 0
    let total = 0
    let truncated = false
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const settle = (error: Error | null, destroy = false): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.off('close', onClose)
      if (destroy) stream.destroy()
      resolve({ data: Buffer.concat(chunks), total, truncated, error })
    }
    const onData = (chunk: Buffer): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (kept >= limit) {
        truncated = true
        settle(null, true)
        return
      }
      const take = Math.min(buffer.length, limit - kept)
      if (take > 0) {
        chunks.push(buffer.subarray(0, take))
        kept += take
      }
      if (take < buffer.length) {
        truncated = true
        settle(null, true)
      }
    }
    const onEnd = (): void => settle(null)
    const onError = (error: Error): void => settle(error)
    const onClose = (): void => settle(new Error('The connection closed before the response body finished.'))
    timer = setTimeout(() => {
      settle(new NetworkServiceError(`The response body did not finish within ${Math.round(timeoutMs / 1000)} seconds.`), true)
    }, timeoutMs)
    timer.unref?.()
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
    stream.once('close', onClose)
  })
}

export class NetworkService {
  private readonly options: NetworkServiceOptions
  private readonly store: FlowStore
  private readonly rules: RuleStore
  private readonly packetStore: PacketStore
  /** The index of live capture files the daemon writes. */
  private readonly captureStore: CaptureStore
  private readonly certificates: CertificateAuthority
  private readonly systemProxy: SystemProxyController
  private readonly processes: ProcessResolver
  private readonly exportsDir: string
  private readonly now: () => number
  private readonly breakpointController: BreakpointController
  private readonly engine: RuleEngine
  private readonly approvals: SendApprovalController

  private proxy: NetworkProxy | null = null
  private proxyPort: number | null = null
  private sessionId: string | null = null
  private state: NetworkStatus['state'] = 'stopped'
  private error: string | null = null
  private browserProxied = false
  private applied: NetworkSettings
  private lifecycle: Promise<unknown> = Promise.resolve()
  private disposed = false
  private systemProxyDetected = false

  private engineClient: ProwlClient | null = null
  private engineLifecycle: ProwlLifecycle | null = null
  /** The engine options the service was opened with, kept so Setup can attach after installing the helper. */
  private engineOptions: NetworkEngineOptions | null = null
  /** How the connected helper's version relates to the one transparent mode requires. */
  private helperCompat: HelperCompatibility | null = null
  /** Setup is installing or updating the helper. */
  private helperBusy = false
  /** Interception is running through the daemon rather than the local proxy. */
  private engineActive = false
  private engineHello: ProwlHelloResult | null = null
  private engineStatus: ProwlStatusResult | null = null
  private engineDisconnectTimer: NodeJS.Timeout | null = null
  /** A burst of capture events is reconciled with one list, not one per event. */
  private captureRefreshTimer: NodeJS.Timeout | null = null
  private engineLostGraceMs = ENGINE_LOST_GRACE_MS
  /** The daemon is serving proxy mode through its explicit listener, not the tunnel. */
  private engineProxyMode = false
  /** Where the daemon's proxy listener accepts, while it serves proxy mode. */
  private daemonProxyPort: number | null = null
  /** The daemon run the ingest's mappings belong to. */
  private daemonRun: number | null = null
  /**
   * Whether the daemon's flow and breakpoint events belong to interception
   * this app instance started. It opens just before `system.start`, so flows
   * from the first moment are kept, and stays closed during the handshake's
   * replay of the daemon's buffer — that history belongs to whichever app
   * instance asked for it, which already recorded it.
   */
  private acceptDaemonFlows = false
  private readonly ingest: DaemonIngest
  /**
   * The client processes whose QUIC the daemon may terminate, by source:
   * the managed Chrome the browser manager started, and the app's own
   * browser. Every other client's QUIC is recorded as metadata only.
   */
  private readonly quicTrust = new Map<string, { pid: number; path: string }>()

  private readonly diagnosticLog: NetworkDiagnostic[] = []
  private readonly recentDiagnostics = new Map<string, number>()
  private redactedHeaders: { source: string; names: Set<string> } | null = null

  /** Correlating a large capture asks the store once per connection; cache until flows change. */
  private correlationEpoch = 0
  private readonly correlationCache = new Map<string, { epoch: number; ids: string[] }>()

  private constructor(
    options: NetworkServiceOptions,
    store: FlowStore,
    rules: RuleStore,
    packets: PacketStore,
    captures: CaptureStore,
    certificates: CertificateAuthority,
    systemProxy: SystemProxyController,
    processes: ProcessResolver,
    exportsDir: string
  ) {
    this.options = options
    this.store = store
    this.rules = rules
    this.packetStore = packets
    this.captureStore = captures
    this.certificates = certificates
    this.systemProxy = systemProxy
    this.processes = processes
    this.exportsDir = exportsDir
    this.now = options.now ?? Date.now
    this.engine = new RuleEngine(rules.rules())
    this.breakpointController = new BreakpointController({
      log: options.log,
      emit: this.emitEvent,
      maskUrl: (url) => maskUrl(url),
      maskHeaders: (headers) => this.maskHeaderList(headers),
      redactText: (text) => this.maskText(text),
      now: this.now
    })
    this.approvals = new SendApprovalController({
      emit: this.emitEvent,
      hasUi: options.hasUi ?? (() => false),
      autoApprove: options.autoApproveSend === true,
      now: this.now
    })
    this.applied = options.settings().network
    this.ingest = new DaemonIngest({
      store,
      lifecycle: () => this.engineLifecycle,
      sessionId: () => this.sessionId,
      bodyLimit: () => this.currentSettings().bodyLimit,
      breakpoints: this.breakpointController,
      emitFlow: (flow) => this.emitFlow(flow),
      emitRemoved: (ids) => {
        if (ids.length > 0) this.emitEvent({ type: 'flows-removed', ids })
      },
      warnRuleMoved: (original, moved, headers, rules) => this.warnRuleMoved(original, moved, headers, rules),
      log: options.log
    })
  }

  /**
   * Answers the daemon's requests. `ca.leaf` is the only one: the daemon
   * terminates TLS with a leaf the authority issues here, because the
   * authority's private key never leaves the control plane.
   */
  private async answerDaemon(method: ProwlClientMethod, params: unknown): Promise<ProwlLeafResult> {
    if (method !== 'ca.leaf') throw new ProwlRequestRefusal('E_INVALID_ARGUMENT', `The control plane does not answer ${method}.`)
    const parsed = prowlLeafRequestSchema.safeParse(params)
    if (!parsed.success) throw new ProwlRequestRefusal('E_INVALID_ARGUMENT', 'The leaf request is not valid.')
    const host = parsed.data.host || parsed.data.address || ''
    if (!host) throw new ProwlRequestRefusal('E_INVALID_ARGUMENT', 'A leaf needs a host name or an address.')
    try {
      await this.certificates.ensure()
      const leaf = await this.certificates.leafFor(host)
      return { certificate: leaf.certPem, key: leaf.keyPem, spki: leaf.spki, expiresAt: leaf.notAfter, serial: leaf.serial.slice(0, 128) }
    } catch (error) {
      this.diagnose({ kind: 'engine', severity: 'warning', message: 'The certificate authority could not issue a leaf for the network daemon.', detail: errorMessage(error) })
      throw new ProwlRequestRefusal('E_CA_UNAVAILABLE', `The certificate authority could not issue a leaf: ${errorMessage(error)}`)
    }
  }

  /** Warns that a rule sent a captured request to another origin, naming what travelled with it. */
  private warnRuleMoved(original: URL, moved: URL, headers: NetworkHeader[], rules: string[]): void {
    const credentials = credentialHeaderNames(headers)
    if (moved.username !== '' || moved.password !== '') credentials.push('url-userinfo')
    this.diagnose({
      kind: 'security',
      severity: 'warning',
      host: moved.hostname,
      message: `A rule sent a request for ${original.origin} to ${moved.origin}${credentials.length > 0 ? `, carrying ${credentials.join(', ')}` : ''}.`,
      detail: `${rules.length > 0 ? `Rules: ${rules.join(', ')}. ` : ''}The flow's Security section records the change. Edit or disable the rule if this is not what you meant.`
    })
  }

  /** The port browsers and the system proxy point at: the daemon's listener in proxy mode, or the legacy proxy's. */
  private activeProxyPort(): number | null {
    if (this.engineActive && this.engineProxyMode) return this.daemonProxyPort
    return this.proxy ? this.proxyPort : null
  }

  /**
   * Names (or, with null, forgets) a client process tree that trusts Roar's
   * leaf for QUIC. The daemon terminates QUIC only for these; the set is
   * pushed at once while the daemon intercepts, and with every start.
   */
  async setQuicTrust(source: string, process: { pid: number; path: string } | null): Promise<void> {
    if (process && process.pid > 0 && process.path) this.quicTrust.set(source, { pid: process.pid, path: process.path })
    else this.quicTrust.delete(source)
    const lifecycle = this.engineLifecycle
    if (!lifecycle || !this.engineActive || this.engineProxyMode) return
    try {
      await lifecycle.setQuicTrust({ processes: this.quicTrustEntries() })
    } catch (error) {
      this.options.log.warn('The network daemon did not accept the QUIC trust list', error)
    }
  }

  private quicTrustEntries(): Array<{ pid: number; path: string }> {
    return [...this.quicTrust.values()]
  }

  /** Sends the rule snapshot to the daemon; a refusal is reported, never silent. */
  private async pushRules(): Promise<void> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle || !this.engineActive) return
    try {
      await lifecycle.updateRules(toProwlRules(this.rules.state().version, this.rules.rules()))
    } catch (error) {
      this.options.log.error('The network daemon refused the rules', error)
      this.diagnose({
        kind: 'engine',
        severity: 'error',
        message: 'The network daemon could not apply the current rules.',
        detail: redactSecrets(errorMessage(error))
      })
    }
  }

  /**
   * Wires the daemon client in. Called once from `open`, after the token was
   * resolved: a service without a token the daemon would accept runs the local
   * proxy only, rather than holding a channel that cannot authenticate.
   */
  private attachEngine(options: NetworkEngineOptions & { token: string }): void {
    this.engineLostGraceMs = options.lostGraceMs ?? ENGINE_LOST_GRACE_MS
    const client = new ProwlClient(
      {
        token: options.token,
        clientVersion: options.clientVersion ?? 'Roar',
        endpoint: resolveEndpoint(options.endpoint, this.options.platform),
        dial: options.dial,
        onRequest: (method, params) => this.answerDaemon(method, params),
        log: this.options.log
      },
      {
        onConnect: (hello) => this.onEngineConnect(hello),
        onDisconnect: () => this.onEngineDisconnect(),
        onEvent: (event) => this.onEngineEvent(event),
        onEventGap: (from, to) =>
          this.diagnose({
            kind: 'engine',
            severity: 'warning',
            message: from < to ? `Daemon events between ${from + 1} and ${to} were lost.` : 'Some daemon events were lost.',
            detail: 'Flows in that window are incomplete for this session rather than silently missing.'
          }),
        onInvalidEvent: (message) =>
          this.diagnose({ kind: 'engine', severity: 'error', message: 'The daemon sent an event Roar does not understand.', detail: message })
      }
    )
    this.engineClient = client
    this.engineLifecycle = new ProwlLifecycle(client)
  }

  /** A handshake completed, first or after a reconnect. */
  private onEngineConnect(hello: ProwlHelloResult): void {
    if (this.disposed) return
    this.engineHello = hello
    this.helperCompat = helperCompatibility(this.engineOptions?.expectedHelperVersion, hello.version)
    if (this.daemonRun !== hello.startedAt) {
      // A different daemon run numbers its flows afresh.
      this.daemonRun = hello.startedAt
      this.ingest.reset()
    }
    if (this.engineDisconnectTimer) {
      clearTimeout(this.engineDisconnectTimer)
      this.engineDisconnectTimer = null
    }
    if (!this.engineActive) {
      void this.emitStatus()
      return
    }
    // Interception was on and the channel came back: the daemon may have been
    // restarted by its service definition, which always starts idle, so what
    // it is doing now decides whether interception still exists.
    void this.enqueue(async () => {
      if (!this.engineActive || this.disposed || !this.engineLifecycle) return
      try {
        const status = await this.engineLifecycle.status()
        this.engineStatus = status
        if (status.state === 'idle' || status.state === 'failed') {
          await this.engineLost('The daemon restarted without interception, so system-wide capture stopped.', 'Enable the network environment again to start it.')
          return
        }
        await this.pushRules()
        await this.emitStatus()
      } catch (error) {
        this.options.log.warn('The daemon state could not be read after a reconnect', error)
      }
    })
  }

  /** The channel dropped while interception was believed to be on. */
  private onEngineDisconnect(): void {
    if (this.disposed || !this.engineActive) return
    this.diagnose({ kind: 'engine', severity: 'warning', message: 'The connection to the network daemon was lost.' })
    // The service definition restarts the daemon, or it is gone; the daemon's
    // own watchdog fails open either way. Ours is to stop claiming capture is
    // running if it does not come back.
    if (this.engineDisconnectTimer) clearTimeout(this.engineDisconnectTimer)
    this.engineDisconnectTimer = setTimeout(() => {
      this.engineDisconnectTimer = null
      if (!this.engineActive || this.disposed || this.engineClient?.connected) return
      void this.enqueue(() => this.engineLost('The network daemon did not come back, so system-wide capture stopped.'))
    }, this.engineLostGraceMs)
    this.engineDisconnectTimer.unref?.()
  }

  /** One pushed daemon event. */
  private onEngineEvent(event: ProwlEvent): void {
    if (this.disposed) return
    switch (event.type) {
      case 'state':
      case 'routes-changed': {
        this.engineStatus = event.status
        if (this.engineActive && (event.status.state === 'idle' || event.status.state === 'failed')) {
          // The daemon failed open or was stopped behind the service's back.
          void this.enqueue(() =>
            this.engineLost(
              event.status.state === 'failed' ? 'The daemon reported a failed interception state.' : 'The daemon stopped intercepting.',
              event.status.diagnostics.at(-1)
            )
          )
        } else {
          void this.emitStatus()
        }
        return
      }
      case 'diagnostic':
        this.diagnose({
          kind: event.kind === 'capture' || event.kind === undefined ? 'engine' : event.kind,
          severity: event.level,
          message: event.message,
          ...(event.host ? { host: event.host } : {})
        })
        return
      case 'network-changed':
        this.diagnose({ kind: 'engine', severity: 'info', message: `The network changed (${event.reason}); the daemon re-checked interception.` })
        return
      case 'capture':
        // A file started, rotated or stopped. One list reconciles the burst;
        // the event itself carries only one file's id and state.
        this.scheduleCaptureRefresh()
        return
      case 'flow-started':
      case 'flow-updated':
      case 'flow-finished':
      case 'breakpoint':
      case 'breakpoint-released':
        if (!this.acceptDaemonFlows) return
        this.onDaemonFlowEvent(event)
        return
    }
  }

  /** A flow or breakpoint event from interception this app instance started. */
  private onDaemonFlowEvent(event: ProwlEvent): void {
    switch (event.type) {
      case 'flow-started':
        this.ingest.started(event.flow)
        return
      case 'flow-updated':
        this.ingest.updated(event.id, event.process, event.messages, event.quic, event.client)
        return
      case 'flow-finished':
        void this.ingest.finished(event.flow)
        return
      case 'breakpoint':
        void this.ingest.breakpoint(event.id, event.stage, event.breakpoint).then(() => this.emitStatus())
        void this.emitStatus()
        return
      case 'breakpoint-released':
        this.ingest.released(event.id)
        void this.emitStatus()
        return
      default:
        return
    }
  }

  /**
   * Interception through the daemon ended without the service asking for it.
   * Auto mode restores visibility through the local proxy; an explicit
   * transparent choice ends in a failed state, because silently switching to
   * a weaker capture path is exactly what the choice was made against.
   */
  private async engineLost(message: string, detail?: string): Promise<void> {
    if (!this.engineActive || this.disposed) return
    this.engineActive = false
    this.engineProxyMode = false
    this.daemonProxyPort = null
    this.acceptDaemonFlows = false
    this.diagnose({ kind: 'engine', severity: 'warning', message, ...(detail ? { detail } : {}) })
    const mode = this.currentSettings().engineMode
    if (mode !== 'transparent' && this.state === 'running') {
      try {
        await this.ensureProxy()
        await this.applyBrowserProxy()
        await this.applySystemProxy()
        this.options.log.warn(`${message} The local proxy is capturing instead.`)
        await this.emitStatus()
        return
      } catch (error) {
        this.options.log.error('The local proxy could not take over after the daemon stopped', error)
      }
    }
    this.state = 'failed'
    this.error = message
    await this.emitStatus()
  }

  /**
   * Starts interception through the daemon. Returns false when no daemon is
   * wired; throws when one was reached and refused. A daemon found already
   * running — the restart race, where the app returns before the daemon's
   * watchdog has failed open — is adopted rather than fought.
   */
  private async startEngine(transparent = true): Promise<boolean> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle) return false
    await lifecycle.negotiate()
    this.engineHello = this.engineClient?.handshake ?? null
    if (this.engineHello) this.helperCompat = helperCompatibility(this.engineOptions?.expectedHelperVersion, this.engineHello.version)
    // Transparent interception puts the whole machine's traffic through the
    // helper, so it runs only with the helper this app was released with. The
    // proxy listener speaks the negotiated protocol and serves only clients
    // that choose it, so a mismatched helper may still serve proxy mode.
    if (transparent && this.helperCompat && this.helperCompat.state !== 'compatible') {
      throw new NetworkServiceError(describeHelperMismatch(this.helperCompat))
    }
    const settings = this.currentSettings()
    // Exchanges an earlier app instance left paused have nobody to answer
    // them; they are released rather than held to their timeout.
    try {
      await lifecycle.clearBreakpoints()
    } catch (error) {
      this.options.log.debug('The daemon breakpoints could not be cleared before start', error)
    }
    let status: ProwlStatusResult
    this.acceptDaemonFlows = true
    try {
      status = await lifecycle.start({
        transparent,
        capture: false,
        captureLan: false,
        quic: transparent && settings.quicIntercept,
        dns: transparent && settings.dnsIntercept,
        bodyLimit: settings.bodyLimit,
        decrypt: settings.captureHttps,
        proxy: transparent ? null : { host: NETWORK_PROXY_HOST as '127.0.0.1', port: settings.port },
        upstreamHttp3: settings.upstreamHttp3,
        quicTrust: this.quicTrustEntries()
      })
    } catch (error) {
      if (!(error instanceof ProwlError && error.prowlCode === 'E_ALREADY_RUNNING')) {
        this.acceptDaemonFlows = false
        throw error
      }
      const current = await lifecycle.status()
      // The restart race: the daemon still runs what an earlier app instance
      // started. It is adopted only when it runs the path this start asked for.
      const runsTunnel = Boolean(current.interface)
      if ((current.state !== 'running' && current.state !== 'degraded' && current.state !== 'starting') || runsTunnel !== transparent || (!transparent && !current.proxy)) {
        this.acceptDaemonFlows = false
        throw error
      }
      status = current
    }
    this.engineStatus = status
    this.engineProxyMode = !transparent
    this.daemonProxyPort = transparent ? null : (status.proxy?.port ?? null)
    if (!transparent && this.daemonProxyPort === null) {
      this.acceptDaemonFlows = false
      throw new NetworkServiceError('The network daemon did not report its proxy listener.')
    }
    this.engineActive = true
    await this.pushRules()
    // The tunnel's packets are captured as a separate decision from
    // interception, so a capture failure never takes interception down. The
    // engine stops the capture before the tunnel on every teardown.
    if (transparent && settings.liveCapture) {
      try {
        await this.startLiveCapture()
      } catch (error) {
        this.diagnose({
          kind: 'capture',
          severity: 'warning',
          message: 'Live packet capture could not start, so interception is running without it.',
          detail: errorMessage(error)
        })
      }
    }
    return true
  }

  static async open(options: NetworkServiceOptions): Promise<NetworkService> {
    const base = join(options.dataDir, 'network')
    const caDir = join(base, 'ca')
    const flowsDir = join(base, 'flows')
    const rulesDir = join(base, 'rules')
    const packetsDir = join(base, 'packets')
    const capturesDir = join(base, 'captures')
    const exportsDir = join(base, 'exports')
    for (const dir of [base, caDir, flowsDir, rulesDir, packetsDir, capturesDir, exportsDir]) await privateDir(dir)

    const network = options.settings().network
    const store = await FlowStore.open({
      dir: flowsDir,
      log: options.log,
      maxFlows: network.historyFlows,
      maxTotalBytes: mbToBytes(network.historyMb),
      keepSessions: network.keepSessions
    })

    let service: NetworkService
    let captureStore: CaptureStore | null = null
    try {
      const ruleStore = await RuleStore.open({ dir: rulesDir, log: options.log })
      const packetStore = await PacketStore.open({ dir: packetsDir, log: options.log, now: options.now })
      captureStore = await CaptureStore.open({ dir: capturesDir, log: options.log, now: options.now })
      const certificates = new CertificateAuthority({ dir: caDir, log: options.log, runner: options.runner, platform: options.platform })
      const systemProxy = new SystemProxyController({ dir: base, log: options.log, runner: options.runner, platform: options.platform, now: options.now })
      const processes = options.processResolver ?? new ProcessResolver({ log: options.log, runner: options.runner, platform: options.platform, now: options.now })
      service = new NetworkService(options, store, ruleStore, packetStore, captureStore, certificates, systemProxy, processes, exportsDir)
      packetStore.setCorrelator(service.correlate)
      if (options.engine) {
        service.engineOptions = options.engine
        const token = await loadToken(options.engine.token, options.platform)
        if (token) {
          service.attachEngine({ ...options.engine, token })
        } else {
          options.log.info('No prowl install token was found, so the local proxy is the only capture path.')
        }
      }
      try {
        // A previous run may have exited without putting the system proxy back.
        await systemProxy.restoreStale()
      } catch (error) {
        options.log.warn('A previous system proxy setting could not be restored', error)
      }
    } catch (error) {
      store.close()
      captureStore?.close()
      throw error
    }
    return service
  }

  /* ───────────── Lifecycle ───────────── */

  /** Starts capture if the setting says it should be running. Used once at app startup. */
  async startIfEnabled(): Promise<void> {
    if (!this.currentSettings().enabled) return
    try {
      await this.start()
    } catch (error) {
      this.options.log.warn('The network environment could not start automatically', error)
    }
  }

  async start(): Promise<NetworkStatus> {
    if (this.disposed) throw new NetworkServiceError('The network environment is shutting down.')
    await this.persistEnabled(true)
    return this.enqueue(async () => {
      await this.startNow()
      return this.status()
    })
  }

  async stop(): Promise<NetworkStatus> {
    if (this.disposed) throw new NetworkServiceError('The network environment is shutting down.')
    await this.persistEnabled(false)
    return this.enqueue(async () => {
      await this.stopNow()
      return this.status()
    })
  }

  /** Applies settings changed by the UI or another part of the app. */
  settingsChanged(next: NetworkSettings): void {
    if (this.disposed) return
    const previous = this.applied
    // The capture path is not part of networkEquals on purpose: a mode change
    // alone has to reach the switch below.
    const modeChanged = previous.engineMode !== next.engineMode
    if (networkEquals(previous, next) && !modeChanged) return
    this.applied = next
    this.redactedHeaders = null

    const limitsChanged = previous.historyFlows !== next.historyFlows || previous.historyMb !== next.historyMb || previous.keepSessions !== next.keepSessions
    if (limitsChanged) {
      try {
        const removed = this.store.configure({
          maxFlows: next.historyFlows,
          maxTotalBytes: mbToBytes(next.historyMb),
          keepSessions: next.keepSessions
        })
        if (removed.length > 0) this.emitEvent({ type: 'flows-removed', ids: removed })
      } catch (error) {
        this.options.log.error('The network history limits could not be applied', error)
        this.diagnose({ kind: 'capture', severity: 'error', message: 'The network history limits could not be applied.', detail: errorMessage(error) })
      }
    }

    if (previous.enabled !== next.enabled) {
      if (next.enabled) {
        void this.start().catch((error) => this.options.log.warn('The network environment could not start after a settings change', error))
      } else {
        void this.stop().catch((error) => this.options.log.warn('The network environment could not stop after a settings change', error))
      }
      return
    }

    if (previous.engineMode !== next.engineMode && this.state === 'running') {
      // The capture path is chosen once per run: moving between the daemon and
      // the local proxy is a stop and a start, not a hot swap.
      void this.enqueue(async () => {
        if (this.state !== 'running') return
        await this.stopNow()
        await this.startNow()
      }).catch((error) => this.options.log.warn('The network environment could not switch capture modes', error))
      return
    }

    if (this.state !== 'running') {
      void this.emitStatus()
      return
    }

    void this.enqueue(async () => {
      if (this.state !== 'running') return
      if (this.engineActive) {
        // The daemon applies the port, the decryption choice and the body
        // limit at start: a change to any of them is a restart. The browser
        // and system proxy settings only concern proxy mode.
        if (previous.port !== next.port || previous.captureHttps !== next.captureHttps || previous.bodyLimit !== next.bodyLimit) {
          await this.stopNow()
          await this.startNow()
          return
        }
        if (this.engineProxyMode) {
          if (previous.browserProxy !== next.browserProxy) await this.applyBrowserProxy()
          if (previous.systemProxy !== next.systemProxy) await this.applySystemProxy()
        }
        await this.emitStatus()
        return
      }
      if (previous.port !== next.port) {
        await this.changePort()
      } else {
        // The tab header is only safe while HTTPS is decrypted and stripped, so
        // a change to decryption re-applies the browser integration and its tag.
        if (previous.browserProxy !== next.browserProxy || previous.captureHttps !== next.captureHttps) await this.applyBrowserProxy()
        if (previous.systemProxy !== next.systemProxy) await this.applySystemProxy()
      }
      await this.emitStatus()
    })
  }

  /** Stops capture and releases every resource. Safe to call more than once. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    // A send waiting for approval is holding a flow open; refuse it first so it
    // finishes before the store closes.
    this.approvals.dispose()
    if (this.engineDisconnectTimer) clearTimeout(this.engineDisconnectTimer)
    this.engineDisconnectTimer = null
    if (this.captureRefreshTimer) clearTimeout(this.captureRefreshTimer)
    this.captureRefreshTimer = null
    await this.enqueue(async () => {
      try {
        await this.stopNow()
      } catch (error) {
        this.options.log.warn('The network environment did not stop cleanly', error)
      }
    })
    this.engineClient?.close()
    this.engineClient = null
    this.engineLifecycle = null
    this.store.close()
    this.captureStore.close()
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(work, work)
    this.lifecycle = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async startNow(): Promise<void> {
    if (this.state === 'running') return
    this.state = 'starting'
    this.error = null
    await this.emitStatus()
    const mode = this.currentSettings().engineMode
    try {
      await this.certificates.ensure()
      this.sessionId = this.store.startSession().id
      if (mode !== 'proxy') {
        if (!this.engineLifecycle) {
          this.diagnose({
            kind: 'engine',
            severity: 'info',
            message: 'The network daemon is not installed, so Roar is using its local proxy.',
            detail: 'Install Roar with its network service to capture traffic from every application.'
          })
        } else {
          try {
            if (await this.startEngine(true)) {
              // Transparent interception is the daemon's: the OS proxy is left
              // alone so QUIC is not disabled by an explicit proxy, and the
              // browser needs no proxy setting to be captured — only Roar's
              // leaves trusted, and the managed Chrome told QUIC is terminated.
              await this.applyBrowserProxy()
              const proxyState = await this.systemProxy.disable()
              if (proxyState.error) this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy could not be reset for transparent mode.', detail: proxyState.error })
              this.state = 'running'
              await this.diagnoseTrust()
              await this.emitStatus()
              this.options.log.info('Network interception started through the network daemon (transparent mode).')
              return
            }
          } catch (error) {
            const message = redactSecrets(errorMessage(error))
            if (mode === 'transparent') {
              // An explicit transparent choice must not silently degrade: the
              // person asked for the capture path only the daemon provides.
              throw error
            }
            this.diagnose({
              kind: 'engine',
              severity: 'warning',
              message: 'Transparent interception is unavailable, so Roar is capturing through a proxy instead.',
              detail: message
            })
          }
        }
      }
      // Proxy mode, or the auto fallback: the daemon's explicit proxy listener
      // runs the same protocol stack as transparent mode. Only when the daemon
      // cannot serve it does the legacy loopback proxy take over.
      if (mode !== 'transparent' && this.engineLifecycle) {
        try {
          if (await this.startEngine(false)) {
            await this.applyBrowserProxy()
            await this.applySystemProxy()
            this.state = 'running'
            await this.diagnoseTrust()
            await this.emitStatus()
            this.options.log.info(`Network capture started through the network daemon's proxy on ${NETWORK_PROXY_HOST}:${this.daemonProxyPort ?? ''}`)
            return
          }
        } catch (error) {
          this.engineActive = false
          this.engineProxyMode = false
          this.daemonProxyPort = null
          this.acceptDaemonFlows = false
          this.diagnose({
            kind: 'engine',
            severity: 'warning',
            message: "The network daemon's proxy is unavailable, so Roar is using its local proxy.",
            detail: redactSecrets(errorMessage(error))
          })
        }
      }
      await this.ensureProxy()
      await this.applyBrowserProxy()
      await this.applySystemProxy()
      this.state = 'running'
      await this.diagnoseTrust()
      await this.emitStatus()
      this.options.log.info(`Network capture started on ${NETWORK_PROXY_HOST}:${this.proxyPort ?? this.currentSettings().port}`)
    } catch (error) {
      const message = redactSecrets(errorMessage(error))
      this.options.log.error('Network capture could not start', error)
      await this.rollbackStart()
      this.state = 'failed'
      this.error = message
      this.diagnose({ kind: mode === 'proxy' ? 'proxy' : 'engine', severity: 'error', message: 'The network environment could not start.', detail: message })
      await this.emitStatus()
      throw new NetworkServiceError(message)
    }
  }

  private async stopNow(): Promise<void> {
    this.breakpointController.clear()
    if (this.engineActive && this.engineLifecycle) {
      // Cleared before the call: the daemon's own stopping/idle events during
      // the teardown must not read as a loss and trigger the fallback.
      this.engineActive = false
      this.engineProxyMode = false
      this.daemonProxyPort = null
      this.acceptDaemonFlows = false
      try {
        await this.engineLifecycle.stop()
        this.options.log.info('Network interception stopped on the network daemon.')
      } catch (error) {
        this.options.log.warn('The daemon did not stop interception cleanly', error)
        this.diagnose({
          kind: 'engine',
          severity: 'warning',
          message: 'The daemon did not stop interception cleanly.',
          detail: redactSecrets(errorMessage(error))
        })
      }
    }
    await this.releaseBrowser()
    try {
      const state = await this.systemProxy.disable()
      if (state.error) this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy could not be reset.', detail: state.error })
    } catch (error) {
      this.options.log.warn('The system proxy could not be reset', error)
      this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy could not be reset.', detail: errorMessage(error) })
    }
    await this.stopProxy()
    closeUpstreamAgents()
    this.processes.clear()
    if (this.sessionId !== null) {
      try {
        this.store.endSession()
      } catch (error) {
        this.options.log.error('The network capture session could not be closed', error)
        this.diagnose({ kind: 'capture', severity: 'error', message: 'The capture session could not be closed.', detail: errorMessage(error) })
      }
      this.sessionId = null
    }
    this.state = 'stopped'
    this.error = null
    await this.emitStatus()
    this.options.log.info('Network capture stopped')
  }

  /** Undoes everything a failed start may have changed, without throwing. */
  private async rollbackStart(): Promise<void> {
    await this.releaseBrowser()
    try {
      await this.systemProxy.disable()
    } catch (error) {
      this.options.log.warn('The system proxy could not be reset after a failed start', error)
    }
    await this.stopProxy()
    closeUpstreamAgents()
    this.processes.clear()
    this.breakpointController.clear()
    if (this.sessionId !== null) {
      try {
        this.store.endSession()
      } catch (error) {
        this.options.log.warn('The capture session could not be closed after a failed start', error)
      }
      this.sessionId = null
    }
  }

  private async persistEnabled(enabled: boolean): Promise<void> {
    const current = this.currentSettings()
    if (current.enabled === enabled) return
    const next = { ...current, enabled }
    if (this.options.persistSettings) {
      try {
        await this.options.persistSettings({ network: next })
      } catch (error) {
        throw new NetworkServiceError(`The network setting could not be saved: ${errorMessage(error)}`)
      }
    }
    this.applied = next
  }

  private currentSettings(): NetworkSettings {
    return this.options.settings().network
  }

  private async ensureProxy(): Promise<void> {
    if (this.proxy) return
    const settings = this.currentSettings()
    const proxy = new NetworkProxy({
      host: NETWORK_PROXY_HOST,
      port: settings.port,
      store: this.store,
      certificates: this.certificates,
      engine: () => this.engine,
      sessionId: () => this.sessionId,
      settings: () => this.currentSettings(),
      log: this.options.log,
      emit: this.emitEvent,
      breakpoints: this.breakpointController,
      diagnostic: (diagnostic) => this.diagnose(diagnostic),
      maskUrl: (url) => maskUrl(url),
      maskHeaders: (headers) => this.maskHeaderList(headers),
      redactText: (text) => this.maskText(text),
      processFor: (address, port) => this.processes.lookup(address, port),
      now: this.now
    })
    try {
      await proxy.start()
    } catch (error) {
      try {
        await proxy.stop()
      } catch (stopError) {
        this.options.log.debug('A failed proxy listener could not be closed', stopError)
      }
      throw error
    }
    this.proxy = proxy
    this.proxyPort = proxy.port()
  }

  private async stopProxy(): Promise<void> {
    const proxy = this.proxy
    this.proxy = null
    this.proxyPort = null
    if (!proxy) return
    try {
      await proxy.stop()
    } catch (error) {
      this.options.log.warn('The network proxy did not stop cleanly', error)
    }
  }

  /** Recreates the proxy on the new port and re-points the browser and system proxy at it. */
  private async changePort(): Promise<void> {
    const settings = this.currentSettings()
    try {
      await this.stopProxy()
      if (settings.systemProxy) {
        // enable() is a no-op while it believes the old port is still applied.
        await this.systemProxy.disable()
      }
      await this.ensureProxy()
      await this.applyBrowserProxy()
      await this.applySystemProxy()
      this.options.log.info(`The network proxy moved to ${NETWORK_PROXY_HOST}:${this.proxyPort}`)
    } catch (error) {
      const message = redactSecrets(errorMessage(error))
      this.options.log.error('The network proxy could not move to the new port', error)
      await this.releaseBrowser()
      await this.stopProxy()
      this.state = 'failed'
      this.error = message
      this.diagnose({ kind: 'proxy', severity: 'error', message: 'The network proxy could not listen on the new port.', detail: message })
    }
  }

  /** Whether the daemon terminates QUIC right now: transparent interception with QUIC and HTTPS decryption on. */
  private quicTerminating(): boolean {
    const settings = this.currentSettings()
    return this.engineActive && !this.engineProxyMode && settings.quicIntercept && settings.captureHttps
  }

  private async applyBrowserProxy(): Promise<void> {
    const browser = this.options.browser
    this.browserProxied = false
    if (!browser) return
    browser.setQuicTermination?.(this.quicTerminating())
    if (this.engineActive && !this.engineProxyMode) {
      // Transparent interception needs no proxy: the tunnel carries the
      // browser's traffic, and Roar's leaves are trusted for it all the same.
      try {
        await browser.setNetworkProxy(null)
      } catch (error) {
        this.options.log.warn('The browser proxy could not be cleared', error)
      }
      if (this.currentSettings().captureHttps) browser.setCertificateTrust((host, pem) => this.certificates.acceptsCertificate(host, pem))
      else browser.setCertificateTrust(null)
      return
    }
    if (!this.currentSettings().browserProxy) {
      try {
        await browser.setNetworkProxy(null)
      } catch (error) {
        this.options.log.warn('The browser proxy could not be cleared', error)
        this.diagnose({ kind: 'proxy', severity: 'warning', message: 'Roar could not clear its browser proxy setting.', detail: errorMessage(error) })
      }
      browser.setCertificateTrust(null)
      return
    }
    const port = this.activeProxyPort()
    if (port === null) return
    try {
      await browser.setNetworkProxy({ host: NETWORK_PROXY_HOST, port })
      browser.setCertificateTrust((host, pem) => this.certificates.acceptsCertificate(host, pem))
      this.browserProxied = true
    } catch (error) {
      this.options.log.warn('The browser could not be routed through the network proxy', error)
      this.diagnose({ kind: 'proxy', severity: 'warning', message: 'Roar could not route its browser through the network proxy.', detail: errorMessage(error) })
      try {
        await browser.setNetworkProxy(null)
      } catch (resetError) {
        this.options.log.debug('The browser proxy could not be cleared after a failure', resetError)
      }
      browser.setCertificateTrust(null)
    }
  }

  private async releaseBrowser(): Promise<void> {
    this.browserProxied = false
    const browser = this.options.browser
    if (!browser) return
    browser.setQuicTermination?.(false)
    try {
      await browser.setNetworkProxy(null)
    } catch (error) {
      this.options.log.warn('The browser proxy could not be reset', error)
      this.diagnose({ kind: 'proxy', severity: 'warning', message: 'Roar could not reset its browser proxy setting.', detail: errorMessage(error) })
    }
    try {
      browser.setCertificateTrust(null)
    } catch (error) {
      this.options.log.warn('The browser certificate trust could not be reset', error)
    }
  }

  private async applySystemProxy(): Promise<void> {
    const settings = this.currentSettings()
    try {
      const port = this.activeProxyPort()
      if (settings.systemProxy && port !== null) {
        const state = await this.systemProxy.enable(NETWORK_PROXY_HOST, port)
        this.systemProxyDetected = true
        if (state.error) this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy could not be enabled.', detail: state.error })
        else if (state.enabled) this.options.log.info(`The system proxy now points at Roar (${state.detail ?? 'system'})`)
        else this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy was not changed.', detail: state.detail ?? undefined })
      } else {
        const state = await this.systemProxy.disable()
        if (state.error) this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy could not be reset.', detail: state.error })
      }
    } catch (error) {
      this.options.log.warn('The system proxy could not be changed', error)
      this.diagnose({ kind: 'system-proxy', severity: 'warning', message: 'The system proxy could not be changed.', detail: errorMessage(error) })
    }
  }

  private async diagnoseTrust(): Promise<void> {
    try {
      const info = await this.certificates.info()
      if (info.trusted) return
      this.diagnose({
        kind: 'trust',
        severity: 'info',
        message: 'The Roar certificate authority is not in the system trust store. Roar’s browser trusts it; other applications will reject its certificates until it is installed.',
        detail: info.installHint
      })
    } catch (error) {
      this.options.log.debug('The certificate trust state could not be read', error)
    }
  }

  private async systemProxyState(): Promise<NetworkSystemProxyState> {
    if (!this.systemProxyDetected) {
      this.systemProxyDetected = true
      try {
        await this.systemProxy.detect()
      } catch (error) {
        this.options.log.debug('The system proxy could not be detected', error)
      }
    }
    return this.systemProxy.state()
  }

  /* ───────────── Status and events ───────────── */

  async status(): Promise<NetworkStatus> {
    const settings = this.currentSettings()
    if (this.disposed) {
      return {
        state: 'stopped',
        proxy: null,
        ca: null,
        browserProxied: false,
        systemProxy: this.systemProxy.state(),
        capture: { flows: 0, bytes: 0, sessionId: null, sessionName: null, startedAt: null, dropped: 0 },
        limits: limitsOf(settings),
        paused: 0,
        rules: 0,
        agent: settings.agent,
        error: null,
        engine: null,
        liveCapture: null,
        helper: { bundled: false, installed: false, connected: false, version: null, expected: null, compatibility: null, remedy: null, systemTrust: null }
      }
    }
    let ca: NetworkCertificateInfo | null = null
    try {
      ca = await this.certificates.info()
    } catch (error) {
      this.options.log.debug('The network certificate could not be read', error)
    }
    const stats = this.store.stats()
    const engine: NetworkEngineStatus | null = this.engineClient
      ? {
          connected: this.engineClient.connected,
          active: this.engineActive,
          state: this.engineStatus?.state ?? null,
          version: this.engineHello?.version ?? null,
          capabilities: this.engineHello?.capabilities ?? [],
          interface: this.engineStatus?.interface ?? null,
          flows: this.engineStatus?.flows ?? 0
        }
      : null
    return {
      state: this.state,
      proxy: this.activeProxyPort() !== null ? { host: NETWORK_PROXY_HOST, port: this.activeProxyPort()! } : null,
      ca,
      browserProxied: this.browserProxied,
      systemProxy: await this.systemProxyState(),
      capture: {
        flows: stats.flows,
        bytes: stats.bytes,
        sessionId: this.sessionId,
        sessionName: this.sessionId !== null ? stats.sessionName : null,
        startedAt: this.sessionId !== null ? stats.startedAt : null,
        dropped: stats.dropped
      },
      limits: limitsOf(settings),
      paused: this.breakpointController.count(),
      rules: this.rules.rules().filter((rule) => rule.enabled).length,
      agent: settings.agent,
      error: this.error,
      engine,
      liveCapture: this.engineClient ? this.captureStore.state() : null,
      helper: await this.helperStatus()
    }
  }

  diagnostics(): NetworkDiagnostic[] {
    return this.diagnosticLog.map((diagnostic) => ({ ...diagnostic }))
  }

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  private get runner(): CommandRunner {
    return this.options.runner ?? systemRunner
  }

  /** The helper as an installed component, for Setup and the agent. */
  private async helperStatus(): Promise<NetworkHelperStatus> {
    const options = this.engineOptions
    const bundled = options?.helper ? await bundledHelperAvailable(options.helper, this.platform) : false
    const compatibility = this.helperCompat
    let remedy: string | null = null
    if (!this.engineClient) {
      remedy = bundled
        ? 'Install the network helper to capture every application on this machine, including traffic that ignores proxies, and HTTP/3.'
        : null
    } else if (compatibility && compatibility.state !== 'compatible') {
      remedy = describeHelperMismatch(compatibility)
    }
    return {
      bundled,
      installed: this.engineClient !== null,
      connected: this.engineClient?.connected ?? false,
      version: this.engineHello?.version ?? null,
      expected: options?.expectedHelperVersion ?? null,
      compatibility: compatibility?.state ?? null,
      remedy,
      systemTrust: await this.certificates.systemTrustStatus()
    }
  }

  /**
   * Connects to an installed helper that nothing has connected to yet, so
   * Setup can show its version before interception is ever started. A helper
   * that was just installed may need a moment to open its endpoint.
   */
  async probeHelper(attempts = 1): Promise<void> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const lifecycle = this.engineLifecycle
      if (!lifecycle || this.disposed) return
      if (this.engineClient?.connected && this.engineHello) break
      try {
        const hello = await lifecycle.negotiate()
        this.engineHello = hello
        this.helperCompat = helperCompatibility(this.engineOptions?.expectedHelperVersion, hello.version)
        break
      } catch (error) {
        this.options.log.debug('The network helper did not answer a probe', error)
        if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 1_000))
      }
    }
    await this.emitStatus()
  }

  /** Replaces the engine client after the helper was installed: the token may be new. */
  private async reattachEngine(): Promise<void> {
    const options = this.engineOptions
    if (!options) return
    const token = await loadToken(options.token, this.options.platform)
    if (!token) {
      throw new NetworkServiceError(
        'The helper was installed, but this account cannot read its token yet. Sign out and back in, then open Setup again.'
      )
    }
    this.engineClient?.close()
    this.engineClient = null
    this.engineLifecycle = null
    this.engineHello = null
    this.helperCompat = null
    this.attachEngine({ ...options, token })
    await this.probeHelper(15)
  }

  /**
   * Installs or updates the network helper through the platform's
   * administrator prompt, then connects to it. Interception that was running
   * is stopped first — the service restarts under the new binary — and
   * started again afterwards.
   */
  async setupHelper(): Promise<NetworkStatus> {
    const options = this.engineOptions
    const helper = options?.helper
    if (!options || !helper || !(await bundledHelperAvailable(helper, this.platform))) {
      throw new NetworkServiceError('This build of Roar does not carry the network helper for this platform.')
    }
    if (this.helperBusy) throw new NetworkServiceError('The network helper is already being set up.')
    this.helperBusy = true
    const wasRunning = this.state === 'running'
    try {
      if (wasRunning) await this.stop()
      const uid = typeof process.getuid === 'function' ? process.getuid() : null
      const output = await runElevated({
        platform: this.platform,
        runner: this.runner,
        binary: helper.binary,
        args: helperInstallArgs(helper, this.platform, uid),
        stageBinary: options.stageHelper === true
      })
      this.options.log.info(`The network helper was installed: ${output.trim().split(/\r?\n/).slice(0, 3).join(' | ')}`)
      await this.reattachEngine()
      this.diagnose({ kind: 'engine', severity: 'info', message: `The network helper ${helper.version} is installed and running idle.` })
    } catch (error) {
      if (error instanceof NetworkServiceError) throw error
      if (error instanceof ElevationCancelledError) throw new NetworkServiceError(error.message)
      throw new NetworkServiceError(`The network helper could not be installed: ${redactSecrets(errorMessage(error))}`)
    } finally {
      this.helperBusy = false
    }
    if (wasRunning) {
      try {
        await this.start()
      } catch (error) {
        this.options.log.warn('Capture did not restart after the helper was set up', error)
      }
    }
    await this.emitStatus()
    return this.status()
  }

  /**
   * Makes every account on this machine trust Roar's authority, through the
   * administrator prompt (`roar-prowl trust install`), or removes it.
   */
  async setSystemTrust(trusted: boolean): Promise<NetworkCertificateInfo> {
    const helper = this.engineOptions?.helper
    if (!helper || !(await bundledHelperAvailable(helper, this.platform))) {
      throw new NetworkServiceError('Machine-wide trust needs the network helper, which this build of Roar does not carry for this platform.')
    }
    try {
      await this.certificates.ensure()
      await runElevated({
        platform: this.platform,
        runner: this.runner,
        binary: helper.binary,
        args: trustArgs(trusted ? 'install' : 'uninstall', this.certificates.certPath),
        stageBinary: this.engineOptions?.stageHelper === true
      })
    } catch (error) {
      if (error instanceof ElevationCancelledError) throw new NetworkServiceError(error.message)
      throw new NetworkServiceError(
        `${trusted ? 'Machine-wide trust could not be installed' : 'Machine-wide trust could not be removed'}: ${redactSecrets(errorMessage(error))}`
      )
    } finally {
      this.certificates.invalidateSystemTrust()
    }
    await this.emitStatus()
    return this.certificateInfo()
  }

  private emitEvent = (event: NetworkEvent): void => {
    if (event.type === 'flow' || event.type === 'flows-removed' || event.type === 'cleared') this.correlationEpoch++
    if (this.disposed) return
    this.options.emit(event)
  }

  private async emitStatus(): Promise<void> {
    try {
      this.emitEvent({ type: 'status', status: await this.status() })
    } catch (error) {
      this.options.log.warn('The network status could not be sent', error)
    }
  }

  private emitFlow(flow: NetworkFlowSummary): void {
    this.emitEvent({
      type: 'flow',
      flow: {
        ...flow,
        url: maskUrl(flow.url),
        ...(flow.error ? { error: redactSecrets(flow.error) } : {})
      }
    })
  }

  private diagnose(input: Omit<NetworkDiagnostic, 'id' | 'at'>): void {
    const key = `${input.kind}|${input.host ?? ''}|${input.message}`
    const now = this.now()
    const last = this.recentDiagnostics.get(key)
    if (last !== undefined && now - last < DIAGNOSTIC_DEDUPE_MS) return
    this.recentDiagnostics.set(key, now)
    if (this.recentDiagnostics.size > MAX_DIAGNOSTIC_KEYS) {
      for (const [stale, at] of this.recentDiagnostics) {
        if (now - at >= DIAGNOSTIC_DEDUPE_MS) this.recentDiagnostics.delete(stale)
      }
    }
    const diagnostic: NetworkDiagnostic = {
      id: `diag_${newId()}`,
      at: now,
      ...input,
      ...(input.detail ? { detail: redactSecrets(input.detail) } : {})
    }
    this.diagnosticLog.push(diagnostic)
    if (this.diagnosticLog.length > MAX_DIAGNOSTICS) this.diagnosticLog.shift()
    if (input.severity === 'error') this.options.log.error(`Network diagnostic: ${input.message}`, diagnostic.detail)
    else if (input.severity === 'warning') this.options.log.warn(`Network diagnostic: ${input.message}`, diagnostic.detail)
    else this.options.log.info(`Network diagnostic: ${input.message}`, diagnostic.detail)
    this.emitEvent({ type: 'diagnostic', diagnostic })
  }

  /* ───────────── Masking ───────────── */

  private redactedHeaderNames(): Set<string> {
    const source = this.currentSettings().redactHeaders
    if (this.redactedHeaders?.source === source) return this.redactedHeaders.names
    const names = new Set<string>()
    for (const part of source.split(',')) {
      const name = part.trim().toLowerCase()
      if (name && TOKEN.test(name)) names.add(name)
    }
    this.redactedHeaders = { source, names }
    return names
  }

  private maskHeaderList(headers: NetworkHeader[]): NetworkHeader[] {
    const extra = this.redactedHeaderNames()
    return headers.map((header) => {
      if (extra.has(header.name.toLowerCase())) return { name: header.name, value: `[hidden: ${header.value.length} characters]` }
      const masked = maskHeaders({ [header.name]: header.value })[header.name]
      return { name: header.name, value: masked ?? '' }
    })
  }

  private maskText(text: string): string {
    return this.currentSettings().redactBodies ? redactSecrets(text) : text
  }

  private maskTrace(trace: NetworkRuleTrace[]): NetworkRuleTrace[] {
    return trace.map((entry) => ({
      ...entry,
      reasons: entry.reasons.map((reason) => redactSecrets(reason)),
      actions: entry.actions.map((action) => redactSecrets(action))
    }))
  }

  private previewText(body: CapturedBody): string {
    if (body.binary) return `[binary body: ${body.size} bytes]`
    const masked = this.maskText(textOf(body.data, body.charset))
    return masked.length > MAX_PREVIEW_CHARS ? `${masked.slice(0, MAX_PREVIEW_CHARS)}…` : masked
  }

  /* ───────────── Flows ───────────── */

  listFlows(query: NetworkFlowQuery): NetworkFlowPage {
    const page = this.store.list(query)
    return {
      ...page,
      flows: page.flows.map((flow) => ({
        ...flow,
        url: maskUrl(flow.url),
        ...(flow.error ? { error: redactSecrets(flow.error) } : {})
      }))
    }
  }

  detail(id: string): NetworkFlowDetail {
    const flow = this.store.detail(id)
    if (!flow) throw new NetworkServiceError(`Flow ${id} was not found. It may have been removed by the history limit.`)
    return {
      ...flow,
      url: maskUrl(flow.url),
      requestHeaders: this.maskHeaderList(flow.requestHeaders),
      responseHeaders: this.maskHeaderList(flow.responseHeaders),
      ruleTrace: this.maskTrace(flow.ruleTrace),
      messages: flow.messages.map((message) => ({ ...message, text: this.maskText(message.text) })),
      ...(flow.error ? { error: redactSecrets(flow.error) } : {})
    }
  }

  async body(request: NetworkBodyRequest): Promise<NetworkBodyResult> {
    try {
      // Masking is a whole-body operation: a value that spans a range boundary
      // must be replaced as one value, not missed by both ranges.
      return await this.store.body(request, this.currentSettings().redactBodies ? redactSecrets : undefined)
    } catch (error) {
      throw serviceError(error)
    }
  }

  async compare(aId: string, bId: string): Promise<NetworkCompareResult> {
    const a = this.detail(aId)
    const b = this.detail(bId)
    const leftHeaders = a.responseHeaders
    const rightHeaders = b.responseHeaders
    const names: string[] = []
    const seen = new Set<string>()
    for (const header of [...leftHeaders, ...rightHeaders]) {
      const lower = header.name.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      names.push(header.name)
    }
    const headers = names.map((name) => {
      const lower = name.toLowerCase()
      const aValues = leftHeaders.filter((header) => header.name.toLowerCase() === lower).map((header) => header.value)
      const bValues = rightHeaders.filter((header) => header.name.toLowerCase() === lower).map((header) => header.value)
      return {
        name,
        a: aValues,
        b: bValues,
        same: aValues.length === bValues.length && aValues.every((value, index) => value === bValues[index])
      }
    })

    let bodyA: { data: Buffer; meta: NetworkBodyInfo } | null
    let bodyB: { data: Buffer; meta: NetworkBodyInfo } | null
    try {
      bodyA = await this.store.bodyData(aId, 'response')
      bodyB = await this.store.bodyData(bId, 'response')
    } catch (error) {
      throw serviceError(error)
    }
    let bodySame: boolean
    const bodyNotes: string[] = []
    if (!bodyA && !bodyB) {
      bodySame = true
      bodyNotes.push('Neither flow has a stored response body.')
    } else if (!bodyA || !bodyB) {
      bodySame = false
      bodyNotes.push('Only one flow has a stored response body.')
    } else {
      bodySame = bodyA.data.equals(bodyB.data)
      if (bodyA.meta.truncated || bodyB.meta.truncated) {
        bodyNotes.push('A stored response body was cut at the capture limit, so the comparison covers the stored bytes only.')
      }
    }
    if (bodyNotes.length === 0) bodyNotes.push(bodySame ? 'The stored response bodies are byte-for-byte equal.' : 'The stored response bodies differ.')

    return {
      a: aId,
      b: bId,
      status: { a: a.status, b: b.status, same: a.status === b.status },
      headers,
      body: {
        same: bodySame,
        a: bodyA ? bodyInfoOf(bodyA.meta) : null,
        b: bodyB ? bodyInfoOf(bodyB.meta) : null,
        note: bodyNotes.join(' ')
      },
      timing: { a: a.durationMs, b: b.durationMs },
      note:
        'Response status, headers and body are compared. Credential header values are hidden before comparison, so a difference in a hidden value is not visible here.'
    }
  }

  /* ───────────── Sending ───────────── */

  /** The sends a window is waiting on; used when the renderer reloads mid-question. */
  pendingSendApprovals(): NetworkSendApprovalRequest[] {
    return this.approvals.list()
  }

  /** Answers a send's approval question. */
  resolveSendApproval(id: string, decision: NetworkSendApprovalDecision): { accepted: boolean; message?: string } {
    return this.approvals.resolve(id, decision)
  }

  /** Turns a policy refusal into a typed error, recording the destination for the diagnostic log. */
  private refuseSend(
    code: 'E_SEND_POLICY_REQUIRED' | 'E_SEND_DNS' | 'E_SEND_BLOCKED' | 'E_APPROVAL_INVALID',
    message: string,
    detail: { credentialHeaders?: string[]; baselineOrigin?: string; finalOrigin?: string; destinationClass?: string } = {}
  ): NetworkServiceError {
    if (code !== 'E_SEND_DNS') {
      this.diagnose({
        kind: 'security',
        severity: 'warning',
        message,
        detail:
          code === 'E_SEND_POLICY_REQUIRED'
            ? 'Nothing was sent. Choose a credential policy and ask again.'
            : code === 'E_APPROVAL_INVALID'
              ? 'Nothing was sent: the approved plan and the plan to execute differ.'
              : 'Nothing was sent.'
      })
    }
    return new NetworkServiceError(message, code, detail)
  }

  /**
   * Roar must never loop back into its own proxy: that path is unbounded. The
   * block is unconditional — no setting, allowlist or approval turns it into a
   * decision — so it applies to the initial destination and to every redirect
   * hop a server might steer the request onto.
   */
  private proxyPortRefusal(plan: SendPlan): NetworkServiceError | null {
    const port = portOf(plan.url)
    const own = [this.proxyPort, this.engineActive && this.engineProxyMode ? this.daemonProxyPort : null]
    if (own.includes(port) && plan.addresses.some((address) => classifyAddress(address) === 'loopback')) {
      return this.refuseSend('E_SEND_BLOCKED', `Sending to Roar's own proxy port (${port}) is not allowed.`)
    }
    return null
  }

  /**
   * The daemon that executes sends, when one serves. While the daemon owns the
   * data plane, every send is planned, approved and executed through it: the
   * component that puts the request on the wire is the one that checks it. A
   * daemon that serves interception but cannot take the send right now
   * refuses it — this process never executes it instead, unchecked by the
   * engine that owns the network.
   */
  private sendEngine(): ProwlLifecycle | null {
    if (!this.engineActive) return null
    const lifecycle = this.engineLifecycle
    if (!lifecycle || !this.engineClient?.connected) {
      throw new NetworkServiceError('The network daemon is not connected, so the request was not sent. Send it again once the daemon reconnects.')
    }
    if (!(this.engineHello?.capabilities ?? []).includes('send')) {
      throw new NetworkServiceError("The running network daemon does not execute sends, so the request was not sent. Update Roar's network service.")
    }
    return lifecycle
  }

  /** Loopback ports of this process that no send may reach; the daemon adds its own listener. */
  private refusedSendPorts(): number[] {
    return this.proxy && this.proxyPort !== null ? [this.proxyPort] : []
  }

  /**
   * The test seam's answer for a host the daemon is asked to send to. In
   * production the daemon resolves every name itself; an injected resolver
   * answers here instead, and the daemon still classifies every address it is
   * given.
   */
  private async seamAddresses(url: URL): Promise<string[] | undefined> {
    const resolve = this.options.resolveDestination
    if (!resolve) return undefined
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
    if (isIP(host) !== 0) return undefined
    let resolved: Array<{ address: string }>
    try {
      resolved = await resolve(host)
    } catch (error) {
      throw new SendPolicyError(`The address ${host} could not be resolved: ${errorMessage(error)}`, 'E_SEND_DNS')
    }
    if (resolved.length === 0) throw new SendPolicyError(`The address ${host} did not resolve to any IP address.`, 'E_SEND_DNS')
    return resolved.map((entry) => entry.address)
  }

  /** The person's send policy, as the daemon's plan takes it. */
  private enginePolicy(settings: NetworkSettings['sendPolicy']): ProwlSendPlanParams['policy'] {
    return {
      allowlist: [...settings.allowlist],
      allowPrivate: settings.allowPrivate,
      allowLinkLocal: settings.allowLinkLocal,
      allowMetadata: settings.allowMetadata
    }
  }

  async send(request: NetworkSendRequest): Promise<NetworkSendResult> {
    if (this.disposed) throw new NetworkServiceError('The network environment is shutting down.')
    // Capture it now: stopping capture while this send is in flight must not
    // leave the flow pointing at a session that no longer exists.
    const sessionId = this.sessionId
    if (this.state !== 'running' || sessionId === null) {
      throw new NetworkServiceError('Network capture is not running. Start it before sending a request.')
    }
    const settings = this.currentSettings()
    const limit = settings.bodyLimit
    const timeoutMs = sendTimeout(request.timeoutMs)
    const startedAt = this.now()
    const engine = this.sendEngine()

    let replay: Awaited<ReturnType<FlowStore['rawRequest']>> = null
    if (request.replayOf) {
      try {
        replay = await this.store.rawRequest(request.replayOf)
      } catch (error) {
        throw serviceError(error)
      }
      if (!replay) throw new NetworkServiceError(`Flow ${request.replayOf} was not found, so there is nothing to replay.`)
    }

    const explicitBody = request.body !== undefined || request.bodyBase64 !== undefined
    if (request.body !== undefined && request.bodyBase64 !== undefined) {
      throw new NetworkServiceError('Send either a text body or a base64 body, not both.')
    }
    // A request body is written to the store when the exchange ends. A request
    // that announced one but has no recorded body would otherwise be replayed
    // without it — a silent change to what is sent. A bodiless request is fully
    // recorded from the start, so an open stream can still be replayed.
    if (replay && !explicitBody && !replay.bodyRecorded && declaresBody(replay.headers)) {
      throw new NetworkServiceError(
        replay.finished
          ? `Flow ${request.replayOf} ended before its request body was recorded, so it cannot be replayed exactly. Send the request again with an explicit body.`
          : `Flow ${request.replayOf} is still in progress, so its request body is not recorded yet. Replay it once it completes, or send it again with an explicit body.`
      )
    }
    if (replay?.bodyTruncated && !explicitBody) {
      throw new NetworkServiceError(
        `The request body of flow ${request.replayOf} was cut at the capture limit, so it cannot be replayed exactly. Send the request again with an explicit body.`
      )
    }
    if (replay && replay.bodySize > 0 && !replay.body && !explicitBody) {
      throw new NetworkServiceError(
        `The stored request body of flow ${request.replayOf} could not be read from disk, so it cannot be replayed. Send the request again with an explicit body.`
      )
    }

    const rawMethod = request.method ?? replay?.method
    if (!rawMethod) throw new NetworkServiceError('A method is required when the request is not a replay.')
    const method = rawMethod.trim().toUpperCase()
    if (!TOKEN.test(method)) throw new NetworkServiceError(`"${rawMethod}" is not a valid HTTP method.`)

    const rawUrl = request.url ?? replay?.url
    if (!rawUrl) throw new NetworkServiceError('An address is required when the request is not a replay.')
    const initialUrl = parseNetworkUrl(rawUrl)
    if (!initialUrl) throw new NetworkServiceError(`"${rawUrl}" is not an absolute http or https address.`)

    const headers = (replay?.headers ?? []).map((header) => ({ name: header.name, value: header.value }))
    const explicit = request.headers ?? {}
    const explicitNames = new Set<string>()
    for (const [name, value] of Object.entries(explicit)) {
      checkHeaderName(name)
      checkHeaderValue(name, value)
      explicitNames.add(name.toLowerCase())
      setHeader(headers, name, value)
    }
    const hostOverridden = explicitNames.has('host')
    removeHeader(headers, 'content-length')
    removeHeader(headers, 'transfer-encoding')

    let body: Buffer | null = null
    if (request.bodyBase64 !== undefined) body = decodeBase64(request.bodyBase64)
    else if (request.body !== undefined) body = Buffer.from(request.body, 'utf8')
    else if (replay) body = replay.body
    const usingStoredBody = !explicitBody && replay !== null && replay.body !== null
    const storedBodyIsEncoded = usingStoredBody && replay !== null && !replay.bodyDecoded
    if (!explicitNames.has('content-encoding') && !storedBodyIsEncoded) removeHeader(headers, 'content-encoding')

    let requestCaptured: CapturedBody | null = null
    if (body !== null) {
      try {
        requestCaptured = await prepareBody(body, {
          contentType: contentTypeOf(headers),
          contentEncoding: headerValue(headers, 'content-encoding'),
          receivedBytes: body.length,
          limit
        })
      } catch (error) {
        throw new NetworkServiceError(`The request body could not be read: ${redactSecrets(errorMessage(error))}`)
      }
    }
    let requestText = requestCaptured !== null && !requestCaptured.binary ? textOf(requestCaptured.data, requestCaptured.charset) : null

    const mutable: MutableRequest = { method, url: initialUrl, headers, bodyText: requestText }
    // Rules edit `mutable.headers` in place, and it is this same array; the
    // credential decision compares against a copy taken before any rule ran.
    const headersBeforeRules = headers.map((header) => ({ name: header.name, value: header.value }))

    const start: FlowStart = {
      sessionId,
      protocol: 'http/1.1',
      scheme: initialUrl.protocol === 'https:' ? 'https' : 'http',
      method,
      url: initialUrl.toString(),
      host: hostOf(initialUrl),
      port: portOf(initialUrl),
      requestHeaders: headers.map((header) => ({ ...header })),
      // There is no client socket: the agent or the UI asked Roar to send this.
      clientAddress: 'local',
      clientPort: 0,
      serverAddress: hostOf(initialUrl),
      serverPort: portOf(initialUrl),
      replayOf: request.replayOf ?? null,
      startedAt
    }
    let inserted: ReturnType<FlowStore['insert']>
    try {
      inserted = this.store.insert(start)
    } catch (error) {
      throw serviceError(error)
    }
    this.emitFlow(inserted.flow)
    if (inserted.removed.length > 0) this.emitEvent({ type: 'flows-removed', ids: inserted.removed })

    let requestHeaders = start.requestHeaders
    let responseHeaders: NetworkHeader[] = []
    let responseBody: CapturedBody | null = null
    let ruleTrace: NetworkRuleTrace[] = []
    let rulesApplied: string[] = []
    let status: number | undefined
    let statusText: string | undefined
    let tls: NetworkTlsInfo | null = null
    let upstreamLocalPort: number | null = null
    let server: NetworkServerInfo | null = null
    let mocked = false
    let rewritten = false
    let security: NetworkSendSecurity | null = null

    const finish = async (error: string | null, extra: Partial<FlowFinish> = {}): Promise<NetworkFlowSummary | null> => {
      const finish: FlowFinish = {
        status,
        statusText,
        requestHeaders,
        responseHeaders,
        requestBody: requestCaptured,
        responseBody,
        tls,
        ruleTrace,
        rules: rulesApplied,
        error,
        endedAt: this.now(),
        mocked,
        rewritten,
        upstreamLocalPort,
        server,
        security,
        ...extra
      }
      try {
        const result = await this.store.finish(inserted.flow.id, finish)
        if (result.flow) this.emitFlow(result.flow)
        if (result.removed.length > 0) this.emitEvent({ type: 'flows-removed', ids: result.removed })
        return result.flow
      } catch (storeError) {
        this.options.log.error('The sent exchange could not be recorded', storeError)
        this.diagnose({ kind: 'capture', severity: 'error', message: 'A sent exchange could not be recorded.', detail: errorMessage(storeError) })
        return null
      }
    }

    const result = (finished: NetworkFlowSummary | null): NetworkSendResult => {
      if (status === undefined) throw new NetworkServiceError('The server did not return an HTTP status.')
      return {
        flowId: inserted.flow.id,
        status,
        statusText: statusText ?? '',
        headers: this.maskHeaderList(responseHeaders),
        body: responseBody ? bodyInfo(responseBody) : null,
        preview: responseBody ? this.previewText(responseBody) : '',
        durationMs: finished?.durationMs ?? Math.max(0, this.now() - startedAt),
        mocked,
        rules: rulesApplied,
        security
      }
    }

    const policySettings = settings.sendPolicy
    let credentialSource: NetworkCredentialSource
    let plan: SendPlan
    if (engine) {
      // The daemon applies the person's rules, decides the credentials and the
      // destination, and holds the plan; what it answers is what will be sent.
      let planned: ProwlSendPlanResult
      try {
        const addresses = await this.seamAddresses(initialUrl)
        planned = await engine.planSend(
          {
            method,
            url: initialUrl.toString(),
            headers: headers.map((header) => ({ name: header.name, value: header.value })),
            requestRules: request.applyRules !== false,
            responseRules: request.applyRules !== false,
            baselineUrl: replay?.url ?? initialUrl.toString(),
            explicitHeaders: [...explicitNames],
            cause: 'send',
            ...(request.credentialPolicy ? { credentialPolicy: request.credentialPolicy } : {}),
            ...(request.credentialJustification ? { credentialJustification: request.credentialJustification } : {}),
            ...(request.replacementHeaders ? { replacementHeaders: Object.entries(request.replacementHeaders).map(([name, value]) => ({ name, value })) } : {}),
            policy: this.enginePolicy(policySettings),
            ...(addresses ? { addresses } : {}),
            ...(!hostOverridden ? { fillHost: { replayHost: replay ? headerValue(replay.headers, 'host') : null } } : {}),
            bodyLimit: limit,
            refusePorts: this.refusedSendPorts()
          },
          body
        )
      } catch (error) {
        const refusal = error instanceof SendPolicyError ? error : engineRefusal(error)
        if (refusal) {
          const failure = this.refuseSend(refusal.code, refusal.message, refusal.detail)
          await finish(failure.message)
          throw failure
        }
        const message = redactSecrets(errorMessage(error))
        await finish(message)
        throw new NetworkServiceError(`The network daemon could not plan the request: ${message}`)
      }
      ruleTrace = planned.ruleTrace
      rulesApplied = [...planned.rules]
      requestHeaders = planned.request.headers.map((header) => ({ ...header }))
      if (planned.requestBody) {
        rewritten = true
        body = Buffer.from(planned.requestBody.text, 'utf8')
        requestCaptured = bodyFromText(planned.requestBody.text, contentTypeOf(planned.request.headers), limit)
        requestText = planned.requestBody.text
      }
      if (planned.outcome === 'aborted') {
        await finish('Aborted by a network rule.')
        throw new NetworkServiceError(`A network rule aborted the request. Flow ${inserted.flow.id} records the rule trace.`)
      }
      if (planned.outcome === 'local') {
        const local = planned.local
        if (!local) throw new NetworkServiceError('The network daemon answered a mocked send without its response.')
        ruleTrace = [...ruleTrace, ...local.ruleTrace]
        rulesApplied = dedupe([...rulesApplied, ...local.rules])
        if (local.aborted) {
          await finish('Aborted by a network rule.')
          throw new NetworkServiceError(`A network rule aborted the request. Flow ${inserted.flow.id} records the rule trace.`)
        }
        status = local.status
        statusText = local.statusText
        responseHeaders = local.headers.map((header) => ({ ...header }))
        const allowsBody = statusHasBody(status)
        const text = allowsBody ? (local.body.text ?? '') : ''
        responseBody = allowsBody ? bodyFromText(text, contentTypeOf(responseHeaders), limit) : emptyBody(contentTypeOf(responseHeaders))
        if (allowsBody) setHeader(responseHeaders, 'content-length', String(Buffer.byteLength(text, 'utf8')))
        else removeHeader(responseHeaders, 'content-length')
        rewritten = rewritten || local.rewritten
        mocked = true
        const finished = await finish(null)
        return result(finished)
      }
      plan = planFromEngine(planned)
      credentialSource = plan.credentialSource
      mutable.method = plan.method
    } else {
      let requestContext: RuleContext | null = null
      if (request.applyRules !== false) {
        requestContext = { stage: 'request', protocol: 'http/1.1', request: mutable }
        try {
          const requestResult = await this.engine.request(requestContext)
          ruleTrace = requestResult.trace
          rulesApplied = requestResult.matched
          if (requestResult.terminal === 'abort') {
            await finish('Aborted by a network rule.')
            throw new NetworkServiceError(`A network rule aborted the request. Flow ${inserted.flow.id} records the rule trace.`)
          }
        } catch (error) {
          if (error instanceof NetworkServiceError) throw error
          const message = redactSecrets(errorMessage(error))
          await finish(message)
          throw new NetworkServiceError(`The network rules could not be applied: ${message}`)
        }
      }
      // The stored request shows what the rules produced, even when a mock answers it.
      requestHeaders = mutable.headers.map((header) => ({ ...header }))

      if (requestContext?.response) {
        const local = requestContext.response
        let localResponse: MutableResponse = {
          status: local.status,
          statusText: local.statusText,
          headers: local.headers.map((header) => ({ ...header })),
          bodyText: local.bodyText
        }
        if (request.applyRules !== false && this.engine.hasRules('response')) {
          const responseContext: RuleContext = { stage: 'response', protocol: 'http/1.1', request: mutable, response: localResponse }
          try {
            const responseResult = await this.engine.response(responseContext)
            ruleTrace = [...ruleTrace, ...responseResult.trace]
            rulesApplied = dedupe([...rulesApplied, ...responseResult.matched])
            if (responseResult.terminal === 'abort') {
              await finish('Aborted by a network rule.')
              throw new NetworkServiceError(`A network rule aborted the request. Flow ${inserted.flow.id} records the rule trace.`)
            }
            localResponse = responseContext.response ?? localResponse
          } catch (error) {
            if (error instanceof NetworkServiceError) throw error
            const message = redactSecrets(errorMessage(error))
            await finish(message)
            throw new NetworkServiceError(`The network response rules could not be applied: ${message}`)
          }
        }
        status = localResponse.status
        statusText = localResponse.statusText
        responseHeaders = localResponse.headers
        const allowsBody = statusHasBody(status)
        const text = allowsBody ? (localResponse.bodyText ?? '') : ''
        responseBody = allowsBody ? bodyFromText(text, contentTypeOf(responseHeaders), limit) : emptyBody(contentTypeOf(responseHeaders))
        if (allowsBody) setHeader(responseHeaders, 'content-length', String(Buffer.byteLength(text, 'utf8')))
        else removeHeader(responseHeaders, 'content-length')
        rewritten = rewritten || localResponse.bodyText !== local.bodyText
        mocked = true
        const finished = await finish(null)
        return result(finished)
      }

      if (mutable.bodyText !== requestText) {
        rewritten = true
        body = Buffer.from(mutable.bodyText ?? '', 'utf8')
        requestCaptured = bodyFromText(mutable.bodyText ?? '', contentTypeOf(mutable.headers), limit)
        requestText = mutable.bodyText
        removeHeader(mutable.headers, 'content-encoding')
      }

      mutable.headers = stripRoarHeaders(mutable.headers).headers
      // A rule that rewrote the address already replaced the host header, and a
      // later rule may have set it deliberately; only fill in a stale host from a
      // replay or a missing one when the address itself came from the caller.
      if (!hostOverridden && mutable.url.toString() === initialUrl.toString()) {
        const currentHost = headerValue(mutable.headers, 'host')
        const replayHost = replay ? headerValue(replay.headers, 'host') : null
        if (currentHost === null || currentHost === replayHost) replaceHostHeader(mutable.headers, mutable.url)
      }
      removeHeader(mutable.headers, 'content-length')
      removeHeader(mutable.headers, 'transfer-encoding')
      requestHeaders = mutable.headers

      credentialSource = credentialSourceOf({
        original: headersBeforeRules,
        final: mutable.headers,
        explicitNames,
        originalUrl: initialUrl,
        finalUrl: mutable.url
      })
      const policyRequest: SendPolicyRequest = {
        ...(request.credentialPolicy ? { credentialPolicy: request.credentialPolicy } : {}),
        ...(request.credentialJustification ? { credentialJustification: request.credentialJustification } : {}),
        ...(request.replacementHeaders ? { replacementHeaders: request.replacementHeaders } : {})
      }
      const ruleChangedUrl = mutable.url.toString() !== initialUrl.toString()
      const ruleChangedCredentials = !sameCredentialHeaders(mutable.headers, headersBeforeRules)
      const cause = ruleChangedUrl || ruleChangedCredentials ? 'rule' : 'send'

      try {
        plan = await evaluateSend({
          method: mutable.method,
          url: mutable.url,
          headers: mutable.headers,
          baselineUrl: replay?.url ?? initialUrl.toString(),
          request: policyRequest,
          settings: policySettings,
          credentialSource,
          cause,
          ...(this.options.resolveDestination ? { resolve: this.options.resolveDestination } : {})
        })
      } catch (error) {
        if (error instanceof SendPolicyError) {
          const failure = this.refuseSend(error.code, error.message, error.detail)
          await finish(failure.message)
          throw failure
        }
        const message = redactSecrets(errorMessage(error))
        const failure = this.refuseSend('E_SEND_POLICY_REQUIRED', `The send could not be evaluated: ${message}`)
        await finish(failure.message)
        throw failure
      }
    }
    // The plan may have omitted or replaced credentials; the stored request and
    // the flow must show exactly what leaves the process.
    mutable.url = plan.url
    mutable.headers = plan.headers
    requestHeaders = mutable.headers

    // Roar must never loop back into its own proxy: that path is unbounded.
    const blocked = this.proxyPortRefusal(plan)
    if (blocked) {
      await finish(blocked.message)
      throw blocked
    }

    let chain: string[] = []
    let approvedBy: 'approved' | 'not-required' = plan.requiresApproval ? 'approved' : 'not-required'
    const approvalTimeoutMs = policySettings.approvalTimeoutSeconds * 1_000
    /**
     * The flow records a refused decision as faithfully as a granted one: the
     * destination the person was asked about, the credentials it would have
     * carried, and whether they denied it or let it expire.
     */
    const recordRefusal = (target: SendPlan, approval: 'denied' | 'timeout'): void => {
      const base = security ?? target.security
      const redirectChain = chain.length === 0 ? [target.finalOrigin] : chain.at(-1) === target.finalOrigin ? [...chain] : [...chain, target.finalOrigin]
      security = {
        ...base,
        finalOrigin: target.finalOrigin,
        originChanged: base.baselineOrigin !== target.finalOrigin,
        destinationClass: target.destinationClass,
        credentialPolicy: target.credentialPolicy,
        credentialHeaders: [...new Set([...base.credentialHeaders, ...target.credentialHeaders])],
        approval,
        redirectChain,
        // Nothing connected to the refused destination; a redirect keeps the
        // address the previous hop actually reached.
        pinnedAddress: security ? security.pinnedAddress : null
      }
    }
    const requestApproval = async (target: SendPlan, reason: SendPlan['approvalReason'], allowCredentialChoice: boolean): Promise<SendApprovalGrant> => {
      try {
        return await this.approvals.request({
          plan: target,
          reason: reason ?? 'unsafe-destination',
          redirectChain: chain.length === 0 ? [target.finalOrigin] : [...chain],
          timeoutMs: approvalTimeoutMs,
          allowCredentialChoice
        })
      } catch (error) {
        if (!(error instanceof SendApprovalError)) throw error
        recordRefusal(target, error.approval === 'timeout' ? 'timeout' : 'denied')
        await finish(error.message)
        this.diagnose({
          kind: 'security',
          severity: error.approval === 'timeout' ? 'warning' : 'error',
          host: target.url.hostname,
          message: error.message,
          detail:
            error.code === 'E_APPROVAL_DENIED'
              ? 'The person denied this destination. Do not try to reach it another way.'
              : error.code === 'E_APPROVAL_TIMEOUT'
                ? 'Nobody answered. Ask again only when someone is present.'
                : 'Open a Roar window and ask again, or choose a destination that needs no approval.'
        })
        throw new NetworkServiceError(error.message, error.code === 'E_APPROVAL_INVALID' ? 'E_APPROVAL_DENIED' : error.code)
      }
    }

    /**
     * Binds a grant to the plan about to run and returns the one-time token the
     * execution must present. A plan that no longer matches what the person
     * approved is refused and recorded as denied.
     */
    const authorizeHop = async (grant: SendApprovalGrant, target: SendPlan): Promise<string> => {
      try {
        if (engine && target.planId) {
          // The person's decision is bound to what they saw here; the daemon
          // mints the token for its own plan, and verifies it when it runs.
          this.approvals.bind(grant, target)
          return (await engine.authorizeSend(target.planId, target.hash)).token
        }
        return this.approvals.authorize(grant, target)
      } catch (error) {
        const refusal = error instanceof SendApprovalError ? error : engineRefusal(error)
        if (refusal) {
          recordRefusal(target, 'denied')
          const failure = this.refuseSend('E_APPROVAL_INVALID', refusal.message)
          await finish(failure.message)
          throw failure
        }
        const message = redactSecrets(errorMessage(error))
        recordRefusal(target, 'denied')
        await finish(message)
        throw new NetworkServiceError(`The approval could not be recorded with the network daemon: ${message} Nothing was sent.`)
      }
    }

    /**
     * Plans a redirect hop with the same boundary as the first request: the
     * daemon when it executes sends, the service's own policy otherwise.
     */
    const planHop = async (hop: {
      method: string
      url: URL
      headers: NetworkHeader[]
      policy: CredentialPolicy
      body: Buffer | null
      addresses: string[] | null
    }): Promise<SendPlan> => {
      if (!engine) {
        return evaluateSend({
          method: hop.method,
          url: hop.url,
          headers: hop.headers,
          baselineUrl: replay?.url ?? initialUrl.toString(),
          approvalBaselineUrl: current.url.toString(),
          request: {
            credentialPolicy: hop.policy,
            ...(hop.policy === 'replace' && request.replacementHeaders ? { replacementHeaders: request.replacementHeaders } : {})
          },
          settings: policySettings,
          credentialSource,
          cause: 'redirect',
          ...(hop.addresses ? { addresses: hop.addresses } : {}),
          ...(this.options.resolveDestination ? { resolve: this.options.resolveDestination } : {})
        })
      }
      let planned: ProwlSendPlanResult
      try {
        const addresses = hop.addresses ?? (await this.seamAddresses(hop.url))
        planned = await engine.planSend(
          {
            method: hop.method,
            url: hop.url.toString(),
            headers: hop.headers.map((header) => ({ name: header.name, value: header.value })),
            requestRules: false,
            responseRules: request.applyRules !== false,
            baselineUrl: replay?.url ?? initialUrl.toString(),
            approvalBaselineUrl: current.url.toString(),
            explicitHeaders: [],
            credentialSource,
            cause: 'redirect',
            credentialPolicy: hop.policy,
            ...(hop.policy === 'replace' && request.replacementHeaders
              ? { replacementHeaders: Object.entries(request.replacementHeaders).map(([name, value]) => ({ name, value })) }
              : {}),
            policy: this.enginePolicy(policySettings),
            ...(addresses ? { addresses } : {}),
            bodyLimit: limit,
            refusePorts: this.refusedSendPorts()
          },
          hop.body
        )
      } catch (error) {
        throw engineRefusal(error) ?? error
      }
      return planFromEngine(planned)
    }

    /** Executes a hop's plan in the daemon, which verifies its token and re-checks its destination first. */
    const executeEngineHop = async (lifecycle: ProwlLifecycle, target: SendPlan, token: string | null): Promise<SendHop> => {
      let executed: ProwlSendExecuteResult
      try {
        if (!target.planId) throw new NetworkServiceError('The plan was not made by the network daemon.')
        executed = await lifecycle.executeSend({
          planId: target.planId,
          ...(token ? { token } : {}),
          timeoutMs,
          followRedirects: request.redirectPolicy === 'follow'
        })
      } catch (error) {
        if (error instanceof ProwlError && error.prowlCode === 'E_SEND_UPSTREAM') {
          const tlsError = error.detail['tls'] === true
          const message = redactSecrets(error.message)
          if (tlsError) {
            this.diagnose({ kind: 'tls-upstream', severity: 'error', host: target.url.hostname, message: 'The server certificate could not be verified.', detail: message })
          }
          await finish(message)
          throw new NetworkServiceError(`${message} Flow ${inserted.flow.id} records the attempt.`)
        }
        const refusal = engineRefusal(error)
        if (refusal?.code === 'E_SEND_BLOCKED') {
          // The destination moved to a more sensitive address after it was
          // decided — DNS rebinding while the person was answering.
          if (security) security = { ...security, destinationClass: (refusal.detail.destinationClass as NetworkSendSecurity['destinationClass']) ?? security.destinationClass, pinnedAddress: null }
          const failure = this.refuseSend('E_SEND_BLOCKED', refusal.message, refusal.detail)
          await finish(failure.message)
          throw failure
        }
        if (refusal) {
          recordRefusal(target, 'denied')
          const failure = this.refuseSend('E_APPROVAL_INVALID', refusal.message)
          await finish(failure.message)
          throw failure
        }
        if (error instanceof NetworkServiceError) {
          await finish(error.message)
          throw error
        }
        const message = redactSecrets(errorMessage(error))
        await finish(message)
        throw new NetworkServiceError(`${message} Flow ${inserted.flow.id} records the attempt.`)
      }
      const response = executed.response
      return {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers.map((header) => ({ name: header.name, value: header.value })),
        tls: tlsInfoFromEngine(executed.tls),
        upstreamLocalPort: executed.localPort ?? null,
        server: executed.server ?? null,
        read: async (bodyLimit: number) => {
          let data: Buffer = Buffer.alloc(0)
          let error: Error | null = response.body.error ? new Error(response.body.error) : null
          if (response.body.bodyId && response.body.stored > 0) {
            try {
              data = await lifecycle.readBody(response.body.bodyId, 'response', response.body.stored, bodyLimit)
            } catch (readError) {
              error = readError instanceof Error ? readError : new Error(String(readError))
            }
          }
          return { data, total: response.body.size, truncated: response.body.truncated || data.length < Math.min(response.body.stored, bodyLimit), error }
        },
        cancel: () => {},
        engine: response
      }
    }

    // The token of the hop about to run, when that hop needed an approval. It is
    // presented and spent immediately before the request leaves, so what is
    // sent is exactly the plan the approval was bound to. When the daemon
    // executes the send, it minted the token for its own plan and verifies it in
    // `send.execute`, after looking the destination up again; when the service
    // executes it, the service's controller mints and verifies it.
    let hopToken: string | null = null
    if (plan.requiresApproval) {
      const grant = await requestApproval(plan, plan.approvalReason, false)
      hopToken = await authorizeHop(grant, plan)
    }

    chain = [plan.finalOrigin]
    security = {
      ...plan.security,
      approval: approvedBy,
      redirectChain: [plan.finalOrigin],
      pinnedAddress: null
    }

    let current: { plan: SendPlan; method: string; url: URL; headers: NetworkHeader[]; body: Buffer | null } = {
      plan,
      method: mutable.method,
      url: plan.url,
      headers: mutable.headers,
      body
    }
    const sendTimeoutMs = timeoutMs
    let upstream: SendHop
    for (let hop = 0; ; hop += 1) {
      if (engine) {
        const token = hopToken
        hopToken = null
        upstream = await executeEngineHop(engine, current.plan, token)
      } else {
        if (hopToken !== null) {
          const valid = this.approvals.verify(hopToken, current.plan.hash)
          hopToken = null
          if (!valid) {
            recordRefusal(current.plan, 'denied')
            const failure = this.refuseSend('E_APPROVAL_INVALID', 'The approval for this send expired or no longer matches the request. Nothing was sent.')
            await finish(failure.message)
            throw failure
          }
        }
        try {
          upstream = hopFromUpstream(
            await executeUpstream(
              {
                url: current.url,
                method: current.method,
                headers: current.headers,
                body: current.body,
                timeoutMs: sendTimeoutMs,
                pinnedAddresses: current.plan.addresses
              },
              this.options.log
            )
          )
        } catch (error) {
          const tlsError = isTlsFailure(error)
          const message = tlsError ? tlsFailureMessage(error) : redactSecrets(errorMessage(error))
          if (tlsError) {
            this.diagnose({
              kind: 'tls-upstream',
              severity: 'error',
              host: current.url.hostname,
              message: 'The server certificate could not be verified.',
              detail: message
            })
          }
          await finish(message)
          throw new NetworkServiceError(`${message} Flow ${inserted.flow.id} records the attempt.`)
        }
      }

      status = upstream.status
      statusText = upstream.statusText
      responseHeaders = upstream.headers.map((header) => ({ ...header }))
      tls = upstream.tls
      upstreamLocalPort = upstream.upstreamLocalPort
      server = upstream.server
      // Record the address the socket actually reached, not the one the
      // resolver answered with earlier.
      if (security) security = { ...security, pinnedAddress: upstream.server?.address ?? current.plan.pinnedAddress }
      requestHeaders = current.headers

      const location = headerValue(responseHeaders, 'location')
      if (request.redirectPolicy !== 'follow' || !redirectStatus(status) || !location) break
      if (hop >= MAX_REDIRECTS) {
        upstream.cancel()
        const message = `The server redirected more than ${MAX_REDIRECTS} times.`
        await finish(message)
        throw new NetworkServiceError(`${message} Flow ${inserted.flow.id} records the attempt.`)
      }
      let nextUrl: URL
      try {
        nextUrl = new URL(location, current.url)
      } catch {
        upstream.cancel()
        const message = `The server redirected to an address that could not be read: ${location}`
        await finish(message)
        throw new NetworkServiceError(`${message} Flow ${inserted.flow.id} records the attempt.`)
      }
      if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
        upstream.cancel()
        const message = `The server redirected to a ${nextUrl.protocol} address, which Roar does not follow.`
        await finish(message)
        throw new NetworkServiceError(`${message} Flow ${inserted.flow.id} records the attempt.`)
      }
      // The redirect body belongs to the hop that answered it; the next request
      // does not consume it.
      upstream.cancel()

      const sameOrigin = nextUrl.origin === current.url.origin
      const nextMethod = redirectMethod(status, current.method) === 'get' ? 'GET' : current.method
      const nextHeaders = current.headers.map((header) => ({ ...header }))
      let nextBody = current.body
      if (nextMethod === 'GET' && current.method !== 'GET') {
        nextBody = null
        removeHeader(nextHeaders, 'content-type')
        removeHeader(nextHeaders, 'content-encoding')
        removeHeader(nextHeaders, 'content-length')
        removeHeader(nextHeaders, 'transfer-encoding')
      }
      removeHeader(nextHeaders, 'content-length')
      removeHeader(nextHeaders, 'transfer-encoding')
      replaceHostHeader(nextHeaders, nextUrl)

      const refuseEvaluation = async (error: unknown): Promise<never> => {
        if (error instanceof SendPolicyError || error instanceof EngineSendRefusal) {
          const failure = this.refuseSend(error.code, error.message, error.detail)
          await finish(failure.message)
          throw failure
        }
        if (error instanceof NetworkServiceError) throw error
        const message = redactSecrets(errorMessage(error))
        const failure = this.refuseSend('E_SEND_POLICY_REQUIRED', `The redirect could not be evaluated: ${message}`)
        await finish(failure.message)
        throw failure
      }

      // A same-origin hop keeps the addresses this hop is pinned to: the host is
      // the same, so the only thing resolving it again could do is move the
      // connection somewhere the person has not seen. A cross-origin hop is a
      // different host and is resolved once — by the question put to the person
      // when there is one, so the hop runs on exactly the addresses they saw.
      let reuseAddresses: string[] | null = sameOrigin ? current.plan.addresses : null
      // The person's answer for this hop, when they were asked to choose. It
      // covers the hop's destination, so they are never asked twice about it.
      let hopGrant: SendApprovalGrant | null = null
      let hopPolicy: 'preserve' | 'omit' | 'replace' = 'preserve'
      if (!sameOrigin) {
        const configured = request.redirectCredentialPolicy ?? 'ask'
        const carries = credentialHeaderNames(nextHeaders).length > 0 || nextUrl.username !== '' || nextUrl.password !== ''
        if (configured === 'ask' && carries) {
          let provisional: SendPlan
          try {
            provisional = await planHop({ method: nextMethod, url: nextUrl, headers: nextHeaders, policy: 'preserve', body: nextBody, addresses: null })
          } catch (error) {
            return await refuseEvaluation(error)
          }
          const provisionalBlocked = this.proxyPortRefusal(provisional)
          if (provisionalBlocked) {
            await finish(provisionalBlocked.message)
            throw provisionalBlocked
          }
          hopGrant = await requestApproval(provisional, provisional.approvalReason ?? 'redirect', true)
          hopPolicy = hopGrant.policy ?? 'preserve'
          reuseAddresses = provisional.addresses
        } else {
          hopPolicy = configured === 'ask' ? 'preserve' : configured
        }
      }

      let nextPlan: SendPlan
      try {
        nextPlan = await planHop({ method: nextMethod, url: nextUrl, headers: nextHeaders, policy: hopPolicy, body: nextBody, addresses: reuseAddresses })
      } catch (error) {
        return await refuseEvaluation(error)
      }
      // Every hop is held to the same hard blocks as the initial send: a
      // redirect must not become the way around them.
      const blocked = this.proxyPortRefusal(nextPlan)
      if (blocked) {
        await finish(blocked.message)
        throw blocked
      }
      chain.push(nextPlan.finalOrigin)
      if (security) {
        security = {
          ...security,
          finalOrigin: nextPlan.finalOrigin,
          destinationClass: nextPlan.destinationClass,
          credentialPolicy: nextPlan.credentialPolicy,
          credentialHeaders: [...new Set([...security.credentialHeaders, ...nextPlan.credentialHeaders])],
          redirectChain: [...chain]
        }
      }
      if (nextPlan.requiresApproval) {
        // Every hop is decided on its own terms, not only the ones that leave the
        // origin: a hop that reaches an unsafe class needs its own approval. When
        // the person already answered this hop's credential question, that answer
        // covers the same destination and policy, and is bound to the hop here
        // instead of asking again; `authorize` refuses it if the plan moved.
        const grant = hopGrant ?? (await requestApproval(nextPlan, nextPlan.approvalReason, false))
        hopToken = await authorizeHop(grant, nextPlan)
      }
      if ((nextPlan.requiresApproval || hopGrant !== null) && security) security = { ...security, approval: 'approved' }
      current = { plan: nextPlan, method: nextMethod, url: nextPlan.url, headers: nextPlan.headers, body: nextBody }
    }

    if (security) {
      security = {
        ...security,
        originChanged: security.baselineOrigin !== security.finalOrigin,
        redirectChain: [...chain]
      }
    }

    // The flow records the exchange as it was initiated — its method, address and
    // planned headers — while the status and response belong to the hop that
    // answered last, as a browser's network panel reports a redirected request.
    // `security.redirectChain` names every origin the request passed through.
    const read = await upstream.read(limit, timeoutMs)
    if (read.truncated || read.error) upstream.cancel()
    const contentLength = numberHeader(responseHeaders, 'content-length')
    // A HEAD response carries the length of the representation it describes,
    // not of a body, so it must not be reported as a truncated body.
    const expectsBody = statusHasBody(status) && current.method !== 'HEAD'
    try {
      responseBody = await prepareBody(read.data, {
        contentType: contentTypeOf(responseHeaders),
        contentEncoding: headerValue(responseHeaders, 'content-encoding'),
        receivedBytes: expectsBody ? (contentLength ?? read.total) : read.total,
        truncated: read.truncated || read.error !== null || (expectsBody && contentLength !== null && read.total < contentLength),
        limit
      })
    } catch (error) {
      upstream.cancel()
      const message = redactSecrets(errorMessage(error))
      await finish(message)
      throw new NetworkServiceError(`The response body could not be read: ${message} Flow ${inserted.flow.id} records the status.`)
    }
    if (read.error) {
      const message = redactSecrets(errorMessage(read.error))
      await finish(message)
      throw new NetworkServiceError(`The response body could not be read completely: ${message} Flow ${inserted.flow.id} records the status and the partial body.`)
    }
    const originalText = responseBody.binary ? null : textOf(responseBody.data, responseBody.charset)

    if (upstream.engine) {
      // The daemon ran the response rules on the hop that answered last.
      const answered = upstream.engine
      ruleTrace = [...ruleTrace, ...answered.ruleTrace]
      rulesApplied = dedupe([...rulesApplied, ...answered.rules])
      if (answered.aborted) {
        await finish('Aborted by a network rule.')
        throw new NetworkServiceError(`A network rule aborted the response. Flow ${inserted.flow.id} records the rule trace.`)
      }
      if (answered.ruleTrace.length > 0) {
        if (!statusHasBody(status)) {
          responseBody = emptyBody(contentTypeOf(responseHeaders))
        } else if (answered.rewritten) {
          const text = answered.body.text ?? ''
          rewritten = true
          responseBody = bodyFromText(text, contentTypeOf(responseHeaders), limit)
          removeHeader(responseHeaders, 'content-encoding')
          setHeader(responseHeaders, 'content-length', String(Buffer.byteLength(text, 'utf8')))
        }
      }
    } else if (request.applyRules !== false && this.engine.hasRules('response')) {
      const responseContext: RuleContext = {
        stage: 'response',
        protocol: 'http/1.1',
        request: mutable,
        response: {
          status,
          statusText,
          headers: responseHeaders.map((header) => ({ ...header })),
          bodyText: originalText
        }
      }
      try {
        const responseResult = await this.engine.response(responseContext)
        ruleTrace = [...ruleTrace, ...responseResult.trace]
        rulesApplied = dedupe([...rulesApplied, ...responseResult.matched])
        if (responseResult.terminal === 'abort') {
          upstream.cancel()
          await finish('Aborted by a network rule.')
          throw new NetworkServiceError(`A network rule aborted the response. Flow ${inserted.flow.id} records the rule trace.`)
        }
      } catch (error) {
        if (error instanceof NetworkServiceError) throw error
        upstream.cancel()
        const message = redactSecrets(errorMessage(error))
        await finish(message)
        throw new NetworkServiceError(`The network response rules could not be applied: ${message}`)
      }
      const finalResponse = responseContext.response
      if (!finalResponse) throw new NetworkServiceError('The response rules removed the response.')
      status = finalResponse.status
      statusText = finalResponse.statusText
      responseHeaders = finalResponse.headers
      if (!statusHasBody(status)) {
        responseBody = emptyBody(contentTypeOf(responseHeaders))
      } else if (finalResponse.bodyText !== originalText) {
        rewritten = true
        responseBody = bodyFromText(finalResponse.bodyText ?? '', contentTypeOf(responseHeaders), limit)
        removeHeader(responseHeaders, 'content-encoding')
        setHeader(responseHeaders, 'content-length', String(Buffer.byteLength(finalResponse.bodyText ?? '', 'utf8')))
      }
    }

    const finished = await finish(null)
    return result(finished)
  }

  /* ───────────── Rules ───────────── */

  ruleState(): NetworkRuleState {
    return this.rules.state()
  }

  validateRule(draft: NetworkRuleDraft): NetworkRuleValidation {
    try {
      return { valid: true, error: null, rule: validateDraft(draft) }
    } catch (error) {
      return { valid: false, error: errorMessage(error), rule: null }
    }
  }

  async createRule(draft: NetworkRuleDraft, note?: string): Promise<NetworkRule> {
    return this.mutateRules(() => this.rules.create(draft, note))
  }

  async updateRule(id: string, draft: NetworkRuleDraft, note?: string): Promise<NetworkRule> {
    return this.mutateRules(() => this.rules.update(id, draft, note))
  }

  async setRuleEnabled(id: string, enabled: boolean): Promise<NetworkRule> {
    return this.mutateRules(() => this.rules.setEnabled(id, enabled))
  }

  async removeRule(id: string, note?: string): Promise<boolean> {
    return this.mutateRules(() => this.rules.remove(id, note))
  }

  async restoreRules(version: number): Promise<NetworkRuleState> {
    return this.mutateRules(() => this.rules.restore(version))
  }

  private async mutateRules<T>(mutate: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new NetworkServiceError('The network environment is shutting down.')
    let result: T
    try {
      result = await mutate()
    } catch (error) {
      throw serviceError(error)
    }
    let failure: Error | null = null
    try {
      this.refreshEngine()
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    }
    // The rules were saved either way, so the UI and the agent must hear about
    // the new version even when the proxy could not prepare them.
    this.emitEvent({ type: 'rules', version: this.rules.state().version })
    await this.emitStatus()
    if (failure) throw failure
    return result
  }

  private refreshEngine(): void {
    // The daemon gets every saved version; it runs the same rules for the
    // traffic it intercepts.
    void this.pushRules()
    try {
      this.engine.setRules(this.rules.rules())
    } catch (error) {
      this.options.log.error('The network rules could not be prepared', error)
      this.diagnose({
        kind: 'proxy',
        severity: 'error',
        message: 'The network rules could not be prepared, so the previous rules remain in effect.',
        detail: errorMessage(error)
      })
      throw new NetworkServiceError(`The rules were saved, but the proxy could not prepare them: ${errorMessage(error)}`)
    }
  }

  /* ───────────── Breakpoints ───────────── */

  breakpoints(): ReturnType<BreakpointController['list']> {
    return this.breakpointController.list()
  }

  resumeBreakpoint(id: string, decision: BreakpointResume): ReturnType<BreakpointController['resume']> {
    try {
      const breakpoint = this.breakpointController.resume(id, decision)
      void this.emitStatus()
      return breakpoint
    } catch (error) {
      throw serviceError(error)
    }
  }

  clearBreakpoints(): void {
    this.breakpointController.clear()
    void this.emitStatus()
  }

  /* ───────────── Certificates ───────────── */

  async certificateInfo(): Promise<NetworkCertificateInfo> {
    try {
      return await this.certificates.info()
    } catch (error) {
      throw serviceError(error)
    }
  }

  /** The authority certificate in PEM, for a store Roar cannot install into itself. */
  async certificatePem(): Promise<string> {
    try {
      return await this.certificates.certificatePem()
    } catch (error) {
      throw serviceError(error)
    }
  }

  /**
   * The pin every Roar leaf shares, for a browser started with
   * `--ignore-certificate-errors-spki-list`: one stable key certifies every
   * host, so one pin trusts Roar's leaves and nothing else.
   */
  async leafSpki(): Promise<string> {
    try {
      return await this.certificates.leafSpki()
    } catch (error) {
      throw serviceError(error)
    }
  }

  async installCertificateTrust(): Promise<NetworkCertificateInfo> {
    try {
      await this.certificates.installTrust()
    } catch (error) {
      throw serviceError(error)
    }
    await this.emitStatus()
    return this.certificateInfo()
  }

  async uninstallCertificateTrust(): Promise<NetworkCertificateInfo> {
    try {
      await this.certificates.uninstallTrust()
    } catch (error) {
      throw serviceError(error)
    }
    await this.emitStatus()
    return this.certificateInfo()
  }

  async resetCertificateAuthority(): Promise<NetworkCertificateInfo> {
    try {
      await this.certificates.reset()
    } catch (error) {
      throw serviceError(error)
    }
    this.diagnose({
      kind: 'trust',
      severity: 'warning',
      message: 'The certificate authority was replaced. Install the new one where its trust is needed.',
      detail: this.certificates.installHint()
    })
    await this.emitStatus()
    return this.certificateInfo()
  }

  /* ───────────── Sessions and history ───────────── */

  sessions(): NetworkSession[] {
    return this.store.sessions()
  }

  async startSession(name?: string): Promise<NetworkSession> {
    if (this.disposed) throw new NetworkServiceError('The network environment is shutting down.')
    if (this.state !== 'running') throw new NetworkServiceError('Start network capture before beginning a new session.')
    let session: NetworkSession
    try {
      session = this.store.startSession(name)
    } catch (error) {
      throw serviceError(error)
    }
    this.sessionId = session.id
    await this.emitStatus()
    this.options.log.info(`Started network capture session ${session.name}`)
    return session
  }

  async deleteSession(id: string): Promise<{ removed: number }> {
    let removed: string[]
    try {
      removed = this.store.deleteSession(id)
    } catch (error) {
      throw serviceError(error)
    }
    if (removed.length > 0) this.emitEvent({ type: 'flows-removed', ids: removed })
    await this.emitStatus()
    return { removed: removed.length }
  }

  async clearFlows(sessionId?: string): Promise<{ removed: number }> {
    let removed: string[]
    try {
      removed = this.store.clear(sessionId)
    } catch (error) {
      throw serviceError(error)
    }
    this.breakpointController.clear()
    if (removed.length > 0) this.emitEvent({ type: 'flows-removed', ids: removed })
    if (sessionId === undefined) this.emitEvent({ type: 'cleared' })
    await this.emitStatus()
    return { removed: removed.length }
  }

  async exportHar(options: { sessionId?: string; path?: string } = {}): Promise<{ path: string; flows: number }> {
    const page = this.store.list({ ...(options.sessionId ? { sessionId: options.sessionId } : {}), limit: MAX_EXPORT_CANDIDATES })
    const ids: string[] = []
    let bytes = 0
    for (const flow of page.flows) {
      if (ids.length >= MAX_EXPORT_FLOWS || bytes + flow.requestBytes + flow.responseBytes > MAX_EXPORT_BYTES) break
      ids.push(flow.id)
      bytes += flow.requestBytes + flow.responseBytes
    }
    if (ids.length === 0) {
      throw new NetworkServiceError(
        page.flows.length === 0
          ? 'There are no flows to export.'
          : `The newest flow is larger than the ${Math.round(MAX_EXPORT_BYTES / (1024 * 1024))} MB export limit, so it cannot be written as one HAR file.`
      )
    }
    let exported: { json: string; flows: number }
    try {
      exported = await this.store.exportHar({
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ids,
        redact: {
          url: (url) => maskUrl(url),
          headers: (headers) => this.maskHeaderList(headers),
          text: (text) => this.maskText(text)
        }
      })
    } catch (error) {
      throw serviceError(error)
    }
    const path = options.path?.trim() || join(this.exportsDir, `roar-${fileStamp(this.now())}.har`)
    try {
      await writeFileAtomic(path, exported.json)
    } catch (error) {
      throw new NetworkServiceError(`The HAR file could not be written to ${path}: ${errorMessage(error)}`)
    }
    this.options.log.info(`Exported ${exported.flows} network flows to ${path}`)
    return { path, flows: exported.flows }
  }

  /* ───────────── Live captures ───────────── */

  /** The daemon's capture files, newest first, from the control plane's index. */
  liveCaptures(): NetworkLiveCapture[] {
    return this.captureStore.list()
  }

  /** Starts a live pcapng capture of the tunnel, or of the device. */
  async startLiveCapture(options: NetworkLiveCaptureStart = {}): Promise<NetworkLiveCapture[]> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle) {
      throw new NetworkServiceError('Live packet capture needs the network daemon. Enable the network environment first.')
    }
    const settings = this.currentSettings()
    // Device capture reads the machine's interfaces through the daemon's own
    // packet source, which does not need interception; a tunnel capture
    // needs the tunnel to exist.
    const deviceMode = settings.captureMode === 'device'
    if (!deviceMode && (!this.engineActive || this.engineProxyMode)) {
      throw new NetworkServiceError('Live packet capture needs the network daemon intercepting through its tunnel. Enable the network environment in transparent mode first.')
    }
    try {
      const result = await lifecycle.startCapture({
        mode: settings.captureMode,
        lan: options.lan ?? settings.captureLan === 'unicast',
        rotateMb: options.rotateMb ?? settings.captureRotateMb,
        rotateMinutes: options.rotateMinutes ?? settings.captureRotateMinutes
      })
      this.captureStore.sync(result.captures)
      await this.pruneCaptures(lifecycle)
      this.emitEvent({ type: 'captures' })
      void this.emitStatus()
      const state = this.captureStore.state()
      this.options.log.info(`Live packet capture started: ${state.files} files, ${state.bytes} bytes on disk`)
      return this.liveCaptures()
    } catch (error) {
      throw serviceError(error)
    }
  }

  /** Stops the running capture. The daemon closes its last file first. */
  async stopLiveCapture(): Promise<NetworkLiveCapture[]> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle) return this.liveCaptures()
    try {
      const result = await lifecycle.stopCapture()
      this.captureStore.sync(result.captures)
      this.emitEvent({ type: 'captures' })
      void this.emitStatus()
      return this.liveCaptures()
    } catch (error) {
      throw serviceError(error)
    }
  }

  /** Reconciles the index with the daemon's list and applies retention. */
  async refreshCaptures(): Promise<NetworkLiveCapture[]> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle || !this.engineActive) return this.liveCaptures()
    try {
      const result = await lifecycle.listCaptures()
      this.captureStore.sync(result.captures)
      await this.pruneCaptures(lifecycle)
      return this.liveCaptures()
    } catch (error) {
      this.options.log.warn('The daemon capture files could not be listed', error)
      return this.liveCaptures()
    }
  }

  /** One list after a burst of start/rotate/stop events, never one per event. */
  private scheduleCaptureRefresh(): void {
    if (!this.engineActive || this.disposed || this.captureRefreshTimer) return
    this.captureRefreshTimer = setTimeout(() => {
      this.captureRefreshTimer = null
      if (!this.engineActive || this.disposed) return
      void this.enqueue(async () => {
        await this.refreshCaptures()
        this.emitEvent({ type: 'captures' })
        await this.emitStatus()
      }).catch((error) => this.options.log.debug('A live capture refresh failed', error))
    }, 500)
    this.captureRefreshTimer.unref?.()
  }

  /**
   * Deletes the oldest finished captures beyond the retention bounds. A running
   * capture is never chosen, and a failure to delete one is reported and does
   * not stop pruning the rest.
   */
  private async pruneCaptures(lifecycle: ProwlLifecycle): Promise<void> {
    const settings = this.currentSettings()
    const maxBytes = settings.captureRetentionMb * 1024 * 1024
    const maxAgeMs = settings.captureRetentionMinutes > 0 ? settings.captureRetentionMinutes * 60_000 : 0
    for (const id of this.captureStore.retention(maxBytes, maxAgeMs, this.now())) {
      try {
        const result = await lifecycle.removeCapture(id)
        if (result.removed) this.captureStore.remove(id)
      } catch (error) {
        this.options.log.warn(`The old capture ${id} could not be removed`, error)
      }
    }
  }

  /** One filtered window of a live capture's packets, correlated to flows. */
  async capturePackets(id: string, query: NetworkCaptureQuery = {}): Promise<NetworkCapturePage> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle || !this.engineActive) throw new NetworkServiceError('Live packet capture is not running.')
    if (!this.captureStore.has(id)) {
      await this.refreshCaptures()
      if (!this.captureStore.has(id)) throw new NetworkServiceError(`Capture ${id} was not found.`)
    }
    try {
      const result = await lifecycle.queryPackets({
        captureId: id,
        offset: query.offset ?? 0,
        limit: Math.min(500, Math.max(1, query.limit ?? 200)),
        ...(query.protocol ? { protocol: query.protocol } : {}),
        ...(query.transport ? { transport: query.transport } : {}),
        ...(query.address ? { address: query.address } : {}),
        ...(query.port ? { port: query.port } : {}),
        ...(query.direction ? { direction: query.direction } : {}),
        ...(query.sinceMs ? { sinceMs: query.sinceMs } : {}),
        ...(query.untilMs ? { untilMs: query.untilMs } : {}),
        ...(query.minLength ? { minLength: query.minLength } : {}),
        ...(query.flowId ? { flowId: query.flowId } : {}),
        ...(query.raw ? { raw: true } : {})
      })
      return {
        packets: result.packets.map((packet) => this.capturePacket(packet)),
        nextOffset: result.nextOffset,
        done: result.done,
        scanned: result.scanned
      }
    } catch (error) {
      throw serviceError(error)
    }
  }

  private capturePacket(packet: ProwlCapturePacket): NetworkCapturePacket {
    const mapped: NetworkCapturePacket = {
      index: packet.index,
      at: packet.at,
      direction: packet.direction,
      length: packet.length,
      transport: packet.transport,
      protocol: packet.protocol,
      source: packet.source,
      sourcePort: packet.sourcePort,
      destination: packet.destination,
      destinationPort: packet.destinationPort,
      flowIds: []
    }
    if (packet.dns) mapped.dns = { ...packet.dns, answers: [...packet.dns.answers] }
    if (packet.quic) mapped.quic = { ...packet.quic }
    if (packet.flowId) mapped.flowId = packet.flowId
    if (packet.pid) mapped.pid = packet.pid
    if (packet.flags?.length) mapped.flags = [...packet.flags]
    if (packet.origin) mapped.origin = packet.origin
    if (packet.localPort) mapped.localPort = packet.localPort
    if (packet.raw) mapped.raw = packet.raw
    // A packet the daemon joined to a flow at capture time keeps that flow
    // ahead of anything the 5-tuple join finds now.
    mapped.flowIds = [
      ...(packet.flowId ? [packet.flowId] : []),
      ...this.correlatePacket(mapped).filter((id) => id !== packet.flowId)
    ].slice(0, MAX_CORRELATED_FLOWS)
    return mapped
  }

  /**
   * The flows a packet's 5-tuple and time match. The client side is the source
   * of an outbound packet and the destination of an inbound one; a flow that
   * carries a keep-alive connection is matched once for each packet, and time
   * overlap keeps a reused port from attributing an old exchange.
   */
  private correlatePacket(packet: NetworkCapturePacket): string[] {
    if (packet.direction === 'unknown' || packet.transport === 'icmp') return []
    const outbound = packet.direction === 'outbound'
    const clientAddress = outbound ? packet.source : packet.destination
    const clientPort = outbound ? packet.sourcePort : packet.destinationPort
    const serverAddress = outbound ? packet.destination : packet.source
    const serverPort = outbound ? packet.destinationPort : packet.sourcePort
    const at = packet.at
    const matched = new Set<string>()
    for (const flow of this.store.flowsForPacket(clientPort, serverPort)) {
      if (!addressesCompatible(flow.serverAddress, serverAddress)) continue
      if (!addressesCompatible(flow.clientAddress, clientAddress)) continue
      if (!overlaps(flow.startedAt, flow.endedAt, at, at)) continue
      matched.add(flow.id)
    }
    return [...matched].slice(0, MAX_CORRELATED_FLOWS)
  }

  /** Deletes one finished live capture file through the daemon. */
  async removeLiveCapture(id: string): Promise<boolean> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle) return false
    try {
      const result = await lifecycle.removeCapture(id)
      if (result.removed) {
        this.captureStore.remove(id)
        this.emitEvent({ type: 'captures' })
        void this.emitStatus()
      }
      return result.removed
    } catch (error) {
      throw serviceError(error)
    }
  }

  /** Writes a capture's raw pcapng bytes to a file the person chose. */
  async exportLiveCapture(id: string, path?: string): Promise<{ path: string; bytes: number }> {
    const lifecycle = this.engineLifecycle
    if (!lifecycle || !this.engineActive) throw new NetworkServiceError('Live packet capture is not running.')
    const target = path?.trim() || join(this.exportsDir, `${id}.pcapng`)
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(target, 'w')
      let offset = 0
      let written = 0
      let total = 0
      for (;;) {
        const chunk = await lifecycle.exportCapture(id, offset, PROWL_CAPTURE_EXPORT_CHUNK)
        total = chunk.total
        const data = Buffer.from(chunk.data, 'base64')
        if (data.length === 0) break
        await handle.write(data)
        offset += data.length
        written += data.length
        if (chunk.done) break
      }
      if (written === 0) throw new NetworkServiceError(`Capture ${id} had no bytes to export.`)
      this.options.log.info(`Exported capture ${id} (${written} of ${total} bytes) to ${target}`)
      return { path: target, bytes: written }
    } catch (error) {
      throw serviceError(error)
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  /* ───────────── Packets ───────────── */

  packets(): NetworkPacketSummary[] {
    return this.packetStore.list()
  }

  packet(id: string): NetworkPacketCapture {
    const capture = this.packetStore.get(id)
    if (!capture) throw new NetworkServiceError(`Packet capture ${id} was not found.`)
    return capture
  }

  async importPackets(input: NetworkPcapImport): Promise<NetworkPacketCapture> {
    try {
      let capture: NetworkPacketCapture
      if (input.path) {
        capture = await this.packetStore.importFile(input.path, input.name)
      } else if (input.data) {
        capture = await this.packetStore.importBuffer(Buffer.from(input.data), input.name?.trim() || 'capture')
      } else {
        throw new NetworkServiceError('Choose a packet capture file to import.')
      }
      this.emitEvent({ type: 'packets' })
      this.options.log.info(`Imported packet capture ${capture.summary.name} (${capture.summary.packets} packets)`)
      return capture
    } catch (error) {
      throw serviceError(error)
    }
  }

  async removePackets(id: string): Promise<boolean> {
    try {
      const removed = await this.packetStore.remove(id)
      if (removed) this.emitEvent({ type: 'packets' })
      return removed
    } catch (error) {
      throw serviceError(error)
    }
  }

  async clearPackets(): Promise<void> {
    try {
      await this.packetStore.clear()
    } catch (error) {
      throw serviceError(error)
    }
    this.emitEvent({ type: 'packets' })
  }

  async exportPackets(id: string, path?: string): Promise<{ path: string; packets: number }> {
    const capture = this.packet(id)
    const payload = JSON.stringify({ format: 'roar-packets', version: 1, exportedAt: this.now(), capture }, null, 2)
    const target = path?.trim() || join(this.exportsDir, `${id}.json`)
    try {
      await writeFileAtomic(target, payload)
    } catch (error) {
      throw new NetworkServiceError(`The packet capture could not be written to ${target}: ${errorMessage(error)}`)
    }
    this.options.log.info(`Exported packet capture ${id} to ${target}`)
    return { path: target, packets: capture.summary.packets }
  }

  /**
   * Correlates a captured TCP connection with flows by the upstream socket's
   * local port and the server's address and port, then by time overlap. The
   * capture's orientation is also tried reversed, because a capture without a
   * handshake cannot always tell the client from the server.
   */
  private correlate = (connection: ParsedConnection): string[] => {
    const key = `${connection.key}|${connection.firstAt}|${connection.lastAt}|${connection.packets}`
    const cached = this.correlationCache.get(key)
    if (cached && cached.epoch === this.correlationEpoch) return cached.ids
    const ids = this.correlateNow(connection)
    if (this.correlationCache.size > MAX_CORRELATION_CACHE) this.correlationCache.clear()
    this.correlationCache.set(key, { epoch: this.correlationEpoch, ids })
    return ids
  }

  private correlateNow(connection: ParsedConnection): string[] {
    const matches = new Map<string, number>()
    const consider = (
      flows: Array<{ id: string; startedAt: number; endedAt: number | null; serverAddress: string }>,
      serverAddress: string
    ): void => {
      for (const flow of flows) {
        if (!addressesCompatible(flow.serverAddress, serverAddress)) continue
        if (!overlaps(flow.startedAt, flow.endedAt, connection.firstAt, connection.lastAt)) continue
        matches.set(flow.id, flow.startedAt)
      }
    }
    consider(this.store.flowsForUpstream(connection.clientPort, connection.serverPort), connection.serverAddress)
    consider(this.store.flowsForUpstream(connection.serverPort, connection.clientPort), connection.clientAddress)
    return [...matches.entries()]
      .sort((left, right) => left[1] - right[1])
      .map(([id]) => id)
      .slice(0, MAX_CORRELATED_FLOWS)
  }
}
