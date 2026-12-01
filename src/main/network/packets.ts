import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { NetworkPacketCapture, NetworkPacketConnection, NetworkPacketSummary } from '@shared/network'
import type { Logger } from '../logger'

/**
 * Packet captures, read without a native dependency. pcap and pcapng files are
 * parsed into TCP connections: endpoints, byte and packet counts, the handshake
 * round-trip time, and SYN/FIN/RST counts. A connection is then matched to the
 * flows that travelled over it by the upstream port the proxy recorded, so a
 * packet-level view and an application-level view name the same exchange.
 *
 * Captures are evidence, so a file that cannot be parsed is reported and never
 * rewritten; an unreadable stored capture is moved aside rather than deleted.
 */

const MAX_CAPTURE_BYTES = 256 * 1024 * 1024
const MAX_PACKETS = 5_000_000
const MAX_CONNECTIONS = 20_000
const MAX_PACKET_BYTES = 16 * 1024 * 1024
const MAX_NAME = 200
const STORE_FILE = 'packets.json'
const STORE_VERSION = 1
const MAX_CAPTURES = 10
const MAX_STORED_CONNECTIONS = 50_000
const MAX_EXTENSION_HEADERS = 8

export class PacketError extends Error {}

export interface ParsedDns {
  qname: string
  qtype: string
  rcode: string
  answers: string[]
}

export interface ParsedQuic {
  version: string
  dcid: string
  scid: string
}

export interface ParsedConnection {
  key: string
  clientAddress: string
  clientPort: number
  serverAddress: string
  serverPort: number
  packets: number
  bytes: number
  firstAt: number
  lastAt: number
  rttMs: number | null
  syn: number
  fin: number
  reset: number
  /** tcp, udp, quic or icmp; older stored captures read as tcp. */
  transport?: 'tcp' | 'udp' | 'quic' | 'icmp'
  /** The packet-level classification, such as tcp, udp, dns, quic or icmp. */
  protocol?: string
  dns?: ParsedDns
  quic?: ParsedQuic
}

export interface ParsedCapture {
  format: 'pcap' | 'pcapng'
  packets: number
  bytes: number
  firstAt: number
  lastAt: number
  connections: ParsedConnection[]
  truncated: boolean
}

interface Interface {
  linkType: number
  snaplen: number
  /** Timestamp resolution as a power of ten (6 = microseconds) or two. */
  resolution: { base: 10 | 2; exponent: number }
}

interface MutableConnection {
  key: string
  clientAddress: string
  clientPort: number
  serverAddress: string
  serverPort: number
  packets: number
  bytes: number
  firstAt: number
  lastAt: number
  rttMs: number | null
  syn: number
  fin: number
  reset: number
  synAt: number | null
  transport: 'tcp' | 'udp' | 'quic' | 'icmp'
  protocol: string
  dns?: ParsedDns
  quic?: ParsedQuic
}

function packetError(message: string): PacketError {
  return new PacketError(message)
}

function readUInt16(buffer: Buffer, offset: number): number {
  return offset + 2 <= buffer.length ? buffer.readUInt16BE(offset) : -1
}

function readUInt32(buffer: Buffer, offset: number): number {
  return offset + 4 <= buffer.length ? buffer.readUInt32BE(offset) : -1
}

/** Reads a big- or little-endian u32. */
function uint32(buffer: Buffer, offset: number, little: boolean): number {
  return little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset)
}

/** Reads a big- or little-endian u16. */
function uint16(buffer: Buffer, offset: number, little: boolean): number {
  return little ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset)
}

function normalizeAddress(address: string): string {
  const value = address.toLowerCase()
  return value.startsWith('::ffff:') ? value.slice(7) : value
}

function endpointKey(address: string, port: number): string {
  return `${normalizeAddress(address)}:${port}`
}

function ipv4(buffer: Buffer, offset: number): string {
  return `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`
}

function ipv6(buffer: Buffer, offset: number): string {
  const parts: string[] = []
  for (let index = 0; index < 8; index += 1) parts.push(buffer.readUInt16BE(offset + index * 2).toString(16))
  return parts.join(':')
}

interface NetworkView {
  version: 4 | 6
  /** Offset of the IP header. */
  offset: number
}

