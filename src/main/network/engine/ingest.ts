import type { BreakpointResume, NetworkFlowSummary, NetworkHeader, NetworkMessage, NetworkProcessInfo, NetworkServerInfo, NetworkTlsInfo } from '@shared/network'
import type {
  ProwlBody,
  ProwlBreakpointDetail,
  ProwlBreakpointResumeParams,
  ProwlFlowFinish,
  ProwlFlowStart,
  ProwlMessage,
  ProwlQuicInfo
} from '@shared/prowl'
import type { Logger } from '../../logger'
import { bodyFromText, prepareBody, type CapturedBody } from '../body'
import { BreakpointError, type BreakpointController } from '../breakpoints'
import type { FlowStore } from '../flowStore'
import { ruleOriginSecurity } from '../sendPolicy'
import type { ProwlLifecycle } from './lifecycle'

/**
 * Turns the daemon's flow events into the history.
 *
 * The daemon reports what it intercepted; the control plane keeps the history,
 * decodes bodies for reading, masks values and runs the breakpoint UI, exactly
 * as it does for its own proxy's flows. This module is that bridge:
 *
 *   - flow-started inserts a row (the daemon's id maps to the store's id);
 *   - flow-updated records the process and a WebSocket's live messages;
 *   - flow-finished reads the bodies (inline, or from the daemon in chunks),
 *     decodes them as the proxy decodes its own, records the security section
 *     when a rule moved the request to another origin, and finishes the row;
 *   - a breakpoint event holds the exchange in the BreakpointController, and
 *     the person's or the agent's decision goes back to the daemon.
 *
 * Every row is written in the order its events arrived: a finish waits for its
 * own start, so a fast exchange can never be finished before it exists.
 */

const MAX_TRACKED = 20_000
/**
 * How many finished flows keep their mapping for a late process update. The
 * daemon attributes a flow beside it, never in it — a lookup bounded at 250 ms
 * plus one retry — so a short exchange routinely finishes before its process
 * is known, and that answer must still reach its row.
 */
const MAX_FINISHED = 5_000

export interface DaemonIngestOptions {
  store: FlowStore
  lifecycle: () => ProwlLifecycle | null
  sessionId: () => string | null
  bodyLimit: () => number
  breakpoints: BreakpointController
  emitFlow: (flow: NetworkFlowSummary) => void
  emitRemoved: (ids: string[]) => void
  /** Reports that a rule moved a captured request to another origin. */
  warnRuleMoved: (original: URL, moved: URL, headers: NetworkHeader[], rules: string[]) => void
  log: Logger
}

interface Tracked {
  storeId: string
  url: string
  requestHeaders: NetworkHeader[]
  /** Settles when the row exists, so later events for it wait. */
  ready: Promise<void>
}

function processOf(process: ProwlFlowStart['process']): NetworkProcessInfo | null {
  if (!process) return null
  return {
    pid: process.pid,
    name: process.name,
    ...(process.path ? { path: process.path } : {}),
    ...(process.user ? { user: process.user } : {}),
    ...(process.signer ? { signer: process.signer } : {}),
    source: process.source,
    status: process.status
  }
}

function messagesOf(messages: ProwlMessage[]): NetworkMessage[] {
  return messages.map((message) => ({ ...message }))
}

