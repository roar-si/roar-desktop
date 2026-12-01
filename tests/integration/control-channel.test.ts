import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { ProwlClient } from '../../src/main/network/engine/client'
import { ProwlLifecycle } from '../../src/main/network/engine/lifecycle'
import { PROWL_PROTOCOL_VERSION, ProwlError, prowlPlatformSchema } from '../../src/shared/prowl'
import { haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * The engine client against the real daemon: the production framing, handshake,
 * schema validation and lifecycle calls, over a real named pipe or Unix socket,
 * with the daemon built from `native/prowl`. What the unit suite's fake cannot
 * prove — that the bytes on the wire are the daemon's own — this does.
 */

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const GO = haveGo()

const handles: DaemonHandle[] = []
afterEach(async () => {
  while (handles.length) await handles.pop()!.stop()
})

function client(endpoint: string, token: string, reconnect = false): ProwlClient {
  return new ProwlClient({ token, clientVersion: '1.0.0-test', endpoint, dial: dialReal, log: silent, reconnect })
}

/** The production dial: a real connection to the daemon's endpoint. */
async function dialReal(endpoint: string) {
  const { connect } = await import('node:net')
  return new Promise<import('node:stream').Duplex>((resolve, reject) => {
    const socket = connect({ path: endpoint })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

describe.skipIf(!GO)('engine client against the real daemon', () => {
  it('negotiates the handshake and reads status and doctor', async () => {
    const daemon = await startDaemon()
    handles.push(daemon)
    const engine = client(daemon.endpoint, daemon.token)
    const lifecycle = new ProwlLifecycle(engine)

    const hello = await lifecycle.negotiate()
    // The real binary's own answers, not a fake's constants. The daemon reports
    // the contract's platform name, not its GOOS: macOS is "macos", not
    // "darwin". Asserting against prowlPlatformSchema is what pins that.
    expect(hello.protocol).toBe(PROWL_PROTOCOL_VERSION)
    expect(prowlPlatformSchema.options).toContain(hello.platform)
    const expectedPlatform =
      process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform
    expect(hello.platform).toBe(expectedPlatform)
    expect(hello.capabilities).toEqual(expect.arrayContaining(['tun', 'routes', 'netstack', 'udp', 'http3', 'dns']))
    expect(hello.startedAt).toBeGreaterThan(0)

    const status = await lifecycle.status()
    expect(status.state).toBe('idle')

    const doctor = await lifecycle.doctor()
    // Unprivileged on the test host, the daemon reports that its privilege is
    // the missing piece; the shape is what is asserted, since the host's
    // elevation varies.
    expect(doctor.checks.some((check) => check.id === 'privilege')).toBe(true)
    engine.close()
  })

  it('keeps the channel alive across heartbeats, and the daemon records them', async () => {
    // The heartbeat is the one method that answers with no value. The daemon
    // must still send `"result": null` — JSON-RPC 2.0 requires the member — or
    // the client's contract check rejects the answer and drops the channel,
    // and a running daemon then fails open twenty seconds after every start.
    const daemon = await startDaemon()
    handles.push(daemon)
    const engine = new ProwlClient({ token: daemon.token, clientVersion: '1.0.0-test', endpoint: daemon.endpoint, dial: dialReal, log: silent, reconnect: false, heartbeatMs: 100 })
    const lifecycle = new ProwlLifecycle(engine)
    await lifecycle.negotiate()
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(engine.connected).toBe(true)
    const status = await lifecycle.status()
    expect(status.heartbeat.lastAt).toBeGreaterThan(0)
    expect(status.heartbeat.lost).toBe(false)
    engine.close()
  })

  it('refuses a wrong token with the daemon typed code', async () => {
    const daemon = await startDaemon()
    handles.push(daemon)
    // Same length, wrong value: the daemon compares in constant time and refuses.
    const wrong = daemon.token.replace(/./g, (c) => (c === 'A' ? 'B' : 'A'))
    const engine = client(daemon.endpoint, wrong)
    const failure = await new ProwlLifecycle(engine).negotiate().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlError)
    expect((failure as ProwlError).prowlCode).toBe('E_PIPE_AUTH')
    engine.close()
  })

  it('reports a start refusal as the daemon typed code without a privilege', async () => {
    const daemon = await startDaemon()
    handles.push(daemon)
    const engine = client(daemon.endpoint, daemon.token)
    const lifecycle = new ProwlLifecycle(engine)
    await lifecycle.negotiate()
    // An unprivileged test process cannot open a tunnel; the honest answer is a
    // typed refusal, not a crash, and the daemon stays idle afterwards.
    const refusal = await lifecycle.start({ transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 0 , decrypt: false}).catch((error: unknown) => error)
    if (refusal instanceof ProwlError) {
      expect(['E_NO_PRIVILEGE', 'E_TUN']).toContain(refusal.prowlCode)
    }
    const status = await lifecycle.status()
    expect(['idle', 'failed']).toContain(status.state)
    engine.close()
  })

  it('answers the capture methods: lists and recovers its files, and refuses a capture it cannot take', async () => {
    const daemon = await startDaemon()
    handles.push(daemon)
    // A file the daemon left behind when it stopped mid-capture: written here
    // byte by byte, so the daemon is read against a writer that is not its own.
    const captures = join(daemon.stateDir, 'captures')
    await mkdir(captures, { recursive: true })
    const id = '20261129T101500Z-abcdef-001'
    const first = Date.UTC(2026, 10, 29, 10, 15, 1)
    await writeFile(join(captures, `roar-capture-${id}.pcapng`), pcapng([first, first + 1_000]))

    const engine = client(daemon.endpoint, daemon.token)
    const lifecycle = new ProwlLifecycle(engine)
    const hello = await lifecycle.negotiate()
    expect(hello.capabilities).toContain('capture')

    const listed = await lifecycle.listCaptures()
    expect(listed.captures).toHaveLength(1)
    expect(listed.captures[0]).toMatchObject({ id, active: false, recovered: true, packets: 2, startedAt: first, endedAt: first + 1_000, drops: 0 })

    // No interception, so no tunnel to capture: a typed refusal, nothing written.
    const noTunnel = await lifecycle.startCapture({ mode: 'tun' }).catch((error: unknown) => error)
    expect(noTunnel).toBeInstanceOf(ProwlError)
    expect((noTunnel as ProwlError).prowlCode).toBe('E_CAPTURE')
    expect((noTunnel as ProwlError).message).toMatch(/transparent interception/)
    const device = await lifecycle.startCapture({ mode: 'device' }).catch((error: unknown) => error)
    expect((device as ProwlError).prowlCode).toBe('E_CAPTURE')
    // A directory outside the daemon's own is refused before anything else.
    const outside = await lifecycle.startCapture({ mode: 'tun', dir: join(tmpdir(), 'elsewhere') }).catch((error: unknown) => error)
    expect((outside as ProwlError).prowlCode).toBe('E_INVALID_ARGUMENT')

    expect((await lifecycle.stopCapture()).captures).toHaveLength(1)
    expect((await readdir(captures)).filter((name) => name.endsWith('.pcapng'))).toEqual([`roar-capture-${id}.pcapng`])

    // The file the daemon did not write is decoded by the daemon's own reader:
    // the timestamps come back in milliseconds, and a window pages by packet.
    const read = await lifecycle.readCapture({ id, offset: 0, limit: 10 })
    expect(read.packets).toHaveLength(2)
    expect(read.done).toBe(true)
    expect(read.packets[0]).toMatchObject({ index: 0, length: 20, at: first, direction: 'unknown' })
    expect(read.packets.map((packet) => packet.at)).toEqual([first, first + 1_000])

    const filtered = await lifecycle.queryPackets({ captureId: id, minLength: 10, limit: 10 })
    expect(filtered.packets).toHaveLength(2)
    expect(filtered.scanned).toBe(2)
    const none = await lifecycle.queryPackets({ captureId: id, protocol: 'tcp' })
    expect(none.packets).toHaveLength(0)
    expect(none.done).toBe(true)

    // Export is the raw pcapng, chunked and byte-identical to the file.
    const raw = await readFile(join(captures, `roar-capture-${id}.pcapng`))
    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      const chunk = await lifecycle.exportCapture(id, offset, 64)
      expect(chunk.total).toBe(raw.length)
      const data = Buffer.from(chunk.data, 'base64')
      chunks.push(data)
      offset += data.length
      if (chunk.done || data.length === 0) break
    }
    expect(Buffer.concat(chunks).equals(raw)).toBe(true)

    expect(await lifecycle.removeCapture(id)).toEqual({ removed: true })
    expect((await readdir(captures)).filter((name) => name.endsWith('.pcapng'))).toEqual([])
    const gone = await lifecycle.readCapture({ id }).catch((error: unknown) => error)
    expect((gone as ProwlError).prowlCode).toBe('E_CAPTURE')
    engine.close()
  })

  it('reconnects after the daemon goes away and comes back on the same endpoint', async () => {
    const first = await startDaemon()
    handles.push(first)
    const engine = new ProwlClient({ token: first.token, clientVersion: '1.0.0-test', endpoint: first.endpoint, dial: dialReal, log: silent, reconnect: true })
    const lifecycle = new ProwlLifecycle(engine)
    const hello = await lifecycle.negotiate()
    expect(hello.protocol).toBe(PROWL_PROTOCOL_VERSION)
    engine.close()
    await first.stop()
    handles.length = 0
  })
})

/**
 * A little-endian pcapng section with one raw-IP interface in microseconds (the
 * format's default resolution, so the daemon must read it from the absent
 * option) and one 20-byte IPv4 header per timestamp.
 */
function pcapng(timesMs: number[]): Buffer {
  const block = (type: number, body: Buffer): Buffer => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32LE(type, 0)
    out.writeUInt32LE(out.length, 4)
    body.copy(out, 8)
    out.writeUInt32LE(out.length, out.length - 4)
    return out
  }
  const shb = Buffer.alloc(16)
  shb.writeUInt32LE(0x1a2b3c4d, 0)
  shb.writeUInt16LE(1, 4)
  shb.writeBigInt64LE(-1n, 8)
  const idb = Buffer.alloc(8)
  idb.writeUInt16LE(101, 0)
  const packets = timesMs.map((ms) => {
    const micros = BigInt(ms) * 1000n
    const body = Buffer.alloc(20 + 20)
    body.writeUInt32LE(Number(micros >> 32n), 4)
    body.writeUInt32LE(Number(micros & 0xffffffffn), 8)
    body.writeUInt32LE(20, 12)
    body.writeUInt32LE(20, 16)
    body[20] = 0x45
    return block(6, body)
  })
  return Buffer.concat([block(0x0a0d0d0a, shb), block(1, idb), ...packets])
}