/** Finds the IP header in a frame, understanding the common link layers. */
export function networkView(linkType: number, data: Buffer): NetworkView | null {
  if (linkType === 1) {
    if (data.length < 14) return null
    let position = 12
    let etherType = data.readUInt16BE(position)
    for (let tags = 0; tags < 2; tags += 1) {
      if (etherType !== 0x8100 && etherType !== 0x88a8 && etherType !== 0x9100) break
      position += 4
      if (position + 2 > data.length) return null
      etherType = data.readUInt16BE(position)
    }
    const offset = position + 2
    if (etherType === 0x0800) return { version: 4, offset }
    if (etherType === 0x86dd) return { version: 6, offset }
    return null
  }
  if (linkType === 113) {
    if (data.length < 16) return null
    const protocol = data.readUInt16BE(14)
    if (protocol === 0x0800) return { version: 4, offset: 16 }
    if (protocol === 0x86dd) return { version: 6, offset: 16 }
    return null
  }
  if (linkType === 276) {
    if (data.length < 20) return null
    const protocol = data.readUInt16BE(0)
    if (protocol === 0x0800) return { version: 4, offset: 20 }
    if (protocol === 0x86dd) return { version: 6, offset: 20 }
    return null
  }
  if (linkType === 0 || linkType === 108) {
    if (data.length < 5) return null
    const version = data[4]! >> 4
    if (version === 4) return { version: 4, offset: 4 }
    if (version === 6) return { version: 6, offset: 4 }
    return null
  }
  if (linkType === 228) return data.length > 0 && data[0]! >> 4 === 4 ? { version: 4, offset: 0 } : null
  if (linkType === 229) return data.length > 0 && data[0]! >> 4 === 6 ? { version: 6, offset: 0 } : null
  if (linkType === 101 || linkType === 12 || linkType === 14) {
    if (data.length === 0) return null
    const version = data[0]! >> 4
    if (version === 4) return { version: 4, offset: 0 }
    if (version === 6) return { version: 6, offset: 0 }
  }
  return null
}

interface TcpSegment {
  source: string
  sourcePort: number
  destination: string
  destinationPort: number
  bytes: number
  timestamp: number
  syn: boolean
  ack: boolean
  fin: boolean
  reset: boolean
}

/** The TCP segment inside an IP packet, when there is one. */
export function tcpSegment(view: NetworkView, data: Buffer, timestamp: number): TcpSegment | null {
  const offset = view.offset
  if (view.version === 4) {
    if (offset + 20 > data.length) return null
    if (data[offset]! >> 4 !== 4) return null
    const headerLength = (data[offset]! & 0x0f) * 4
    if (headerLength < 20 || offset + headerLength > data.length) return null
    const totalLength = data.readUInt16BE(offset + 2)
    if (totalLength < headerLength) return null
    const end = Math.min(offset + totalLength, data.length)
    if (data[offset + 9] !== 6) return null
    const fragment = data.readUInt16BE(offset + 6)
    if ((fragment & 0x1fff) !== 0) return null
    return tcpAt(data, offset + headerLength, end, ipv4(data, offset + 12), ipv4(data, offset + 16), end - offset, timestamp)
  }
  if (offset + 40 > data.length) return null
  if (data[offset]! >> 4 !== 6) return null
  const payloadLength = data.readUInt16BE(offset + 4)
  const end = Math.min(offset + 40 + payloadLength, data.length)
  let next = data[offset + 6]!
  let position = offset + 40
  for (let headers = 0; headers < MAX_EXTENSION_HEADERS; headers += 1) {
    if (next === 6) break
    if (next === 0 || next === 43 || next === 60 || next === 135) {
      if (position + 2 > end) return null
      const length = (data[position + 1]! + 1) * 8
      next = data[position]!
      position += length
    } else if (next === 51) {
      if (position + 2 > end) return null
      const length = (data[position + 1]! + 2) * 4
      next = data[position]!
      position += length
    } else if (next === 44) {
      if (position + 8 > end) return null
      const fragmentOffset = data.readUInt16BE(position + 2) >> 3
      if (fragmentOffset !== 0) return null
      next = data[position]!
      position += 8
    } else {
      return null
    }
    if (position > end) return null
  }
  if (next !== 6) return null
  return tcpAt(data, position, end, ipv6(data, offset + 8), ipv6(data, offset + 24), end - offset, timestamp)
}

function tcpAt(
  data: Buffer,
  position: number,
  end: number,
  source: string,
  destination: string,
  bytes: number,
  timestamp: number
): TcpSegment | null {
  if (position + 20 > end) return null
  const sourcePort = data.readUInt16BE(position)
  const destinationPort = data.readUInt16BE(position + 2)
  const dataOffset = (data[position + 12]! >> 4) * 4
  if (dataOffset < 20 || position + dataOffset > end) return null
  const flags = data[position + 13]!
  return {
    source,
    sourcePort,
    destination,
    destinationPort,
    bytes: Math.max(0, bytes),
    timestamp,
    syn: (flags & 0x02) !== 0,
    ack: (flags & 0x10) !== 0,
    fin: (flags & 0x01) !== 0,
    reset: (flags & 0x04) !== 0
  }
}

