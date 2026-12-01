// A stand-in for the Roar extension and its native-messaging host, for the
// end-to-end tests. It connects to the bridge Roar listens on (through the
// discovery file the app publishes) exactly as Chrome's spawned host would,
// then answers the DevTools relay like a tiny page: navigation, a title, a
// screenshot frame, and evaluation. Run with:
//
//   node extension-stub.mjs <userData> [fixtureUrl]
//
// It stays connected until its parent ends it or the bridge does.
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'node:path'

const [userData, fixtureUrl = 'about:blank'] = process.argv.slice(2)
if (!userData) {
  console.error('usage: node extension-stub.mjs <userData> [fixtureUrl]')
  process.exit(1)
}

const PROTOCOL = 1
const EXTENSION_ORIGIN = 'chrome-extension://eoddaabikhiiemijnacaoacllioapeha/'
const PNG_4X4 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGP8z8Dwn4GBgYmBAAAkvwD9ld1n0gAAAABJRU5ErkJggg=='

const discovery = JSON.parse(await readFile(join(userData, 'bridge.json'), 'utf8'))

const state = {
  welcomed: false,
  nextTabId: 100,
  // Tab 42 exists before Roar asks anything, as a page open in "the browser".
  tabs: new Map([[42, { url: fixtureUrl, title: 'Fixture shop' }]]),
  clicks: 0
}

const socket = net.connect(discovery.endpoint)
socket.on('error', (error) => {
  console.error('[extension-stub] socket error:', error.message)
  process.exit(1)
})

function send(message) {
  socket.write(frame(message))
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  return Buffer.concat([head, body])
}

function sendTabs() {
  send({ type: 'tabs', tabs: [...state.tabs.entries()].map(([id, tab]) => ({ id, url: tab.url, title: tab.title, active: id === 42 })) })
}

/** CDP answers for a minimal page: open, navigate, title, screenshot, evaluate. `tabId` is the Chrome tab the command targets. */
function commandResult(method, params, tabId) {
  const tab = state.tabs.get(tabId) ?? { url: 'about:blank', title: '' }
  switch (method) {
    case 'Page.getFrameTree':
      return { frameTree: { frame: { id: 'PAGE', url: tab.url } } }
    case 'Page.getNavigationHistory':
      return { currentIndex: 0, entries: [{ id: 1, url: tab.url, title: tab.title }] }
    case 'Page.navigate': {
      tab.url = String(params.url)
      if (tab.url.startsWith(fixtureUrl)) tab.title = tab.url.endsWith('/next') ? 'Next' : 'Fixture shop'
      queueMicrotask(() => {
        send({ type: 'cdp.event', tabId, method: 'Page.frameNavigated', params: { frame: { id: 'PAGE', url: tab.url } } })
        send({ type: 'cdp.event', tabId, method: 'Page.loadEventFired', params: {} })
      })
      return { frameId: 'PAGE', loaderId: 'L1' }
    }
    case 'Page.captureScreenshot':
      return { data: PNG_4X4 }
    case 'Page.startScreencast':
      queueMicrotask(() => {
        send({
          type: 'cdp.event',
          tabId,
          method: 'Page.screencastFrame',
          params: { data: Buffer.from('stub-frame').toString('base64'), metadata: { pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 0 }, deviceWidth: 800, deviceHeight: 600, timestamp: Date.now() / 1000 }
        })
      })
      return {}
    case 'Runtime.evaluate': {
      const expression = String(params.expression ?? '')
      if (expression.includes("document.getElementById('count')")) {
        const value = state.clicks ? `Clicked ${state.clicks}` : 'Count'
        if (expression.includes('toJSON')) return { result: { type: 'object', value: { x: 10, y: 10, width: 40, height: 20, iw: 800, ih: 600 } } }
        return { result: { type: 'string', value } }
      }
      if (expression.trim() === 'window.clicks = (window.clicks ?? 0) + 1; window.clicks') {
        state.clicks += 1
        return { result: { type: 'number', value: state.clicks } }
      }
      return { result: { type: 'string', value: '' } }
    }
    case 'Accessibility.getFullAXTree':
      return { nodes: [] }
    default:
      return {}
  }
}

function handle(message) {
  switch (message.type) {
    case 'tabs.refresh':
      sendTabs()
      break
    case 'tabs.create': {
      const id = state.nextTabId++
      state.tabs.set(id, { url: message.url, title: 'New tab' })
      send({ type: 'tabs.created', id: message.id, tabId: id })
      sendTabs()
      break
    }
    case 'tabs.close':
      state.tabs.delete(message.tabId)
      sendTabs()
      break
    case 'cdp.attach':
      send({ type: 'cdp.attached', id: message.id, tabId: message.tabId })
      break
    case 'cdp.command':
      try {
        send({ type: 'cdp.result', id: message.id, result: commandResult(message.method, message.params ?? {}, message.tabId) })
      } catch (error) {
        send({ type: 'cdp.error', id: message.id, error: error.message })
      }
      break
    default:
      break
  }
}

let buffer = Buffer.alloc(0)
socket.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    if (buffer.length < 4) return
    const size = buffer.readUInt32LE(0)
    if (buffer.length < 4 + size) return
    const body = buffer.subarray(4, 4 + size)
    buffer = buffer.subarray(4 + size)
    const message = JSON.parse(body.toString('utf8'))
    if (!state.welcomed && message.type === 'host-welcome') {
      state.welcomed = true
      send({ type: 'hello', protocol: PROTOCOL, extensionVersion: '1.0.0-e2e', userAgent: 'Mozilla/5.0 (X) Chrome/141.0.0.0 Safari/537.36', grantedOrigins: [] })
      sendTabs()
      continue
    }
    handle(message)
  }
})

socket.on('connect', () => {
  send({ type: 'host-hello', protocol: PROTOCOL, hostVersion: '1.0.0-e2e', origin: EXTENSION_ORIGIN, token: discovery.token, pid: process.pid })
  console.log('[extension-stub] connected to the bridge')
})
