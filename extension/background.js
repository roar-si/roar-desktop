/**
 * Roar's bridge service worker.
 *
 * One native-messaging port to the `roar-bridge` host carries everything
 * between this browser and Roar. The port speaks Chrome's native-messaging
 * framing (4-byte little-endian length + JSON); the host relays those frames
 * to Roar and answers with Roar's frames. Messages are the contract in
 * `src/shared/extension.ts`:
 *
 *   extension → Roar: hello, tabs, cdp.attached, cdp.attach.err, cdp.result,
 *                     cdp.error, cdp.event, cdp.detached, granted
 *   Roar → extension: hello, tabs.refresh, cdp.attach, cdp.command,
 *                     cdp.detach
 *
 * DevTools access goes through `chrome.debugger`, which is why Chrome shows
 * its "started debugging" banner on every tab Roar drives: the person always
 * sees when their browser is being controlled, and can end it from the
 * banner at any moment.
 */

const PROTOCOL = 1
const HOST_NAME = 'app.roar.bridge'
/** Chrome restarts a suspended worker without warning; reconnect on its own clock. */
const RECONNECT_MS = 5_000
/** Tabs change in bursts; one push per burst is plenty. */
const TABS_DEBOUNCE_MS = 200

/** Pages DevTools may not attach to, or that must never be driven. */
const DENIED = [
  'chrome://',
  'chrome-extension://',
  'chromewebstore.google.com',
  'chrome.google.com/webstore',
  'devtools://',
  'edge://',
  'brave://',
  'about:',
  'view-source:'
]

/** In-memory state; rebuilt every time the worker starts. */
let port = null
let appVersion = null
let lastError = null
let reconnectTimer = null
let tabsTimer = null

/* ───────────── Connection ───────────── */

function connect() {
  if (port) return
  try {
    port = chrome.runtime.connectNative(HOST_NAME)
  } catch (error) {
    // The host is not installed where the manifest names it; Roar's settings
    // walk through installing it. Chrome itself reports this on the port.
    lastError = `The Roar bridge host is not installed (${error.message ?? error}).`
    scheduleReconnect()
    return
  }
  lastError = null
  port.onMessage.addListener(onHostMessage)
  port.onDisconnect.addListener(() => {
    port = null
    if (chrome.runtime.lastError) {
      lastError = chrome.runtime.lastError.message ?? 'The Roar bridge ended unexpectedly.'
    }
    scheduleReconnect()
  })
  sendHello()
  sendTabs()
}

function scheduleReconnect() {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, RECONNECT_MS)
}

function send(message) {
  if (!port) return
  try {
    port.postMessage(message)
  } catch {
    // A port that died between the check and the send; the disconnect
    // listener schedules the reconnect.
  }
}

async function sendHello() {
  send({
    type: 'hello',
    protocol: PROTOCOL,
    extensionVersion: chrome.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    grantedOrigins: await grantedOrigins()
  })
}

/* ───────────── Messages from Roar ───────────── */

function onHostMessage(message) {
  if (!message || typeof message !== 'object') return
  switch (message.type) {
    case 'hello':
      appVersion = message.appVersion ?? null
      lastError = null
      updateBadge()
      break
    case 'tabs.refresh':
      sendTabs()
      break
    case 'cdp.attach':
      attach(message)
      break
    case 'cdp.command':
      command(message)
      break
    case 'cdp.detach':
      chrome.debugger.detach({ tabId: message.tabId }, () => void chrome.runtime.lastError)
      break
    case 'tabs.create':
      chrome.tabs.create({ url: message.url, active: !message.background }, (tab) => {
        const failure = chrome.runtime.lastError
        if (failure || !tab?.id) send({ type: 'tabs.create.err', id: message.id, error: failure?.message ?? 'the tab could not be opened' })
        else send({ type: 'tabs.created', id: message.id, tabId: tab.id })
      })
      break
    case 'tabs.close':
      chrome.tabs.remove(message.tabId, () => void chrome.runtime.lastError)
      scheduleTabs()
      break
    default:
      break
  }
}

