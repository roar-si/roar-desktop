import { describe, expect, it } from 'vitest'

import { ProwlClient } from '../../src/main/network/engine/client'
import {
  defaultEndpoint,
  defaultTokenPath,
  ProwlLifecycle,
  ProwlProtocolMismatchError,
  resolveEndpoint
} from '../../src/main/network/engine/lifecycle'
import { PROWL_PROTOCOL_VERSION, ProwlError } from '../../src/shared/prowl'
import { FakeProwlDaemon } from '../helpers/prowl-daemon'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

describe('platform facts', () => {
  it('names the endpoint each daemon platform listens on', () => {
    expect(defaultEndpoint('win32')).toBe('\\\\.\\pipe\\roar-prowl')
    expect(defaultEndpoint('darwin')).toBe('/var/run/roar-prowl.sock')
    expect(defaultEndpoint('linux')).toBe('/run/roar-prowl.sock')
  })

  it('names the token file each installer platform writes', () => {
    expect(defaultTokenPath('linux')).toBe('/var/lib/roar-prowl/token')
    expect(defaultTokenPath('darwin')).toBe('/Library/Application Support/Roar/prowl/token')
    expect(defaultTokenPath('win32')).toMatch(/Roar\\prowl\\token$/)
  })

  it('prefers an explicit override, then the environment, then the platform default', () => {
    const previous = process.env['ROAR_PROWL_ENDPOINT']
    try {
      delete process.env['ROAR_PROWL_ENDPOINT']
      expect(resolveEndpoint(undefined, 'linux')).toBe('/run/roar-prowl.sock')
      process.env['ROAR_PROWL_ENDPOINT'] = '/custom/daemon.sock'
      expect(resolveEndpoint(undefined, 'linux')).toBe('/custom/daemon.sock')
      expect(resolveEndpoint('/explicit.sock', 'linux')).toBe('/explicit.sock')
    } finally {
      if (previous === undefined) delete process.env['ROAR_PROWL_ENDPOINT']
      else process.env['ROAR_PROWL_ENDPOINT'] = previous
    }
  })
})

describe('engine lifecycle', () => {
  it('negotiates a handshake and drives start, status and stop', async () => {
    const daemon = new FakeProwlDaemon()
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    const hello = await lifecycle.negotiate()
    expect(hello.protocol).toBe(PROWL_PROTOCOL_VERSION)
    expect(lifecycle.checkProtocol(hello)).toBe(hello)

    const started = await lifecycle.start({ transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 2_097_152 , decrypt: false})
    expect(started.state).toBe('running')
    expect(daemon.requests.find((request) => request.method === 'system.start')).toMatchObject({
      params: { transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 2_097_152 , decrypt: false}
    })

    const status = await lifecycle.status()
    expect(status.state).toBe('running')

    const stopped = await lifecycle.stop()
    expect(stopped.state).toBe('idle')
    client.close()
  })

  it('types a protocol mismatch from the daemon refusal', async () => {
    const daemon = new FakeProwlDaemon({ protocol: 99 })
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    const failure = await lifecycle.negotiate().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlProtocolMismatchError)
    const mismatch = failure as ProwlProtocolMismatchError
    expect(mismatch.clientProtocol).toBe(PROWL_PROTOCOL_VERSION)
    expect(mismatch.daemonProtocol).toBe(99)
    expect(mismatch.message).toMatch(/Update Roar or the Roar network service/)
  })

  it('reports the doctor checks', async () => {
    const daemon = new FakeProwlDaemon()
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()
    const doctor = await lifecycle.doctor()
    expect(doctor.ok).toBe(true)
    expect(doctor.checks[0]).toMatchObject({ id: 'backend', status: 'ok' })
    client.close()
  })

  it('carries the daemon typed start refusal as-is', async () => {
    const daemon = new FakeProwlDaemon()
    daemon.handle('system.start', () => {
      throw new ProwlError(-32000, 'A full-tunnel VPN is present.', 'E_VPN_DETECTED', {})
    })
    const client = new ProwlClient(
      { token: 'test-token', clientVersion: '1.0.0-test', endpoint: 'test://daemon', dial: daemon.dial, log: silent, reconnect: false },
      {}
    )
    const lifecycle = new ProwlLifecycle(client)
    await lifecycle.negotiate()
    const failure = await lifecycle
      .start({ transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 2_097_152 , decrypt: false})
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlError)
    expect((failure as ProwlError).type).toBe('E_VPN_DETECTED')
    client.close()
  })
})
