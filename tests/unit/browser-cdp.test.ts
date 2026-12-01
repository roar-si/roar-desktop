import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CdpConnection, parseActivePort, readActivePort, type SocketLike } from '../../src/main/browser/cdp'

describe('DevToolsActivePort', () => {
  it('builds the browser WebSocket URL from the port and path lines', () => {
    expect(parseActivePort('60407\n/devtools/browser/6bac3b7b-ce22-4f84-b146-06b6f0af065a')).toBe('ws://127.0.0.1:60407/devtools/browser/6bac3b7b-ce22-4f84-b146-06b6f0af065a')
    expect(parseActivePort('9222\r\n/devtools/browser/abc\r\n')).toBe('ws://127.0.0.1:9222/devtools/browser/abc')
  })

  it('rejects anything else', () => {
    expect(parseActivePort('')).toBeNull()
    expect(parseActivePort('notaport\n/devtools/browser/x')).toBeNull()
    expect(parseActivePort('70000\n/devtools/browser/x')).toBeNull()
    expect(parseActivePort('9222')).toBeNull()
    expect(parseActivePort('9222\n/../../etc/passwd')).toBeNull()
  })

  it('reads the file from a user data folder, and finds none where it is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roar-cdp-'))
    try {
      expect(await readActivePort(dir)).toBeNull()
      await writeFile(join(dir, 'DevToolsActivePort'), '9333\n/devtools/browser/id-1\n')
      expect(await readActivePort(dir)).toBe('ws://127.0.0.1:9333/devtools/browser/id-1')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/** A socket whose other end is this test: it records what Roar sends and answers like a browser. */
class FakeSocket implements SocketLike {
  sent: Array<{ id: number; method: string; params: Record<string, unknown>; sessionId?: string }> = []
  private listeners: Record<string, Array<(event: { data?: unknown; message?: string }) => void>> = {}
  closed = false
  constructor(private readonly answer: (message: { id: number; method: string; params: Record<string, unknown>; sessionId?: string }) => unknown) {
    queueMicrotask(() => this.fire('open', {}))
  }
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown; message?: string }) => void): void {
    ;(this.listeners[type] ??= []).push(listener)
  }
  fire(type: string, event: { data?: unknown; message?: string }): void {
    for (const listener of this.listeners[type] ?? []) listener(event)
  }
  send(data: string): void {
    const message = JSON.parse(data)
    this.sent.push(message)
    const result = this.answer(message)
    if (result instanceof Error) queueMicrotask(() => this.fire('message', { data: JSON.stringify({ id: message.id, error: { message: result.message, code: -32000 } }) }))
    else if (result !== undefined) queueMicrotask(() => this.fire('message', { data: JSON.stringify({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) }) }))
  }
  push(message: unknown): void {
    this.fire('message', { data: JSON.stringify(message) })
  }
  close(): void {
    this.closed = true
    this.fire('close', {})
  }
}

describe('CdpConnection', () => {
  it('routes answers by id, events by session, and reports protocol errors', async () => {
    let socket!: FakeSocket
    const connection = await CdpConnection.open('ws://127.0.0.1:1/devtools/browser/x', (url) => {
      expect(url).toBe('ws://127.0.0.1:1/devtools/browser/x')
      socket = new FakeSocket((message) => {
        if (message.method === 'Browser.getVersion') return { product: 'Chrome/157' }
        if (message.method === 'Target.attachToTarget') return { sessionId: 'S1' }
        if (message.method === 'Page.navigate') return { frameId: 'F', loaderId: 'L' }
        if (message.method === 'Bad.method') return new Error("'Bad.method' wasn't found")
        return {}
      })
      return socket
    })
    expect(await connection.send('Browser.getVersion')).toEqual({ product: 'Chrome/157' })
    await expect(connection.send('Bad.method')).rejects.toThrow(/Bad\.method: 'Bad\.method' wasn't found/)

    const session = await connection.attach('T1')
    expect(socket.sent.find((message) => message.method === 'Target.attachToTarget')!.params).toEqual({ targetId: 'T1', flatten: true })
    const events: string[] = []
    session.on((method) => events.push(method))
    const browserEvents: string[] = []
    connection.on((method) => browserEvents.push(method))
    await session.send('Page.navigate', { url: 'about:blank' })
    expect(socket.sent.at(-1)!.sessionId).toBe('S1')

    socket.push({ method: 'Page.loadEventFired', params: {}, sessionId: 'S1' })
    socket.push({ method: 'Page.loadEventFired', params: {}, sessionId: 'OTHER' })
    socket.push({ method: 'Target.targetCreated', params: {} })
    expect(events).toEqual(['Page.loadEventFired'])
    expect(browserEvents).toEqual(['Target.targetCreated'])

    // The tab goes away: its session closes and refuses further commands.
    let closedReason = ''
    session.onClose((reason) => (closedReason = reason))
    socket.push({ method: 'Target.detachedFromTarget', params: { sessionId: 'S1' } })
    expect(session.closed).toBe(true)
    expect(closedReason).toMatch(/detached/)
    await expect(session.send('Page.reload')).rejects.toThrow(/the tab is closed/)
  })

  it('fails pending commands when the browser connection ends', async () => {
    let socket!: FakeSocket
    const connection = await CdpConnection.open('ws://127.0.0.1:1/x', () => (socket = new FakeSocket(() => undefined)))
    const pending = connection.send('Never.answered')
    socket.close()
    await expect(pending).rejects.toThrow(/the browser connection closed/)
    expect(connection.closed).toBe(true)
    await expect(connection.send('Browser.getVersion')).rejects.toThrow(/closed/)
  })

  it('reports a refused connection', async () => {
    const refused = CdpConnection.open('ws://127.0.0.1:1/x', () => {
      const socket = new FakeSocket(() => undefined)
      // The browser closes before opening (the user clicked Deny).
      ;(socket as unknown as { fire: (type: string, event: object) => void }).fire = ((original) =>
        function (this: FakeSocket, type: string, event: object) {
          return original.call(this, type === 'open' ? 'close' : type, event)
        })(socket.fire)
      return socket
    })
    await expect(refused).rejects.toThrow(/closed the connection/)
  })
})