function bracketed(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** The address a flow is listed under; a raw relay has no URL of its own. */
function displayUrl(flow: ProwlFlowStart): string {
  if (flow.url) return flow.url
  const authority = `${bracketed(flow.host)}:${flow.port}`
  return flow.scheme ? `${flow.scheme}://${authority}/` : `${flow.transport}://${authority}`
}

export class DaemonIngest {
  private readonly tracked = new Map<string, Tracked>()
  /** Daemon breakpoint id → the store flow it holds. */
  private readonly holds = new Map<string, string>()
  /** Daemon id → store id of recently finished flows, for late attribution. */
  private readonly finishedIds = new Map<string, string>()

  constructor(private readonly options: DaemonIngestOptions) {}

  /** Forgets every mapping, for a daemon run that starts over. */
  reset(): void {
    this.tracked.clear()
    this.holds.clear()
    this.finishedIds.clear()
  }

  /** The store id of a daemon flow, when it was ingested. */
  storeIdOf(daemonId: string): string | null {
    return this.tracked.get(daemonId)?.storeId ?? null
  }

  started(flow: ProwlFlowStart): void {
    const sessionId = this.options.sessionId()
    if (!sessionId) return
    let inserted
    try {
      inserted = this.options.store.insert({
        sessionId,
        protocol: flow.protocol,
        scheme: flow.scheme,
        method: flow.method,
        url: displayUrl(flow),
        host: flow.host,
        port: flow.port,
        requestHeaders: flow.requestHeaders,
        clientAddress: flow.client.address,
        clientPort: flow.client.port,
        serverAddress: flow.server.address,
        serverPort: flow.server.port,
        tabId: flow.tabId ?? null,
        startedAt: flow.startedAt,
        transport: flow.transport,
        source: flow.source === 'device' ? 'device' : flow.source,
        inspection: flow.inspection,
        process: processOf(flow.process),
        quic: flow.quic ?? null,
        dns: flow.dns ?? null,
        captureId: flow.captureId ?? null
      })
    } catch (error) {
      this.options.log.error('A daemon flow could not be recorded', error)
      return
    }
    this.track(flow.id, { storeId: inserted.flow.id, url: flow.url, requestHeaders: flow.requestHeaders, ready: Promise.resolve() })
    this.options.emitFlow(inserted.flow)
    this.options.emitRemoved(inserted.removed)
  }

  updated(id: string, process: ProwlFlowStart['process'], messages?: ProwlMessage[], quic?: ProwlQuicInfo, client?: { address: string; port: number }): void {
    const tracked = this.tracked.get(id)
    // A finished flow still takes its process; its messages are final.
    const storeId = tracked?.storeId ?? this.finishedIds.get(id)
    if (!storeId) return
    const patch: { process?: NetworkProcessInfo | null; messages?: NetworkMessage[]; quic?: ProwlQuicInfo; client?: { address: string; port: number } } = {}
    if (process) patch.process = processOf(process)
    if (messages && tracked) patch.messages = messagesOf(messages)
    // A QUIC client's migration updates the connection's facts and the
    // client endpoint while the flow keeps its id.
    if (quic && tracked) patch.quic = quic
    if (client && tracked) patch.client = { address: client.address, port: client.port }
    if (patch.process === undefined && patch.messages === undefined && patch.quic === undefined && patch.client === undefined) return
    try {
      const summary = this.options.store.updateLive(storeId, patch)
      if (summary) this.options.emitFlow(summary)
    } catch (error) {
      this.options.log.debug('A daemon flow update could not be recorded', error)
    }
  }

  async finished(flow: ProwlFlowFinish): Promise<void> {
    const tracked = this.tracked.get(flow.id)
    if (!tracked) return
    await tracked.ready
    const limit = this.options.bodyLimit()
    const [requestBody, responseBody] = await Promise.all([
      this.body(flow.id, 'request', flow.bodies.request ?? null, limit),
      this.body(flow.id, 'response', flow.bodies.response ?? null, limit)
    ])
    const server: NetworkServerInfo | null = flow.server ? { address: flow.server.address, port: flow.server.port } : null
    let security = null
    if (flow.finalUrl) {
      try {
        const original = new URL(tracked.url)
        const moved = new URL(flow.finalUrl)
        if (original.origin !== moved.origin) {
          security = await ruleOriginSecurity(original, moved, tracked.requestHeaders, flow.requestHeaders, server)
          this.options.warnRuleMoved(original, moved, flow.requestHeaders, flow.rules)
        }
      } catch (error) {
        this.options.log.debug('The moved address of a daemon flow could not be read', error)
      }
    }
    const tls: NetworkTlsInfo | null = flow.tls
      ? {
          version: flow.tls.version ?? null,
          cipher: flow.tls.cipher ?? null,
          alpn: flow.tls.alpn ?? null,
          upstreamProtocol: flow.tls.upstreamProtocol ?? null,
          upstreamReused: flow.tls.upstreamReused,
          upstreamSubject: flow.tls.upstreamSubject ?? null,
          verificationError: flow.tls.verificationError ?? null
        }
      : null
    if (flow.client) {
      // A QUIC client that migrated while the exchange ran ends on its new endpoint.
      this.options.store.updateLive(tracked.storeId, { client: { address: flow.client.address, port: flow.client.port } })
    }
    try {
      const result = await this.options.store.finish(tracked.storeId, {
        ...(flow.status !== undefined && flow.status !== null ? { status: flow.status } : {}),
        ...(flow.statusText !== undefined && flow.statusText !== null ? { statusText: flow.statusText } : {}),
        requestHeaders: flow.requestHeaders,
        responseHeaders: flow.responseHeaders,
        requestBody,
        responseBody,
        tls,
        messages: messagesOf(flow.messages),
        ruleTrace: flow.ruleTrace,
        rules: flow.rules,
        error: flow.error ?? null,
        endedAt: flow.endedAt,
        mocked: flow.mocked,
        websocket: flow.websocket,
        sse: flow.sse,
        rewritten: flow.rewritten,
        pausedAt: null,
        upstreamLocalPort: flow.upstreamLocalPort ?? null,
        server,
        security,
        ...(flow.protocol ? { protocol: flow.protocol } : {}),
        ...(flow.inspection ? { inspection: flow.inspection } : {}),
        // A relay has no bodies; its byte counts are what actually moved.
        requestBytes: flow.requestBytes,
        responseBytes: flow.responseBytes,
        ...(flow.quic ? { quic: flow.quic } : {}),
        ...(flow.dns ? { dns: flow.dns } : {}),
        ...(flow.datagrams ? { datagrams: flow.datagrams } : {})
      })
      if (result.flow) this.options.emitFlow(result.flow)
      this.options.emitRemoved(result.removed)
    } catch (error) {
      this.options.log.error(`The daemon flow ${flow.id} could not be finished`, error)
    }
    this.tracked.delete(flow.id)
    this.finishedIds.set(flow.id, tracked.storeId)
    if (this.finishedIds.size > MAX_FINISHED) {
      const oldest = this.finishedIds.keys().next().value
      if (oldest !== undefined) this.finishedIds.delete(oldest)
    }
  }

  /**
   * A body as the history keeps it. A body a rule wrote is text; any other is
   * decoded here exactly as the proxy decodes the bodies it captured itself.
   */
  private async body(id: string, part: 'request' | 'response', chunk: ProwlBody | null, limit: number): Promise<CapturedBody | null> {
    if (!chunk) return null
    let raw: Buffer
    let truncated = chunk.truncated
    if (chunk.stored > 0) {
      const lifecycle = this.options.lifecycle()
      try {
        raw = lifecycle ? await lifecycle.readBody(id, part, chunk.stored, limit) : Buffer.alloc(0)
      } catch (error) {
        this.options.log.warn(`The ${part} body of daemon flow ${id} could not be read`, error)
        raw = Buffer.alloc(0)
      }
      if (raw.length < chunk.stored) truncated = true
    } else {
      raw = chunk.encoding === 'utf8' ? Buffer.from(chunk.data, 'utf8') : Buffer.from(chunk.data, 'base64')
    }
    const contentType = chunk.contentType ?? null
    if (chunk.replaced) {
      const body = bodyFromText(raw.toString('utf8'), contentType, limit)
      return { ...body, size: Math.max(body.size, chunk.size), truncated: body.truncated || truncated }
    }
    return prepareBody(raw, {
      contentType,
      contentEncoding: chunk.contentEncoding ?? null,
      receivedBytes: chunk.size,
      truncated,
      limit
    })
  }

  /**
   * Holds a daemon exchange at a breakpoint and sends the decision back. The
   * controller masks what it shows and validates the decision; the daemon
   * applies it.
   */
  async breakpoint(id: string, stage: 'request' | 'response', detail: ProwlBreakpointDetail): Promise<void> {
    const storeId = this.tracked.get(detail.flowId)?.storeId ?? detail.flowId
    this.holds.set(id, storeId)
    this.setPaused(storeId, stage)
    let decision: BreakpointResume | null = null
    let params: ProwlBreakpointResumeParams
    try {
      // The daemon's own backstop is a little longer than the controller's
      // expiry, so the person's deadline is always the controller's.
      decision = await this.options.breakpoints.hold({
        flowId: storeId,
        stage,
        method: detail.method,
        url: detail.url,
        ...(detail.status !== undefined && detail.status !== null ? { status: detail.status } : {}),
        headers: detail.headers,
        body: detail.body,
        bodyTruncated: detail.bodyTruncated,
        reason: detail.reason
      })
      params = decision ? this.resumeOf(id, stage, decision) : { id, stage, drop: false, expired: true }
    } catch (error) {
      const message = error instanceof BreakpointError ? error.message : error instanceof Error ? error.message : String(error)
      params = { id, stage, drop: false, expired: false, reject: message.slice(0, 2_000) }
    } finally {
      this.holds.delete(id)
      this.setPaused(storeId, null)
    }
    const lifecycle = this.options.lifecycle()
    if (!lifecycle) return
    try {
      await lifecycle.resumeBreakpoint(params)
    } catch (error) {
      // The daemon already released the exchange (its client left, or it
      // stopped); there is nothing left to resume.
      this.options.log.debug('A breakpoint decision did not reach the daemon', error)
    }
  }

  /** The daemon released a hold on its own: take it off the screen. */
  released(id: string): void {
    const storeId = this.holds.get(id)
    if (!storeId) return
    this.holds.delete(id)
    this.options.breakpoints.releaseFlow(storeId)
  }

  private resumeOf(id: string, stage: 'request' | 'response', decision: BreakpointResume): ProwlBreakpointResumeParams {
    const params: ProwlBreakpointResumeParams = { id, stage, drop: decision.drop === true, expired: false }
    if (decision.drop) return params
    if (decision.mock) {
      params.mock = {
        status: decision.mock.status,
        ...(decision.mock.headers ? { headers: decision.mock.headers } : {}),
        ...(decision.mock.body !== undefined ? { body: decision.mock.body } : {}),
        ...(decision.mock.mimeType ? { mimeType: decision.mock.mimeType } : {})
      }
      return params
    }
    if (decision.url !== undefined) params.url = decision.url
    if (decision.headers) params.headers = decision.headers
    if (decision.removeHeaders) params.removeHeaders = decision.removeHeaders
    if (decision.body !== undefined) params.body = decision.body
    return params
  }

  private setPaused(storeId: string, stage: 'request' | 'response' | null): void {
    try {
      const summary = this.options.store.updateLive(storeId, { pausedAt: stage })
      if (summary) this.options.emitFlow(summary)
    } catch (error) {
      this.options.log.debug('A paused flow could not be marked', error)
    }
  }

  private track(id: string, tracked: Tracked): void {
    this.tracked.set(id, tracked)
    if (this.tracked.size > MAX_TRACKED) {
      // A flow that never finished (its finish event was lost to a gap) must
      // not hold memory forever; the oldest mapping goes first.
      const oldest = this.tracked.keys().next().value
      if (oldest !== undefined) this.tracked.delete(oldest)
    }
  }
}
