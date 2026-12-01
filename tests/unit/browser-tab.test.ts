import { describe, expect, it } from 'vitest'
import type { CdpListener, CdpSession } from '../../src/main/browser/cdp'
import { BrowserTab, consoleText, imageSize, parseKey, remoteText, renderAxTree, type TabObserver } from '../../src/main/browser/tab'

/** A page session driven by the test: it records commands and answers them from a table. */
class FakeSession implements CdpSession {
  sent: Array<{ method: string; params: Record<string, unknown> }> = []
  private listeners = new Set<CdpListener>()
  private closes = new Set<(reason: string) => void>()
  closed = false
  constructor(private readonly answers: Record<string, (params: Record<string, unknown>) => unknown> = {}) {}
  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    const answer = this.answers[method]
    const value = answer ? answer(params) : {}
    if (value instanceof Error) throw value
    return value as T
  }
  on(listener: CdpListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  onClose(listener: (reason: string) => void): () => void {
    this.closes.add(listener)
    return () => this.closes.delete(listener)
  }
  emit(method: string, params: Record<string, unknown>): void {
    for (const listener of this.listeners) listener(method, params)
  }
  close(): void {
    this.closed = true
    for (const listener of this.closes) listener('closed')
  }
}

function observer(): TabObserver & { changes: number; consoleBatches: number; networkBatches: number; closedWith?: string } {
  const record = {
    changes: 0,
    consoleBatches: 0,
    networkBatches: 0,
    closedWith: undefined as string | undefined,
    changed() {
      record.changes++
    },
    console() {
      record.consoleBatches++
    },
    network() {
      record.networkBatches++
    },
    closed(_tab: BrowserTab, reason: string) {
      record.closedWith = reason
    }
  }
  return record
}

const base = {
  'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'MAIN', url: 'about:blank' } } }),
  'Page.getNavigationHistory': () => ({ currentIndex: 1, entries: [{ id: 1, url: 'https://a.test/', title: 'A' }, { id: 2, url: 'https://a.test/b', title: 'Page B' }] })
}

describe('values the page logs', () => {
  it('formats console arguments as DevTools shows them', () => {
    expect(remoteText({ type: 'string', value: 'hi' })).toBe('hi')
    expect(remoteText({ type: 'number', value: 3 })).toBe('3')
    expect(remoteText({ type: 'undefined' })).toBe('undefined')
    expect(remoteText({ type: 'object', subtype: 'null', value: null })).toBe('null')
    expect(remoteText({ type: 'number', unserializableValue: 'NaN' })).toBe('NaN')
    expect(remoteText({ type: 'object', subtype: 'error', description: 'TypeError: x is undefined\n    at f (a.js:1:2)' })).toMatch(/^TypeError/)
    expect(remoteText({ type: 'object', description: 'Object', preview: { properties: [{ name: 'a', value: '1', type: 'number' }, { name: 'b', value: 'x', type: 'string' }] } })).toBe('{a: 1, b: "x"}')
    expect(remoteText({ type: 'object', subtype: 'array', description: 'Array(3)', preview: { properties: [{ name: '0', value: '1' }, { name: '1', value: '2' }], overflow: true } })).toBe('[1, 2, …]')
    expect(consoleText([{ type: 'string', value: 'loaded %d items from %s %c' }, { type: 'number', value: 4.7 }, { type: 'string', value: '/api' }, { type: 'string', value: 'color:red' }, { type: 'string', value: 'extra' }])).toBe('loaded 4 items from /api  extra')
  })
})

describe('keys', () => {
  it('parses keys and chords into protocol key events', () => {
    expect(parseKey('Enter')).toEqual({ definition: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }, modifiers: 0 })
    expect(parseKey('Control+A')).toEqual({ definition: { key: 'A', code: 'KeyA', keyCode: 65 }, modifiers: 2 })
    expect(parseKey('Shift+Tab').modifiers).toBe(8)
    expect(parseKey('x').definition).toEqual({ key: 'x', code: 'KeyX', keyCode: 88, text: 'x' })
    expect(() => parseKey('Hyper+A')).toThrow(/not a modifier/)
    expect(() => parseKey('Bogus')).toThrow(/not a key Roar knows/)
  })
})

