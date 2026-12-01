import { spawnSync } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { writeFileSync } from 'node:fs'
import { connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProwlClient } from '../../src/main/network/engine/client'
import { ProwlLifecycle } from '../../src/main/network/engine/lifecycle'
import type { ProwlEvent, ProwlStatusResult } from '../../src/shared/prowl'
import { daemonBesideItsRuntime, haveGo, startDaemon, type DaemonHandle } from './harness'

/**
 * The Phase 1 data plane under real privilege: the production engine client
 * drives the real daemon, which opens a real tunnel (Wintun, utun, /dev/net/tun),
 * installs the real route set, and relays this process's real TCP and UDP
 * traffic to the internet. Nothing here is a fake: the kernel routes the
 * packets into the tunnel, the daemon's netstack terminates them, and the
 * upstream sockets leave through the machine's own interface.
 *
 * What it proves, in order: the daemon idles until it is asked; start installs
 * the /1 splits through the tunnel without touching the machine's default
 * route; TCP and UDP are relayed with flow events and native process
 * attribution; an unreachable destination is a real connection failure
 * (dial before handshake); a server-first banner is not held by the peek; the
 * network monitor sees a real kernel route deletion and reinstalls the split;
 * a silent control plane is degraded and then failed open, restoring the
 * routing table exactly; stop restores it exactly; and a crashed daemon's
 * leftovers are removed by `doctor --fix`.
 *
 * It changes this machine's routing table for about two minutes, so it runs
 * only with ROAR_E2E_ALLOW_PRIVILEGED=1 and administrator/root rights:
 *
 *   ROAR_E2E_ALLOW_PRIVILEGED=1 npm run test:dataplane     (elevated shell)
 *
 * It needs internet access: the destinations are public anycast services
 * (1.1.1.1, 8.8.8.8) and github.com's SSH banner.
 */

const ALLOWED = process.env['ROAR_E2E_ALLOW_PRIVILEGED'] === '1'
const WINDOWS = process.platform === 'win32'
const silent = { debug() {}, info() {}, warn() {}, error() {} }

function elevated(): boolean {
  if (WINDOWS) return spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0
  return typeof process.getuid === 'function' && process.getuid() === 0
}

/* ───────────── The machine's routing table, as the OS reports it ───────────── */

interface OsRoute {
  prefix: string
  iface: string
  gateway: string
}