interface DatagramSegment {
  transport: 'udp' | 'quic'
  protocol: 'udp' | 'dns' | 'quic'
  source: string
  sourcePort: number
  destination: string
  destinationPort: number
  bytes: number
  timestamp: number
  dns?: ParsedDns
  quic?: ParsedQuic
}

/** The UDP datagram inside an IP packet, when there is one. */
export function udpDatagram(view: NetworkView, data: Buffer, timestamp: number): DatagramSegment | null {
  const offset = view.offset
  if (view.version === 4) {
    if (offset + 20 > data.length) return null
    if (data[offset]! >> 4 !== 4) return null
    const headerLength = (data[offset]! & 0x0f) * 4
    if (headerLength < 20 || offset + headerLength > data.length) return null
    const totalLength = data.readUInt16BE(offset + 2)
    if (totalLength < headerLength) return null
    const end = Math.min(offset + totalLength, data.length)
    if (data[offset + 9] !== 17) return null
    if ((data.readUInt16BE(offset + 6) & 0x1fff) !== 0) return null
    return udpAt(data, offset + headerLength, end, ipv4(data, offset + 12), ipv4(data, offset + 16), end - offset, timestamp)
  }
  if (offset + 40 > data.length) return null
  if (data[offset]! >> 4 !== 6) return null
  const payloadLength = data.readUInt16BE(offset + 4)
  const end = Math.min(offset + 40 + payloadLength, data.length)
  let next = data[offset + 6]!
  let position = offset + 40
  for (let headers = 0; headers < MAX_EXTENSION_HEADERS; headers += 1) {
    if (next === 17) break
    if (next === 0 || next === 43 || next === 60 || next === 135) {
      if (position + 2 > end) return null
      const length = (data[position + 1]! + 1) * 8
      next = data[position]!
      position += length
    } else if (next === 51) {
      if (position + 2 > end) return null
      const length = (data[position + 1]! + 2) * 4
      next = data[position]!
      position += length
    } else if (next === 44) {
      if (position + 8 > end) return null
      if ((data.readUInt16BE(position + 2) >> 3) !== 0) return null
      next = data[position]!
      position += 8
    } else {
      return null
    }
    if (position > end) return null
  }
  if (next !== 17) return null
  return udpAt(data, position, end, ipv6(data, offset + 8), ipv6(data, offset + 24), end - offset, timestamp)
}

function udpAt(
  data: Buffer,
  position: number,
  end: number,
  source: string,
  destination: string,
  bytes: number,
  timestamp: number
): DatagramSegment | null {
  if (position + 8 > end) return null
  const sourcePort = data.readUInt16BE(position)
  const destinationPort = data.readUInt16BE(position + 2)
  const length = data.readUInt16BE(position + 4)
  const bodyEnd = length >= 8 ? Math.min(position + length, end) : end
  const body = data.subarray(position + 8, bodyEnd)
  const segment: DatagramSegment = {
    transport: 'udp',
    protocol: 'udp',
    source,
    sourcePort,
    destination,
    destinationPort,
    bytes: Math.max(0, bytes),
    timestamp
  }
  if (sourcePort === 53 || destinationPort === 53) {
    const dns = parseDns(body, false)
    if (dns) {
      segment.protocol = 'dns'
      segment.dns = dns
    }
    return segment
  }
  const quic = parseQuic(body)
  if (quic) {
    segment.transport = 'quic'
    segment.protocol = 'quic'
    segment.quic = quic
  }
  return segment
}

/** A QUIC long header's connection facts; a short header is left as UDP. */
export function parseQuic(payload: Buffer): ParsedQuic | null {
  if (payload.length < 7) return null
  const first = payload[0]!
  if ((first & 0x80) === 0) return null
  const version = payload.readUInt32BE(1)
  if ((first & 0x40) === 0 && version !== 0) return null
  let position = 5
  const dcidLength = payload[position]!
  position += 1
  if (dcidLength > 20 || position + dcidLength > payload.length) return null
  const dcid = payload.subarray(position, position + dcidLength).toString('hex')
  position += dcidLength
  if (position >= payload.length) return null
  const scidLength = payload[position]!
  position += 1
  if (scidLength > 20 || position + scidLength > payload.length) return null
  const scid = payload.subarray(position, position + scidLength).toString('hex')
  const label = version === 0 ? '0' : version === 1 ? '1' : version === 0x6b3343cf ? '2' : version.toString(16).padStart(8, '0')
  return { version: label, dcid, scid }
}

const MAX_DNS_ANSWERS = 16

