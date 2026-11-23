// End-to-end check of the startup splash in the built app: it is a regular Roar window in the app
// window's place, the app window takes over exactly where the person left it, its logo stays small
// and centred at any size, and closing it quits Roar. Run with `npm run test:splash` (builds
// first); it is also part of `npm run test:e2e`. The default launch size is checked by smoke.mjs.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, waitForApp } from './startup.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
const SPLASH_PAGE = /\/splash\.html(?:[?#].*)?$/
const APP_PAGE = /\/index\.html(?:[?#].*)?$/

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const apps = new Set()

async function start(userData) {
  const app = await electron.launch({
    executablePath: packagedExe ?? electronPath,
    args: packagedExe ? [] : [root],
    env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '' }
  })
  apps.add(app)
  return app
}

async function close(app) {
  apps.delete(app)
  await app.close()
}

/** The splash window's state once it is on screen: where it is and whether it is maximized. */
async function splashOnScreen(app) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const state = await app
      .evaluate(({ BrowserWindow }, pattern) => {
        const window = BrowserWindow.getAllWindows().find((candidate) => new RegExp(pattern).test(candidate.webContents.getURL()))
        return window?.isVisible() ? { bounds: window.getBounds(), normal: window.getNormalBounds(), maximized: window.isMaximized() } : null
      }, SPLASH_PAGE.source)
      .catch(() => null)
    if (state) return state
    await delay(20)
  }
  throw new Error('The splash did not appear')
}

/** Moves, resizes, maximizes or closes the splash window, as the person would. */
function actOnSplash(app, action, bounds = null) {
  return app.evaluate(
    ({ BrowserWindow }, { pattern, action, bounds }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => new RegExp(pattern).test(candidate.webContents.getURL()))
      if (action === 'setBounds') window.setBounds(bounds)
      else if (action === 'maximize') window.maximize()
      else if (action === 'close') window.close()
    },
    { pattern: SPLASH_PAGE.source, action, bounds }
  )
}

/** The app window's state, as the main process sees it. */
const appWindow = (app) =>
  app.evaluate(({ BrowserWindow }, pattern) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => new RegExp(pattern).test(candidate.webContents.getURL()))
    return window ? { bounds: window.getBounds(), normal: window.getNormalBounds(), maximized: window.isMaximized(), visible: window.isVisible() } : null
  }, APP_PAGE.source)

/**
 * Waits until the splash's logo is centred in its window at the size the page gives it: a 176 px
 * square (a 128 px symbol) in ordinary windows, 22% of the shorter side in smaller ones, never
 * under 132 px. Returns the logo's size.
 */
async function expectCentredLogo(app, label) {
  const deadline = Date.now() + 5000
  let logo = null
  while (Date.now() < deadline) {
    const page = app.windows().find((candidate) => SPLASH_PAGE.test(candidate.url()))
    logo = page
      ? await page
          .evaluate(() => {
            const box = document.querySelector('.splash-logo').getBoundingClientRect()
            return { width: box.width, height: box.height, cx: box.left + box.width / 2, cy: box.top + box.height / 2, viewport: { width: innerWidth, height: innerHeight } }
          })
          .catch(() => null)
      : null
    if (logo) {
      const expected = Math.min(176, Math.max(132, 0.22 * Math.min(logo.viewport.width, logo.viewport.height)))
      const sized = Math.abs(logo.width - expected) <= 0.1 && Math.abs(logo.height - expected) <= 0.1
      const centred = Math.abs(logo.cx - logo.viewport.width / 2) <= 0.5 && Math.abs(logo.cy - logo.viewport.height / 2) <= 0.5
      if (sized && centred) return logo.width
    }
    await delay(50)
  }
  throw new Error(`Assertion failed: ${label}: the logo is centred at its size (got ${JSON.stringify(logo)})`)
}

async function main() {
  console.log(`Roar splash end-to-end test (${packagedExe ? `packaged: ${packagedExe}` : 'built sources'})`)
  const userData = await mkdtemp(join(tmpdir(), 'roar-splash-'))
  try {
    // ── The splash is a window the person can resize and move; the app takes over where they left it ──
    let app = await start(userData)
    await splashOnScreen(app)
    const work = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
    const atLaunch = await expectCentredLogo(app, 'at launch size')
    await actOnSplash(app, 'setBounds', { x: work.x, y: work.y, width: 760, height: 520 })
    const atSmallest = await expectCentredLogo(app, 'in the smallest window')
    assert(atLaunch === 176 && atSmallest === 132, `the logo is a 176 px square in a launch-size window and shrinks to 132 px in the smallest (${atLaunch}, ${atSmallest})`)
    const moved = { x: work.x + 60, y: work.y + 40, width: 1000, height: 640 }
    await actOnSplash(app, 'setBounds', moved)
    await expectCentredLogo(app, 'after the person resized it')
    let { page } = await waitForApp(app)
    let state = await appWindow(app)
    assert(same(state.bounds, moved) && !state.maximized && state.visible, `the app window took the moved and resized splash's place (${JSON.stringify(state)})`)
    await skipOnboarding(page)
    // The arrangement is written shortly after the window last moved.
    await page.waitForTimeout(800)
    await close(app)
    log('the splash resizes and moves like any window with its logo small and centred, and the app window opens exactly where it was left')

    // ── The next launch opens where the window was left; maximized, the app takes over maximized ──
    app = await start(userData)
    const reopened = await splashOnScreen(app)
    assert(same(reopened.bounds, moved), `the next launch's splash opens where the window was left (${JSON.stringify(reopened)})`)
    await actOnSplash(app, 'maximize')
    await expectCentredLogo(app, 'maximized')
    ;({ page } = await waitForApp(app))
    state = await appWindow(app)
    assert(state.maximized && state.visible && same(state.normal, moved), `the app window opened maximized in the splash's place, keeping the size it restores to (${JSON.stringify(state)})`)
    await page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })
    await page.waitForTimeout(800)
    await close(app)

    app = await start(userData)
    const maximizedSplash = await splashOnScreen(app)
    assert(maximizedSplash.maximized && same(maximizedSplash.normal, moved), `a window left maximized reopens maximized, splash first (${JSON.stringify(maximizedSplash)})`)
    await waitForApp(app)
    state = await appWindow(app)
    assert(state.maximized && state.visible, `and the app window takes over maximized (${JSON.stringify(state)})`)
    await close(app)
    log('maximizing the splash maximizes the app window, and a window left maximized reopens maximized, splash and app alike')

    // ── Closing the splash cancels the launch: Roar quits ──
    app = await start(userData)
    const exited = new Promise((done) => app.process().once('exit', (code) => done(code)))
    await splashOnScreen(app)
    await actOnSplash(app, 'close').catch(() => undefined)
    const code = await Promise.race([exited, delay(20_000).then(() => 'still running')])
    apps.delete(app)
    assert(code === 0, `closing the splash quit Roar (exit: ${code})`)
    const appLog = await readFile(join(userData, 'logs', 'roar.log'), 'utf8')
    assert(appLog.includes('Startup splash closed by the person; quitting'), 'the log records why Roar quit')
    assert(!/ERROR/.test(appLog), `no errors were logged:\n${appLog.split('\n').filter((line) => line.includes('ERROR')).join('\n')}`)
    log('closing the splash quits Roar cleanly before the app window appears, and nothing is logged as an error')

    console.log(`\nAll ${step} splash checks passed.`)
  } finally {
    for (const app of apps) await app.close().catch(() => undefined)
    await rm(userData, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
