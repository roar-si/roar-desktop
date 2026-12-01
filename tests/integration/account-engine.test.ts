import 'reflect-metadata'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_SETTINGS, type AppSettings, type NetworkSettings } from '../../src/shared/schemas'
import type { NetworkEvent } from '../../src/shared/network'
import { LocalEngine, localEngineArgs, localEngineEndpoint, localEngineToken, windowsAccountSid } from '../../src/main/network/engine/local'
import { NetworkService } from '../../src/main/network/service'
import { freePort } from '../helpers/free-port'
import { buildDaemon, haveGo } from './harness'

/**
 * The per-account engine end to end: the production `LocalEngine` starts the
 * real `roar-prowl` binary under this account, the production service serves
 * proxy mode and every send through it with no helper installed, and the
 * engine cannot outlive the process that owns its lifeline. This is the path
 * every machine without the helper takes, and it needs no privilege.
 */

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const GO = haveGo()

async function eventually(check: () => boolean | Promise<boolean>, timeout = 15_000): Promise<void> {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > timeout) throw new Error('The condition was not reached in time.')
    await pause(50)
  }
}

/** Whether a process with this id exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

let binary = ''
let dir = ''
let origin: Server | null = null
let originPort = 0
const services: NetworkService[] = []

beforeAll(async () => {
  if (!GO) return
  binary = buildDaemon()
  dir = await mkdtemp(join(tmpdir(), 'roar-account-engine-'))
  origin = createServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end(`origin saw ${request.method} ${request.url}`)
  })
  await new Promise<void>((resolve) => origin!.listen(0, '127.0.0.1', () => resolve()))
  originPort = (origin.address() as { port: number }).port
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.dispose()
})

afterAll(async () => {
  await new Promise<void>((resolve) => (origin ? origin.close(() => resolve()) : resolve()))
  if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

/** One GET through the proxy listener. */
function viaProxy(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = httpRequest({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: target.host } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', reject)
    })
    request.on('error', reject)
    request.end()
  })
}

describe.skipIf(!GO)('the per-account network engine', () => {
  it('serves capture and sends with no helper installed, and stops with capture', async () => {
    const engine = new LocalEngine({ binary, stateDir: join(dir, `engine-${services.length}`), log: silent })
    const network: NetworkSettings = {
      ...DEFAULT_SETTINGS.network,
      enabled: true,
      engineMode: 'auto',
      port: await freePort(),
      browserProxy: false,
      systemProxy: false,
      sendPolicy: { ...DEFAULT_SETTINGS.network.sendPolicy, allowPrivate: true }
    }
    const app: AppSettings = { ...DEFAULT_SETTINGS, network }
    const events: NetworkEvent[] = []
    const service = await NetworkService.open({
      dataDir: join(dir, `service-${services.length}`),
      log: silent,
      settings: () => app,
      emit: (event) => events.push(event),
      // No helper options at all: this machine has no helper as far as the service knows.
      account: { engine, clientVersion: '1.0.0-test' }
    })
    services.push(service)

    const status = await service.start()
    expect(status.state).toBe('running')
    expect(status.engine).toMatchObject({ kind: 'account', connected: true, active: true })
    expect(status.engine?.capabilities).toEqual(expect.arrayContaining(['proxy', 'send', 'tls', 'http1', 'http2']))
    expect(status.helper.installed).toBe(false)
    expect(status.proxy?.port).toBe(network.port)
    expect(engine.running).toBe(true)

    // Traffic through the engine's proxy listener is captured into the history.
    const url = `http://127.0.0.1:${originPort}/through-the-account-engine`
    const answer = await viaProxy(network.port, url)
    expect(answer).toEqual({ status: 200, body: 'origin saw GET /through-the-account-engine' })
    await eventually(() => service.listFlows({}).flows.some((flow) => flow.url === url && flow.durationMs !== undefined))
    const captured = service.listFlows({}).flows.find((flow) => flow.url === url)!
    expect(captured.source).toBe('proxy')
    // The engine attributes the proxy's clients itself: this test process opened the connection.
    await eventually(() => service.detail(captured.id).process?.pid === process.pid)

    // A send is planned and executed by the engine, which says so in the record.
    const sent = await service.send({ method: 'GET', url: `http://127.0.0.1:${originPort}/sent` })
    expect(sent.status).toBe(200)
    expect(sent.security?.executor).toBe('daemon')

    // Stopping capture stops the engine's process: nothing runs while capture is off.
    await service.stop()
    expect(engine.running).toBe(false)
    expect((await service.status()).engine).toBeNull()
  })

  it('refuses to start with a clear reason when the binary is missing', async () => {
    const engine = new LocalEngine({ binary: join(dir, 'missing', 'roar-prowl'), stateDir: join(dir, 'missing-state'), log: silent })
    await expect(engine.start()).rejects.toThrow(/does not carry its network engine/)
  })

  it('stops when the process holding its lifeline is killed outright', async () => {
    // A parent that starts the engine with the app's arguments and is then
    // killed without any chance to clean up, as a crashed app would be.
    const stateDir = join(dir, 'orphan')
    const sid = process.platform === 'win32' ? await windowsAccountSid() : null
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    const gid = typeof process.getgid === 'function' ? process.getgid() : null
    const tokenPath = join(stateDir, 'token')
    const endpoint = localEngineEndpoint(stateDir, process.platform, uid)
    const args = localEngineArgs({ stateDir, tokenPath, endpoint, platform: process.platform, sid, uid, gid })
    const script = `
      const { spawn } = require('node:child_process')
      const { mkdirSync, writeFileSync } = require('node:fs')
      mkdirSync(${JSON.stringify(stateDir)}, { recursive: true })
      writeFileSync(${JSON.stringify(tokenPath)}, ${JSON.stringify(`${localEngineToken()}\n`)}, { mode: 0o600 })
      const child = spawn(${JSON.stringify(binary)}, ${JSON.stringify(args)}, { stdio: ['pipe', 'ignore', 'ignore'] })
      process.stdout.write(String(child.pid) + '\\n')
      setInterval(() => {}, 1000)
    `
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    const enginePid = await new Promise<number>((resolve, reject) => {
      parent.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString('utf8').trim())))
      parent.once('exit', (code) => reject(new Error(`the parent exited early (${code})`)))
    })
    expect(enginePid).toBeGreaterThan(0)
    await eventually(() => alive(enginePid))
    // Give the engine time to open its endpoint, so the kill lands on a serving daemon.
    await pause(1_000)
    expect(alive(enginePid)).toBe(true)
    parent.kill('SIGKILL')
    await eventually(() => !alive(enginePid), 15_000)
  })
})