/** Reads the first question and up to sixteen answers of a DNS message. */
export function parseDns(payload: Buffer, tcp: boolean): ParsedDns | null {
  if (tcp) {
    if (payload.length < 2) return null
    const length = payload.readUInt16BE(0)
    payload = payload.subarray(2, Math.min(2 + length, payload.length))
  }
  if (payload.length < 12) return null
  const flags = payload.readUInt16BE(2)
  const questions = payload.readUInt16BE(4)
  const answers = payload.readUInt16BE(6)
  const out: ParsedDns = { qname: '', qtype: '', rcode: dnsRCode(flags & 0x000f), answers: [] }
  if (questions < 1) return out
  const question = readDnsName(payload, 12)
  if (!question) return out
  const [name, afterName] = question
  if (afterName + 4 > payload.length) return out
  out.qname = name
  out.qtype = dnsTypeName(payload.readUInt16BE(afterName))
  let position = afterName + 4
  for (let index = 0; index < answers && out.answers.length < MAX_DNS_ANSWERS; index += 1) {
    const record = readDnsName(payload, position)
    if (!record) break
    const after = record[1]
    if (after + 10 > payload.length) break
    const type = payload.readUInt16BE(after)
    const dataLength = payload.readUInt16BE(after + 8)
    const start = after + 10
    if (start + dataLength > payload.length) break
    const data = payload.subarray(start, start + dataLength)
    position = start + dataLength
    if (type === 1 && data.length === 4) out.answers.push(`A ${ipv4(data, 0)}`)
    else if (type === 28 && data.length === 16) out.answers.push(`AAAA ${ipv6(data, 0)}`)
    else if (type === 5) {
      const target = readDnsName(payload, start)
      if (target) out.answers.push(`CNAME ${target[0]}`)
    } else if (type === 65) out.answers.push('HTTPS')
    else out.answers.push(`TYPE${type}`)
  }
  return out
}

function readDnsName(message: Buffer, offset: number): [string, number] | null {
  if (offset < 0 || offset >= message.length) return null
  const labels: string[] = []
  let walked = offset
  let next = offset
  let jumped = false
  for (let visited = 0; visited < 128; visited += 1) {
    if (walked >= message.length) return null
    const length = message[walked]!
    if (length === 0) {
      if (!jumped) next = walked + 1
      return [labels.length === 0 ? '.' : labels.join('.'), next]
    }
    if ((length & 0xc0) === 0xc0) {
      if (walked + 2 > message.length) return null
      const pointer = message.readUInt16BE(walked) & 0x3fff
      if (pointer >= message.length || pointer >= walked) return null
      if (!jumped) {
        next = walked + 2
        jumped = true
      }
      walked = pointer
      continue
    }
    if ((length & 0xc0) !== 0 || walked + 1 + length > message.length) return null
    labels.push(message.subarray(walked + 1, walked + 1 + length).toString('latin1'))
    walked += 1 + length
  }
  return null
}

function dnsTypeName(type: number): string {
  switch (type) {
    case 1:
      return 'A'
    case 2:
      return 'NS'
    case 5:
      return 'CNAME'
    case 6:
      return 'SOA'
    case 12:
      return 'PTR'
    case 15:
      return 'MX'
    case 16:
      return 'TXT'
    case 28:
      return 'AAAA'
    case 33:
      return 'SRV'
    case 65:
      return 'HTTPS'
    default:
      return `TYPE${type}`
  }
}

function dnsRCode(code: number): string {
  switch (code) {
    case 0:
      return 'NOERROR'
    case 1:
      return 'FORMERR'
    case 2:
      return 'SERVFAIL'
    case 3:
      return 'NXDOMAIN'
    case 4:
      return 'NOTIMP'
    case 5:
      return 'REFUSED'
    default:
      return `RCODE${code}`
  }
}

class CaptureBuilder {
  readonly connections = new Map<string, MutableConnection>()
  packets = 0
  bytes = 0
  firstAt = Number.POSITIVE_INFINITY
  lastAt = 0
  truncated = false

  addPacket(timestamp: number, length: number): void {
    this.packets += 1
    this.bytes += Math.max(0, length)
    if (timestamp < this.firstAt) this.firstAt = timestamp
    if (timestamp > this.lastAt) this.lastAt = timestamp
  }

