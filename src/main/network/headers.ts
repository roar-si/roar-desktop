import type { IncomingHttpHeaders } from 'node:http'
import { FLOW_HEADER, TAB_HEADER, type NetworkHeader } from '@shared/network'

/**
 * Header handling for both sides of the proxy. HTTP/1.1 and HTTP/2 disagree
 * about which headers may travel, whether names are case-sensitive, and how a
 * repeated header is written; these helpers keep those differences in one
 * place so a flow looks the same whichever protocol carried it.
 */

/** Headers that belong to one connection and must not be forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])

/** Repeated headers that HTTP expects to appear once; the last value wins. */
const SINGLE_VALUE = new Set([
  'host',
  'content-length',
  'content-type',
  'connection',
  'upgrade',
  'transfer-encoding',
  'expect',
  'authorization',
  'proxy-authorization',
  'user-agent',
  'referer',
  'origin',
  'accept-encoding'
])

export function headerValue(headers: NetworkHeader[], name: string): string | null {
  const lower = name.toLowerCase()
  return headers.find((header) => header.name.toLowerCase() === lower)?.value ?? null
}

export function headerValues(headers: NetworkHeader[], name: string): string[] {
  const lower = name.toLowerCase()
  return headers.filter((header) => header.name.toLowerCase() === lower).map((header) => header.value)
}

export function setHeader(headers: NetworkHeader[], name: string, value: string): void {
  const lower = name.toLowerCase()
  const first = headers.findIndex((header) => header.name.toLowerCase() === lower)
  if (first < 0) {
    headers.push({ name, value })
    return
  }
  headers[first] = { name, value }
  for (let index = headers.length - 1; index > first; index--) {
    if (headers[index]!.name.toLowerCase() === lower) headers.splice(index, 1)
  }
}

export function removeHeader(headers: NetworkHeader[], name: string): boolean {
  const lower = name.toLowerCase()
  let removed = false
  for (let index = headers.length - 1; index >= 0; index--) {
    if (headers[index]!.name.toLowerCase() === lower) {
      headers.splice(index, 1)
      removed = true
    }
  }
  return removed
}

/** The header names listed by a Connection header, lowercased. */
export function connectionTokens(headers: NetworkHeader[]): string[] {
  return headerValues(headers, 'connection')
    .flatMap((value) => value.split(','))
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * Removes connection-specific headers and every header the Connection header
 * names. `keepUpgrade` leaves Connection and Upgrade in place for a WebSocket
 * handshake, whose whole purpose is to change the protocol.
 */
export function stripHopByHop(headers: NetworkHeader[], keepUpgrade = false): NetworkHeader[] {
  const named = new Set(connectionTokens(headers))
  const result: NetworkHeader[] = []
  for (const header of headers) {
    const lower = header.name.toLowerCase()
    if (keepUpgrade && (lower === 'connection' || lower === 'upgrade')) {
      result.push(header)
      continue
    }
    if (HOP_BY_HOP.has(lower)) continue
    if (named.has(lower)) continue
    result.push(header)
  }
  return result
}

/**
 * A header list as Node's HTTP/1 client expects it. Cookie repeats are joined
 * with `; ` because servers read one cookie header; set-cookie stays an array.
 */
export function toNodeHeaders(headers: NetworkHeader[]): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  const names = new Map<string, string>()
  for (const header of headers) {
    const lower = header.name.toLowerCase()
    const key = names.get(lower) ?? header.name
    names.set(lower, key)
    const current = result[key]
    if (lower === 'cookie') {
      result[key] = current === undefined ? header.value : `${Array.isArray(current) ? current.join('; ') : current}; ${header.value}`
      continue
    }
    if (lower === 'set-cookie') {
      result[key] = current === undefined ? [header.value] : [...(Array.isArray(current) ? current : [current]), header.value]
      continue
    }
    if (current === undefined) {
      result[key] = header.value
      continue
    }
    if (SINGLE_VALUE.has(lower)) {
      result[key] = header.value
      continue
    }
    result[key] = Array.isArray(current) ? [...current, header.value] : [current, header.value]
  }
  return result
}

/** HTTP/2 headers as a header list, without pseudo-headers. */
export function fromH2Headers(raw: IncomingHttpHeaders): NetworkHeader[] {
  const headers: NetworkHeader[] = []
  for (const [name, value] of Object.entries(raw)) {
    if (name.startsWith(':') || value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.push({ name, value: item })
    } else {
      headers.push({ name, value })
    }
  }
  return headers
}

/** Node's HTTP/1 incoming headers as a header list. */
export function fromNodeHeaders(raw: IncomingHttpHeaders): NetworkHeader[] {
  const headers: NetworkHeader[] = []
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.push({ name, value: item })
    } else {
      headers.push({ name, value })
    }
  }
  return headers
}

/** A header list as HTTP/2 expects it: lowercase names, no connection headers. */
export function toH2Headers(headers: NetworkHeader[]): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  for (const header of headers) {
    const lower = header.name.toLowerCase()
    if (lower.startsWith(':') || HOP_BY_HOP.has(lower)) continue
    const current = result[lower]
    if (lower === 'cookie') {
      result[lower] = current === undefined ? header.value : `${Array.isArray(current) ? current.join('; ') : current}; ${header.value}`
      continue
    }
    if (lower === 'set-cookie') {
      result[lower] = current === undefined ? [header.value] : [...(Array.isArray(current) ? current : [current]), header.value]
      continue
    }
    result[lower] = current === undefined ? header.value : Array.isArray(current) ? [...current, header.value] : [current, header.value]
  }
  return result
}

export function contentTypeOf(headers: NetworkHeader[]): string | null {
  return headerValue(headers, 'content-type')
}

export function isEventStream(headers: NetworkHeader[]): boolean {
  const type = contentTypeOf(headers)
  return type !== null && type.split(';')[0]!.trim().toLowerCase() === 'text/event-stream'
}

/** The tab header is Roar's own; it is read and removed before forwarding. */
export function stripRoarHeaders(headers: NetworkHeader[]): { headers: NetworkHeader[]; tabId: string | null } {
  let tabId: string | null = null
  const kept: NetworkHeader[] = []
  for (const header of headers) {
    const lower = header.name.toLowerCase()
    if (lower === TAB_HEADER) {
      if (tabId === null) tabId = header.value
      continue
    }
    if (lower === FLOW_HEADER) continue
    kept.push(header)
  }
  return { headers: kept, tabId }
}

export function isWebSocketUpgrade(headers: NetworkHeader[]): boolean {
  const upgrade = headerValue(headers, 'upgrade')
  if (!upgrade || upgrade.trim().toLowerCase() !== 'websocket') return false
  return connectionTokens(headers).includes('upgrade')
}

/** The Host value for a URL, including a non-default port. */
export function hostHeaderFor(url: URL): string {
  return url.host
}

export function replaceHostHeader(headers: NetworkHeader[], url: URL): void {
  setHeader(headers, 'host', hostHeaderFor(url))
}

/** Whether a status carries a body by HTTP's rules. */
export function statusHasBody(status: number): boolean {
  return status !== 204 && status !== 205 && status !== 304 && !(status >= 100 && status < 200)
}
