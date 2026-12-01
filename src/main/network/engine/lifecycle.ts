import { readFile } from 'node:fs/promises'

import {
  ProwlError,
  prowlDoctorResultSchema,
  prowlStatusResultSchema,
  PROWL_PROTOCOL_VERSION,
  type ProwlDoctorResult,
  type ProwlHelloResult,
  type ProwlStartParams,
  type ProwlStatusResult,
  PROWL_BODY_READ,
  prowlBreakpointResumeParamsSchema,
  prowlBreakpointsResultSchema,
  prowlCaptureStartParamsSchema,
  prowlCapturesResultSchema,
  prowlCaptureReadParamsSchema,
  prowlCaptureReadResultSchema,
  prowlCaptureExportParamsSchema,
  prowlCaptureExportResultSchema,
  prowlCaptureRemoveParamsSchema,
  prowlCaptureRemoveResultSchema,
  prowlPacketsQueryParamsSchema,
  prowlPacketsQueryResultSchema,
  PROWL_CAPTURE_EXPORT_CHUNK,
  prowlFlowBodyResultSchema,
  PROWL_SEND_INLINE_BODY,
  prowlSendAuthorizeParamsSchema,
  prowlSendAuthorizeResultSchema,
  prowlSendExecuteParamsSchema,
  prowlSendExecuteResultSchema,
  prowlSendPlanParamsSchema,
  prowlSendPlanResultSchema,
  prowlSendUploadParamsSchema,
  prowlSendUploadResultSchema,
  type ProwlSendAuthorizeResult,
  type ProwlSendExecuteParams,
  type ProwlSendExecuteResult,
  type ProwlSendPlanParams,
  type ProwlSendPlanResult,
  prowlRulesUpdateParamsSchema,
  prowlRulesUpdateResultSchema,
  prowlQuicTrustParamsSchema,
  prowlQuicTrustResultSchema,
  type ProwlQuicTrustParams,
  type ProwlQuicTrustResult,
  prowlTlsTrustParamsSchema,
  prowlTlsTrustResultSchema,
  type ProwlTlsTrustParams,
  type ProwlTlsTrustResult,
  type ProwlBreakpointResumeParams,
  type ProwlBreakpointsResult,
  type ProwlCaptureStartParams,
  type ProwlCapturesResult,
  type ProwlCaptureReadParams,
  type ProwlCaptureReadResult,
  type ProwlCaptureExportParams,
  type ProwlCaptureExportResult,
  type ProwlCaptureRemoveParams,
  type ProwlCaptureRemoveResult,
  type ProwlPacketsQueryParams,
  type ProwlPacketsQueryResult,
  type ProwlRulesUpdateParams,
  type ProwlRulesUpdateResult
} from '../../../shared/prowl'
import type { ProwlClient } from './client'

/**
 * The daemon's lifecycle operations, and the platform facts the control plane
 * needs before its first request: where the daemon listens and where the
 * installer wrote the per-install token. The paths mirror
 * `internal/control`'s defaults and `cmd/roar-prowl`'s state directories, so a
 * relocated install is a flag on the daemon and an override here, never a
 * second copy of the layout.
 *
 * Installing the daemon itself belongs to the installer (Phase 6): what the
 * control plane can do today is connect, negotiate, and drive start/stop and
 * `doctor`'s report of what an install is missing.
 */

/** Windows: the named pipe `internal/control` listens on. */
const WINDOWS_ENDPOINT = String.raw`\\.\pipe\roar-prowl`
/** macOS: the LaunchDaemon's socket. */
const MACOS_ENDPOINT = '/var/run/roar-prowl.sock'
/** Linux: the systemd service's socket. */
const LINUX_ENDPOINT = '/run/roar-prowl.sock'

/** The endpoint the daemon listens on, per platform. */
export function defaultEndpoint(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return WINDOWS_ENDPOINT
  if (platform === 'darwin') return MACOS_ENDPOINT
  return LINUX_ENDPOINT
}

/** Where the installer wrote the per-install token, per platform. */
export function defaultTokenPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const programData = process.env['ProgramData'] ?? String.raw`C:\ProgramData`
    return `${programData}\\Roar\\prowl\\token`
  }
  if (platform === 'darwin') return '/Library/Application Support/Roar/prowl/token'
  return '/var/lib/roar-prowl/token'
}

export const ENDPOINT_OVERRIDE_ENV = 'ROAR_PROWL_ENDPOINT'
export const TOKEN_OVERRIDE_ENV = 'ROAR_PROWL_TOKEN'