  addSegment(segment: TcpSegment): void {
    const source = endpointKey(segment.source, segment.sourcePort)
    const destination = endpointKey(segment.destination, segment.destinationPort)
    const key = source < destination ? `${source}|${destination}` : `${destination}|${source}`
    let connection = this.connections.get(key)
    if (!connection) {
      if (this.connections.size >= MAX_CONNECTIONS) {
        this.truncated = true
        return
      }
      // Without a handshake, the side holding the higher (ephemeral) port is the client.
      const clientFirst = segment.syn && !segment.ack ? true : segment.sourcePort > segment.destinationPort
      connection = clientFirst
        ? {
            key: `${source} -> ${destination}`,
            clientAddress: normalizeAddress(segment.source),
            clientPort: segment.sourcePort,
            serverAddress: normalizeAddress(segment.destination),
            serverPort: segment.destinationPort,
            packets: 0,
            bytes: 0,
            firstAt: segment.timestamp,
            lastAt: segment.timestamp,
            rttMs: null,
            syn: 0,
            fin: 0,
            reset: 0,
            synAt: null,
            transport: 'tcp',
            protocol: 'tcp'
          }
        : {
            key: `${destination} -> ${source}`,
            clientAddress: normalizeAddress(segment.destination),
            clientPort: segment.destinationPort,
            serverAddress: normalizeAddress(segment.source),
            serverPort: segment.sourcePort,
            packets: 0,
            bytes: 0,
            firstAt: segment.timestamp,
            lastAt: segment.timestamp,
            rttMs: null,
            syn: 0,
            fin: 0,
            reset: 0,
            synAt: null,
            transport: 'tcp',
            protocol: 'tcp'
          }
      this.connections.set(key, connection)
    }
    connection.packets += 1
    connection.bytes += segment.bytes
    if (segment.timestamp < connection.firstAt) connection.firstAt = segment.timestamp
    if (segment.timestamp > connection.lastAt) connection.lastAt = segment.timestamp
    if (segment.syn) {
      connection.syn += 1
      if (!segment.ack) connection.synAt = segment.timestamp
      else if (connection.synAt !== null && connection.rttMs === null) {
        connection.rttMs = Math.max(0, segment.timestamp - connection.synAt)
      }
    }
    if (segment.fin) connection.fin += 1
    if (segment.reset) connection.reset += 1
  }

  /**
   * A UDP datagram, grouped by its 5-tuple. A DNS query or a QUIC handshake
   * carries the metadata a person wants to see; every other datagram is a UDP
   * exchange with counts and times.
   */
  addDatagram(segment: DatagramSegment): void {
    const source = endpointKey(segment.source, segment.sourcePort)
    const destination = endpointKey(segment.destination, segment.destinationPort)
    const key = source < destination ? `${source}|${destination}` : `${destination}|${source}`
    let connection = this.connections.get(key)
    if (!connection) {
      if (this.connections.size >= MAX_CONNECTIONS) {
        this.truncated = true
        return
      }
      // A DNS query names port 53 and a client's ephemeral source; otherwise
      // the higher port is the client, as for a capture without a handshake.
      const clientIsSource = segment.destinationPort === 53 ? true : segment.sourcePort > segment.destinationPort
      connection = clientIsSource
        ? {
            key: `${source} -> ${destination}`,
            clientAddress: normalizeAddress(segment.source),
            clientPort: segment.sourcePort,
            serverAddress: normalizeAddress(segment.destination),
            serverPort: segment.destinationPort,
            packets: 0,
            bytes: 0,
            firstAt: segment.timestamp,
            lastAt: segment.timestamp,
            rttMs: null,
            syn: 0,
            fin: 0,
            reset: 0,
            synAt: null,
            transport: segment.transport,
            protocol: segment.protocol
          }
        : {
            key: `${destination} -> ${source}`,
            clientAddress: normalizeAddress(segment.destination),
            clientPort: segment.destinationPort,
            serverAddress: normalizeAddress(segment.source),
            serverPort: segment.sourcePort,
            packets: 0,
            bytes: 0,
            firstAt: segment.timestamp,
            lastAt: segment.timestamp,
            rttMs: null,
            syn: 0,
            fin: 0,
            reset: 0,
            synAt: null,
            transport: segment.transport,
            protocol: segment.protocol
          }
      this.connections.set(key, connection)
    }
    connection.packets += 1
    connection.bytes += segment.bytes
    if (segment.timestamp < connection.firstAt) connection.firstAt = segment.timestamp
    if (segment.timestamp > connection.lastAt) connection.lastAt = segment.timestamp
    if (segment.dns) {
      connection.dns = segment.dns
      connection.protocol = 'dns'
      connection.transport = 'udp'
    }
    if (segment.quic) {
      connection.quic = segment.quic
      connection.protocol = 'quic'
      connection.transport = 'quic'
    }
  }

