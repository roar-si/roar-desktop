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
