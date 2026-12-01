// End-to-end check of the integrated browser: the embedded page placed in the
// pane, its inspector, Design Mode, the agent's browser tools with approvals,
// device emulation, docking, and tabs restored on the next launch. Drives the
// built app against the local mock providers and a local fixture site. Run with
// `npm run test:browser` (builds first).
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, waitForApp } from './startup.mjs'
import { KEYS, startMockServer } from '../mock/server.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts/browser')

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const PAGE = `<!doctype html><html><head><title>Fixture shop</title>
<style>body { font: 16px sans-serif; margin: 24px } .card { color: rgb(10, 20, 30); padding: 12px; border: 1px solid #ccc; width: 280px }</style></head>
<body>
<h1>Fixture shop</h1>
<div class="card product-card" data-testid="hero-card">Welcome card</div>
<p><button id="count" onclick="this.textContent = 'Clicked ' + (++window.clicks)">Count</button></p>
<a href="/next" id="next">Next page</a>
<script>
  window.clicks = 0
  console.error('boom from the fixture')
  fetch('/missing').catch(() => {})
</script>
</body></html>`

function startSite() {
  const server = createServer((request, response) => {
    if (request.url === '/') return void response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=e2e-secret-session; HttpOnly' }).end(PAGE)
    if (request.url === '/next') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<title>Next</title><h1>Second page</h1>')
    response.writeHead(404, { 'content-type': 'text/plain' }).end('missing')
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })))
}

async function launch(userData) {
  const app = await electron.launch({ executablePath: electronPath, args: [root], env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '', ROAR_E2E_CHROME_ARGS: '--headless=new --window-size=1200,800' } })
  const { page, splash } = await waitForApp(app)
  const consoleErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined)
  return { app, page, consoleErrors, splash }
}

const shot = (page, name) => page.screenshot({ path: join(artifacts, `${name}.png`) })

/** The embedded pages, as the main process sees them: their address and where their view is. */
function views(app) {
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    return window.contentView.children.map((view) => ({ url: view.webContents?.getURL() ?? '', bounds: view.getBounds(), visible: view.getVisible() }))
  })
}

async function waitFor(check, message, timeout = 20_000) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    last = await check()
    if (last) return last
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`Timed out: ${message}`)
}

/** Clicks inside the embedded page at an element, as a person would. */
function clickInPage(app, url, selector) {
  return app.evaluate(
    async ({ webContents }, { url, selector }) => {
      const contents = webContents.getAllWebContents().find((item) => item.getURL() === url)
      if (!contents) throw new Error(`no page at ${url}`)
      const box = await contents.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
      contents.focus()
      contents.sendInputEvent({ type: 'mouseMove', x: Math.round(box.x), y: Math.round(box.y) })
      contents.sendInputEvent({ type: 'mouseDown', x: Math.round(box.x), y: Math.round(box.y), button: 'left', clickCount: 1 })
      contents.sendInputEvent({ type: 'mouseUp', x: Math.round(box.x), y: Math.round(box.y), button: 'left', clickCount: 1 })
    },
    { url, selector }
  )
}

function inPage(app, url, expression) {
  return app.evaluate(({ webContents }, { url, expression }) => webContents.getAllWebContents().find((item) => item.getURL() === url)?.executeJavaScript(expression), { url, expression })
}

async function sendMessage(page, text) {
  // The send button is there once the previous reply has finished.
  await page.locator('[data-tile-focused="true"]').getByTestId('send-button').waitFor({ timeout: 60_000 })
  const input = page.locator('[data-tile-focused="true"]').getByTestId('composer-input')
  await input.click()
  await input.fill(text)
  await page.keyboard.press('Enter')
}