  finish(format: 'pcap' | 'pcapng'): ParsedCapture {
    return {
      format,
      packets: this.packets,
      bytes: this.bytes,
      firstAt: Number.isFinite(this.firstAt) ? this.firstAt : 0,
      lastAt: this.lastAt,
      truncated: this.truncated,
      connections: [...this.connections.values()].map((connection) => ({
        key: connection.key,
        clientAddress: connection.clientAddress,
        clientPort: connection.clientPort,
        serverAddress: connection.serverAddress,
        serverPort: connection.serverPort,
        packets: connection.packets,
        bytes: connection.bytes,
        firstAt: connection.firstAt,
        lastAt: connection.lastAt,
        rttMs: connection.rttMs === null ? null : Math.round(connection.rttMs * 1000) / 1000,
        syn: connection.syn,
        fin: connection.fin,
        reset: connection.reset,
        transport: connection.transport,
        protocol: connection.protocol,
        ...(connection.dns ? { dns: connection.dns } : {}),
        ...(connection.quic ? { quic: connection.quic } : {})
      }))
    }
  }
}

function addFrame(builder: CaptureBuilder, linkType: number, data: Buffer, timestamp: number): void {
  builder.addPacket(timestamp, data.length)
  const view = networkView(linkType, data)
  if (!view) return
  const segment = tcpSegment(view, data, timestamp)
  if (segment) {
    builder.addSegment(segment)
    return
  }
  const datagram = udpDatagram(view, data, timestamp)
  if (datagram) builder.addDatagram(datagram)
}

/** Parses a classic pcap file. */
function parsePcap(data: Buffer): ParsedCapture {
  if (data.length < 24) throw packetError('The file is too short to be a pcap capture.')
  const magic = data.readUInt32BE(0)
  let little: boolean
  let nanos: boolean
  if (magic === 0xa1b2c3d4) {
    little = false
    nanos = false
  } else if (magic === 0xd4c3b2a1) {
    little = true
    nanos = false
  } else if (magic === 0xa1b23c4d) {
    little = false
    nanos = true
  } else if (magic === 0x4d3cb2a1) {
    little = true
    nanos = true
  } else {
    throw packetError('The file is not a pcap capture.')
  }
  const linkType = uint32(data, 20, little) & 0xffff
  const builder = new CaptureBuilder()
  let position = 24
  while (position + 16 <= data.length) {
    const seconds = uint32(data, position, little)
    const fraction = uint32(data, position + 4, little)
    const captured = uint32(data, position + 8, little)
    if (captured > MAX_PACKET_BYTES) throw packetError(`A packet claims ${captured} bytes, which is not a plausible capture.`)
    if (position + 16 + captured > data.length) {
      builder.truncated = true
      break
    }
    if (builder.packets >= MAX_PACKETS) {
      builder.truncated = true
      break
    }
    const timestamp = seconds * 1000 + fraction / (nanos ? 1_000_000 : 1_000)
    addFrame(builder, linkType, data.subarray(position + 16, position + 16 + captured), timestamp)
    position += 16 + captured
  }
  return builder.finish('pcap')
}

/** Parses a pcapng file, including its interface and timestamp-resolution options. */
function parsePcapng(data: Buffer): ParsedCapture {
  const builder = new CaptureBuilder()
  let little = true
  let interfaces: Interface[] = []
  let position = 0
  let first = true
  while (position + 12 <= data.length) {
    if (first) {
      if (data.readUInt32BE(position) !== 0x0a0d0d0a) throw packetError('The file is not a pcapng capture.')
      const marker = data.readUInt32BE(position + 8)
      if (marker === 0x1a2b3c4d) little = false
      else if (marker === 0x4d3c2b1a) little = true
      else throw packetError('The pcapng byte-order marker is missing.')
      first = false
    }
    const type = uint32(data, position, little)
    const total = uint32(data, position + 4, little)
    if (total < 12 || position + total > data.length) {
      builder.truncated = true
      break
    }
    const body = position + 8
    const end = position + total - 4
    if (type === 0x0a0d0d0a) {
      interfaces = []
    } else if (type === 1) {
      if (body + 8 > end) throw packetError('A pcapng interface block is malformed.')
      const linkType = uint16(data, body, little)
      const snaplen = uint32(data, body + 4, little)
      let resolution: Interface['resolution'] = { base: 10, exponent: 6 }
      let option = body + 8
      while (option + 4 <= end) {
        const code = uint16(data, option, little)
        const length = uint16(data, option + 2, little)
        if (code === 0) break
        const value = option + 4
        if (value + length > end) break
        if (code === 9 && length >= 1) {
          const raw = data[value]!
          resolution = raw & 0x80 ? { base: 2, exponent: raw & 0x7f } : { base: 10, exponent: raw }
        }
        option = value + length + ((4 - (length % 4)) % 4)
      }
      interfaces.push({ linkType, snaplen, resolution })
    } else if (type === 6) {
      if (body + 20 > end) throw packetError('A pcapng packet block is malformed.')
      const interfaceId = uint32(data, body, little)
      const high = uint32(data, body + 4, little)
      const low = uint32(data, body + 8, little)
      const captured = uint32(data, body + 12, little)
      if (captured > MAX_PACKET_BYTES) throw packetError(`A packet claims ${captured} bytes, which is not a plausible capture.`)
      const packet = body + 20
      if (packet + captured > end) {
        builder.truncated = true
        break
      }
      const iface = interfaces[interfaceId]
      if (!iface) throw packetError('A pcapng packet names an interface that was never described.')
      const timestamp = timestampOf(high, low, iface.resolution)
      addFrame(builder, iface.linkType, data.subarray(packet, packet + captured), timestamp)
      if (builder.packets >= MAX_PACKETS) {
        builder.truncated = true
        break
      }
    } else if (type === 3) {
      if (body + 4 > end) throw packetError('A pcapng simple packet block is malformed.')
      const original = uint32(data, body, little)
      const iface = interfaces[0]
      if (!iface) throw packetError('A pcapng packet names an interface that was never described.')
      const available = end - (body + 4)
      const captured = Math.min(original, iface.snaplen > 0 ? iface.snaplen : original, available)
      if (captured > MAX_PACKET_BYTES) throw packetError(`A packet claims ${captured} bytes, which is not a plausible capture.`)
      // A simple packet block carries no timestamp; the capture's own times are used.
      addFrame(builder, iface.linkType, data.subarray(body + 4, body + 4 + captured), builder.lastAt)
      if (builder.packets >= MAX_PACKETS) {
        builder.truncated = true
        break
      }
    }
    position += total
  }
  return builder.finish('pcapng')
}

