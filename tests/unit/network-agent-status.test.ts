import { describe, expect, it } from 'vitest'
import type { NetworkStatus } from '../../src/shared/network'
import { NetworkTools } from '../../src/main/agent/network'
import type { NetworkService } from '../../src/main/network/service'

/**
 * network_status tells the agent which engine is capturing, in which mode, and
 * what that mode can see — the plan's engine, tunnel, helper and QUIC report.
 */

function status(patch: Partial<NetworkStatus>): NetworkStatus {
  return {
    state: 'running',
    proxy: null,
    ca: null,
    browserProxied: false,
    systemProxy: { supported: true, enabled: false, detail: null, error: null },
    capture: { flows: 0, bytes: 0, sessionId: null, sessionName: null, startedAt: null, dropped: 0 },
    limits: { maxFlows: 5000, maxBodyBytes: 2_097_152, maxTotalBytes: 512 * 1024 * 1024 },
    paused: 0,
    rules: 0,
    agent: true,
    error: null,
    engine: null,
    liveCapture: null,
    helper: { bundled: true, installed: false, connected: false, version: null, expected: null, compatibility: null, remedy: null, systemTrust: null },
    ...patch
  } as NetworkStatus
}

async function report(value: NetworkStatus): Promise<string> {
  const service = { status: async () => value, diagnostics: () => [] } as unknown as NetworkService
  const tools = new NetworkTools({ service, settings: () => ({ enabled: true }) })
  const outcome = await tools.run('network_status', {}, { resultLimit: 20_000 })
  expect(outcome.isError).toBe(false)
  return outcome.output
}

describe('network_status', () => {
  it('reports transparent interception through the helper and what it sees', async () => {
    const output = await report(
      status({
        engine: { kind: 'helper', connected: true, active: true, state: 'running', version: '1.0.0', capabilities: ['tun', 'http3'], interface: 'RoarProwl', flows: 12 },
        helper: { bundled: true, installed: true, connected: true, version: '1.0.0', expected: '1.0.0', compatibility: 'compatible', remedy: null, systemTrust: true }
      })
    )
    expect(output).toContain('Engine: the network helper 1.0.0 · transparent interception through RoarProwl · connected · 12 flows')
    expect(output).toMatch(/Sees: every application's TCP, UDP, DNS and QUIC/)
    expect(output).toContain('Network helper: installed · connected · version 1.0.0 · Roar trusted machine-wide')
  })

  it('reports proxy mode through the per-account engine, its limits, and how to get the helper', async () => {
    const output = await report(
      status({
        proxy: { host: '127.0.0.1', port: 8899 },
        engine: { kind: 'account', connected: true, active: true, state: 'running', version: '1.0.0', capabilities: ['proxy'], interface: null, flows: 3 }
      })
    )
    expect(output).toContain('Engine: the per-account engine 1.0.0 · proxy mode')
    expect(output).toMatch(/Sees: only applications that use the proxy/)
    expect(output).toMatch(/DNS, QUIC and other TCP\/UDP are not seen in proxy mode/)
    expect(output).toMatch(/Network helper: not installed \(the user can install it/)
  })

  it('says plainly when nothing is serving a running environment', async () => {
    expect(await report(status({}))).toContain('Engine: none is serving, so nothing is being captured.')
  })
})