/** The endpoint to dial: an override, the environment's, or the platform's. */
export function resolveEndpoint(override?: string, platform: NodeJS.Platform = process.platform): string {
  return override?.trim() || process.env[ENDPOINT_OVERRIDE_ENV]?.trim() || defaultEndpoint(platform)
}

/**
 * The install token: an override, the environment's, or the token file's. A
 * token that cannot be read is not an error here — an uninstalled daemon is a
 * normal state — so the answer is null and the caller decides what that means.
 */
export async function loadToken(override?: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const explicit = override?.trim() || process.env[TOKEN_OVERRIDE_ENV]?.trim()
  if (explicit) return explicit
  try {
    const raw = await readFile(defaultTokenPath(platform), 'utf8')
    const token = raw.trim()
    return token.length > 0 ? token : null
  } catch {
    return null
  }
}

/**
 * A handshake the two sides cannot agree on. `system.hello` refuses a protocol
 * mismatch as `E_PROTOCOL`; this type carries both numbers so the UI can say
 * which side has to move.
 */
export class ProwlProtocolMismatchError extends Error {
  constructor(
    readonly clientProtocol: number,
    readonly daemonProtocol: number
  ) {
    super(
      `Roar speaks control protocol ${clientProtocol} and the daemon speaks ${daemonProtocol}. Update Roar or the Roar network service so both speak the same protocol.`
    )
    this.name = 'ProwlProtocolMismatchError'
  }
}

/** What interception should be started with. */
export interface ProwlStartChoices {
  transparent: boolean
  /** Start a live pcapng capture of the tunnel with interception; it needs `transparent`. */
  capture: boolean
  captureLan: boolean
  captureDir?: string
  quic: boolean
  dns: boolean
  bodyLimit: number
  /** Terminate TLS with leaves from the control plane's authority. */
  decrypt: boolean
  /** Run the daemon's explicit proxy listener on this loopback address. */
  proxy?: { host: '127.0.0.1' | '::1'; port: number } | null
  /** Whether requests may use HTTP/3 upstream (`auto` by default). */
  upstreamHttp3?: 'auto' | 'always' | 'never'
  /** The client processes whose QUIC may be terminated. */
  quicTrust?: Array<{ pid: number; path: string }>
  /**
   * The process trees whose TLS may be terminated when the scope is
   * `trusted`: the app's own processes and the browsers it started with
   * Roar's pin.
   */
  tlsTrust?: Array<{ pid: number; path: string }>
  /** Hosts always relayed without decryption: Roar's own AI providers and service endpoints. */
  protectedHosts?: string[]
  /** Limits TLS termination: `trusted` only for the trees `tlsTrust` names. */
  decryptScope?: 'all' | 'trusted'
}

/** The daemon's timeouts for the methods that do privileged work. */
const START_STOP_TIMEOUT_MS = 65_000

/** The lifecycle operations over one client, each mapping to one daemon method. */
export class ProwlLifecycle {
  constructor(private readonly client: ProwlClient) {}

  /**
   * Connects and returns the handshake. A protocol mismatch is typed; every
   * other failure is the connection's own.
   */
  async negotiate(): Promise<ProwlHelloResult> {
    try {
      return await this.client.connect()
    } catch (error) {
      if (error instanceof ProwlError && error.prowlCode === 'E_PROTOCOL') {
        const detail = error.detail as { client?: unknown; daemon?: unknown }
        throw new ProwlProtocolMismatchError(numberOf(detail['client'], PROWL_PROTOCOL_VERSION), numberOf(detail['daemon'], PROWL_PROTOCOL_VERSION))
      }
      throw error
    }
  }

  /** What the daemon is doing right now. */
  async status(timeoutMs?: number): Promise<ProwlStatusResult> {
    return this.client.request('system.status', undefined, prowlStatusResultSchema, timeoutMs)
  }