function timestampOf(high: number, low: number, resolution: Interface['resolution']): number {
  const raw = high * 4_294_967_296 + low
  const seconds = resolution.base === 10 ? raw / 10 ** resolution.exponent : raw / 2 ** resolution.exponent
  return seconds * 1000
}

/** Parses a pcap or pcapng capture held in memory. */
export function parseCapture(data: Buffer): ParsedCapture {
  if (data.length > MAX_CAPTURE_BYTES) throw packetError(`The capture is larger than ${Math.round(MAX_CAPTURE_BYTES / (1024 * 1024))} MB.`)
  if (data.length < 4) throw packetError('The file is too short to be a packet capture.')
  if (data.readUInt32BE(0) === 0x0a0d0d0a) return parsePcapng(data)
  return parsePcap(data)
}

/* ───────────── Storage ───────────── */

interface StoredCapture {
  summary: NetworkPacketSummary
  connections: ParsedConnection[]
}

interface StoreFile {
  version: number
  captures: StoredCapture[]
}

export type ConnectionCorrelator = (connection: ParsedConnection) => string[]

export interface PacketStoreOptions {
  dir: string
  log: Logger
  now?: () => number
  correlate?: ConnectionCorrelator
  maxCaptures?: number
}

function newCaptureId(): string {
  return `pkt_${randomBytes(8).toString('hex')}`
}

function isConnection(value: unknown): value is ParsedConnection {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record['key'] === 'string' &&
    typeof record['clientAddress'] === 'string' &&
    typeof record['clientPort'] === 'number' &&
    typeof record['serverAddress'] === 'string' &&
    typeof record['serverPort'] === 'number' &&
    typeof record['packets'] === 'number' &&
    typeof record['bytes'] === 'number' &&
    typeof record['firstAt'] === 'number' &&
    typeof record['lastAt'] === 'number' &&
    (record['rttMs'] === null || typeof record['rttMs'] === 'number') &&
    typeof record['syn'] === 'number' &&
    typeof record['fin'] === 'number' &&
    typeof record['reset'] === 'number'
  )
}

function isStoredCapture(value: unknown): value is StoredCapture {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const summary = record['summary']
  const connections = record['connections']
  if (!summary || typeof summary !== 'object' || !Array.isArray(connections)) return false
  const meta = summary as Record<string, unknown>
  if (
    typeof meta['id'] !== 'string' ||
    typeof meta['name'] !== 'string' ||
    (meta['format'] !== 'pcap' && meta['format'] !== 'pcapng') ||
    typeof meta['importedAt'] !== 'number' ||
    typeof meta['packets'] !== 'number' ||
    typeof meta['bytes'] !== 'number' ||
    typeof meta['firstAt'] !== 'number' ||
    typeof meta['lastAt'] !== 'number' ||
    typeof meta['connections'] !== 'number' ||
    typeof meta['correlatedFlows'] !== 'number'
  ) {
    return false
  }
  return connections.every(isConnection)
}