describe('image sizes', () => {
  it('reads PNG and JPEG dimensions from their headers', () => {
    const png = Buffer.alloc(32)
    png.writeUInt32BE(0x89504e47, 0)
    png.writeUInt32BE(1280, 16)
    png.writeUInt32BE(800, 20)
    expect(imageSize(png)).toEqual({ width: 1280, height: 800 })
    // SOI, an APP0 segment, then SOF0 with height 600 and width 390.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x01, 0x86, 0x03])
    expect(imageSize(jpeg)).toEqual({ width: 390, height: 600 })
    expect(imageSize(Buffer.from('nope'))).toEqual({ width: 0, height: 0 })
  })
})

describe('accessibility outline', () => {
  const nodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Shop' }, childIds: ['2'], backendDOMNodeId: 10 },
    { nodeId: '2', parentId: '1', role: { value: 'generic' }, name: { value: '' }, childIds: ['3', '5', '7', '9'] },
    { nodeId: '3', parentId: '2', role: { value: 'heading' }, name: { value: 'Cart' }, properties: [{ name: 'level', value: { value: 1 } }], childIds: ['4'], backendDOMNodeId: 11 },
    { nodeId: '4', parentId: '3', role: { value: 'StaticText' }, name: { value: 'Cart' }, childIds: [] },
    { nodeId: '5', parentId: '2', role: { value: 'button' }, name: { value: 'Pay' }, properties: [{ name: 'disabled', value: { value: true } }, { name: 'focused', value: { value: false } }], childIds: [], backendDOMNodeId: 12 },
    { nodeId: '7', parentId: '2', ignored: true, role: { value: 'none' }, childIds: ['8'] },
    { nodeId: '8', parentId: '7', role: { value: 'textbox' }, name: { value: 'Coupon' }, value: { value: 'SAVE10' }, childIds: [], backendDOMNodeId: 13 },
    { nodeId: '9', parentId: '2', role: { value: 'StaticText' }, name: { value: 'Total: 4 items' }, childIds: [] }
  ]

  it('lifts unnamed containers, drops repeated text and gives each element a ref', () => {
    const snapshot = renderAxTree(nodes, { maxChars: 10_000 })
    expect(snapshot.text).toBe(['- document "Shop"', '  - heading "Cart" [level=1] [ref=e1]', '  - button "Pay" [disabled] [ref=e2]', '  - textbox "Coupon" value="SAVE10" [ref=e3]', '  - text: "Total: 4 items"'].join('\n'))
    expect([...snapshot.refs]).toEqual([
      ['e1', 11],
      ['e2', 12],
      ['e3', 13]
    ])
    expect(snapshot.truncated).toBe(false)
  })

  it('renders only the subtree of an element, and stops at the size limit', () => {
    expect(renderAxTree(nodes, { maxChars: 10_000, rootBackendId: 12 }).text).toBe('- button "Pay" [disabled] [ref=e1]')
    expect(renderAxTree(nodes, { maxChars: 10_000, rootBackendId: 999 }).nodes).toBe(0)
    const cut = renderAxTree(nodes, { maxChars: 50 })
    expect(cut.truncated).toBe(true)
    expect(cut.text.length).toBeLessThanOrEqual(50)
  })
})

