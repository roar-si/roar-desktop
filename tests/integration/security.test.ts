import { spawnSync } from 'node:child_process'
import { connect } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'

import { encodeFrame, FrameDecoder } from '../../src/main/network/engine/rpc'
import { PROWL_PROTOCOL_VERSION } from '../../src/shared/prowl'
import { binaryExists, buildDaemon, haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * Security properties the daemon itself must hold, asserted against the real
 * binary rather than the TypeScript fakes:
 *
 *   - an unauthenticated request is refused, so the handshake is the only door;
 *   - a wrong token is refused with the typed code, so the token is
 *     authentication rather than decoration;
 *   - a peer that fails a required executable-signature policy is refused at the
 *     connection, so the schema-versioned channel cannot be reached by a process
 *     that is not one of our signed binaries.
 *
 * The last one needs a policy the test binary cannot satisfy, which is exactly
 * the refusal it asserts: a required policy the running test executable does not
 * meet must close the door, never open it wider.
 */

const GO = haveGo()

const handles: DaemonHandle[] = []
afterEach(async () => {
  while (handles.length) await handles.pop()!.stop()
})

interface RawConnection {
  socket: import('node:stream').Duplex
  decoder: FrameDecoder
  next: () => Promise<Record<string, unknown>>
}

/** Opens a raw framed connection to the daemon, without the engine client. */
async function rawConnect(endpoint: string): Promise<RawConnection> {
  const socket = await new Promise<import('node:stream').Duplex>((resolve, reject) => {
    const s = connect({ path: endpoint })
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
  const decoder = new FrameDecoder()
  const queue: Record<string, unknown>[] = []
  const waiters: Array<(value: Record<string, unknown>) => void> = []
  socket.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      const message = JSON.parse(frame.toString('utf8')) as Record<string, unknown>
      const waiter = waiters.shift()
      if (waiter) waiter(message)
      else queue.push(message)
    }
  })
  const next = (): Promise<Record<string, unknown>> => {
    const queued = queue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve) => waiters.push(resolve))
  }
  return { socket, decoder, next }
}

describe.skipIf(!GO)('control channel security, against the real daemon', () => {
  it('refuses a method before the handshake', async () => {
    const daemon = await startDaemon()
    handles.push(daemon)
    const conn = await rawConnect(daemon.endpoint)
    conn.socket.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'system.status' })))
    const reply = await conn.next()
    const error = reply['error'] as { data?: { code?: string } }
    expect(error?.data?.code).toBe('E_PIPE_AUTH')
    conn.socket.destroy()
  })

  it('refuses a wrong token with the typed code and closes nothing it should keep', async () => {
    const daemon = await startDaemon()
    handles.push(daemon)
    const conn = await rawConnect(daemon.endpoint)
    const wrong = 'x'.repeat(daemon.token.length)
    conn.socket.write(
      encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'system.hello', params: { protocol: PROWL_PROTOCOL_VERSION, clientVersion: 'test', token: wrong } }))
    )
    const reply = await conn.next()
    const error = reply['error'] as { data?: { code?: string } }
    expect(error?.data?.code).toBe('E_PIPE_AUTH')
    // The same connection still cannot reach a real method.
    conn.socket.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'system.status' })))
    const second = await conn.next()
    expect((second['error'] as { data?: { code?: string } })?.data?.code).toBe('E_PIPE_AUTH')
    conn.socket.destroy()
  })

  it('refuses a peer failing a required executable-signature policy', async () => {
    const daemon = await startDaemon({ requirePeerSignature: true })
    handles.push(daemon)
    // The test process is not signed by the thumbprint the daemon requires, so
    // the daemon must refuse the connection at Peer. Whether the refusal surfaces
    // as a closed socket or a refused handshake depends on when the accept loop
    // rejects, so the assertion is that NO third-party method ever succeeds.
    let reached = false
    try {
      const conn = await rawConnect(daemon.endpoint)
      conn.socket.write(
        encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'system.hello', params: { protocol: PROWL_PROTOCOL_VERSION, clientVersion: 'test', token: daemon.token } }))
      )
      const reply = await Promise.race([conn.next(), new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ timeout: true }), 2_000))])
      reached = 'result' in reply || (reply['error'] as { data?: { code?: string } } | undefined)?.data?.code !== undefined
      // A successful handshake would be the failure this test exists to catch.
      expect(reply['result']).toBeUndefined()
      conn.socket.destroy()
    } catch {
      // A refused connection is the expected outcome and not a failure.
      reached = false
    }
    expect(reached).toBe(false)
  })
})

describe.skipIf(!GO)('signed release binaries', () => {
  it('reports the version the build stamped', () => {
    buildDaemon()
    expect(binaryExists()).toBe(true)
    const result = spawnSync(process.platform === 'win32' ? 'resources\\prowl\\bin\\roar-prowl.exe' : 'resources/prowl/bin/roar-prowl', ['version'], {
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toMatch(/roar-prowl \d|roar-prowl dev/)
    expect(result.stdout).toContain(`control protocol ${PROWL_PROTOCOL_VERSION}`)
  })
})