export class PacketStore {
  private captures: StoredCapture[] = []
  private readonly file: string
  private readonly log: Logger
  private readonly now: () => number
  private readonly maxCaptures: number
  private correlator: ConnectionCorrelator
  private writeQueue: Promise<void> = Promise.resolve()

  private constructor(options: PacketStoreOptions) {
    this.file = join(options.dir, STORE_FILE)
    this.log = options.log
    this.now = options.now ?? Date.now
    this.maxCaptures = Math.max(1, options.maxCaptures ?? MAX_CAPTURES)
    this.correlator = options.correlate ?? (() => [])
  }

  static async open(options: PacketStoreOptions): Promise<PacketStore> {
    const store = new PacketStore(options)
    await store.load()
    return store
  }

  /** Sets the lookup used to attach flow ids to connections as they are read. */
  setCorrelator(correlate: ConnectionCorrelator): void {
    this.correlator = correlate
  }

  list(): NetworkPacketSummary[] {
    return this.captures
      .map((capture) => this.summarize(capture))
      .sort((a, b) => b.importedAt - a.importedAt)
  }

  get(id: string): NetworkPacketCapture | null {
    const capture = this.captures.find((entry) => entry.summary.id === id)
    if (!capture) return null
    return {
      summary: this.summarize(capture),
      connections: capture.connections.map((connection) => ({ ...connection, flowIds: this.correlator(connection) }))
    }
  }

  async importFile(path: string, name?: string): Promise<NetworkPacketCapture> {
    const info = await stat(path)
    if (!info.isFile()) throw new PacketError('The chosen path is not a file.')
    if (info.size > MAX_CAPTURE_BYTES) {
      throw new PacketError(`The capture is larger than ${Math.round(MAX_CAPTURE_BYTES / (1024 * 1024))} MB.`)
    }
    const data = await readFile(path)
    return this.importBuffer(data, name ?? basename(path))
  }

  async importBuffer(data: Buffer, name: string): Promise<NetworkPacketCapture> {
    const parsed = parseCapture(data)
    const summary: NetworkPacketSummary = {
      id: newCaptureId(),
      name: (name.trim() || 'capture').slice(0, MAX_NAME),
      format: parsed.format,
      importedAt: this.now(),
      packets: parsed.packets,
      bytes: parsed.bytes,
      firstAt: parsed.firstAt,
      lastAt: parsed.lastAt,
      connections: parsed.connections.length,
      correlatedFlows: 0,
      ...(parsed.truncated ? { truncated: true } : {})
    }
    const stored: StoredCapture = { summary, connections: parsed.connections }
    this.captures.unshift(stored)
    this.trim()
    await this.persist()
    return this.get(summary.id) ?? { summary, connections: [] }
  }

  async remove(id: string): Promise<boolean> {
    const before = this.captures.length
    this.captures = this.captures.filter((capture) => capture.summary.id !== id)
    if (this.captures.length === before) return false
    await this.persist()
    return true
  }

  async clear(): Promise<void> {
    if (this.captures.length === 0) return
    this.captures = []
    await this.persist()
  }

  private summarize(capture: StoredCapture): NetworkPacketSummary {
    let correlated = 0
    for (const connection of capture.connections) {
      if (this.correlator(connection).length > 0) correlated += 1
    }
    return { ...capture.summary, connections: capture.connections.length, correlatedFlows: correlated }
  }

  private trim(): void {
    while (this.captures.length > this.maxCaptures) this.captures.pop()
    let connections = this.captures.reduce((sum, capture) => sum + capture.connections.length, 0)
    while (connections > MAX_STORED_CONNECTIONS && this.captures.length > 1) {
      const removed = this.captures.pop()
      connections -= removed?.connections.length ?? 0
    }
  }

  private async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoreFile>
      if (parsed.version !== STORE_VERSION || !Array.isArray(parsed.captures) || !parsed.captures.every(isStoredCapture)) {
        throw new Error('Unexpected packet store shape.')
      }
      this.captures = parsed.captures.slice(0, this.maxCaptures)
    } catch (error) {
      const aside = `${this.file}.corrupt-${this.now()}`
      await rename(this.file, aside).catch(() => undefined)
      this.log.warn(`The saved packet captures could not be read and were moved to ${aside}.`, error)
      this.captures = []
    }
  }

  private persist(): Promise<void> {
    // Serialise now: the next capture can arrive while this write is queued.
    const serialized = JSON.stringify({ version: STORE_VERSION, captures: this.captures } satisfies StoreFile)
    const file = this.file
    const write = async (): Promise<void> => {
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.tmp`
      await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, file)
    }
    this.writeQueue = this.writeQueue.then(write, write)
    return this.writeQueue
  }
}
