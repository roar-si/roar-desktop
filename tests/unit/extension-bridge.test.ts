import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import net from 'node:net'
import { EXTENSION_ORIGIN, EXTENSION_PROTOCOL_VERSION, NATIVE_HOST_NAME, type ExtensionTabInfo } from '../../src/shared/extension'
import { ExtensionBridge, browserLabel, nativeHostDirs } from '../../src/main/browser/extension-bridge'

/**
 * The bridge service against real sockets: a test plays the native host
 * Chrome would start, framing every message the way native messaging does.
 */

const silent = { debug() {}, info() {}, warn() {}, error() {} }

let dir = ''
let endpoint = ''
let bridges: ExtensionBridge[] = []

/** Writes one length-prefixed JSON message to the socket. */
function send(socket: net.Socket, message: object): void {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  socket.write(Buffer.concat([head, body]))
}

/** Reads length-prefixed JSON messages from the socket, as a promise queue. */
class Messages {
  private buffer = Buffer.alloc(0)
  private queue: object[] = []
  private waiters: Array<{ resolve: (message: object) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = []

  watch(socket: net.Socket): void {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      for (;;) {
        if (this.buffer.length < 4) return
        const size = this.buffer.readUInt32LE(0)
        if (this.buffer.length < 4 + size) return
        const body = this.buffer.subarray(4, 4 + size)
        this.buffer = this.buffer.subarray(4 + size)
        const message = JSON.parse(body.toString('utf8')) as object
        const waiter = this.waiters.shift()
        if (waiter) {
          clearTimeout(waiter.timer)
          waiter.resolve(message)
        } else this.queue.push(message)
      }
    })
  }

  next(timeoutMs = 3_000): Promise<object> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the bridge sent nothing within the wait')), timeoutMs)
      this.waiters.push({ resolve, reject, timer })
    })
  }
}

function connect(target = endpoint): Promise<{ socket: net.Socket; messages: Messages }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(target)
    const messages = new Messages()
    socket.on('connect', () => resolve({ socket, messages }))
    socket.on('error', reject)
    messages.watch(socket)
  })
}

function bridge(overrides: Partial<ConstructorParameters<typeof ExtensionBridge>[0]> = {}): ExtensionBridge {
  const instance = new ExtensionBridge({
    dataDir: dir,
    log: silent,
    appVersion: '1.0.0-test',
    locate: () => ({ host: null, extension: null }),
    endpoint,
    ...overrides
  })
  bridges.push(instance)
  return instance
}

/** Starts the bridge if needed, connects a host with the published token, says hello, and waits for the greeting to land. */
async function session(service: ExtensionBridge): Promise<{ socket: net.Socket; messages: Messages }> {
  if (!service.listening) await service.start()
  const discovery = JSON.parse(await readFile(join(dir, 'bridge.json'), 'utf8')) as { token: string }
  const { socket, messages } = await connect()
  send(socket, { type: 'host-hello', protocol: EXTENSION_PROTOCOL_VERSION, hostVersion: '1.0.0', origin: EXTENSION_ORIGIN, token: discovery.token, pid: 4242 })
  expect(await messages.next()).toMatchObject({ type: 'host-welcome', protocol: EXTENSION_PROTOCOL_VERSION })
  send(socket, { type: 'hello', protocol: EXTENSION_PROTOCOL_VERSION, extensionVersion: '1.0.0', userAgent: 'Mozilla/5.0 (X) Chrome/140.0.0.0 Safari/537.36', grantedOrigins: [] })
  await until(() => service.status().extension !== null)
  return { socket, messages }
}

/** Waits, briefly, for an async condition; I/O between the test and the bridge is asynchronous. */
async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('the bridge did not reach the expected state')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-bridge-'))
  endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\roar-bridge-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : join(dir, `bridge-${Math.random().toString(36).slice(2, 8)}.sock`)
})

afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.dispose().catch(() => undefined)
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
})

