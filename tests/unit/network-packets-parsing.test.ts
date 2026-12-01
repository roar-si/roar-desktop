import { describe, expect, it } from 'vitest'
import { parseCapture, parseDns, parseQuic } from '../../src/main/network/packets'
import { networkView, udpDatagram } from '../../src/main/network/packets'

function dnsMessage(): Buffer {
  const parts: Buffer[] = []
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x1234, 0)
  header.writeUInt16BE(0x8180, 2) // response, NOERROR
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(1, 6)
  parts.push(header)
  for (const label of ['example', 'com']) {
    parts.push(Buffer.from([label.length]), Buffer.from(label, 'latin1'))
  }
  parts.push(Buffer.from([0, 0, 1, 0, 1])) // end, A, IN
  parts.push(Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1]))
  return Buffer.concat(parts)
}

function ipv4Udp(sourcePort: number, destinationPort: number, payload: Buffer): Buffer {
  const udp = Buffer.alloc(8)
  udp.writeUInt16BE(sourcePort, 0)
  udp.writeUInt16BE(destinationPort, 2)
  udp.writeUInt16BE(8 + payload.length, 4)
  const ip = Buffer.alloc(20)
  ip[0] = 0x45
  ip.writeUInt16BE(20 + udp.length + payload.length, 2)
  ip[8] = 64
  ip[9] = 17
  Buffer.from([192, 0, 2, 10]).copy(ip, 12)
  Buffer.from([203, 0, 113, 7]).copy(ip, 16)
  return Buffer.concat([ip, udp, payload])
}

function ethernet(ip: Buffer): Buffer {
  const frame = Buffer.alloc(14)
  frame.writeUInt16BE(0x0800, 12)
  return Buffer.concat([frame, ip])
}

function pcap(frames: Buffer[]): Buffer {
  const header = Buffer.alloc(24)
  header.writeUInt32BE(0xa1b2c3d4, 0)
  header.writeUInt16BE(2, 4)
  header.writeUInt16BE(4, 6)
  header.writeUInt32BE(65_535, 16)
  header.writeUInt32BE(1, 20) // Ethernet
  const records = frames.map((frame, index) => {
    const record = Buffer.alloc(16)
    record.writeUInt32BE(1_700_000_000 + index, 0)
    record.writeUInt32BE(index * 1_000, 4)
    record.writeUInt32BE(frame.length, 8)
    record.writeUInt32BE(frame.length, 12)
    return Buffer.concat([record, frame])
  })
  return Buffer.concat([header, ...records])
}

describe('DNS and QUIC packet parsing', () => {
  it('reads a DNS question, rcode and answer', () => {
    const dns = parseDns(dnsMessage(), false)
    expect(dns).toEqual({ qname: 'example.com', qtype: 'A', rcode: 'NOERROR', answers: ['A 192.0.2.1'] })
  })

  it('reads a QUIC long header and leaves a short header alone', () => {
    expect(parseQuic(Buffer.from([0xc0, 0, 0, 0, 1, 4, 1, 2, 3, 4, 2, 9, 10]))).toEqual({ version: '1', dcid: '01020304', scid: '090a' })
    expect(parseQuic(Buffer.from([0x80, 0, 0, 0, 0, 4, 1, 2, 3, 4, 0]))).toEqual({ version: '0', dcid: '01020304', scid: '' })
    expect(parseQuic(Buffer.from([0x40, 1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull()
  })

  it('reads a UDP datagram through the IP and Ethernet layers', () => {
    const frame = ethernet(ipv4Udp(55_000, 53, dnsMessage()))
    const view = networkView(1, frame)
    expect(view).not.toBeNull()
    const datagram = udpDatagram(view!, frame, 1_000)
    expect(datagram).toMatchObject({ transport: 'udp', protocol: 'dns', sourcePort: 55_000, destinationPort: 53 })
    expect(datagram?.dns?.qname).toBe('example.com')
  })
})

describe('capture import parsing', () => {
  it('builds a DNS exchange and a QUIC exchange from one pcap', () => {
    const quic = Buffer.from([0xc0, 0, 0, 0, 1, 4, 1, 2, 3, 4, 2, 9, 10])
    const parsed = parseCapture(pcap([ethernet(ipv4Udp(55_000, 53, dnsMessage())), ethernet(ipv4Udp(55_001, 443, quic))]))
    expect(parsed.format).toBe('pcap')
    expect(parsed.packets).toBe(2)
    expect(parsed.connections).toHaveLength(2)
    const dns = parsed.connections.find((connection) => connection.protocol === 'dns')
    expect(dns).toMatchObject({ transport: 'udp', serverPort: 53, dns: { qname: 'example.com', answers: ['A 192.0.2.1'] } })
    const quick = parsed.connections.find((connection) => connection.protocol === 'quic')
    expect(quick).toMatchObject({ transport: 'quic', serverPort: 443, quic: { version: '1', dcid: '01020304', scid: '090a' } })
  })
})
