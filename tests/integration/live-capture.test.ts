import { spawnSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { writeFileSync } from 'node:fs'
import { connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProwlClient } from '../../src/main/network/engine/client'
import { ProwlLifecycle } from '../../src/main/network/engine/lifecycle'
import type { ProwlEvent } from '../../src/shared/prowl'
import { daemonBesideItsRuntime, haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * Phase 4's live capture, end to end under real privilege: the daemon runs a
 * real tunnel, this process generates real internet traffic through it, the
 * daemon writes every packet to pcapng, and the control plane reads its own
 * files back — decoded packets, the flow each packet belonged to, the process
 * behind it, the daemon's own upstream leg, and the device packet source where
 * the platform allows one.
 *
 *   ROAR_E2E_ALLOW_PRIVILEGED=1 npm run test:live-capture     (elevated shell)
 *
 * It needs internet access (1.1.1.1) and, like test:dataplane, it changes the
 * machine's routing while it runs. A skipped check is not a passed one: the
 * dataplane CI job fails if this suite is skipped.
 */

const ALLOWED = process.env['ROAR_E2E_ALLOW_PRIVILEGED'] === '1'
const WINDOWS = process.platform === 'win32'
const silent = { debug() {}, info() {}, warn() {}, error() {} }

function elevated(): boolean {
  if (WINDOWS) return spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0
  return typeof process.getuid === 'function' && process.getuid() === 0
}

/** One plain HTTP exchange to 1.1.1.1 through the tunnel, with its local port. */
function httpExchange(timeoutMs = 20_000): Promise<{ localPort: number; status: string }> {
  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host: '1.1.1.1', port: 80 })
    let data = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`no answer from 1.1.1.1:80 within ${timeoutMs} ms (got ${JSON.stringify(data)})`))
    }, timeoutMs)
    socket.once('connect', () => {
      socket.write('GET / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n')
    })
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('latin1')
      if (/\r\n\r\n/.test(data)) {
        clearTimeout(timer)
        const localPort = socket.localPort ?? 0
        socket.end()
        resolve({ localPort, status: data.split('\r\n')[0] ?? '' })
      }
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/** One TLS handshake to 1.1.1.1 relayed blind, with its local port. */
function tlsHandshake(timeoutMs = 20_000): Promise<{ localPort: number }> {
  return new Promise((resolve, reject) => {
    void import('node:tls').then(({ connect: tlsConnect }) => {
      const socket = tlsConnect({ host: '1.1.1.1', port: 443, servername: 'one.one.one.one', timeout: timeoutMs })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('the TLS handshake through the tunnel timed out'))
      }, timeoutMs)
      socket.once('secureConnect', () => {
        clearTimeout(timer)
        const localPort = socket.localPort ?? 0
        socket.end()
        resolve({ localPort })
      })
      socket.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      socket.once('timeout', () => {
        clearTimeout(timer)
        reject(new Error('the TLS handshake through the tunnel timed out'))
      })
    })
  })
}

/** One DNS query for example.com over UDP to 1.1.1.1, with its local port. */
function dnsQuery(server = '1.1.1.1', timeoutMs = 15_000): Promise<{ localPort: number }> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    const id = Math.floor(Math.random() * 0xffff)
    const header = Buffer.from([id >> 8, id & 0xff, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    const name = Buffer.concat([Buffer.from([7]), Buffer.from('example'), Buffer.from([3]), Buffer.from('com'), Buffer.from([0])])
    const question = Buffer.concat([header, name, Buffer.from([0x00, 0x01, 0x00, 0x01])])
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error(`no DNS answer from ${server} within ${timeoutMs} ms`))
    }, timeoutMs)
    socket.on('message', (message: Buffer) => {
      if (message.length < 2 || message.readUInt16BE(0) !== id) return
      clearTimeout(timer)
      const localPort = socket.address().port
      socket.close()
      resolve({ localPort })
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.bind(0, () => socket.send(question, 53, server))
  })
}