async function main() {
  await rm(artifacts, { recursive: true, force: true })
  await mkdir(artifacts, { recursive: true })
  const mock = await startMockServer()
  const site = await startSite()
  const userData = await mkdtemp(join(tmpdir(), 'roar-browser-e2e-'))
  const projectDir = await mkdtemp(join(tmpdir(), 'roar-browser-proj-'))
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await writeFile(join(projectDir, '.env'), 'API_TOKEN=e2e-env-file-secret\n')
  await writeFile(join(projectDir, 'src', 'Hero.tsx'), 'export function Hero() {\n  return <div className="card product-card" data-testid="hero-card">Welcome card</div>\n}\n')
  process.env.ROAR_E2E_PICK_DIR = projectDir
  const home = `${site.base}/`

  let session = null
  try {
    console.log(`Roar browser end-to-end test\n  data: ${userData}\n  site: ${site.base}`)
    session = await launch(userData)
    let { app, page } = session
    await skipOnboarding(page)
    await page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })

    await page.getByTestId('connect-provider').click()
    await page.getByTestId('preset-custom-openai').click()
    await page.getByTestId('provider-name').fill('Mock OpenAI')
    await page.getByTestId('provider-base-url').fill(mock.urls.openai)
    await page.getByTestId('provider-api-key').fill(KEYS.openai)
    await page.getByTestId('provider-save').click()
    await page.getByTestId('provider-test-result').filter({ hasText: 'Connected' }).waitFor({ timeout: 20_000 })
    await page.keyboard.press('Escape')
    await page.getByTestId('new-project').click({ force: true })
    await page.getByPlaceholder('e.g. Payments service').fill('Shop')
    await page.getByRole('button', { name: 'Connect a folder' }).click()
    await page.getByRole('button', { name: 'Create project' }).click()
    await page.getByTestId('session-target').filter({ hasText: 'Shop' }).waitFor({ timeout: 10_000 })
    log('connected a provider and created a project with a source folder')

    // ── The pane and the embedded page ──
    await page.keyboard.press('Control+Shift+B')
    await page.getByTestId('browser-pane').waitFor({ timeout: 10_000 })
    assert((await page.getByTestId('browser-dock').getAttribute('data-dock')) === 'right', 'the browser docks to the right by default')
    await page.getByTestId('browser-start').click()
    await page.getByTestId('browser-tab').first().waitFor()
    await page.getByTestId('browser-address').click()
    await page.getByTestId('browser-address').fill(`127.0.0.1:${new URL(site.base).port}`)
    await page.keyboard.press('Enter')
    await page.getByTestId('browser-tab').filter({ hasText: 'Fixture shop' }).waitFor({ timeout: 20_000 })
    const area = await page.getByTestId('browser-page-area').boundingBox()
    const placed = await waitFor(async () => (await views(app)).find((view) => view.url === home && view.visible), 'the embedded page is shown')
    const zoom = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
    assert(Math.abs(placed.bounds.x - area.x * zoom) <= 2 && Math.abs(placed.bounds.width - area.width * zoom) <= 2 && Math.abs(placed.bounds.height - area.height * zoom) <= 2, `the page view covers the pane's page area (${JSON.stringify(placed.bounds)} vs ${JSON.stringify(area)})`)
    await shot(page, '01-page')
    log(`typed a bare host in the address bar; the page loads in an embedded view placed exactly over the pane (${placed.bounds.width}×${placed.bounds.height})`)

    await clickInPage(app, home, '#count')
    await waitFor(async () => (await inPage(app, home, "document.getElementById('count').textContent")) === 'Clicked 1', 'a click in the page reaches it')
    log('the page takes the user’s own clicks')

    // A dialog over the pane hides the native page; closing it brings the page back.
    await page.keyboard.press('Control+K')
    await page.getByRole('dialog').waitFor()
    await waitFor(async () => (await views(app)).find((view) => view.url === home)?.visible === false, 'the page view steps aside for the command palette')
    await page.keyboard.press('Escape')
    await waitFor(async () => (await views(app)).find((view) => view.url === home)?.visible === true, 'the page view comes back')
    log('the native page hides under dialogs and menus, and returns when they close')

    // ── The inspector ──
    await page.getByTestId('browser-inspector-toggle').click()
    await page.getByTestId('browser-console').getByText('boom from the fixture').first().waitFor({ timeout: 10_000 })
    await page.getByTestId('inspector-tab-network').click()
    await page.getByTestId('browser-network').getByText('/missing').waitFor({ timeout: 10_000 })
    const missingRow = page.getByTestId('browser-network').locator('tr', { hasText: '/missing' })
    assert((await missingRow.textContent()).includes('404'), 'the failed request shows its 404')
    await page.getByTestId('browser-network').locator('tr', { hasText: /^200GET\// }).first().click()
    const detail = page.getByTestId('browser-network-detail')
    await detail.waitFor()
    await detail.getByText(/\[hidden: \d+ characters\]/).first().waitFor({ timeout: 10_000 })
    assert(!(await detail.textContent()).includes('e2e-secret-session'), 'the cookie value is never shown')
    await shot(page, '02-network')
    log('the inspector shows the console error, the 404, and request headers with the cookie hidden')

    // A credential file is not shown even when the user types its address.
    const envUrl = pathToFileURL(join(projectDir, '.env')).toString()
    await page.getByTestId('browser-address').click()
    await page.getByTestId('browser-address').fill(envUrl)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(1_500)
    const leaked = await app.evaluate(async ({ webContents }) => {
      const texts = await Promise.all(webContents.getAllWebContents().map((item) => item.executeJavaScript('document.body ? document.body.innerText : ""').catch(() => '')))
      return texts.some((text) => text.includes('e2e-env-file-secret'))
    })
    assert(!leaked, 'the .env file is not displayed in the browser')
    await page.getByTestId('browser-back').click().catch(() => undefined)
    await page.getByTestId('browser-address').click()
    await page.getByTestId('browser-address').fill(home)
    await page.keyboard.press('Enter')
    await page.getByTestId('browser-tab').filter({ hasText: 'Fixture shop' }).waitFor({ timeout: 20_000 })
    log('a credential file is refused even when typed in the address bar')

    // ── Design Mode ──
    // The project's folder is the workspace whose source Design Mode searches; open it in the Explorer if it is not yet.
    await page.getByTestId('workbench-editor').click()
    await page.getByTestId('editor-workbench').waitFor()
    if ((await page.getByTestId('open-folder').count()) > 0 && (await page.getByTestId('open-folder').isVisible())) await page.getByTestId('open-folder').click()
    await page.getByTestId('workbench-agents').click()
    await page.getByTestId('browser-pick').click()
    await page.getByTestId('browser-design').waitFor()
    await waitFor(async () => {
      await clickInPage(app, home, '.card')
      return (await page.getByTestId('design-selection').count()) > 0
    }, 'picking an element adds it to the selection')
    const card = page.getByTestId('design-selection').first()
    await card.getByText('[data-testid="hero-card"]').waitFor()
    await card.getByText(/src\/Hero\.tsx:2 \(matched data-testid "hero-card"\)/).waitFor({ timeout: 15_000 })
    log('Design Mode picks an element in the page and finds it in the source: src/Hero.tsx:2')

    await page.getByLabel('CSS to try').fill('.card { color: rgb(200, 0, 0) !important }')
    await page.getByTestId('design-apply-css').click()
    await waitFor(async () => (await inPage(app, home, "getComputedStyle(document.querySelector('.card')).color")) === 'rgb(200, 0, 0)', 'the CSS experiment applies to the live page')
    assert((await readFile(join(projectDir, 'src', 'Hero.tsx'), 'utf8')).includes('className="card product-card"'), 'no file was changed by the experiment')
    await page.getByLabel('Note for the agent').fill('Make the welcome card stand out.')
    await page.getByTestId('design-send').click()
    const composer = page.locator('[data-tile-focused="true"]').getByTestId('composer-input')
    await waitFor(async () => (await composer.inputValue()).includes('Selected in the browser on'), 'the selection is in the message')
    const message = await composer.inputValue()
    assert(message.includes('Make the welcome card stand out.') && message.includes('src/Hero.tsx:2') && message.includes('color: rgb(200, 0, 0) !important'), `the message carries the note, the source and the CSS tried:\n${message}`)
    await shot(page, '03-design')
    await composer.fill('')
    log("the CSS experiment changes the live page only; the selection, its source and the CSS go into the agent's message")

    // Annotating: draw on a screenshot and attach it to the message.
    await page.getByRole('button', { name: 'Clear selection' }).click()
    await page.getByTestId('browser-annotate').click()
    const canvas = page.getByTestId('annotate-canvas')
    await waitFor(async () => ((await canvas.boundingBox())?.width ?? 0) > 50, 'the screenshot is on the canvas')
    const drawn = await canvas.boundingBox()
    await page.mouse.move(drawn.x + 20, drawn.y + 20)
    await page.mouse.down()
    await page.mouse.move(drawn.x + 160, drawn.y + 110, { steps: 6 })
    await page.mouse.up()
    await page.getByLabel('Note', { exact: true }).fill('The heading is too close to the card.')
    await page.getByTestId('annotate-send').click()
    await page.getByRole('button', { name: /Remove browser-annotation-\d+\.png/ }).waitFor({ timeout: 10_000 })
    const annotated = await composer.inputValue()
    assert(annotated.includes('The heading is too close to the card.') && /The attached screenshot browser-annotation-\d+\.png shows/.test(annotated), `the note and the screenshot are in the message:\n${annotated}`)
    await page.getByRole('button', { name: /Remove browser-annotation-/ }).click()
    await composer.fill('')
    log('drew on a screenshot of the page; it is attached to the message with the note')

    // ── The agent's browser tools ──
    await page.getByTestId('browser-pick').click()
    const calls = [
      { name: 'browser_navigate', input: { url: `${site.base}/next` } },
      { name: 'browser_snapshot', input: {} },
      { name: 'browser_screenshot', input: {} }
    ]
    await sendMessage(page, `agent: ${JSON.stringify(calls)}`)
    const tile = page.locator('[data-tile-focused="true"]')
    await tile.getByTestId('screenshot-thumb').first().waitFor({ timeout: 30_000 })
    await tile.locator('[data-tool="browser_navigate"]').click()
    await tile.locator('[data-tool="browser_navigate"]').getByText(/HTTP 200 · loaded in \d+ ms/).waitFor()
    await page.getByTestId('browser-tab').filter({ hasText: 'Next' }).waitFor({ timeout: 10_000 })
    await shot(page, '04-agent')
    log('the agent opened a page, read it and took a screenshot, shown in its tool card; the user watched it in the pane')

    // Every action approved: the agent's click waits, the page view steps aside for the dialog.
    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-tab-browser').click()
    await page.getByTestId('settings-browser').getByRole('switch', { name: 'Approve every browser action' }).click()
    await page.keyboard.press('Escape')
    await sendMessage(page, `agent: ${JSON.stringify([{ name: 'browser_navigate', input: { url: home } }])}`)
    const approval = page.getByTestId('approval-prompt')
    await approval.waitFor({ timeout: 20_000 })
    assert((await approval.textContent()).includes('Let the agent do this in the browser?'), 'the approval names a browser action')
    await approval.getByRole('button', { name: 'Deny' }).click()
    await tile.getByText(/This browser action was not taken: the user denied it/).first().waitFor({ timeout: 20_000 })
    await sendMessage(page, `agent: ${JSON.stringify([{ name: 'browser_navigate', input: { url: home } }])}`)
    await page.getByTestId('approval-allow').click()
    await page.getByTestId('browser-tab').filter({ hasText: 'Fixture shop' }).waitFor({ timeout: 20_000 })
    log('with every action approved, a denied navigation is reported to the agent and an allowed one happens')
    await page.locator('[data-tile-focused="true"]').getByTestId('send-button').waitFor({ timeout: 60_000 })
    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-tab-browser').click()
    await page.getByTestId('settings-browser').getByRole('switch', { name: 'Approve every browser action' }).click()
    await page.keyboard.press('Escape')

    // ── Device emulation and docking ──
    await page.getByTestId('browser-viewport').click()
    await page.getByRole('button', { name: /Phone 390×844/ }).click()
    await waitFor(async () => (await inPage(app, home, 'screen.width')) === 390, 'the page sees a phone screen')
    // The view is fitted to the phone's proportions, centred in the pane, never stretched to its width.
    const phone = await waitFor(async () => (await views(app)).find((view) => view.url === home && view.visible && view.bounds.width <= 391), 'the phone page is fitted, not stretched')
    assert(Math.abs(phone.bounds.width / phone.bounds.height - 390 / 844) < 0.02, `the fitted page keeps the phone's proportions (${phone.bounds.width}×${phone.bounds.height})`)
    await shot(page, '05-phone')
    log(`emulated a phone: the page sees a 390-pixel screen and the view is fitted to ${phone.bounds.width}×${phone.bounds.height}`)

    await page.getByLabel('Browser menu').click()
    await page.getByRole('button', { name: 'Dock below' }).click()
    assert((await page.getByTestId('browser-dock').getAttribute('data-dock')) === 'bottom', 'the browser docked below')
    await page.getByTestId('workbench-editor').click()
    await page.getByTestId('browser-pane').waitFor()
    log('the browser docks below and stays with the Editor workbench too')

    // ── Relaunch: the arrangement and the tabs come back ──
    await page.waitForTimeout(1_500)
    await session.app.close()
    session = await launch(userData)
    ;({ app, page } = session)
    await page.getByTestId('browser-pane').waitFor({ timeout: 30_000 })
    assert((await page.getByTestId('browser-dock').getAttribute('data-dock')) === 'bottom', 'the dock position survives a relaunch')
    await page.getByTestId('browser-tab').filter({ hasText: 'Fixture shop' }).waitFor({ timeout: 30_000 })
    await waitFor(async () => (await views(app)).some((view) => view.url === home && view.visible), 'the restored tab is shown')
    await shot(page, '06-restored')
    log('after a relaunch the browser is docked where it was and its tab is open again')

    // ── Your Chrome through the Roar extension ──
    // The staged files "Set up Roar in Chrome" would write (the registration
    // itself touches machine state, so the e2e stages the folder directly),
    // and the extension stub standing in for the user's browser.
    await mkdir(join(userData, 'bridge', 'extension'), { recursive: true })
    await writeFile(join(userData, 'bridge', 'app.roar.bridge.json'), '{"name":"app.roar.bridge","path":"stub","type":"stdio","allowed_origins":[]}')
    await writeFile(join(userData, 'bridge', 'extension', 'manifest.json'), '{"manifest_version":3,"name":"Roar"}')
    const stub = spawn(process.execPath, [join(root, 'tests', 'e2e', 'support', 'extension-stub.mjs'), userData, home], { stdio: ['ignore', 'pipe', 'pipe'] })
    stub.stdout.on('data', (chunk) => process.stdout.write(`  [stub] ${chunk}`))
    stub.stderr.on('data', (chunk) => process.stdout.write(`  [stub!] ${chunk}`))
    try {
      await page.keyboard.press('Control+,')
      await page.getByTestId('settings-tab-browser').click()
      await page.getByTestId('browser-profile-extension').click()
      await page.getByTestId('extension-status').filter({ hasText: 'Connected' }).waitFor({ timeout: 30_000 })
      await page.keyboard.press('Escape')
      log('with the extension profile chosen, the stub connected and Settings shows the browser it came from')

      await page.getByTestId('browser-start').click()
      await page.getByTestId('browser-tab').first().waitFor({ timeout: 30_000 })
      await page.getByTestId('browser-profile').filter({ hasText: 'Your Chrome (Roar extension)' }).waitFor()
      await page.getByTestId('browser-address').click()
      await page.getByTestId('browser-address').fill(home)
      await page.keyboard.press('Enter')
      await page.getByTestId('browser-tab').filter({ hasText: 'Fixture shop' }).waitFor({ timeout: 30_000 })
      const mirror = page.getByTestId('browser-mirror').locator('img')
      await waitFor(async () => (await mirror.count()) > 0 && (await mirror.getAttribute('src'))?.length > 0, 'frames of the page arrive through the bridge')
      log("the stub's page opened through the bridge and is mirrored into the pane")

      // The agent drives the same tab through the bridge: navigate and evaluate.
      await page.getByTestId('workbench-agents').click()
      await page.getByTestId('agents-workbench').waitFor()
      await page.locator('[data-tile-focused="true"]').getByTestId('send-button').waitFor({ timeout: 60_000 })
      const calls = [
        { name: 'browser_navigate', input: { url: `${site.base}/next` } },
        { name: 'browser_eval', input: { expression: "document.title" } }
      ]
      await sendMessage(page, `agent: ${JSON.stringify(calls)}`)
      const agentTile = page.locator('[data-tile-focused="true"]')
      await agentTile.locator('[data-tool="browser_navigate"]').first().waitFor({ timeout: 30_000 })
      await page.getByTestId('browser-tab').filter({ hasText: 'Next' }).waitFor({ timeout: 30_000 })
      await shot(page, '07-extension-agent')
      log('the agent navigated the browser tab through the bridge and the pane followed it')

      // Tabs Roar did not open stay out of reach until one is brought in.
      await page.getByLabel('Browser menu').click()
      await page.getByRole('button', { name: /Bring in a tab from your browser/ }).click()
      await page.getByText('Bring one of your browser').waitFor()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      log("tabs the person has open in their browser are listed only for them to bring in")
    } finally {
      stub.kill()
    }

    assert(session.consoleErrors.length === 0, `no renderer errors: ${session.consoleErrors.join(' | ')}`)
    await session.app.close()
    session = null
    const appLog = await readFile(join(userData, 'logs', 'roar.log'), 'utf8')
    const firstLog = await readFile(join(userData, 'logs', 'roar.1.log'), 'utf8').catch(() => '')
    assert(`${firstLog}${appLog}`.includes('Browser refused to load a credential file'), 'the refusal of the .env file came from the browser session filter')
    assert(!/ERROR/.test(appLog), `main process logged no errors:\n${appLog.split('\n').filter((line) => line.includes('ERROR')).join('\n')}`)
    log('no errors in the renderer or the main-process log')
    console.log('\nBrowser end-to-end test passed.')
  } catch (error) {
    if (session) await session.page.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => undefined)
    throw error
  } finally {
    if (session) await session.app.close().catch(() => undefined)
    await mock.close()
    site.server.close()
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => undefined)
    await rm(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error(`\n${error.stack ?? error}`)
  process.exit(1)
})