  /** Turns interception on. Resolves with the daemon's status once it is running. */
  async start(choices: ProwlStartChoices, timeoutMs: number = START_STOP_TIMEOUT_MS): Promise<ProwlStatusResult> {
    const params: ProwlStartParams = {
      transparent: choices.transparent,
      capture: choices.capture,
      captureLan: choices.captureLan,
      quic: choices.quic,
      dns: choices.dns,
      bodyLimit: choices.bodyLimit,
      decrypt: choices.decrypt,
      ...(choices.proxy ? { proxy: choices.proxy } : {}),
      ...(choices.captureDir !== undefined ? { captureDir: choices.captureDir } : {}),
      ...(choices.upstreamHttp3 ? { upstreamHttp3: choices.upstreamHttp3 } : {}),
      ...(choices.quicTrust && choices.quicTrust.length > 0 ? { quicTrust: choices.quicTrust } : {}),
      ...(choices.tlsTrust && choices.tlsTrust.length > 0 ? { tlsTrust: choices.tlsTrust } : {}),
      ...(choices.protectedHosts && choices.protectedHosts.length > 0 ? { protectedHosts: choices.protectedHosts } : {}),
      ...(choices.decryptScope === 'trusted' ? { decryptScope: choices.decryptScope } : {})
    }
    return this.client.request('system.start', params, prowlStatusResultSchema, timeoutMs)
  }

  /** Replaces the daemon's rule snapshot. */
  async updateRules(params: ProwlRulesUpdateParams, timeoutMs?: number): Promise<ProwlRulesUpdateResult> {
    return this.client.request('rules.update', prowlRulesUpdateParamsSchema.parse(params), prowlRulesUpdateResultSchema, timeoutMs)
  }

  /** Replaces the client processes whose QUIC the daemon may terminate. */
  async setQuicTrust(params: ProwlQuicTrustParams, timeoutMs?: number): Promise<ProwlQuicTrustResult> {
    return this.client.request('quic.trust', prowlQuicTrustParamsSchema.parse(params), prowlQuicTrustResultSchema, timeoutMs)
  }

  /** Replaces the process trees whose TLS the daemon may terminate in the `trusted` scope. */
  async setTlsTrust(params: ProwlTlsTrustParams, timeoutMs?: number): Promise<ProwlTlsTrustResult> {
    return this.client.request('tls.trust', prowlTlsTrustParamsSchema.parse(params), prowlTlsTrustResultSchema, timeoutMs)
  }

  /** Releases a held exchange with the control plane's decision. */
  async resumeBreakpoint(params: ProwlBreakpointResumeParams, timeoutMs?: number): Promise<ProwlBreakpointsResult> {
    return this.client.request('breakpoints.resume', prowlBreakpointResumeParamsSchema.parse(params), prowlBreakpointsResultSchema, timeoutMs)
  }

  /** Releases every held exchange as expired. */
  async clearBreakpoints(timeoutMs?: number): Promise<ProwlBreakpointsResult> {
    return this.client.request('breakpoints.clear', undefined, prowlBreakpointsResultSchema, timeoutMs)
  }

  /**
   * Reads a finished flow's body from the daemon in chunks, at most `limit`
   * bytes. The daemon releases a body once its last chunk is read.
   */
  async readBody(id: string, part: 'request' | 'response', total: number, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = []
    let offset = 0
    const wanted = Math.min(total, limit)
    while (offset < wanted) {
      const length = Math.min(PROWL_BODY_READ, wanted - offset)
      const result = await this.client.request('flows.body', { id, part, offset, length }, prowlFlowBodyResultSchema)
      const chunk = Buffer.from(result.data, 'base64')
      chunks.push(chunk)
      offset += chunk.length
      if (result.done || chunk.length === 0) break
    }
    return Buffer.concat(chunks)
  }

  /**
   * Decides a send in the daemon: its rules, the credential policy and the
   * destination. A body larger than travels inline is uploaded first, in
   * chunks, and the plan names the upload. Planning can wait on the resolver
   * and on a rule's delay, so it has a minute.
   */
  async planSend(params: Omit<ProwlSendPlanParams, 'body'>, body: Buffer | null, timeoutMs = 60_000): Promise<ProwlSendPlanResult> {
    let carried: ProwlSendPlanParams['body']
    if (body !== null && body.length > PROWL_SEND_INLINE_BODY) {
      let upload: string | undefined
      for (let offset = 0; offset < body.length; offset += PROWL_BODY_READ) {
        const chunk = body.subarray(offset, Math.min(body.length, offset + PROWL_BODY_READ))
        const result = await this.client.request(
          'send.upload',
          prowlSendUploadParamsSchema.parse({ ...(upload ? { upload } : {}), offset, total: body.length, data: chunk.toString('base64') }),
          prowlSendUploadResultSchema
        )
        upload = result.upload
      }
      carried = { upload }
    } else if (body !== null) {
      carried = { data: body.toString('base64') }
    }
    const parsed = prowlSendPlanParamsSchema.parse({ ...params, ...(carried ? { body: carried } : {}) })
    return this.client.request('send.plan', parsed, prowlSendPlanResultSchema, timeoutMs)
  }

