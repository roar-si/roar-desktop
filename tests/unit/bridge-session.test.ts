import { describe, expect, it } from 'vitest'
import { BridgeCdpSession, CdpError, type CdpListener } from '../../src/main/browser/cdp'

/** A transport whose replies the test scripts, like the bridge's per-tab handle. */
class FakeTransport {
  sent: Array<{ method: string; params?: Record<string, unknown> }> = []
  private listeners = new Set<CdpListener>()
  private ends = new Set<(reason: string) => void>()
  ended = false
  detached = 0
  answer: (method: string) => unknown = () => ({})

  command(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.sent.push({ method, params })
    const result = this.answer(method)
    if (result instanceof Error) return Promise.reject(result)
    return Promise.resolve((result ?? {}) as Record<string, unknown>)
  }

  on(listener: CdpListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onEnded(listener: (reason: string) => void): () => void {
    this.ends.add(listener)
    return () => this.ends.delete(listener)
  }

  detach(): void {
    if (this.ended) return
    this.detached++
    this.end('closed by Roar')
  }

  emit(method: string, params: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(method, params)
  }

  end(reason: string): void {
    if (this.ended) return
    this.ended = true
    for (const listener of [...this.ends]) listener(reason)
  }
}

describe('BridgeCdpSession', () => {
  it('sends commands through the transport and returns their results', async () => {
    const transport = new FakeTransport()
    transport.answer = (method) => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'F' } } } : {})
    const session = new BridgeCdpSession(transport)
    const result = await session.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree')
    expect(result.frameTree.frame.id).toBe('F')
    expect(transport.sent[0]?.method).toBe('Page.getFrameTree')
  })

  it('wraps transport failures as protocol errors naming the method', async () => {
    const transport = new FakeTransport()
    transport.answer = () => new Error('Cannot attach to this target')
    const session = new BridgeCdpSession(transport)
    await expect(session.send('Page.navigate', { url: 'about:blank' })).rejects.toThrow(CdpError)
    await expect(session.send('Page.navigate', { url: 'about:blank' })).rejects.toThrow(/Page\.navigate: Cannot attach/)
  })

  it('forwards events and ends when the tab does', async () => {
    const transport = new FakeTransport()
    const session = new BridgeCdpSession(transport)
    const events: string[] = []
    session.on((method) => events.push(method))
    let closeReason = ''
    session.onClose((reason) => (closeReason = reason))
    transport.emit('Page.screencastFrame', { data: 'x' })
    expect(events).toEqual(['Page.screencastFrame'])
    transport.end('you ended control from the browser')
    expect(session.closed).toBe(true)
    expect(closeReason).toBe('you ended control from the browser')
    await expect(session.send('Page.reload')).rejects.toThrow(/the tab is closed/)
  })

  it('detaches exactly once on close and stops listening', async () => {
    const transport = new FakeTransport()
    const session = new BridgeCdpSession(transport)
    session.close()
    expect(transport.detached).toBe(1)
    expect(session.closed).toBe(true)
    session.close()
    expect(transport.detached).toBe(1)
  })
})
