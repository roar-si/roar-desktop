import { describe, expect, it } from 'vitest'

import { ProwlClient } from '../../src/main/network/engine/client'
import { PROWL_PROTOCOL_VERSION, ProwlError, prowlStatusResultSchema } from '../../src/shared/prowl'
import { FakeProwlDaemon, type FakeDaemonOptions } from '../helpers/prowl-daemon'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!check()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('Timed out waiting for a condition.')
    await pause(5)
  }
}

const CLIENT = { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', log: silent }

interface Harness {
  daemon: FakeProwlDaemon
  client: ProwlClient
  events: Array<{ type: string; seq?: number }>
  connects: Array<{ reconnected: boolean }>
  disconnects: number
}

/** Opens a client over a fake daemon, with the hooks recorded for assertions. */
function harness(options: FakeDaemonOptions = {}, connect = true): Harness {
  const daemon = new FakeProwlDaemon(options)
  const events: Array<{ type: string; seq?: number }> = []
  const connects: Array<{ reconnected: boolean }> = []
  let disconnects = 0
  const client = new ProwlClient(
    { ...CLIENT, dial: daemon.dial, reconnectDelayMs: 5, maxReconnectDelayMs: 20, heartbeatMs: 0 },
    {
      onEvent: (event) => events.push({ type: event.type, seq: event.seq }),
      onConnect: (_hello, reconnected) => connects.push({ reconnected }),
      onDisconnect: () => {
        disconnects += 1
      }
    }
  )
  if (connect) void client.connect().catch(() => {})
  const instance: Harness = { daemon, client, events, connects, disconnects }
  return instance
}

describe('engine client', () => {
  it('connects, handshakes and reports the daemon', async () => {
    const { daemon, client } = harness()
    await eventually(() => client.connected)
    expect(client.handshake).toMatchObject({
      protocol: PROWL_PROTOCOL_VERSION,
      version: '0.1.0-test',
      capabilities: expect.arrayContaining(['tun', 'netstack', 'processes'])
    })
    expect(daemon.requests[0]).toMatchObject({
      method: 'system.hello',
      params: { protocol: PROWL_PROTOCOL_VERSION, clientVersion: '1.0.0-test', token: 'test-token' }
    })
    client.close()
  })

  it('reuses the handshake instead of dialing again while connected', async () => {
    const { client } = harness()
    await eventually(() => client.connected)
    await expect(client.connect()).resolves.toBe(client.handshake)
    client.close()
  })

  it('surfaces a wrong token as E_PIPE_AUTH', async () => {
    const daemon = new FakeProwlDaemon({ token: 'the-real-token' })
    const client = new ProwlClient({ ...CLIENT, token: 'wrong-token', dial: daemon.dial, reconnect: false }, {})
    const failure = await client.connect().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlError)
    expect((failure as ProwlError).type).toBe('E_PIPE_AUTH')
  })

  it('surfaces a protocol mismatch as E_PROTOCOL with both versions', async () => {
    const daemon = new FakeProwlDaemon({ protocol: PROWL_PROTOCOL_VERSION + 1 })
    const client = new ProwlClient({ ...CLIENT, dial: daemon.dial, reconnect: false }, {})
    const failure = await client.connect().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlError)
    const prowl = failure as ProwlError
    expect(prowl.type).toBe('E_PROTOCOL')
    expect(prowl.detail).toEqual({ client: PROWL_PROTOCOL_VERSION, daemon: PROWL_PROTOCOL_VERSION + 1 })
  })

  it('keeps the heartbeat cadence once connected', async () => {
    const daemon = new FakeProwlDaemon()
    const client = new ProwlClient({ ...CLIENT, dial: daemon.dial, reconnect: false, heartbeatMs: 15 }, {})
    await client.connect()
    await eventually(() => daemon.requests.filter((request) => request.method === 'system.heartbeat').length >= 3)
    client.close()
  })

  it('delivers pushed events to its owner', async () => {
    const { daemon, client, events } = harness()
    await eventually(() => client.connected)
    daemon.emitEvent({ type: 'diagnostic', level: 'info', message: 'hello' })
    await eventually(() => events.length >= 1)
    expect(events[0]).toMatchObject({ type: 'diagnostic' })
    expect(client.lastEventSeq).toBe(1)
    client.close()
  })

  it('replays missed events on reconnect and keeps the sequence running', async () => {
    const { daemon, client, events, connects } = harness()
    await eventually(() => client.connected)
    daemon.emitEvent({ type: 'diagnostic', level: 'info', message: 'before the drop' })
    await eventually(() => client.lastEventSeq === 1)
    daemon.emitEvent({ type: 'diagnostic', level: 'info', message: 'while the channel is down' })
    daemon.crash()
    await eventually(() => !client.connected)
    await eventually(() => client.connected)
    await eventually(() => events.length === 2)
    expect(events.map((event) => event.seq)).toEqual([1, 2])
    expect(connects.length).toBeGreaterThanOrEqual(2)
    expect(connects.at(-1)).toMatchObject({ reconnected: true })
    client.close()
  })

  it('resets the sequence when a different daemon run answers after a crash', async () => {
    const first = new FakeProwlDaemon({ startedAt: 1_700_000_000_000 })
    const second = new FakeProwlDaemon({ startedAt: 1_700_000_999_000 })
    const events: Array<number | undefined> = []
    let dialCount = 0
    const client = new ProwlClient(
      {
        ...CLIENT,
        dial: async () => (dialCount++ === 0 ? first.dial('test://daemon') : second.dial('test://daemon')),
        reconnectDelayMs: 5,
        heartbeatMs: 0
      },
      { onEvent: (event) => events.push(event.seq) }
    )
    await client.connect()
    first.emitEvent({ type: 'diagnostic', level: 'info', message: 'first run' })
    await eventually(() => client.lastEventSeq === 1)
    first.crash()
    // The replacement run counts from one again; without a reset its events
    // would be read as replays of the old run and dropped forever.
    second.emitEvent({ type: 'diagnostic', level: 'info', message: 'second run' })
    await eventually(() => client.connected)
    await eventually(() => events.length === 2)
    expect(client.lastEventSeq).toBe(1)
    client.close()
  })

  it('rejects requests while disconnected instead of queueing them', async () => {
    const { daemon, client } = harness()
    await eventually(() => client.connected)
    daemon.crash()
    await eventually(() => !client.connected)
    await expect(client.request('system.status', undefined, prowlStatusResultSchema)).rejects.toThrow(/not connected/)
    client.close()
  })

  it('does not reconnect after close', async () => {
    const { daemon, client, connects } = harness()
    await eventually(() => client.connected)
    client.close()
    daemon.crash()
    await pause(60)
    expect(client.connected).toBe(false)
    expect(connects).toHaveLength(1)
  })

  it('answers requests over the live connection', async () => {
    const { client } = harness()
    await eventually(() => client.connected)
    const status = await client.request('system.status', undefined, prowlStatusResultSchema)
    expect(status.state).toBe('idle')
    client.close()
  })

  it('stops the heartbeat when the channel drops, and resumes it after', async () => {
    const daemon = new FakeProwlDaemon()
    const client = new ProwlClient(
      { ...CLIENT, dial: daemon.dial, reconnectDelayMs: 400, maxReconnectDelayMs: 400, heartbeatMs: 10 },
      {}
    )
    await client.connect()
    await eventually(() => daemon.requests.some((request) => request.method === 'system.heartbeat'))
    daemon.crash()
    await eventually(() => !client.connected)
    const beatsAtDrop = daemon.requests.filter((request) => request.method === 'system.heartbeat').length
    // The heartbeat interval is the client's own; with the channel down and no
    // reconnect yet, nothing may beat.
    await pause(120)
    expect(daemon.requests.filter((request) => request.method === 'system.heartbeat')).toHaveLength(beatsAtDrop)
    await eventually(() => client.connected)
    await eventually(() => daemon.requests.filter((request) => request.method === 'system.heartbeat').length > beatsAtDrop)
    client.close()
  })
})
