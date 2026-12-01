// Drives the network environment's UI in the real app: the Network panel's
// Setup tab (the engine row and the coverage matrix), starting capture with no
// helper installed — which starts the per-account engine — and the capture-mode
// control in Settings → Network. Any renderer error fails the run.
//
// Needs `electron-vite build` (npm run test:network-ui does it) and the engine
// binary (`npm run prowl:build`).

import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, waitForApp } from './startup.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts')

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

async function main() {
  const engine = join(root, 'resources', 'prowl', 'bin', process.platform === 'win32' ? 'roar-prowl.exe' : 'roar-prowl')
  assert(existsSync(engine), `${engine} is missing; run npm run prowl:build`)
  const userData = await mkdtemp(join(tmpdir(), 'roar-network-ui-'))
  // No helper on this run: the token override points nowhere, so the app
  // behaves as on a machine without the network helper.
  const app = await electron.launch({
    executablePath: electronPath,
    args: [root],
    env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '', ROAR_PROWL_TOKEN: '', ROAR_PROWL_ENDPOINT: join(userData, 'no-helper') }
  })
  const consoleErrors = []
  try {
    const { page } = await waitForApp(app)
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })
    page.on('pageerror', (error) => consoleErrors.push(error.message))
    await page.setViewportSize({ width: 1360, height: 860 }).catch(() => undefined)
    await skipOnboarding(page)
    log('the app is up, onboarding skipped')

    await page.keyboard.press('Control+Shift+N')
    await page.getByTestId('network-pane').waitFor({ timeout: 15_000 })
    await page.getByTestId('network-tab-setup').click()
    const pane = page.getByTestId('network-pane')
    await pane.getByText('Coverage', { exact: true }).waitFor({ timeout: 10_000 })
    const stopped = await pane.innerText()
    assert(stopped.includes('Engine'), 'the Capture group names the engine')
    // A machine with the helper installed shows it idle; without one, the per-account engine.
    assert(/Per-account engine, started with capture|Network helper, idle/.test(stopped), `the stopped engine row: ${stopped.slice(0, 400)}`)
    assert(stopped.includes('Transparent') && stopped.includes('Proxy mode'), 'the stopped matrix shows both modes')
    assert(stopped.includes('HTTP/3 and QUIC') && stopped.includes('Live packet capture'), 'the matrix lists the traffic kinds')
    assert(!stopped.includes('not available yet'), 'no stale "not available yet" text')
    await pane.getByText('Coverage', { exact: true }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(artifacts, 'network-ui-01-setup-stopped.png') })
    log('Setup shows the engine row and the coverage matrix for both modes')

    await page.getByTestId('network-toggle-capture').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="network-pane"]')?.textContent?.includes('Per-account engine · proxy mode'), null, { timeout: 30_000 })
    const running = await pane.innerText()
    assert(running.includes('Proxy mode (now)'), 'the running matrix shows the mode capture runs in')
    assert(!running.includes('Transparent (now)'), 'transparent is not claimed without the helper')
    assert(/127\.0\.0\.1:\d+/.test(running), 'the proxy listener address is shown')
    await pane.getByText('Coverage', { exact: true }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(artifacts, 'network-ui-02-setup-running.png') })
    log('starting capture runs the per-account engine in proxy mode, and Setup says so')

    await page.getByTestId('network-toggle-capture').click()
    await page.waitForFunction(() => /Per-account engine, started with capture|Network helper, idle/.test(document.querySelector('[data-testid="network-pane"]')?.textContent ?? ''), null, { timeout: 30_000 })
    log('stopping capture stops the engine')

    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-tab-network').click()
    const settings = page.getByTestId('settings-network')
    await settings.waitFor({ timeout: 10_000 })
    await settings.getByTestId('network-engine-mode').waitFor({ timeout: 10_000 })
    const settingsText = await settings.innerText()
    assert(settingsText.includes('Capture mode'), 'Settings → Network has the capture mode control')
    assert(!settingsText.includes('local proxy'), 'no stale "local proxy" wording in Settings → Network')
    await page.screenshot({ path: join(artifacts, 'network-ui-03-settings.png') })
    log('Settings → Network offers the capture mode')

    assert(consoleErrors.length === 0, `renderer errors: ${consoleErrors.join(' | ')}`)
    log('no renderer errors')
  } finally {
    await app.close().catch(() => undefined)
    await rm(userData, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().then(
  () => {
    process.stdout.write('\nNetwork UI test passed.\n')
  },
  (error) => {
    process.stderr.write(`\nNetwork UI test FAILED:\n${error.stack ?? error}\n`)
    process.exit(1)
  }
)