describe('BrowserTab', () => {
  it('records the console: API messages, exceptions with stacks, and browser messages', async () => {
    const session = new FakeSession(base)
    const watch = observer()
    const tab = new BrowserTab('t1', session, watch, false)
    await tab.init()
    expect(session.sent.map((command) => command.method)).toEqual(expect.arrayContaining(['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable']))
    expect(tab.title).toBe('Page B')
    expect(tab.canGoBack).toBe(true)

    session.emit('Runtime.consoleAPICalled', { type: 'warning', args: [{ type: 'string', value: 'slow' }], timestamp: 1, stackTrace: { callFrames: [{ functionName: 'f', url: 'https://a.test/app.js', lineNumber: 9, columnNumber: 0 }] } })
    session.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { type: 'object', subtype: 'error', description: 'TypeError: boom' }, url: 'https://a.test/app.js', lineNumber: 41, stackTrace: { callFrames: [{ functionName: 'render', url: 'https://a.test/app.js', lineNumber: 41, columnNumber: 3 }] } } })
    session.emit('Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'Failed to load resource: 404', url: 'https://a.test/x.png' } })
    session.emit('Runtime.consoleAPICalled', { type: 'clear', args: [] })

    const entries = tab.consoleSince(0)
    expect(entries.map((entry) => [entry.level, entry.source, entry.text])).toEqual([
      ['warning', 'console', 'slow'],
      ['error', 'exception', 'TypeError: boom'],
      ['error', 'network', 'Failed to load resource: 404']
    ])
    expect(entries[0]!.line).toBe(10)
    expect(entries[1]!.stack).toEqual(['render (https://a.test/app.js:42:4)'])
    expect(tab.unreadErrors).toBe(2)
    expect(tab.consoleSince(2)).toHaveLength(1)
    tab.markErrorsRead()
    expect(tab.unreadErrors).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(watch.consoleBatches).toBe(1)
  })

  it('keeps the network log: redirects as their own hops, status, timing, failures and the document status', async () => {
    const session = new FakeSession({ ...base, 'Network.getResponseBody': () => ({ body: '{"ok":true}', base64Encoded: false }) })
    const tab = new BrowserTab('t1', session, observer(), false)
    await tab.init()
    session.emit('Network.requestWillBeSent', { requestId: 'R1', type: 'Document', frameId: 'MAIN', timestamp: 100, wallTime: 1_700_000_000, request: { url: 'http://a.test/', method: 'GET', headers: { Accept: 'text/html' } } })
    session.emit('Network.requestWillBeSent', { requestId: 'R1', type: 'Document', frameId: 'MAIN', timestamp: 100.05, wallTime: 1_700_000_000.05, request: { url: 'https://a.test/', method: 'GET', headers: {} }, redirectResponse: { status: 301, statusText: 'Moved', headers: { Location: 'https://a.test/' } } })
    session.emit('Network.responseReceived', { requestId: 'R1', type: 'Document', response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'text/html' }, mimeType: 'text/html', remoteIPAddress: '127.0.0.1', remotePort: 443, protocol: 'h2', timing: { requestTime: 100.05, dnsStart: 0, dnsEnd: 2, connectStart: 2, connectEnd: 10, sslStart: 4, sslEnd: 10, sendStart: 10.5, sendEnd: 11, receiveHeadersEnd: 40 } } })
    session.emit('Network.loadingFinished', { requestId: 'R1', timestamp: 100.15, encodedDataLength: 2048 })
    session.emit('Network.requestWillBeSent', { requestId: 'R2', type: 'Fetch', frameId: 'MAIN', timestamp: 101, wallTime: 1_700_000_001, request: { url: 'https://a.test/api', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: '{"q":1}' }, initiator: { type: 'script', stack: { callFrames: [{ url: 'https://a.test/app.js', lineNumber: 4 }] } } })
    session.emit('Network.responseReceived', { requestId: 'R2', type: 'Fetch', response: { status: 500, statusText: 'Server Error', headers: {}, mimeType: 'application/json' } })
    session.emit('Network.loadingFinished', { requestId: 'R2', timestamp: 101.2, encodedDataLength: 11 })
    session.emit('Network.requestWillBeSent', { requestId: 'R3', type: 'Image', timestamp: 102, request: { url: 'https://cdn.test/a.png', method: 'GET', headers: {} } })
    session.emit('Network.loadingFailed', { requestId: 'R3', timestamp: 102.3, errorText: 'net::ERR_NAME_NOT_RESOLVED' })
    session.emit('Network.requestWillBeSent', { requestId: 'R4', type: 'Script', timestamp: 103, request: { url: 'https://a.test/x.js', method: 'GET', headers: {} } })
    session.emit('Network.loadingFailed', { requestId: 'R4', timestamp: 103.1, errorText: 'net::ERR_ABORTED', canceled: true })

    const entries = tab.networkEntries()
    expect(entries.map((entry) => [entry.id, entry.status ?? entry.failed, entry.redirected ?? false])).toEqual([
      ['R1#1', 301, true],
      ['R1', 200, false],
      ['R2', 500, false],
      ['R3', 'net::ERR_NAME_NOT_RESOLVED', false],
      ['R4', 'canceled', false]
    ])
    expect(tab.documentStatus).toBe(200)
    // The 500 and the DNS failure count; a canceled request does not.
    expect(tab.failedRequests).toBe(2)
    const document = tab.networkDetail('R1')!
    expect(document.durationMs).toBe(100)
    expect(document.size).toBe(2048)
    expect(document.remoteAddress).toBe('127.0.0.1:443')
    expect(document.timing).toEqual({ blocked: 0, dns: 2, connect: 8, tls: 6, send: 0.5, wait: 29, receive: 60 })
    const fetch = tab.networkDetail('R2')!
    expect(fetch.requestBody).toBe('{"q":1}')
    expect(fetch.initiator).toBe('https://a.test/app.js:5')
    expect(await tab.responseBody('R2')).toEqual({ text: '{"ok":true}', base64: false, truncated: false, size: 11 })
    expect(session.sent.at(-1)).toEqual({ method: 'Network.getResponseBody', params: { requestId: 'R2' } })
    expect(await tab.responseBody('R1#1')).toBeNull()
    tab.clearNetwork()
    expect(tab.networkEntries()).toEqual([])
  })

  it('clicks an element the way a person does: scrolled into view, at its middle, after a hit test', async () => {
    const session = new FakeSession({
      ...base,
      'DOM.getContentQuads': () => ({ quads: [[10, 20, 110, 20, 110, 60, 10, 60]] }),
      'DOM.getNodeForLocation': () => ({ backendNodeId: 12 })
    })
    const tab = new BrowserTab('t1', session, observer(), true)
    await tab.init()
    const point = await tab.point(12)
    expect(point).toEqual({ x: 60, y: 40 })
    await tab.assertHittable(12, point)
    session.sent = []
    await tab.click(point)
    expect(session.sent.map((command) => [command.method, command.params['type'], command.params['x'], command.params['y'], command.params['clickCount']])).toEqual([
      ['Input.dispatchMouseEvent', 'mouseMoved', 60, 40, 0],
      ['Input.dispatchMouseEvent', 'mousePressed', 60, 40, 1],
      ['Input.dispatchMouseEvent', 'mouseReleased', 60, 40, 1]
    ])
  })

  it('refuses a click that would land on something covering the element', async () => {
    const session = new FakeSession({
      ...base,
      'DOM.getNodeForLocation': () => ({ backendNodeId: 99 }),
      'DOM.resolveNode': (params) => ({ object: { objectId: `obj-${String(params['backendNodeId'])}` } }),
      'Runtime.callFunctionOn': (params) => ({ result: { type: 'boolean', value: String(params['functionDeclaration']).includes('contains') ? false : '<div.modal-backdrop>' } })
    })
    const tab = new BrowserTab('t1', session, observer(), true)
    await tab.init()
    await expect(tab.assertHittable(12, { x: 5, y: 5 })).rejects.toThrow(/covered by <div\.modal-backdrop>/)
  })

  it('reports an element without a box as not visible, and an unknown ref plainly', async () => {
    const session = new FakeSession({ ...base, 'DOM.getContentQuads': () => new Error('Could not compute content quads.') })
    const tab = new BrowserTab('t1', session, observer(), true)
    await tab.init()
    await expect(tab.point(5)).rejects.toThrow(/not visible/)
    await expect(tab.resolve({ ref: 'e9' })).rejects.toThrow(/no element e9 in the latest snapshot/)
    await expect(tab.resolve({})).rejects.toThrow(/a ref from browser_snapshot or a selector/)
  })

  it('types by focusing, emptying the field and inserting the text', async () => {
    const session = new FakeSession({ ...base, 'DOM.resolveNode': () => ({ object: { objectId: 'o1' } }), 'Runtime.callFunctionOn': () => ({ result: { type: 'boolean', value: true } }) })
    const tab = new BrowserTab('t1', session, observer(), true)
    await tab.init()
    session.sent = []
    await tab.type(7, 'hello', true)
    expect(session.sent.map((command) => command.method)).toEqual(['DOM.focus', 'DOM.resolveNode', 'Runtime.callFunctionOn', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.insertText'])
    expect(session.sent.at(-1)!.params).toEqual({ text: 'hello' })
  })

  it('applies CSS experiments as an inspector stylesheet and drops them with the page', async () => {
    const session = new FakeSession({ ...base, 'CSS.createStyleSheet': () => ({ styleSheetId: 'S1' }) })
    const watch = observer()
    const tab = new BrowserTab('t1', session, watch, false)
    await tab.init()
    expect(await tab.applyCss('.a { color: red }')).toBe(1)
    expect(await tab.applyCss('.b { gap: 4px }')).toBe(2)
    expect(session.sent.filter((command) => command.method === 'CSS.setStyleSheetText').at(-1)!.params).toEqual({ styleSheetId: 'S1', text: '.a { color: red }\n\n.b { gap: 4px }' })
    expect(session.sent.filter((command) => command.method === 'CSS.createStyleSheet')).toHaveLength(1)
    session.emit('Page.frameNavigated', { frame: { id: 'MAIN', url: 'https://a.test/next' } })
    expect(tab.cssExperiments).toBe(0)
    expect(tab.url).toBe('https://a.test/next')
  })

  it('tracks dialogs the page opens until they are answered', async () => {
    const session = new FakeSession(base)
    const tab = new BrowserTab('t1', session, observer(), true)
    await tab.init()
    session.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete everything?' })
    expect(tab.dialog).toEqual({ type: 'confirm', message: 'Delete everything?' })
    await tab.answerDialog(false)
    expect(session.sent.at(-1)).toEqual({ method: 'Page.handleJavaScriptDialog', params: { accept: false } })
    expect(tab.dialog).toBeNull()
  })

  it('waits for a navigation to load, and reports one the browser refused', async () => {
    const session = new FakeSession({ ...base, 'Page.navigate': (params) => (String(params['url']).includes('bad') ? { errorText: 'net::ERR_NAME_NOT_RESOLVED' } : { frameId: 'MAIN', loaderId: 'L1' }) })
    const tab = new BrowserTab('t1', session, observer(), true)
    await tab.init()
    const pending = tab.navigate('https://a.test/ok', 5_000)
    setTimeout(() => session.emit('Page.loadEventFired', {}), 20)
    expect(await pending).toEqual({ loaded: true })
    expect(await tab.navigate('https://bad.test/', 5_000)).toEqual({ loaded: false, error: 'net::ERR_NAME_NOT_RESOLVED' })
    expect(await tab.navigate('https://a.test/slow', 50)).toEqual({ loaded: false })
  })

  it('emulates device sizes and returns to the pane size', async () => {
    const session = new FakeSession(base)
    const tab = new BrowserTab('t1', session, observer(), false)
    await tab.init()
    await tab.setViewport({ preset: 'mobile', width: 0 || 390, height: 844 }, 0.5)
    expect(session.sent.find((command) => command.method === 'Emulation.setDeviceMetricsOverride')!.params).toEqual({ width: 390, height: 844, deviceScaleFactor: 0, mobile: true, scale: 0.5 })
    expect(tab.emulated).toEqual({ width: 390, height: 844, mobile: true })
    await tab.setViewport({ preset: 'custom', width: 1000, height: 700 })
    expect(session.sent.filter((command) => command.method === 'Emulation.setDeviceMetricsOverride').at(-1)!.params).toMatchObject({ width: 1000, height: 700, mobile: false })
    await tab.setViewport({ preset: 'fill', width: 1280, height: 800 })
    expect(session.sent.some((command) => command.method === 'Emulation.clearDeviceMetricsOverride')).toBe(true)
    expect(tab.emulated).toBeNull()
  })

  it('mirrors a page Chrome is not painting by capturing it directly, and stops with the mirror', async () => {
    const session = new FakeSession({
      ...base,
      'Page.captureScreenshot': () => ({ data: 'SHOT' }),
      'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } })
    })
    const frames: Array<[string, number, number]> = []
    const tab = new BrowserTab('t1', session, { ...observer(), frame: (_tab, data, width, height) => frames.push([data, width, height]) }, false)
    await tab.init()
    await tab.setScreencast(true, { width: 1000, height: 800 })
    expect(session.sent.filter((command) => command.method === 'Page.startScreencast')).toHaveLength(1)
    // No screencast frame arrives (a background tab): the page is captured instead.
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(frames[0]).toEqual(['SHOT', 800, 600])
    // While screencast frames arrive, nothing is captured.
    const captures = session.sent.filter((command) => command.method === 'Page.captureScreenshot').length
    for (let index = 0; index < 4; index++) {
      session.emit('Page.screencastFrame', { data: 'FRAME', sessionId: index, metadata: { deviceWidth: 1024, deviceHeight: 768 } })
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(session.sent.filter((command) => command.method === 'Page.captureScreenshot').length).toBe(captures)
    expect(frames.at(-1)).toEqual(['FRAME', 1024, 768])
    expect(session.sent.filter((command) => command.method === 'Page.screencastFrameAck')).toHaveLength(4)
    await tab.setScreencast(false)
    expect(session.sent.at(-1)!.method).toBe('Page.stopScreencast')
    const after = frames.length
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(frames.length).toBe(after)
  })

  it('closes with its session', async () => {
    const session = new FakeSession(base)
    const watch = observer()
    const tab = new BrowserTab('t1', session, watch, false)
    await tab.init()
    session.close()
    expect(tab.closed).toBe(true)
    expect(watch.closedWith).toBe('closed')
  })
})