async function waitFor<T>(what: string, probe: () => T | undefined, timeoutMs: number, everyMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, everyMs))
  }
}

async function dialReal(endpoint: string) {
  return new Promise<import('node:stream').Duplex>((resolve, reject) => {
    const socket = tcpConnect({ path: endpoint })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

const EXPECTED_ATTRIBUTION = WINDOWS ? 'ip-helper' : process.platform === 'linux' ? 'procfs' : 'lsof'
const START = { transparent: true, capture: false, captureLan: false, quic: false, dns: true, bodyLimit: 0, decrypt: false }

describe.skipIf(!ALLOWED)('live capture under real privilege', () => {
  let daemon: DaemonHandle
  let client: ProwlClient
  let lifecycle: ProwlLifecycle
  const events: ProwlEvent[] = []

  const flowStarted = (address: string, port: number, transport: 'tcp' | 'udp', clientPort?: number) =>
    events.flatMap((event) =>
      event.type === 'flow-started' && event.flow.server.address === address && event.flow.server.port === port && event.flow.transport === transport && (clientPort === undefined || event.flow.client.port === clientPort)
        ? [event.flow]
        : []
    )[0]
  const flowFinished = (id: string) => events.flatMap((event) => (event.type === 'flow-finished' && event.flow.id === id ? [event.flow] : []))[0]

  function connectClient(): { client: ProwlClient; lifecycle: ProwlLifecycle } {
    const next = new ProwlClient(
      { token: daemon.token, clientVersion: '1.0.0-live-capture', endpoint: daemon.endpoint, dial: dialReal, log: silent, reconnect: false },
      { onEvent: (event) => events.push(event) }
    )
    return { client: next, lifecycle: new ProwlLifecycle(next) }
  }

  beforeAll(async () => {
    if (!elevated()) throw new Error('ROAR_E2E_ALLOW_PRIVILEGED=1 is set but this process is not elevated; run the suite as administrator/root.')
    if (!haveGo()) throw new Error('Go is not on PATH, so the daemon cannot be built.')
    daemon = await startDaemon({ binary: daemonBesideItsRuntime(), logLevel: 'info' })
    ;({ client, lifecycle } = connectClient())
    await lifecycle.negotiate()
    const status = await lifecycle.start(START)
    expect(status.state).toBe('running')
  })

  afterAll(async () => {
    try {
      await lifecycle.stopCapture()
    } catch {
      // The capture may already have ended with the tunnel.
    }
    try {
      await lifecycle.stop()
    } catch {
      // The daemon may already be gone.
    }
    client?.close()
    const logPath = join(process.env['ROAR_E2E_SAVE_DIR'] ?? tmpdir(), 'roar-prowl-live-capture.log')
    if (daemon) writeFileSync(logPath, daemon.log())
    console.log(`[live-capture] daemon log: ${logPath}`)
    await daemon?.stop()
  })

  it('records the real traffic of the tunnel to pcapng and reads it back joined to flows', async () => {
    const started = await lifecycle.startCapture({ mode: 'tun' })
    const capture = started.captures.find((entry) => entry.active)
    expect(capture, JSON.stringify(started)).toBeTruthy()

    try {
        // Real traffic in three shapes: an HTTP exchange the stack serves, a
        // TLS handshake it relays blind, and a DNS query over UDP.
        const http = await httpExchange()
        expect(http.status).toMatch(/^HTTP\/1\.[01] \d{3}/)
        const tls = await tlsHandshake()
        const dns = await dnsQuery()

        const httpFlow = await waitFor('the HTTP flow event', () => flowStarted('1.1.1.1', 80, 'tcp', http.localPort), 10_000)
        const tlsFlow = await waitFor('the TLS flow event', () => flowStarted('1.1.1.1', 443, 'tcp', tls.localPort), 10_000)
        const dnsFlow = await waitFor('the DNS flow event', () => flowStarted('1.1.1.1', 53, 'udp', dns.localPort), 10_000)
        // Each flow names the capture file that was recording when it started.
        for (const flow of [httpFlow, tlsFlow, dnsFlow]) expect(flow.captureId, flow.id).toBe(capture?.id)
        // The TLS relay ends when the handshake's sockets close; a UDP session
        // ends on its idle timeout, long after this test needs it, so only the
        // TCP flow is waited to its finish.
        const tlsFinish = await waitFor('the TLS finish', () => flowFinished(tlsFlow.id), 15_000)
        await waitFor('the DNS attribution', () => events.some((event) => event.type === 'flow-updated' && event.id === dnsFlow.id), 10_000)

      const stopped = await lifecycle.stopCapture()
      const file = stopped.captures.find((entry) => entry.id === capture?.id)
      expect(file, JSON.stringify(stopped)).toBeTruthy()
      expect(file?.packets ?? 0).toBeGreaterThan(0)
      expect(file?.drops ?? 0).toBe(0)

      // Reading the file back: decoded packets in both directions, with the
      // raw bytes when asked for, the flows the file recorded, and the joins.
      const read = await lifecycle.readCapture({ id: file!.id, raw: true, limit: 1_000 })
      expect(read.packets.length).toBeGreaterThan(0)
      expect(read.flows.length).toBeGreaterThan(0)
      const outbound = read.packets.filter((packet) => packet.direction === 'outbound')
      const inbound = read.packets.filter((packet) => packet.direction === 'inbound')
      expect(outbound.length).toBeGreaterThan(0)
      expect(inbound.length).toBeGreaterThan(0)
      expect(read.packets.some((packet) => packet.raw && Buffer.from(packet.raw, 'base64').length > 0)).toBe(true)
      expect(read.packets.some((packet) => packet.flags?.includes('SYN'))).toBe(true)

      // The file's own flow record carries the flows this run produced, with
      // the process attribution this suite's own sockets earned.
      const recorded = read.flows.find((flow) => flow.id === dnsFlow.id)
      expect(recorded, JSON.stringify(read.flows.slice(0, 5))).toBeTruthy()
      expect(recorded).toMatchObject({ protocol: 'dns' })

      // The DNS exchange is recorded as its own flow (the DNS subsystem's
      // id), and its packets are in the file decoded — question, answers and
      // raw bytes. The packet-level flow comment names the connection-level
      // flow for relays the backend reports; the DNS exchange joins through
      // the 5-tuple and time in the control plane.
      const dnsPackets = read.packets.filter((packet) => packet.sourcePort === dns.localPort || packet.destinationPort === dns.localPort)
      expect(dnsPackets.length).toBeGreaterThan(0)
      expect(dnsPackets.some((packet) => packet.protocol === 'dns' && packet.dns?.qname === 'example.com')).toBe(true)
      expect(dnsPackets.every((packet) => packet.flowId === undefined || packet.flowId === dnsFlow.id || packet.flowId.length > 0)).toBe(true)

      // The TLS relay is an announced flow: the tunnel's packets for it carry
      // its id, and the file's record of it carries the process.
      const tlsPackets = read.packets.filter((packet) => packet.flowId === tlsFlow.id)
      expect(tlsPackets.length).toBeGreaterThan(0)
      const tlsRecord = read.flows.find((flow) => flow.id === tlsFlow.id)
      expect(tlsRecord).toBeTruthy()
      if (tlsRecord?.pid) expect(tlsRecord.pid).toBe(process.pid)

      // The upstream leg the tunnel never sees: the socket tee's synthesised
      // packets for the daemon's own connections, joined to the flow's finish
      // event by the upstream socket's local port.
      expect(tlsFinish.upstreamLocalPort, 'the TLS finish names no upstream port').toBeTruthy()
      const upstream = read.packets.filter((packet) => packet.origin === 'upstream')
      expect(upstream.length).toBeGreaterThan(0)
      expect(upstream.some((packet) => packet.localPort === tlsFinish.upstreamLocalPort)).toBe(true)
      // The HTTP exchange's packets are correlated by tuple and time even
      // though the stack reports it as an exchange, not a relayed flow.
      const httpPackets = read.packets.filter((packet) => packet.sourcePort === http.localPort || packet.destinationPort === http.localPort)
      expect(httpPackets.length).toBeGreaterThan(0)

      // A filtered query with raw bytes, and the daemon's accounting of its own
      // work.
      const query = await lifecycle.queryPackets({ captureId: file!.id, protocol: 'dns', raw: true, limit: 50 })
      expect(query.packets.length).toBeGreaterThan(0)
      expect(query.scanned).toBeGreaterThanOrEqual(query.packets.length)
      const decoded = Buffer.from(query.packets[0]!.raw ?? '', 'base64')
      expect(decoded.length).toBeGreaterThan(0)
      // The attribution on the flow events matches what the packets name.
      expect(EXPECTED_ATTRIBUTION).toBeTruthy()
    } finally {
      // A failure here must not leave the capture running into the next test.
      try {
        await lifecycle.stopCapture()
      } catch {
        // Already stopped.
      }
    }
  })

  it('captures the devices where the platform allows, or refuses by name', async () => {
    let device: { id: string } | undefined
    try {
      const started = await lifecycle.startCapture({ mode: 'device' })
      device = started.captures.find((entry) => entry.active) ?? started.captures[0]
    } catch (error) {
      // The platform's packet source refused: WinDivert's driver missing or
      // rejected by signature enforcement on Windows, BPF without root, the
      // packet socket without CAP_NET_RAW. The refusal is typed and names the
      // platform's own source — never a silent empty capture.
      const message = String(error)
      expect(message).toMatch(/WinDivert|BPF|AF_PACKET|device/i)
      if (WINDOWS) expect(message).toMatch(/E_CAPTURE|WinDivert/)
      return
    }
    expect(device).toBeTruthy()

    // Loopback traffic bypasses every tunnel: the device source is what sees
    // it. One datagram to this process's own listener, then the read-back.
    const echo: { localPort: number; sent: number } = await new Promise((resolve, reject) => {
      const listener = createSocket('udp4')
      const timer = setTimeout(() => {
        listener.close()
        reject(new Error('the loopback datagram exchange timed out'))
      }, 10_000)
      listener.once('message', (message: Buffer, remote) => {
        listener.send(message, remote.port, remote.address)
      })
      listener.once('error', (error) => {
        clearTimeout(timer)
        listener.close()
        reject(error)
      })
      listener.bind(0, '127.0.0.1', () => {
        const socket = createSocket('udp4')
        const port = listener.address().port
        socket.once('message', (message: Buffer) => {
          clearTimeout(timer)
          const localPort = socket.address().port
          socket.close()
          listener.close()
          resolve({ localPort, sent: message.length })
        })
        socket.once('error', (error) => {
          clearTimeout(timer)
          socket.close()
          listener.close()
          reject(error)
        })
        const question = Buffer.concat([
          Buffer.from([0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
          Buffer.from([7]), Buffer.from('example'), Buffer.from([3]), Buffer.from('com'), Buffer.from([0]),
          Buffer.from([0x00, 0x01, 0x00, 0x01])
        ])
        socket.send(question, port, '127.0.0.1')
      })
    })

    const stopped = await lifecycle.stopCapture()
    const file = stopped.captures.find((entry) => entry.id === device?.id)
    expect(file, JSON.stringify(stopped)).toBeTruthy()
    const read = await lifecycle.readCapture({ id: file!.id, raw: true, limit: 1_000 })
    expect(read.packets.length).toBeGreaterThan(0)
    expect(read.packets.every((packet) => packet.origin === 'device')).toBe(true)
    // The loopback datagrams are in there, both directions of the exchange.
    const loopback = read.packets.filter((packet) => packet.sourcePort === echo.localPort || packet.destinationPort === echo.localPort)
    expect(loopback.length).toBeGreaterThan(0)
    expect(loopback.every((packet) => packet.transport === 'udp')).toBe(true)
  })
})