describe('ExtensionBridge', () => {
  it('publishes a discovery file naming the endpoint and a token, and keeps the token across runs', async () => {
    const service = bridge()
    await service.start()
    const discovery = JSON.parse(await readFile(join(dir, 'bridge.json'), 'utf8')) as { version: number; endpoint: string; token: string }
    expect(discovery.version).toBe(1)
    expect(discovery.endpoint).toBe(endpoint)
    expect(discovery.token).toHaveLength(48)
    // A later run keeps the token, so a running host's discovery stays valid.
    const again = bridge({ endpoint: `${endpoint}-2` })
    await again.start()
    const kept = JSON.parse(await readFile(join(dir, 'bridge.json'), 'utf8')) as { token: string }
    expect(kept.token).toBe(discovery.token)
  })

  it('refuses a host whose token does not match', async () => {
    const service = bridge()
    await service.start()
    const { socket, messages } = await connect()
    send(socket, { type: 'host-hello', protocol: EXTENSION_PROTOCOL_VERSION, origin: EXTENSION_ORIGIN, token: 'wrong' })
    expect(await messages.next()).toMatchObject({ type: 'host-bye' })
    await new Promise((resolve) => socket.on('close', resolve))
  })

  it('welcomes the host, greets the extension, and tracks tabs and grants', async () => {
    const service = bridge()
    const { socket } = await session(service)
    send(socket, { type: 'tabs', tabs: [{ id: 3, url: 'https://example.com/', title: 'Example', active: true }] })
    await until(() => service.status().tabs.length === 1)
    const status = service.status()
    expect(status.extension).toMatchObject({ version: '1.0.0', browser: 'Chrome 140' })
    expect(status.grantedOrigins).toEqual([])
    expect(status.tabs).toEqual<ExtensionTabInfo[]>([{ id: 3, url: 'https://example.com/', title: 'Example', active: true }])

    send(socket, { type: 'granted', origins: ['https://example.com/*'] })
    await until(() => service.status().grantedOrigins.length === 1)
    expect(service.status().grantedOrigins).toEqual(['https://example.com/*'])
    socket.destroy()
  })

  it('carries DevTools commands and events for an attached tab', async () => {
    const service = bridge()
    const { socket, messages } = await session(service)

    const attaching = service.attach(7)
    const attach = (await messages.next()) as { type: string; id: string; tabId: number }
    expect(attach).toMatchObject({ type: 'cdp.attach', tabId: 7 })
    send(socket, { type: 'cdp.attached', id: attach.id, tabId: 7 })
    const handle = await attaching

    const sending = handle.command('Page.getFrameTree')
    const command = (await messages.next()) as { type: string; id: string; tabId: number; method: string }
    expect(command).toMatchObject({ type: 'cdp.command', tabId: 7, method: 'Page.getFrameTree' })
    send(socket, { type: 'cdp.result', id: command.id, result: { frameTree: { frame: { id: 'F' } } } })
    expect(await sending).toEqual({ frameTree: { frame: { id: 'F' } } })

    const events: string[] = []
    handle.on((method) => events.push(method))
    send(socket, { type: 'cdp.event', tabId: 7, method: 'Page.screencastFrame', params: { data: 'x' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events).toEqual(['Page.screencastFrame'])

    handle.detach()
    expect(await messages.next()).toMatchObject({ type: 'cdp.detach', tabId: 7 })
    expect(handle.ended).toBe(true)
  })

  it('ends a tab when the extension reports a detach, and names a user cancellation', async () => {
    const service = bridge()
    const { socket, messages } = await session(service)

    const attaching = service.attach(5)
    const attach = (await messages.next()) as { type: string; id: string }
    send(socket, { type: 'cdp.attached', id: attach.id, tabId: 5 })
    const handle = await attaching

    let reason = ''
    handle.onEnded((ended) => (reason = ended))
    send(socket, { type: 'cdp.detached', tabId: 5, reason: 'canceled_by_user' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handle.ended).toBe(true)
    expect(reason).toBe('you ended control from the browser')
    socket.destroy()
  })

  it('opens a tab through the extension and closes it', async () => {
    const service = bridge()
    const { socket, messages } = await session(service)

    const creating = service.createTab('about:blank', true)
    const create = (await messages.next()) as { type: string; id: string; url: string; background: boolean }
    expect(create).toMatchObject({ type: 'tabs.create', url: 'about:blank', background: true })
    send(socket, { type: 'tabs.created', id: create.id, tabId: 11 })
    expect(await creating).toBe(11)

    service.closeTab(11)
    expect(await messages.next()).toMatchObject({ type: 'tabs.close', tabId: 11 })
    socket.destroy()
  })

  it('reports an extension speaking a different protocol version', async () => {
    const service = bridge()
    await service.start()
    const discovery = JSON.parse(await readFile(join(dir, 'bridge.json'), 'utf8')) as { token: string }
    const { socket } = await connect()
    send(socket, { type: 'host-hello', protocol: EXTENSION_PROTOCOL_VERSION, origin: EXTENSION_ORIGIN, token: discovery.token })
    send(socket, { type: 'hello', protocol: 99, extensionVersion: '0.9.0', userAgent: 'Chrome/140', grantedOrigins: [] })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(service.status().lastError).toMatch(/different protocol versions/)
    socket.destroy()
  })

  it('stages the host and extension, writes the manifest, and reports what registered', async () => {
    const source = await mkdtemp(join(tmpdir(), 'roar-bridge-src-'))
    try {
      await writeFile(join(source, 'roar-bridge'), 'host binary')
      await mkdir(join(source, 'ext'), { recursive: true })
      await writeFile(join(source, 'ext', 'manifest.json'), '{"manifest_version":3}')
      const service = bridge({
        platform: 'linux',
        env: {},
        locate: () => ({ host: join(source, 'roar-bridge'), extension: join(source, 'ext') })
      })
      await service.start()
      const report = await service.setup()
      expect(existsSync(report.hostPath)).toBe(true)
      expect(existsSync(join(report.extensionPath, 'manifest.json'))).toBe(true)
      const manifest = JSON.parse(await readFile(report.manifestPath, 'utf8')) as { name: string; path: string; type: string; allowed_origins: string[] }
      expect(manifest).toMatchObject({ name: NATIVE_HOST_NAME, type: 'stdio', allowed_origins: [EXTENSION_ORIGIN] })
      expect(manifest.path).toBe(report.hostPath)
      // No browser is on PATH in this test, so every install reports absent.
      expect(report.installs.every((install) => install.ok === false && install.detail === 'not installed')).toBe(true)
      expect(service.status().install?.staged).toBe(true)
    } finally {
      await rm(source, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('stages a new content-addressed host instead of overwriting one that may be running', async () => {
    const source = await mkdtemp(join(tmpdir(), 'roar-bridge-src-'))
    try {
      await writeFile(join(source, 'roar-bridge'), 'host build one')
      await mkdir(join(source, 'ext'), { recursive: true })
      await writeFile(join(source, 'ext', 'manifest.json'), '{"manifest_version":3}')
      const service = bridge({
        platform: 'linux',
        env: {},
        locate: () => ({ host: join(source, 'roar-bridge'), extension: join(source, 'ext') })
      })
      await service.start()
      const first = await service.setup()
      expect(basename(first.hostPath)).toMatch(/^roar-bridge-[0-9a-f]{12}$/)

      // A host Chrome is running cannot be replaced; the next setup must not try.
      await chmod(first.hostPath, 0o444)
      await writeFile(join(source, 'roar-bridge'), 'host build two')
      const second = await service.setup()
      expect(second.hostPath).not.toBe(first.hostPath)
      expect(basename(second.hostPath)).toMatch(/^roar-bridge-[0-9a-f]{12}$/)
      expect(existsSync(second.hostPath)).toBe(true)
      const manifest = JSON.parse(await readFile(second.manifestPath, 'utf8')) as { path: string }
      expect(manifest.path).toBe(second.hostPath)
    } finally {
      await rm(source, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('names the native-messaging directories each browser reads', () => {
    const home = '/home/u'
    expect(nativeHostDirs('Google Chrome', 'linux', home, {})).toEqual([join(home, '.config', 'google-chrome', 'NativeMessagingHosts')])
    expect(nativeHostDirs('Microsoft Edge', 'darwin', home, {})).toEqual([join(home, 'Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts')])
    expect(nativeHostDirs('Google Chrome', 'win32', home, {})).toEqual(['Software\\Google\\Chrome\\NativeMessagingHosts'])
  })

  it('reads the browser and its version from the user agent', () => {
    expect(browserLabel('Mozilla/5.0 (Windows) Chrome/140.0.0.0 Safari/537.36')).toBe('Chrome 140')
    expect(browserLabel('Mozilla/5.0 (Windows) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0')).toBe('Edge 140')
    expect(browserLabel('something else')).toBe('your browser')
  })

  it('waits for an extension that has said hello, and fails plainly when none does', async () => {
    const service = bridge()
    await service.start()
    await expect(service.waitForExtension(200)).rejects.toThrow(/No browser with the Roar extension connected/)

    const { socket } = await session(service)
    const waited = await service.waitForExtension(3_000)
    expect(waited).toEqual({ version: '1.0.0', browser: 'Chrome 140' })
    socket.destroy()
  })

  it('drops the extension from the status when it goes away again', async () => {
    const service = bridge()
    const { socket } = await session(service)
    await service.waitForExtension(3_000)
    socket.destroy()
    await until(() => service.status().extension === null)
    expect(service.status().extension).toBeNull()
  })
})