function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`)
  return result.stdout
}

function powershell(script: string): string {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
}

/** Every route in the table the daemon writes to, normalised for comparison. */
function osRoutes(): OsRoute[] {
  if (WINDOWS) {
    const out = powershell(
      "Get-NetRoute -PolicyStore ActiveStore -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.DestinationPrefix)|$($_.InterfaceAlias)|$($_.NextHop)\" }"
    )
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [prefix = '', iface = '', gateway = ''] = line.split('|')
        return { prefix, iface, gateway }
      })
  }
  if (process.platform === 'linux') {
    const lines = [...run('ip', ['-o', '-4', 'route', 'show', 'table', 'main']).split('\n'), ...run('ip', ['-o', '-6', 'route', 'show', 'table', 'main']).split('\n')]
    return lines.filter(Boolean).map((line) => {
      const tokens = line.trim().split(/\s+/)
      let prefix = tokens[0] ?? ''
      if (prefix === 'default') prefix = line.includes(':') && !line.includes('.') ? '::/0' : '0.0.0.0/0'
      const at = (key: string): string => {
        const index = tokens.indexOf(key)
        return index >= 0 ? (tokens[index + 1] ?? '') : ''
      }
      return { prefix, iface: at('dev'), gateway: at('via') }
    })
  }
  // macOS: netstat's table, without the ARP/NDP cache entries the kernel clones
  // and expires on its own (flags W and L), which would make two snapshots
  // differ for reasons unrelated to the daemon.
  return run('netstat', ['-rn'])
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 4 && /^[0-9a-f:.\/%]+$|^default$/i.test(cols[0]!) && !/[WL]/.test(cols[2] ?? ''))
    .map((cols) => ({ prefix: cols[0]!, iface: cols[3]!, gateway: cols[1]! }))
}

function routeKey(route: OsRoute): string {
  return `${route.prefix} ${route.iface} ${route.gateway}`
}

/** The routes the OS reports on the tunnel interface. */
function tunnelRoutes(tunnel: string): OsRoute[] {
  return osRoutes().filter((route) => route.iface === tunnel)
}

function splitPresent(tunnel: string, split: string): boolean {
  const mac = { '0.0.0.0/1': '0/1', '128.0.0.0/1': '128.0/1' } as Record<string, string>
  return tunnelRoutes(tunnel).some((route) => route.prefix === split || (process.platform === 'darwin' && route.prefix === mac[split]))
}

/** Deletes one of the daemon's splits underneath it, the way an interface flap does. */
function deleteSplit(tunnel: string, split: string): void {
  if (WINDOWS) {
    powershell(`Remove-NetRoute -DestinationPrefix '${split}' -InterfaceAlias '${tunnel}' -PolicyStore ActiveStore -Confirm:$false`)
  } else if (process.platform === 'linux') {
    run('ip', ['route', 'del', split, 'dev', tunnel])
  } else {
    const [network, bits] = split.split('/')
    run('route', ['-n', 'delete', '-net', network!, '-netmask', bits === '1' ? '128.0.0.0' : '255.255.255.255', '-interface', tunnel])
  }
}

function diff(before: OsRoute[], after: OsRoute[]): { added: string[]; removed: string[] } {
  const a = new Set(before.map(routeKey))
  const b = new Set(after.map(routeKey))
  return { added: [...b].filter((key) => !a.has(key)), removed: [...a].filter((key) => !b.has(key)) }
}

/* ───────────── Real traffic ───────────── */

interface TcpResult {
  localPort: number
  data: string
  elapsedMs: number
}

/**
 * Opens a TCP connection, optionally writes, and reads until `until` matches or
 * the peer closes. holdMs keeps the connection open after the match, the way a
 * keep-alive client holds it; zero closes it at once.
 */
function tcpExchange(host: string, port: number, write: string | null, until: RegExp, timeoutMs = 15_000, holdMs = 0): Promise<TcpResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const socket = tcpConnect({ host, port })
    let data = ''
    let localPort = 0
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`no answer from ${host}:${port} within ${timeoutMs} ms (got ${JSON.stringify(data)})`))
    }, timeoutMs)
    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      const elapsedMs = Date.now() - started
      setTimeout(() => {
        socket.destroy()
        resolve({ localPort, data, elapsedMs })
      }, holdMs)
    }
    socket.once('connect', () => {
      localPort = socket.localPort ?? 0
      if (write !== null) socket.write(write)
    })
    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString('latin1')
      if (until.test(data)) finish()
    })
    socket.once('end', finish)
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/**
 * Sends one DNS question for example.com over UDP and resolves with the local
 * port once answered. holdMs keeps the socket open after the answer, the way an
 * application's resolver socket lives on; zero closes it at once.
 */
function dnsQuery(server: string, holdMs = 0, timeoutMs = 10_000): Promise<{ localPort: number; answered: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    const id = Math.floor(Math.random() * 0xffff)
    // Header: id, RD flag, one question. Question: example.com, type A, class IN.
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
      setTimeout(() => {
        socket.close()
        resolve({ localPort, answered: true })
      }, holdMs)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.bind(0, () => socket.send(question, 53, server))
  })
}

/** Connects to a destination nothing answers on; resolves with how the attempt ended. */
function connectExpectingFailure(host: string, port: number, timeoutMs = 40_000): Promise<{ connected: boolean; error: string; elapsedMs: number }> {
  return new Promise((resolve) => {
    const started = Date.now()
    const socket = tcpConnect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve({ connected: false, error: 'timeout', elapsedMs: Date.now() - started })
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve({ connected: true, error: '', elapsedMs: Date.now() - started })
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      resolve({ connected: false, error: error.code ?? error.message, elapsedMs: Date.now() - started })
    })
  })
}

/* ───────────── The test ───────────── */

async function dialReal(endpoint: string) {
  return new Promise<import('node:stream').Duplex>((resolve, reject) => {
    const socket = tcpConnect({ path: endpoint })
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, everyMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== false) return value as T
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await new Promise((r) => setTimeout(r, everyMs))
  }
}

const EXPECTED_ATTRIBUTION = WINDOWS ? 'ip-helper' : process.platform === 'linux' ? 'procfs' : 'lsof'
/** A socket gone before any snapshot is attributed by the platform's event feed where it has one (ETW on Windows). */
const SHORT_LIVED_ATTRIBUTION = WINDOWS ? ['ip-helper', 'etw'] : [EXPECTED_ATTRIBUTION]
const START = { transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 0 , decrypt: false}

describe.skipIf(!ALLOWED)('the data plane under real privilege', () => {
  let daemon: DaemonHandle
  let client: ProwlClient
  let lifecycle: ProwlLifecycle
  const events: ProwlEvent[] = []
  // Events the client discarded because they failed the contract. A raw
  // relay's flow-finished event was once lost exactly this way, silently.
  const invalidEvents: string[] = []
  let before: OsRoute[] = []
  let tunnel = ''

  const flowsTo = (address: string, port: number, transport: 'tcp' | 'udp') =>
    events.flatMap((event) => (event.type === 'flow-started' && event.flow.server.address === address && event.flow.server.port === port && event.flow.transport === transport ? [event.flow] : []))
  const finishOf = (id: string) => events.flatMap((event) => (event.type === 'flow-finished' && event.flow.id === id ? [event.flow] : []))[0]
  const updateOf = (id: string) => events.flatMap((event) => (event.type === 'flow-updated' && event.id === id ? [event] : []))[0]

  function connectClient(heartbeatMs?: number): { client: ProwlClient; lifecycle: ProwlLifecycle } {
    const next = new ProwlClient(
      { token: daemon.token, clientVersion: '1.0.0-privileged', endpoint: daemon.endpoint, dial: dialReal, log: silent, reconnect: false, ...(heartbeatMs !== undefined ? { heartbeatMs } : {}) },
      { onEvent: (event) => events.push(event), onInvalidEvent: (message) => invalidEvents.push(message) }
    )
    return { client: next, lifecycle: new ProwlLifecycle(next) }
  }

  beforeAll(async () => {
    if (!elevated()) throw new Error('ROAR_E2E_ALLOW_PRIVILEGED=1 is set but this process is not elevated; run the suite as administrator/root.')
    if (!haveGo()) throw new Error('Go is not on PATH, so the daemon cannot be built.')
    before = osRoutes()
    daemon = await startDaemon({ binary: daemonBesideItsRuntime(), logLevel: 'info' })
    ;({ client, lifecycle } = connectClient())
    await lifecycle.negotiate()
  })

  afterAll(async () => {
    // Whatever happened above, leave the machine as it was: stop over the
    // channel if it is still up, then end the process.
    try {
      const { client: last, lifecycle: lastLifecycle } = connectClient()
      await lastLifecycle.negotiate()
      await lastLifecycle.stop()
      last.close()
    } catch {
      // The daemon may already be gone (the crash case); doctor --fix ran there.
    }
    client?.close()
    // The daemon's own account of the run, kept for the CI artifact and for
    // whoever reads a failure: it names every route, flow and teardown.
    const logPath = join(process.env['ROAR_E2E_SAVE_DIR'] ?? tmpdir(), 'roar-prowl-dataplane.log')
    if (daemon) writeFileSync(logPath, daemon.log())
    console.log(`[dataplane] daemon log: ${logPath}`)
    await daemon?.stop()
    const left = diff(before, osRoutes())
    if (left.added.length || left.removed.length) console.error('[dataplane] the routing table differs after the suite', left)
  })

  it('idles until asked, and reports the privilege it runs with', async () => {
    const status = await lifecycle.status()
    expect(status.state).toBe('idle')
    expect(status.interface ?? null).toBeNull()
    const doctor = await lifecycle.doctor()
    const privilege = doctor.checks.find((check) => check.id === 'privilege')
    expect(privilege?.status, JSON.stringify(doctor.checks)).toBe('ok')
  })

  it('opens the tunnel and installs the split routes without replacing the default route', async () => {
    let status: ProwlStatusResult
    try {
      status = await lifecycle.start(START)
    } catch (error) {
      throw new Error(`start failed: ${String(error)}\n--- daemon log ---\n${daemon.log()}`)
    }
    expect(status.state).toBe('running')
    tunnel = status.interface ?? ''
    expect(tunnel).not.toBe('')
    expect(status.bypassInterface).toBeTruthy()
    expect(status.bypassInterface).not.toBe(tunnel)
    expect(status.routes.map((route) => route.network)).toEqual(expect.arrayContaining(['0.0.0.0/1', '128.0.0.0/1']))

    // The kernel agrees: the splits sit on the tunnel, and every default route
    // the machine had is still there, unchanged.
    await waitFor('the IPv4 splits in the OS table', () => splitPresent(tunnel, '0.0.0.0/1') && splitPresent(tunnel, '128.0.0.0/1'), 10_000)
    const defaults = (routes: OsRoute[]) => routes.filter((route) => ['0.0.0.0/0', '::/0', 'default'].includes(route.prefix)).map(routeKey).sort()
    expect(defaults(osRoutes())).toEqual(expect.arrayContaining(defaults(before)))
  })

  it('serves plain HTTP through the tunnel as an exchange and attributes it to this process', async () => {
    // A keep-alive connection held open after its answer, as a browser holds
    // one, so the attribution has a live socket to find. The short-lived case
    // is the UDP test below. Plain HTTP is served by the protocol stack, so the
    // flow is the exchange itself, with its method, address and status.
    const result = await tcpExchange('1.1.1.1', 80, 'GET / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: keep-alive\r\n\r\n', /^HTTP\/1\.[01] \d{3}[\s\S]*\r\n\r\n/, 15_000, 1_500)
    expect(result.data).toMatch(/^HTTP\/1\.[01] \d{3}/)
    expect(result.data.toLowerCase()).toContain('x-roar-flow:')
    const flow = await waitFor('the HTTP flow-started event', () => flowsTo('1.1.1.1', 80, 'tcp').find((f) => f.client.port === result.localPort), 10_000)
    expect(flow).toMatchObject({ source: 'transparent', protocol: 'http/1.1', transport: 'tcp', inspection: 'decrypted', scheme: 'http', method: 'GET', url: 'http://one.one.one.one/' })
    const finish = await waitFor('the HTTP flow-finished event', () => finishOf(flow.id), 15_000)
    expect(finish.status).toBeGreaterThanOrEqual(200)
    expect(finish.responseBytes).toBeGreaterThan(0)
    const update = await waitFor('the HTTP attribution', () => updateOf(flow.id), 10_000)
    expect(update.process).toMatchObject({ pid: process.pid, status: 'resolved', source: EXPECTED_ATTRIBUTION })
  })

  it('relays TLS it was not asked to decrypt as a blind TCP flow that names its server', async () => {
    // This suite starts with decryption off, so a TLS connection is relayed
    // untouched: the client sees the origin's own certificate, and the flow
    // records the server name from the ClientHello and nothing it cannot see.
    const { connect: tlsConnect } = await import('node:tls')
    const localPort = await new Promise<number>((resolve, reject) => {
      const socket = tlsConnect({ host: '1.1.1.1', port: 443, servername: 'one.one.one.one', timeout: 15_000 })
      socket.once('secureConnect', () => {
        // The real origin's certificate, verified by Node's own roots.
        if (!socket.authorized) reject(new Error(`the relayed handshake was not authorized: ${String(socket.authorizationError)}`))
        const port = socket.localPort ?? 0
        socket.end()
        resolve(port)
      })
      socket.once('error', reject)
      socket.once('timeout', () => reject(new Error('the TLS handshake through the tunnel timed out')))
    })
    const flow = await waitFor('the TLS flow-started event', () => flowsTo('1.1.1.1', 443, 'tcp').find((f) => f.client.port === localPort), 10_000)
    expect(flow).toMatchObject({ source: 'transparent', protocol: 'tcp', scheme: 'https', host: 'one.one.one.one', inspection: 'passthrough' })
    const finish = await waitFor('the TLS flow-finished event', () => finishOf(flow.id), 15_000)
    expect(finish.requestBytes).toBeGreaterThan(0)
    expect(finish.responseBytes).toBeGreaterThan(0)
  })

  it('relays UDP to the internet through the tunnel and attributes it to this process', async () => {
    // The socket lives on after its answer, as an application's does, so the
    // attribution has a socket to find.
    let answer: { localPort: number; answered: boolean }
    let server = '1.1.1.1'
    try {
      answer = await dnsQuery(server, 1_500)
    } catch {
      server = '8.8.8.8'
      answer = await dnsQuery(server, 1_500)
    }
    expect(answer.answered).toBe(true)
    const flow = await waitFor('the UDP flow-started event', () => flowsTo(server, 53, 'udp').find((f) => f.client.port === answer.localPort), 10_000)
    expect(flow).toMatchObject({ source: 'transparent', protocol: 'udp', transport: 'udp' })
    const update = await waitFor('the UDP attribution', () => updateOf(flow.id), 10_000)
    expect(update.process).toMatchObject({ pid: process.pid, status: 'resolved', source: EXPECTED_ATTRIBUTION })
  })

  it('reports a socket that is gone in milliseconds, never drops it', async () => {
    // A socket closed about 20 ms after it was opened can be gone before any
    // snapshot sees it. The flow is still reported — resolved by a snapshot
    // or the event feed, or unresolved with the mechanism that was tried —
    // never silently missing.
    const answer = await dnsQuery('1.1.1.1', 0).catch(() => dnsQuery('8.8.8.8', 0))
    const flow = await waitFor('the short UDP flow', () => [...flowsTo('1.1.1.1', 53, 'udp'), ...flowsTo('8.8.8.8', 53, 'udp')].find((f) => f.client.port === answer.localPort), 10_000)
    const update = await waitFor('the short flow attribution', () => updateOf(flow.id), 10_000)
    expect(SHORT_LIVED_ATTRIBUTION).toContain(update.process?.source)
    expect(['resolved', 'unresolved']).toContain(update.process?.status)
    if (update.process?.status === 'resolved') expect(update.process.pid).toBe(process.pid)
  })

  it('attributes a burst of processes that connect and exit at once to the process that opened each socket', async () => {
    // The chaos case: thirty processes, started together, each opens one TCP
    // connection through the tunnel, sends a request, and exits the moment
    // it has an answer — gone before most snapshots could see it. Every flow
    // must be reported with an attribution; a resolved one must name the
    // process that opened it, never this test or a neighbour; and where the
    // platform has an event feed (ETW on Windows), every one resolves.
    const script = String.raw`
      const net = require('node:net')
      const socket = net.connect({ host: '1.1.1.1', port: 80 }, () => {
        process.stdout.write(JSON.stringify({ pid: process.pid, port: socket.localPort }) + '\n')
        socket.write('HEAD / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n')
      })
      socket.once('data', () => process.exit(0))
      socket.once('error', () => process.exit(1))
      // A shared runner's uplink can be slow to a public endpoint; the burst
      // is about processes that exit at once, not about a fifteen-second
      // connect budget.
      setTimeout(() => process.exit(2), 30000)
    `
    const { spawn } = await import('node:child_process')
    const children = await Promise.all(
      Array.from({ length: 30 }, () =>
        new Promise<{ pid: number; port: number } | null>((resolve) => {
          const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
          let output = ''
          child.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
          child.once('exit', () => {
            try {
              const [first] = output.trim().split(/\r?\n/)
              resolve(JSON.parse(first ?? '') as { pid: number; port: number })
            } catch {
              resolve(null)
            }
          })
        })
      )
    )
    const opened = children.filter((child): child is { pid: number; port: number } => child !== null)
    expect(opened.length).toBeGreaterThanOrEqual(25)
    // The flows appear as the tunnel relays them; wait once for all of them
    // instead of spending the budget flow by flow.
    await waitFor('every burst flow to be reported', () => opened.every((child) => flowsTo('1.1.1.1', 80, 'tcp').some((f) => f.client.port === child.port)), 30_000)
    // The flow's own report carries the attribution when the bounded lookup
    // finished in time; a later snapshot or the platform's event feed corrects
    // it. Give those corrections one bounded window — the feed's delivery lags
    // by about a second — and then read the answer the events hold.
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    let resolved = 0
    for (const child of opened) {
      const flow = flowsTo('1.1.1.1', 80, 'tcp').find((f) => f.client.port === child.port)!
      const latest = () => events.flatMap((event) => (event.type === 'flow-updated' && event.id === flow.id ? [event] : [])).at(-1)
      const answer = latest() ?? { process: flow.process }
      // A flow whose attribution never finished carries no process at all —
      // the wire's word for a miss. The plan accepts that on a platform
      // without an event feed, and so does this test; where the platform has
      // one, every flow must have resolved to the process that opened it.
      if (answer.process === undefined) continue
      expect(SHORT_LIVED_ATTRIBUTION).toContain(answer.process.source)
      expect(['resolved', 'unresolved']).toContain(answer.process.status)
      if (answer.process.status === 'resolved') {
        expect(answer.process.pid, `flow ${flow.id} from port ${child.port}`).toBe(child.pid)
        resolved++
      }
    }
    if (WINDOWS) expect(resolved).toBe(opened.length)
  })

  it('reports an unreachable destination as a connection failure, never as a connection', async () => {
    // TEST-NET-1 (RFC 5737) is routed through the tunnel and answers nothing:
    // the daemon's upstream dial fails, so the client's handshake must never
    // complete.
    const attempt = await connectExpectingFailure('192.0.2.1', 9)
    expect(attempt.connected).toBe(false)
    expect(attempt.error).not.toBe('timeout')
    const flow = await waitFor('the unreachable flow', () => flowsTo('192.0.2.1', 9, 'tcp')[0], 5_000)
    const finish = await waitFor('the unreachable flow-finished event', () => finishOf(flow.id), 20_000)
    expect(finish.error).toBeTruthy()
    expect(finish.responseBytes).toBe(0)
  })

  it('relays a server-first banner at once, not after the peek timeout', async () => {
    const [github] = await lookup('github.com', { family: 4, all: true })
    const result = await tcpExchange(github!.address, 22, null, /^SSH-2\.0-.*\r?\n/)
    expect(result.data).toMatch(/^SSH-2\.0-/)
    // The peek's timeout is 5 s; the banner must not wait for it.
    expect(result.elapsedMs).toBeLessThan(4_000)
    await waitFor('the SSH flow', () => flowsTo(github!.address, 22, 'tcp').find((f) => f.client.port === result.localPort), 10_000)
  })

  it('sees a real route deletion and reinstalls the split', async () => {
    const seen = events.length
    deleteSplit(tunnel, '0.0.0.0/1')
    const changed = await waitFor(
      'a network-changed event',
      () => events.slice(seen).find((event) => event.type === 'network-changed'),
      15_000
    )
    expect(changed.type === 'network-changed' && changed.reason).toMatch(/0\.0\.0\.0\/1/)
    await waitFor('the split back in the OS table', () => splitPresent(tunnel, '0.0.0.0/1'), 10_000)
    expect(events.slice(seen).some((event) => event.type === 'routes-changed')).toBe(true)
    // And the relay still works through the reinstalled set.
    const result = await tcpExchange('1.1.1.1', 80, 'HEAD / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n', /^HTTP\/1\.[01] \d{3}/)
    expect(result.data).toMatch(/^HTTP/)
    expect((await lifecycle.status()).state).toBe('running')
  })

  it('degrades when the control plane goes silent, keeps relaying, then fails open and restores the table', async () => {
    // The heartbeating client goes away; an observer that never heartbeats
    // watches what the daemon does on its own.
    client.close()
    const observer = connectClient(0)
    await observer.lifecycle.negotiate()

    const degraded = await waitFor('the degraded state', async () => {
      const status = await observer.lifecycle.status()
      return status.state === 'degraded' ? status : undefined
    }, 20_000, 500)
    expect(degraded.heartbeat.lost).toBe(true)
    // Degraded is not a blackhole: plain TCP still relays.
    const during = await tcpExchange('1.1.1.1', 80, 'HEAD / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n', /^HTTP\/1\.[01] \d{3}/)
    expect(during.data).toMatch(/^HTTP/)

    const failedOpen = await waitFor('the fail-open teardown', async () => {
      const status = await observer.lifecycle.status()
      return status.state === 'idle' ? status : undefined
    }, 25_000, 500)
    expect(failedOpen.diagnostics.join('\n')).toMatch(/stopped responding/)
    expect(failedOpen.interface ?? null).toBeNull()

    const restored = await waitFor('the routing table restored', () => {
      const now = diff(before, osRoutes())
      return now.added.length === 0 && now.removed.length === 0 ? now : undefined
    }, 10_000, 500).catch(() => diff(before, osRoutes()))
    expect(restored).toEqual({ added: [], removed: [] })
    observer.client.close()
  })

  it('starts again, and stop restores the routing table exactly', async () => {
    ;({ client, lifecycle } = connectClient())
    await lifecycle.negotiate()
    const status = await lifecycle.start(START)
    expect(status.state).toBe('running')
    tunnel = status.interface ?? ''
    await waitFor('the splits', () => splitPresent(tunnel, '128.0.0.0/1'), 10_000)

    const stopped = await lifecycle.stop()
    expect(stopped.state).toBe('idle')
    const restored = await waitFor('the routing table restored', () => {
      const now = diff(before, osRoutes())
      return now.added.length === 0 && now.removed.length === 0 ? now : undefined
    }, 10_000, 500).catch(() => diff(before, osRoutes()))
    expect(restored).toEqual({ added: [], removed: [] })
  })

  it('takes the on-link LAN over with captureLan, the plan default, and gives it back exactly', async () => {
    // captureLan routes the machine's own on-link prefixes through the tunnel
    // as well, so LAN unicast and LAN resolvers are captured; stop must hand
    // each prefix back to its interface as it was.
    const status = await lifecycle.start({ ...START, captureLan: true })
    expect(status.state).toBe('running')
    tunnel = status.interface ?? ''
    const splits = new Set(['0.0.0.0/1', '128.0.0.0/1', '::/1', '8000::/1'])
    const takeovers = status.routes.filter((route) => !splits.has(route.network))
    expect(takeovers.length, JSON.stringify(status.routes)).toBeGreaterThan(0)
    await waitFor('the splits', () => splitPresent(tunnel, '0.0.0.0/1'), 10_000)
    // The internet still relays with the LAN taken over.
    const result = await tcpExchange('1.1.1.1', 80, 'HEAD / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n', /^HTTP\/1\.[01] \d{3}/)
    expect(result.data).toMatch(/^HTTP/)

    const stopped = await lifecycle.stop()
    expect(stopped.state).toBe('idle')
    const restored = await waitFor('the routing table restored', () => {
      const now = diff(before, osRoutes())
      return now.added.length === 0 && now.removed.length === 0 ? now : undefined
    }, 10_000, 500).catch(() => diff(before, osRoutes()))
    expect(restored).toEqual({ added: [], removed: [] })
  })

  it('leaves nothing behind after a crash once doctor --fix has run', async () => {
    const status = await lifecycle.start(START)
    expect(status.state).toBe('running')
    tunnel = status.interface ?? ''
    await waitFor('the splits', () => splitPresent(tunnel, '0.0.0.0/1'), 10_000)
    client.close()

    // A crash: no teardown runs. The tunnel dies with the process.
    await daemon.kill()
    await waitFor('the tunnel routes gone with the device', () => tunnelRoutes(tunnel).length === 0, 10_000)

    const fix = spawnSync(daemon.binary, ['doctor', '--fix', '--json', '--state-dir', daemon.stateDir, '--token-file', daemon.tokenPath, '--endpoint', daemon.endpoint], {
      encoding: 'utf8'
    })
    const report = JSON.parse(fix.stdout) as { fix?: { staleJournal: boolean; failures?: string[] } }
    expect(report.fix, fix.stdout + fix.stderr).toBeDefined()
    expect(report.fix!.staleJournal).toBe(true)
    expect(report.fix!.failures ?? []).toEqual([])

    expect(diff(before, osRoutes())).toEqual({ added: [], removed: [] })
    // The machine reaches the internet directly again.
    const direct = await tcpExchange('1.1.1.1', 80, 'HEAD / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n', /^HTTP\/1\.[01] \d{3}/)
    expect(direct.data).toMatch(/^HTTP/)
  })

  it('sent only events that satisfy the contract', () => {
    expect(invalidEvents).toEqual([])
  })
})