/* ───────────── DevTools relay ───────────── */

function deniedReason(url) {
  // A tab Roar just created may not have an address for an instant; and
  // about:blank is that new tab, which Roar immediately navigates away from.
  // Every other about: page is browser-internal and still refused.
  if (!url) return null
  const lower = url.toLowerCase()
  if (lower === 'about:blank') return null
  if (DENIED.some((prefix) => lower.includes(prefix))) {
    return `Roar does not control browser pages such as ${url.split('/').slice(0, 3).join('/') || url}.`
  }
  return null
}

function attach(message) {
  const { id, tabId } = message
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab) {
      send({ type: 'cdp.attach.err', id, error: 'that tab is gone' })
      return
    }
    const denied = deniedReason(tab.url ?? '')
    if (denied) {
      send({ type: 'cdp.attach.err', id, error: denied })
      return
    }
    chrome.debugger.attach({ tabId }, '1.3', () => {
      const failure = chrome.runtime.lastError
      if (failure) send({ type: 'cdp.attach.err', id, error: failure.message ?? 'Chrome refused the connection' })
      else send({ type: 'cdp.attached', id, tabId })
    })
  })
}

function command(message) {
  const { id, tabId, method } = message
  chrome.debugger.sendCommand({ tabId }, method, message.params ?? {}, (result) => {
    const failure = chrome.runtime.lastError
    if (failure) send({ type: 'cdp.error', id, error: failure.message ?? 'the command failed' })
    else send({ type: 'cdp.result', id, result: result ?? {} })
  })
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source?.tabId !== 'number') return
  send({ type: 'cdp.event', tabId: source.tabId, method, params: params ?? {} })
})

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source?.tabId !== 'number') return
  // `canceled_by_user` means the person ended control from Chrome's banner;
  // Roar shows exactly that so the agent knows to stop.
  send({ type: 'cdp.detached', tabId: source.tabId, reason: reason ?? 'detached' })
})

/* ───────────── Tabs and site access ───────────── */

function scheduleTabs() {
  if (tabsTimer) return
  tabsTimer = setTimeout(() => {
    tabsTimer = null
    sendTabs()
  }, TABS_DEBOUNCE_MS)
}

function sendTabs() {
  chrome.tabs.query({}, (tabs) => {
    if (chrome.runtime.lastError || !port) return
    send({
      type: 'tabs',
      tabs: tabs
        .filter((tab) => typeof tab.id === 'number')
        .map((tab) => ({ id: tab.id, url: tab.url ?? '', title: tab.title ?? '', active: tab.active ?? false }))
    })
  })
}

function grantedOrigins() {
  return new Promise((resolve) => {
    chrome.permissions.getAll((granted) => {
      const origins = [...(granted.origins ?? [])]
      resolve(origins)
    })
  })
}

async function pushGranted() {
  send({ type: 'granted', origins: await grantedOrigins() })
}

chrome.permissions.onAdded.addListener(pushGranted)
chrome.permissions.onRemoved.addListener(pushGranted)

for (const event of [chrome.tabs.onCreated, chrome.tabs.onUpdated, chrome.tabs.onRemoved, chrome.tabs.onActivated, chrome.tabs.onReplaced]) {
  event.addListener(scheduleTabs)
}

/* ───────────── Popup and badge ───────────── */

function updateBadge() {
  const text = lastError ? '!' : ''
  chrome.action.setBadgeText({ text })
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type !== 'state') return false
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    respond({
      connected: Boolean(port),
      appVersion,
      lastError,
      currentTab: tabs[0] ? { id: tabs[0].id, url: tabs[0].url ?? '', title: tabs[0].title ?? '' } : null
    })
  })
  return true // the response is async
})

connect()
