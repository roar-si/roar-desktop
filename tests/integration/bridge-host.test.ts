import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EXTENSION_ORIGIN, NATIVE_HOST_NAME } from '../../src/shared/extension'
import { ExtensionBridge } from '../../src/main/browser/extension-bridge'
import type { Logger } from '../../src/main/logger'
import { haveGo } from './harness'

/**
 * The real native-messaging host, end to end: Chrome starts `roar-bridge`
 * with the extension's origin as its last argument; the host validates the
 * origin against the manifest beside it, finds Roar through the environment
 * (standing in for the discovery file), handshakes with the token, and then
 * relays native-messaging frames between its standard streams and Roar.
 */

const GO = haveGo()
const TOKEN = 'test-token-0123456789abcdef'

let dir = ''
let listener: net.Server | null = null
let endpoint = ''

/** One length-prefixed JSON message, as Chrome and Roar both speak. */
function frame(message: object): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  return Buffer.concat([head, body])
}

/** Collects length-prefixed JSON frames from a stream. */
function frames(stream: NodeJS.ReadableStream): { next(timeoutMs?: number): Promise<Record<string, unknown>> } {
  const waiters: Array<{ resolve: (m: Record<string, unknown>) => void; timer: NodeJS.Timeout }> = []
  const queue: Record<string, unknown>[] = []
  let buffer = Buffer.alloc(0)
  stream.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      if (buffer.length < 4) return
      const size = buffer.readUInt32LE(0)
      if (buffer.length < 4 + size) return
      const body = buffer.subarray(4, 4 + size)
      buffer = buffer.subarray(4 + size)
      const message = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      const waiter = waiters.shift()
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.resolve(message)
      } else queue.push(message)
    }
  })
  return {
    next(timeoutMs = 5_000) {
      const queued = queue.shift()
      if (queued) return Promise.resolve(queued)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the host sent nothing within the wait')), timeoutMs)
        waiters.push({ resolve, timer })
      })
    }
  }
}

interface Host {
  exit: Promise<number | null>
  stderr: Promise<string>
  stdin: NodeJS.WritableStream
  out: ReturnType<typeof frames>
}

function startHost(exe: string, origin: string, connection: { endpoint?: string; token?: string } = {}, extraArgs: string[] = []): Host {
  const child = spawn(exe, [origin, ...extraArgs], {
    env: { ...process.env, ROAR_BRIDGE_ENDPOINT: connection.endpoint ?? endpoint, ROAR_BRIDGE_TOKEN: connection.token ?? TOKEN },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
  return {
    exit: new Promise((resolve) => child.on('exit', (code) => resolve(code))),
    stderr: new Promise<string>((resolve) => child.on('exit', () => resolve(stderr))),
    stdin: child.stdin,
    out: frames(child.stdout)
  }
}

beforeAll(async () => {
  if (!GO) return
  dir = await mkdtemp(join(tmpdir(), 'roar-bridge-host-'))
  // Build the real binary, then stage it beside its manifest: the host reads
  // `allowed_origins` from the manifest Chrome's registration points at.
  await new Promise<void>((resolve, reject) => {
    const build = spawn('node', [join(__dirname, '..', '..', 'scripts', 'build-bridge.mjs')], { stdio: 'ignore', shell: true })
    build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`the bridge did not build (exit ${code}); install Go or check native/bridge`))))
  })
  const built = join(__dirname, '..', '..', 'resources', 'bridge', 'bin', process.platform === 'win32' ? 'roar-bridge.exe' : 'roar-bridge')
  expect(existsSync(built)).toBe(true)
  const staged = join(dir, process.platform === 'win32' ? 'roar-bridge.exe' : 'roar-bridge')
  await copyFile(built, staged)
  await writeFile(
    join(dir, 'app.roar.bridge.json'),
    JSON.stringify({ name: NATIVE_HOST_NAME, description: 'Roar', path: staged, type: 'stdio', allowed_origins: [EXTENSION_ORIGIN] })
  )
  ;(globalThis as { __bridgeExe?: string }).__bridgeExe = staged
}, 120_000)

afterAll(async () => {
  await new Promise<void>((resolve) => {
    const server = listener
    listener = null
    if (!server) return resolve()
    server.close(() => resolve())
    ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
  })
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
})