  /** Mints the one-time token for an approved plan, bound to its hash. */
  async authorizeSend(planId: string, hash: string, timeoutMs?: number): Promise<ProwlSendAuthorizeResult> {
    return this.client.request('send.authorize', prowlSendAuthorizeParamsSchema.parse({ planId, hash }), prowlSendAuthorizeResultSchema, timeoutMs)
  }

  /**
   * Executes a plan the daemon holds. The send's own timeout bounds the
   * response and its body, so the request may wait for both.
   */
  async executeSend(params: ProwlSendExecuteParams): Promise<ProwlSendExecuteResult> {
    const parsed = prowlSendExecuteParamsSchema.parse(params)
    return this.client.request('send.execute', parsed, prowlSendExecuteResultSchema, parsed.timeoutMs * 2 + 15_000)
  }

  /**
   * Starts a live packet capture of the tunnel. The daemon refuses one while
   * another is running, while interception is not running through the tunnel,
   * and in `device` mode, which this daemon build does not have.
   */
  async startCapture(params: Partial<ProwlCaptureStartParams> & Pick<ProwlCaptureStartParams, 'mode'>, timeoutMs: number = START_STOP_TIMEOUT_MS): Promise<ProwlCapturesResult> {
    return this.client.request('capture.start', prowlCaptureStartParamsSchema.parse(params), prowlCapturesResultSchema, timeoutMs)
  }

  /** Ends the running capture once its last file is closed. Without one it only lists. */
  async stopCapture(timeoutMs: number = START_STOP_TIMEOUT_MS): Promise<ProwlCapturesResult> {
    return this.client.request('capture.stop', undefined, prowlCapturesResultSchema, timeoutMs)
  }

  /** The daemon's capture files, newest first. */
  async listCaptures(timeoutMs?: number): Promise<ProwlCapturesResult> {
    return this.client.request('capture.list', undefined, prowlCapturesResultSchema, timeoutMs)
  }

  /** One window of a capture's decoded packets. */
  async readCapture(params: Partial<ProwlCaptureReadParams> & Pick<ProwlCaptureReadParams, 'id'>, timeoutMs?: number): Promise<ProwlCaptureReadResult> {
    return this.client.request('capture.read', prowlCaptureReadParamsSchema.parse(params), prowlCaptureReadResultSchema, timeoutMs)
  }

  /** A filtered window of a capture's packets. */
  async queryPackets(params: Partial<ProwlPacketsQueryParams> & Pick<ProwlPacketsQueryParams, 'captureId'>, timeoutMs?: number): Promise<ProwlPacketsQueryResult> {
    return this.client.request('packets.query', prowlPacketsQueryParamsSchema.parse(params), prowlPacketsQueryResultSchema, timeoutMs)
  }

  /** One chunk of a capture's raw pcapng bytes. */
  async exportCapture(id: string, offset = 0, length: number = PROWL_CAPTURE_EXPORT_CHUNK, timeoutMs?: number): Promise<ProwlCaptureExportResult> {
    const params: ProwlCaptureExportParams = prowlCaptureExportParamsSchema.parse({ id, offset, length })
    return this.client.request('capture.export', params, prowlCaptureExportResultSchema, timeoutMs)
  }

  /** Deletes one finished capture file. */
  async removeCapture(id: string, timeoutMs?: number): Promise<ProwlCaptureRemoveResult> {
    const params: ProwlCaptureRemoveParams = prowlCaptureRemoveParamsSchema.parse({ id })
    return this.client.request('capture.remove', params, prowlCaptureRemoveResultSchema, timeoutMs)
  }

  /** Turns interception off. Idempotent on the daemon side. */
  async stop(timeoutMs: number = START_STOP_TIMEOUT_MS): Promise<ProwlStatusResult> {
    return this.client.request('system.stop', undefined, prowlStatusResultSchema, timeoutMs)
  }

  /** The daemon's own health report, with a fix for each gap. */
  async doctor(timeoutMs?: number): Promise<ProwlDoctorResult> {
    return this.client.request('system.doctor', undefined, prowlDoctorResultSchema, timeoutMs)
  }

  /** Validates a handshake result against the protocol this side speaks. */
  checkProtocol(hello: ProwlHelloResult): ProwlHelloResult {
    if (hello.protocol !== PROWL_PROTOCOL_VERSION) throw new ProwlProtocolMismatchError(PROWL_PROTOCOL_VERSION, hello.protocol)
    return hello
  }
}

function numberOf(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
