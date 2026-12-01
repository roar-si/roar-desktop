/** The Roar popup: whether the bridge to Roar is up, and which sites the agent may browse. */

const HTTPS = /^https?:\/\//i

const dot = document.getElementById('dot')
const state = document.getElementById('state')
const errorBox = document.getElementById('error')
const siteBox = document.getElementById('site')
const originLabel = document.getElementById('origin')
const grantedList = document.getElementById('granted')
const grantedEmpty = document.getElementById('granted-empty')

/** The origin of the tab the popup was opened on, when it is a normal site. */
function siteOrigin(url) {
  if (!HTTPS.test(url)) return null
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

function grantedOrigins() {
  return new Promise((resolve) => {
    chrome.permissions.getAll((granted) => resolve([...(granted.origins ?? [])]))
  })
}

function renderGranted(origins) {
  grantedList.replaceChildren()
  for (const pattern of origins) {
    const item = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = pattern === 'http://*/*' || pattern === 'https://*/*' ? 'every site' : pattern
    label.title = pattern
    const remove = document.createElement('button')
    remove.textContent = 'Remove'
    remove.addEventListener('click', () => {
      chrome.permissions.remove({ origins: [pattern] }, () => void refresh())
    })
    item.append(label, remove)
    grantedList.append(item)
  }
  grantedEmpty.hidden = origins.length > 0
}

async function refresh() {
  const stateReply = await chrome.runtime.sendMessage({ type: 'state' }).catch(() => null)
  const connected = stateReply?.connected ?? false
  dot.className = `dot ${connected ? 'ok' : 'bad'}`
  state.textContent = connected ? `Connected to Roar${stateReply?.appVersion ? ` ${stateReply.appVersion}` : ''}` : 'Roar is not running'
  if (stateReply?.lastError) {
    errorBox.hidden = false
    errorBox.textContent = stateReply.lastError
  } else {
    errorBox.hidden = true
  }

  const current = stateReply?.currentTab
  const origin = current ? siteOrigin(current.url) : null
  siteBox.hidden = !origin
  if (origin) originLabel.textContent = origin

  renderGranted(await grantedOrigins())
}

function request(origins) {
  // A popup click is the user gesture Chrome requires for a permission ask.
  chrome.permissions.request({ origins }, (granted) => {
    void chrome.runtime.lastError
    void refresh()
    return granted
  })
}

document.getElementById('allow-site').addEventListener('click', () => {
  const origin = siteOrigin(document.getElementById('origin').textContent)
  if (origin) request([`${origin}/*`])
})

document.getElementById('allow-all').addEventListener('click', () => {
  request(['http://*/*', 'https://*/*'])
})

void refresh()