/** Roar's side of the bridge: one host connection, framed like the app speaks it. */
function fakeRoar(): {
  connected: Promise<{ socket: net.Socket; hello: Record<string, unknown> }>
  /** The next extension frame the host relays in. */
  fromExtension(): Promise<Record<string, unknown>>
} {
  let notify: (value: { socket: net.Socket; hello: Record<string, unknown> }) => void
  const connected = new Promise<{ socket: net.Socket; hello: Record<string, unknown> }>((resolve) => (notify = resolve))
  const inbox: Record<string, unknown>[] = []
  const inWaiters: Array<(message: Record<string, unknown>) => void> = []
  listener = net.createServer((socket) => {
    console.log('[fakeRoar] host connected')
    const fromHost = frames(socket)
    void fromHost
      .next(20_000)
      .then((hello) => {
        // Answer the handshake the way Roar does, then track relayed frames.
        socket.write(frame({ type: 'host-welcome', protocol: 1, appVersion: '1.0.0-test' }))
        socket.on('data', (chunk: Buffer) => {
          // Every frame after the handshake is one relayed extension message.
          const size = chunk.readUInt32LE(0)
          const message = JSON.parse(chunk.subarray(4, 4 + size).toString('utf8')) as Record<string, unknown>
          const waiter = inWaiters.shift()
          if (waiter) waiter(message)
          else inbox.push(message)
        })
        notify({ socket, hello })
      })
      .catch(() => undefined)
  })
  endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\roar-bridge-it-${process.pid}` : join(dir, 'roar-bridge-it.sock')
  listener.on('error', (error) => console.log('[fakeRoar] listener error:', error.message))
  listener.listen(endpoint)
  return {
    connected,
    fromExtension: () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const queued = inbox.shift()
        if (queued) return resolve(queued)
        inWaiters.push(resolve)
      })
  }
}

describe.skipIf(!GO)('roar-bridge, the native-messaging host', () => {
  it('refuses an origin its manifest does not allow, and says so', async () => {
    const exe = (globalThis as { __bridgeExe?: string }).__bridgeExe!
    const host = startHost(exe, 'chrome-extension://bcdefghijklmnopabcdefghijklmnopqrstuv/', {}, ['--parent-window=0'])
    const error = await host.out.next()
    expect(error).toMatchObject({ type: 'bridge.error' })
    expect(String(error['error'])).toMatch(/not allowed to use this host/)
    expect(await host.exit).toBe(1)
  })

  it('handshakes with Roar and relays extension frames both ways', async () => {
    const exe = (globalThis as { __bridgeExe?: string }).__bridgeExe!
    const { connected, fromExtension } = fakeRoar()
    // Chrome appends --parent-window on Windows; the origin must still be found.
    const host = startHost(exe, EXTENSION_ORIGIN, {}, ['--parent-window=0'])
    const bridge = await connected

    // The handshake names the host, the extension origin Chrome reported, and the token.
    expect(bridge.hello).toMatchObject({ type: 'host-hello', protocol: 1, origin: EXTENSION_ORIGIN, token: TOKEN })

    // An extension frame written to the host's stdin arrives at Roar, framed, unchanged.
    const hello = { type: 'hello', protocol: 1, extensionVersion: '1.0.0', userAgent: 'Chrome/140', grantedOrigins: [] }
    host.stdin.write(frame(hello))
    expect(await fromExtension()).toEqual(hello)

    // And Roar's reply goes back out of the host's stdout for the extension.
    bridge.socket.write(frame({ type: 'hello', protocol: 1, appVersion: '1.0.0-test' }))
    expect(await host.out.next()).toEqual({ type: 'hello', protocol: 1, appVersion: '1.0.0-test' })

    // Closing Roar's end ends the host cleanly.
    bridge.socket.destroy()
    expect(await host.exit).toBe(0)
  })

  it('reports a refused handshake to the extension and exits', async () => {
    const exe = (globalThis as { __bridgeExe?: string }).__bridgeExe!
    // A listener that answers every hello with a refusal (a wrong token).
    listener = net.createServer((socket) => {
      const fromHost = frames(socket)
      void fromHost
        .next()
        .then(() => {
          socket.end(frame({ type: 'host-bye', error: 'the bridge token or extension did not match; set up Roar in Chrome again' }))
        })
        .catch(() => undefined)
    })
    endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\roar-bridge-it-${process.pid}-refused` : join(dir, 'roar-bridge-it-refused.sock')
    listener.listen(endpoint)

    const host = startHost(exe, EXTENSION_ORIGIN)
    const reply = await host.out.next()
    // The refusal reaches the extension in its own framing, then the host exits.
    expect(reply).toMatchObject({ type: 'bridge.error' })
    expect(String(reply['error'])).toMatch(/did not match/)
    expect(await host.exit).toBe(1)
    await host.stderr.then((text) => expect(text).toMatch(/roar-bridge:/))
  })

  it('completes a handshake and a CDP command through the real ExtensionBridge', async () => {
    const exe = (globalThis as { __bridgeExe?: string }).__bridgeExe!
    const dataDir = await mkdtemp(join(tmpdir(), 'roar-bridge-e2e-'))
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\roar-bridge-e2e-${process.pid}-${Date.now()}` : join(dataDir, 'bridge.sock')
    const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined } as Logger
    const bridge = new ExtensionBridge({
      dataDir,
      log: silent,
      appVersion: '1.0.0-test',
      locate: () => ({ host: null, extension: null }),
      endpoint: pipe
    })
    await bridge.start()
    const discovery = JSON.parse(await readFile(join(dataDir, 'bridge.json'), 'utf8')) as { token: string }
    const host = startHost(exe, EXTENSION_ORIGIN, { endpoint: pipe, token: discovery.token }, ['--parent-window=0'])
    try {
      // The extension introduces itself; Roar must accept the hello over the real framing.
      host.stdin.write(frame({ type: 'hello', protocol: 1, extensionVersion: '1.0.0', userAgent: 'Chrome/140', grantedOrigins: [] }))
      await bridge.waitForExtension(10_000)

      // Roar attaches to a tab and the extension acknowledges.
      const attaching = bridge.attach(4242)
      const attach = await host.out.next()
      expect(attach).toMatchObject({ type: 'cdp.attach', tabId: 4242 })
      host.stdin.write(frame({ type: 'cdp.attached', id: attach['id'], tabId: 4242 }))
      const handle = await attaching

      // One DevTools command round trip: Roar -> host -> extension -> host -> Roar.
      const commanding = handle.command('Runtime.evaluate', { expression: '1+1', returnByValue: true })
      const command = await host.out.next()
      expect(command).toMatchObject({ type: 'cdp.command', tabId: 4242, method: 'Runtime.evaluate' })
      host.stdin.write(frame({ type: 'cdp.result', id: command['id'], result: { result: { type: 'number', value: 2 } } }))
      await expect(commanding).resolves.toEqual({ result: { type: 'number', value: 2 } })
    } finally {
      await bridge.dispose()
      host.stdin.end()
      await host.exit
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
    }
  })
})
