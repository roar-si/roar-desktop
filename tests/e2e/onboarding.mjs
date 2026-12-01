// End-to-end check of first-launch onboarding in the built app: what a new install opens on, each
// step and its live effect, keyboard use, motion preferences, persistence, and that onboarding never
// returns once it was finished or skipped. Run with `npm run test:onboarding` (builds first); it is
// also part of `npm run test:e2e`.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { waitForApp } from './startup.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts/onboarding')
const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
const APP_PAGE = /\/index\.html(?:[?#].*)?$/
const TAGLINE = 'The unrestricted way to code with AI'
const STEPS = ['theme', 'accent', 'text-size', 'browser-profile', 'browser-agent']
const DEFAULTS = { theme: 'dark', accent: 'amber', fontScale: 1, browserProfile: 'roar', browserAgent: true, browserApprovals: 'sensitive' }

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const sessions = new Set()
const consoleErrors = []
const dataDirs = []

async function newDataDir() {
  const dir = await mkdtemp(join(tmpdir(), 'roar-onboarding-'))
  dataDirs.push(dir)
  return dir
}

const appWindowVisible = (app) =>
  app
    .evaluate(({ BrowserWindow }, pattern) => BrowserWindow.getAllWindows().some((window) => new RegExp(pattern).test(window.webContents.getURL()) && window.isVisible()), APP_PAGE.source)
    .catch(() => false)

/**
 * The welcome's reveal state read while the app window was still hidden behind the splash, or
 * null when onboarding was not on the page before the window appeared.
 */
async function revealStateWhileHidden(app, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await appWindowVisible(app)) return null
    const page = app.windows().find((candidate) => APP_PAGE.test(candidate.url()))
    const state = page ? await page.evaluate(() => document.querySelector('[data-revealed]')?.getAttribute('data-revealed') ?? null).catch(() => null) : null
    if (state !== null) return (await appWindowVisible(app)) ? null : state
    await delay(20)
  }
  return null
}

async function launch(userData) {
  const app = await electron.launch({
    executablePath: packagedExe ?? electronPath,
    args: packagedExe ? [] : [root],
    env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '' }
  })
  const session = { app, page: null, revealWhileHidden: null }
  sessions.add(session)
  const hidden = revealStateWhileHidden(app)
  const { page } = await waitForApp(app)
  session.page = page
  session.revealWhileHidden = await hidden
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  return session
}

async function close(session) {
  sessions.delete(session)
  await session.app.close()
}

async function readConfig(userData) {
  return JSON.parse(await readFile(join(userData, 'config.json'), 'utf8'))
}

/** Waits until config.json satisfies `check`; choices are saved as they are made, a moment later. */
async function waitForConfig(userData, check, what, timeout = 5000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    last = await readConfig(userData).catch(() => null)
    if (last && check(last)) return last
    await delay(50)
  }
  throw new Error(`Assertion failed: ${what} (config.json: ${JSON.stringify(last && { settings: last.settings && Object.fromEntries(Object.entries(last.settings).filter(([key]) => key in DEFAULTS)), onboarding: last.onboarding })})`)
}

const html = (page) =>
  page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    accent: document.documentElement.dataset.accent,
    fontScale: document.documentElement.style.getPropertyValue('--font-scale')
  }))

const activeTestId = (page) => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.id ?? document.activeElement?.tagName)

async function waitForStep(page, id) {
  await page.waitForFunction((expected) => document.querySelector('[data-testid="onboarding-step"]')?.getAttribute('data-step') === expected, id, { timeout: 10_000 })
}

/** The accessible name of the selected option in the step's radio group. */
const checkedOption = (page) => page.evaluate(() => document.querySelector('[data-testid="onboarding-step"] [role="radio"][aria-checked="true"]')?.textContent?.trim() ?? null)

async function expectChecked(page, prefix, what) {
  await page
    .waitForFunction((expected) => document.querySelector('[data-testid="onboarding-step"] [role="radio"][aria-checked="true"]')?.textContent?.trim().startsWith(expected), prefix, { timeout: 5000 })
    .catch(async () => {
      throw new Error(`Assertion failed: ${what} (checked: ${await checkedOption(page)})`)
    })
}

/** The text an element's `aria-describedby` points at, one piece per id. */
const describedBy = (locator) =>
  locator.evaluate((element) => (element.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent?.trim() ?? `(missing #${id})`))

/** Counts the theme cross-fades started from now on, and keeps the latest so it can be awaited. */
const countViewTransitions = (page) =>
  page.evaluate(() => {
    window.__viewTransitions = 0
    window.__lastViewTransition = null
    const start = document.startViewTransition.bind(document)
    document.startViewTransition = (update) => {
      window.__viewTransitions++
      window.__lastViewTransition = start(update)
      return window.__lastViewTransition
    }
  })

/** Resolves once the latest cross-fade has finished, so a screenshot shows the end state. */
const viewTransitionsSettled = (page) => page.evaluate(() => window.__lastViewTransition?.finished.catch(() => undefined))

async function setContentSize(app, width, height) {
  await app.evaluate(
    ({ BrowserWindow }, { size, pattern }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => new RegExp(pattern).test(candidate.webContents.getURL()))
      window?.setContentSize(size.width, size.height)
    },
    { size: { width, height }, pattern: APP_PAGE.source }
  )
}

/** The welcome stack as laid out: each piece's box, and the window. */
const welcomeGeometry = (page) =>
  page.evaluate(() => {
    const rect = (element) => {
      const box = element.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom, left: box.left, width: box.width, height: box.height, cx: box.left + box.width / 2 }
    }
    const logo = document.querySelector('[data-testid="onboarding-logo"]')
    const inset = -parseFloat(getComputedStyle(logo).marginTop)
    const logoBox = rect(logo)
    const mark = { ...logoBox, top: logoBox.top + inset, bottom: logoBox.bottom - inset, height: logoBox.height - 2 * inset }
    return {
      viewport: { width: innerWidth, height: innerHeight },
      pieces: {
        mark,
        wordmark: rect(document.querySelector('#onboarding-welcome-title [role="img"]')),
        tagline: rect(document.querySelector('[data-testid="onboarding-tagline"]')),
        start: rect(document.querySelector('[data-testid="onboarding-start"]')),
        skip: rect(document.querySelector('[data-testid="onboarding-skip"]'))
      }
    }
  })

async function expectCentredWelcome(page, label) {
  const { viewport, pieces } = await welcomeGeometry(page)
  for (const [name, box] of Object.entries(pieces)) {
    assert(Math.abs(box.cx - viewport.width / 2) <= 0.5, `${label}: the ${name} is centred horizontally (centre ${box.cx.toFixed(2)}, window ${viewport.width / 2})`)
  }
  const order = ['mark', 'wordmark', 'tagline', 'start', 'skip']
  for (let index = 1; index < order.length; index++) {
    const above = pieces[order[index - 1]]
    const below = pieces[order[index]]
    assert(above.bottom <= below.top + 0.5, `${label}: the ${order[index - 1]} sits above the ${order[index]} (${above.bottom.toFixed(1)} ≤ ${below.top.toFixed(1)})`)
  }
  const centre = (pieces.mark.top + pieces.skip.bottom) / 2
  assert(Math.abs(centre - viewport.height / 2) <= 1, `${label}: the stack is centred vertically (centre ${centre.toFixed(2)}, window ${viewport.height / 2})`)
  assert(pieces.mark.top >= 36, `${label}: the stack clears the 36 px title bar strip (top ${pieces.mark.top})`)
  assert(Math.abs(pieces.start.width - pieces.skip.width) < 0.5 && pieces.start.left === pieces.skip.left, `${label}: the two buttons share one column`)
  return { viewport, pieces }
}

/** Every revealed piece of the welcome is fully visible. */
const revealDone = (page) =>
  page.waitForFunction(() => {
    const pieces = [...document.querySelectorAll('.onboard-reveal')]
    return pieces.length === 5 && pieces.every((piece) => getComputedStyle(piece).opacity === '1')
  }, null, { timeout: 5000 })

async function main() {
  await rm(artifacts, { recursive: true, force: true })
  await mkdir(artifacts, { recursive: true })
  const shot = (page, name) => page.screenshot({ path: join(artifacts, `${name}.png`) })
  console.log(`Roar onboarding end-to-end test (${packagedExe ? `packaged: ${packagedExe}` : 'built sources'})`)

  // ── A: a first install, walked through every step ──
  const first = await newDataDir()
  let session = await launch(first)
  let { page, app } = session

  assert(session.revealWhileHidden === 'false', `while the window was hidden behind the splash, the welcome held its reveal (read: ${session.revealWhileHidden})`)
  await page.getByTestId('onboarding-welcome').waitFor({ timeout: 30_000 })
  assert((await page.getByTestId('agents-workbench').count()) === 0, 'the app stays behind onboarding')
  await revealDone(page)
  assert((await page.locator('[data-revealed]').getAttribute('data-revealed')) === 'true', 'the reveal played once the window was on screen')
  log('a first install opens on onboarding, which waits for the window to appear before revealing its welcome')

  const welcome = await expectCentredWelcome(page, 'default window')
  const renderer = await page.getByTestId('onboarding-logo').getAttribute('data-renderer')
  assert(renderer === 'shader' || renderer === 'fallback', `the welcome draws the animated logo (renderer: ${renderer})`)
  assert((await page.getByRole('heading', { level: 1, name: 'Roar' }).count()) === 1, 'the wordmark is the page heading, named Roar')
  assert((await page.getByTestId('onboarding-tagline').textContent()) === TAGLINE, 'the tagline reads as specified')
  assert((await page.getByTestId('onboarding-start').textContent()) === 'Start onboarding' && (await page.getByTestId('onboarding-skip').textContent()) === 'Skip', 'the buttons read Start onboarding and Skip')
  const scope = await page.evaluate(() => ({
    theme: document.querySelector('[data-testid="onboarding-welcome"]')?.getAttribute('data-theme'),
    wordmark: getComputedStyle(document.querySelector('#onboarding-welcome-title [role="img"]')).backgroundColor,
    background: getComputedStyle(document.querySelector('[data-testid="onboarding-welcome"]')).backgroundColor
  }))
  assert(scope.theme === 'dark' && scope.background === 'rgb(20, 20, 20)', `the welcome uses the dark theme, matching the splash (${JSON.stringify(scope)})`)
  assert(scope.wordmark === 'rgb(242, 242, 242)', `the wordmark takes the dark theme's light foreground token (${scope.wordmark})`)
  await shot(page, '01-welcome')
  log(`the welcome stacks the ${renderer} logo, wordmark, tagline, Start onboarding and Skip on the window's centre (${welcome.viewport.width}×${welcome.viewport.height})`)

  await setContentSize(app, 760, 520)
  await page.waitForFunction(() => innerWidth === 760 && innerHeight === 520)
  await expectCentredWelcome(page, 'smallest window')
  await shot(page, '02-welcome-small')
  await setContentSize(app, 1280, 840)
  await page.waitForFunction(() => innerWidth === 1280 && innerHeight === 840)
  log('the welcome stays centred in the smallest window, clear of the title bar strip')

  // App shortcuts and menu commands must not reach the app behind onboarding.
  await page.keyboard.press('Control+Comma')
  await page.keyboard.press('Control+b')
  await page.keyboard.press('Control+k')
  await page.keyboard.press('Control+n')

  // Step 1: theme.
  await page.getByTestId('onboarding-start').click()
  await waitForStep(page, 'theme')
  assert((await activeTestId(page)) === 'onboarding-step-title', 'focus moves to the step title')
  assert((await page.getByTestId('onboarding-position').textContent()) === 'Step 1 of 5', 'the step says where it is')
  const titleDescription = await describedBy(page.locator('#onboarding-step-title'))
  assert(titleDescription[0] === 'Step 1 of 5' && titleDescription[1]?.startsWith('Pick how Roar looks'), `the focused title is described by the position and the step's purpose (${JSON.stringify(titleDescription)})`)
  await expectChecked(page, 'Dark', 'the dark theme is preselected')
  await countViewTransitions(page)
  await page.getByRole('radio', { name: 'Light' }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await expectChecked(page, 'Light', 'Light is selected')
  await waitForConfig(first, (config) => config.settings.theme === 'light', 'the light theme is saved as soon as it is chosen')
  assert((await page.evaluate(() => window.__viewTransitions)) === 1, 'choosing a theme cross-fades the window')
  await viewTransitionsSettled(page)
  await shot(page, '03-theme-light')

  await page.getByRole('radio', { name: 'Light' }).focus()
  await page.keyboard.press('ArrowRight')
  await expectChecked(page, 'Dark', 'ArrowRight selects the next theme')
  await page.keyboard.press('ArrowRight')
  await expectChecked(page, 'System', 'ArrowRight wraps from the last theme to the first')
  await page.keyboard.press('ArrowLeft')
  await expectChecked(page, 'Dark', 'ArrowLeft wraps back')
  await page.keyboard.press('ArrowLeft')
  await expectChecked(page, 'Light', 'ArrowLeft selects the previous theme')
  assert((await activeTestId(page)) !== 'onboarding-step-title' && (await page.evaluate(() => document.activeElement?.getAttribute('aria-checked'))) === 'true', 'focus follows the selection')
  await waitForConfig(first, (config) => config.settings.theme === 'light', 'the theme moved with the keys and settled on Light')
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await page.keyboard.press('Tab')
  assert((await activeTestId(page)) === 'onboarding-back', 'Tab leaves the group (one stop) for Back')
  await page.keyboard.press('Tab')
  assert((await activeTestId(page)) === 'onboarding-next', 'then Continue')
  await page.locator('#onboarding-step-title').focus()
  await page.keyboard.press('Shift+Tab')
  assert((await activeTestId(page)) === 'onboarding-step-skip', 'Skip comes before the step')
  log('the theme step applies and saves each theme as it is chosen, by pointer or arrow keys, cross-fading between them')

  await page.getByTestId('onboarding-back').click()
  await page.getByTestId('onboarding-welcome').waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'onboarding-start')
  assert((await page.locator('[data-revealed]').count()) === 0, 'coming back to the welcome fades it in rather than replaying the reveal')
  await page.getByTestId('onboarding-start').click()
  await waitForStep(page, 'theme')
  await expectChecked(page, 'Light', 'the theme chosen before going back is kept')
  log('Back from the first step returns to the welcome with focus on Start onboarding, and the choice is kept')

  // Step 2: accent colour.
  await page.getByTestId('onboarding-next').click()
  await waitForStep(page, 'accent')
  assert((await activeTestId(page)) === 'onboarding-step-title', 'focus moves to the accent title')
  assert((await page.getByTestId('onboarding-position').textContent()) === 'Step 2 of 5', 'step 2 of 5')
  await expectChecked(page, 'Amber', 'amber is preselected')
  await page.getByRole('radio', { name: 'Violet' }).click()
  // Poll the DOM on an interval rather than through animation frames, whose
  // scheduling nothing in this step requires.
  await page.waitForFunction(() => document.documentElement.dataset.accent === 'violet', null, { polling: 100 })
  await waitForConfig(first, (config) => config.settings.accent === 'violet', 'the accent is saved as soon as it is chosen')
  const swatch = await page.getByRole('radio', { name: 'Violet' }).locator('[data-accent]').evaluate((element) => getComputedStyle(element).backgroundColor)
  assert(swatch === 'rgb(115, 68, 222)', `in the light theme the swatch shows the light theme's violet (${swatch})`)
  await shot(page, '04-accent')
  await page.getByTestId('onboarding-back').click()
  await waitForStep(page, 'theme')
  await expectChecked(page, 'Light', 'going back shows the theme still chosen')
  await page.getByTestId('onboarding-next').click()
  await waitForStep(page, 'accent')
  await expectChecked(page, 'Violet', 'and the accent too')
  log('the accent step applies the accent at once, shows each swatch as the current theme draws it, and keeps choices across Back')

  // Step 3: message text size.
  await page.getByTestId('onboarding-next').click()
  await waitForStep(page, 'text-size')
  const slider = page.getByRole('slider', { name: 'Message text size' })
  assert((await slider.inputValue()) === '1', 'the text size starts at 100%')
  await slider.focus()
  for (let press = 0; press < 3; press++) await page.keyboard.press('ArrowRight')
  // Poll the DOM on an interval rather than through animation frames, whose
  // scheduling nothing in this step requires.
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--font-scale') === '1.15', null, { polling: 100 })
  assert((await page.getByTestId('onboarding-text-size').textContent()) === '115%', 'the readout says 115%')
  assert((await slider.getAttribute('aria-valuetext')) === '115%', 'assistive technology hears 115%, not 1.15')
  const previewSize = await page.locator('[data-testid="onboarding-step"] .md').evaluate((element) => getComputedStyle(element).fontSize)
  assert(previewSize === '17.25px', `the preview reply scales with it (${previewSize})`)
  await waitForConfig(first, (config) => config.settings.fontScale === 1.15, 'the text size is saved as it changes')
  await shot(page, '05-text-size')
  log('the text size step scales a real message preview live and saves the size')

  // Step 4: browser profile.
  await page.getByTestId('onboarding-next').click()
  await waitForStep(page, 'browser-profile')
  await expectChecked(page, "Roar's browser profile", "Roar's own profile is preselected")
  const privateOption = page.getByRole('radio', { name: 'Private profile', exact: true })
  assert((await privateOption.count()) === 1, 'each profile is named by its title alone')
  const privateDescription = await describedBy(privateOption)
  assert(privateDescription.length === 1 && privateDescription[0].startsWith('Built in, kept only in memory'), `and described by its explanation (${JSON.stringify(privateDescription)})`)
  await privateOption.click()
  await waitForConfig(first, (config) => config.settings.browserProfile === 'private', 'the private profile is saved')
  await page.keyboard.press('ArrowDown')
  await expectChecked(page, 'Your Chrome', 'ArrowDown selects the next profile')
  await waitForConfig(first, (config) => config.settings.browserProfile === 'chrome', 'the profile follows the keys')
  await page.keyboard.press('ArrowUp')
  await expectChecked(page, 'Private profile', 'ArrowUp selects the previous profile')
  await waitForConfig(first, (config) => config.settings.browserProfile === 'private', 'and back')
  await shot(page, '06-browser-profile')

  await setContentSize(app, 760, 520)
  await page.waitForFunction(() => document.querySelector('.onboard-scroll')?.hasAttribute('data-more-below'), null, { timeout: 5000 })
  await shot(page, '07-browser-profile-small')
  await page.locator('.onboard-scroll').evaluate((element) => element.scrollTo({ top: element.scrollHeight }))
  await page.waitForFunction(() => !document.querySelector('.onboard-scroll')?.hasAttribute('data-more-below'), null, { timeout: 5000 })
  await setContentSize(app, 1280, 840)
  await page.waitForFunction(() => innerHeight === 840 && !document.querySelector('.onboard-scroll')?.hasAttribute('data-more-below'), null, { timeout: 5000 })
  log('the browser profile step saves the profile by pointer or keys; in the smallest window its overflow fades until scrolled to the end')

  // Step 5: the agent in the browser.
  await page.getByTestId('onboarding-next').click()
  await waitForStep(page, 'browser-agent')
  assert((await page.getByTestId('onboarding-next').textContent()) === 'Finish', 'the last step finishes')
  const approve = page.getByRole('switch', { name: 'Approve every browser action' })
  const useBrowser = page.getByRole('switch', { name: 'The agent can use the browser' })
  assert((await approve.getAttribute('aria-checked')) === 'false' && (await useBrowser.getAttribute('aria-checked')) === 'true', 'the agent may use the browser, approving sensitive actions only, by default')
  const approveDescription = await describedBy(approve)
  assert(approveDescription[0]?.startsWith('Off: only sensitive actions wait for you'), `each switch is described by its explanation (${JSON.stringify(approveDescription)})`)
  await approve.click()
  await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Approve every browser action"]')?.getAttribute('aria-checked') === 'true')
  await waitForConfig(first, (config) => config.settings.browserApprovals === 'always', 'approving every action is saved')
  await page.getByText('It can open pages, read and act on them').click()
  await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="The agent can use the browser"]')?.getAttribute('aria-checked') === 'false')
  await waitForConfig(first, (config) => config.settings.browserAgent === false, 'turning the browser off for the agent is saved')
  await shot(page, '08-browser-agent')
  log("the agent step's switches save at once, and each whole row toggles its switch")

  await page.getByTestId('onboarding-next').click()
  await page.getByTestId('onboarding').waitFor({ state: 'detached', timeout: 10_000 })
  await page.getByTestId('agents-workbench').waitFor({ timeout: 10_000 })
  const done = await waitForConfig(first, (config) => config.onboarding?.status === 'completed', 'finishing records the outcome')
  assert(typeof done.onboarding.at === 'number' && done.onboarding.at <= Date.now(), 'with the time it finished')
  assert(Object.entries({ theme: 'light', accent: 'violet', fontScale: 1.15, browserProfile: 'private', browserAgent: false, browserApprovals: 'always' }).every(([key, value]) => done.settings[key] === value), `every choice is saved (${JSON.stringify(done.settings)})`)
  assert(done.settings.sidebarOpen === true && (await page.getByTestId('sidebar').count()) === 1, 'Ctrl+B pressed during onboarding did not hide the sidebar')
  assert((await page.getByTestId('settings-view').count()) === 0 && (await page.getByRole('dialog').count()) === 0, 'Ctrl+, and Ctrl+K pressed during onboarding opened nothing behind it')
  await shot(page, '09-app-after-finish')
  log('Finish records the outcome and opens the app as chosen; shortcuts pressed during onboarding changed nothing')

  await close(session)
  session = await launch(first)
  page = session.page
  await page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })
  assert((await page.getByTestId('onboarding').count()) === 0, 'onboarding is not shown again after it was finished')
  const kept = await html(page)
  assert(kept.theme === 'light' && kept.accent === 'violet' && kept.fontScale === '1.15', `the choices apply on the next launch (${JSON.stringify(kept)})`)
  await close(session)
  log('after a relaunch onboarding stays gone and every choice still applies')

  // ── B: skipped from the welcome ──
  const skipped = await newDataDir()
  session = await launch(skipped)
  page = session.page
  await page.getByTestId('onboarding-skip').click()
  await page.getByTestId('onboarding').waitFor({ state: 'detached', timeout: 10_000 })
  await page.getByTestId('agents-workbench').waitFor({ timeout: 10_000 })
  const skip = await waitForConfig(skipped, (config) => config.onboarding?.status === 'skipped', 'skipping records the outcome')
  assert(Object.entries(DEFAULTS).every(([key, value]) => skip.settings[key] === value), `skipping keeps the defaults (${JSON.stringify(skip.settings)})`)
  await close(session)
  session = await launch(skipped)
  await session.page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })
  assert((await session.page.getByTestId('onboarding').count()) === 0, 'onboarding is not shown again after it was skipped')
  await close(session)
  log('Skip on the welcome goes straight to the app with the defaults, and onboarding never returns')

  // ── C: skipped part-way, keeping what was chosen ──
  const partway = await newDataDir()
  session = await launch(partway)
  page = session.page
  await page.getByTestId('onboarding-start').click()
  await waitForStep(page, 'theme')
  await page.getByRole('radio', { name: 'Light' }).click()
  await page.getByTestId('onboarding-next').click()
  await waitForStep(page, 'accent')
  await page.getByRole('radio', { name: 'Coral' }).click()
  await waitForConfig(partway, (config) => config.settings.accent === 'coral', 'the accent was saved before skipping')
  await page.getByTestId('onboarding-step-skip').click()
  await page.getByTestId('onboarding').waitFor({ state: 'detached', timeout: 10_000 })
  await page.getByTestId('agents-workbench').waitFor({ timeout: 10_000 })
  const partial = await waitForConfig(partway, (config) => config.onboarding?.status === 'skipped', 'skipping part-way records a skip')
  assert(partial.settings.theme === 'light' && partial.settings.accent === 'coral' && partial.settings.fontScale === 1, 'the choices made before skipping are kept, the rest stay at their defaults')
  const applied = await html(page)
  assert(applied.theme === 'light' && applied.accent === 'coral', `the app opens with them (${JSON.stringify(applied)})`)
  await close(session)
  session = await launch(partway)
  await session.page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })
  assert((await session.page.getByTestId('onboarding').count()) === 0, 'onboarding is not shown again after skipping part-way')
  await close(session)
  log('Skip during the steps keeps the choices made so far, and onboarding never returns')

  // ── D: closed during onboarding, then reopened ──
  const interrupted = await newDataDir()
  session = await launch(interrupted)
  page = session.page
  await page.getByTestId('onboarding-start').click()
  await waitForStep(page, 'theme')
  await page.getByRole('radio', { name: 'Light' }).click()
  await waitForConfig(interrupted, (config) => config.settings.theme === 'light' && config.onboarding?.status === 'pending', 'the choice is saved and onboarding is still pending')
  await close(session)
  session = await launch(interrupted)
  page = session.page
  await page.getByTestId('onboarding-welcome').waitFor({ timeout: 30_000 })
  await page.getByTestId('onboarding-start').click()
  await waitForStep(page, 'theme')
  await expectChecked(page, 'Light', 'the earlier choice is still selected')
  log('closing Roar during onboarding brings onboarding back on the next launch, with the choices made so far')

  // Reduced motion: reload the same pending onboarding with motion reduced.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload()
  await page.getByTestId('onboarding-welcome').waitFor({ timeout: 30_000 })
  // The window is already on screen, so the reveal starts at once.
  await page.waitForFunction(() => document.querySelector('[data-revealed]')?.getAttribute('data-revealed') === 'true', null, { timeout: 5000 })
  const still = await page.evaluate(() => [...document.querySelectorAll('.onboard-reveal')].map((piece) => ({ delay: getComputedStyle(piece).animationDelay, duration: getComputedStyle(piece).animationDuration })))
  assert(still.length === 5 && still.every((piece) => piece.delay === '0s' && parseFloat(piece.duration) < 0.001), `with reduced motion the welcome appears whole at once (${JSON.stringify(still)})`)
  await revealDone(page)
  await page.getByTestId('onboarding-start').click()
  await waitForStep(page, 'theme')
  await countViewTransitions(page)
  await page.getByRole('radio', { name: 'Dark' }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  assert((await page.evaluate(() => window.__viewTransitions)) === 0, 'with reduced motion the theme switches without a cross-fade')
  await page.getByTestId('onboarding-step-skip').click()
  await page.getByTestId('onboarding').waitFor({ state: 'detached', timeout: 10_000 })
  await close(session)
  log('with reduced motion the welcome appears at once, themes switch without a cross-fade, and exits are immediate')

  // ── E: an install from before onboarding existed ──
  const legacy = await newDataDir()
  await writeFile(join(legacy, 'config.json'), JSON.stringify({ version: 1, settings: { theme: 'dark' }, providers: [], personas: [], projects: [] }), 'utf8')
  session = await launch(legacy)
  await session.page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })
  assert((await session.page.getByTestId('onboarding').count()) === 0, 'an existing install is not shown first-launch onboarding')
  await close(session)
  log('an install whose config predates onboarding opens straight into the app')

  assert(consoleErrors.length === 0, `no renderer errors (got: ${consoleErrors.join(' | ')})`)
  for (const dir of dataDirs) {
    const appLog = await readFile(join(dir, 'logs', 'roar.log'), 'utf8').catch(() => '')
    assert(!/ERROR/.test(appLog), `main process logged no errors in ${dir}:\n${appLog.split('\n').filter((line) => line.includes('ERROR')).join('\n')}`)
  }
  log('no errors in the renderer console or the main-process logs')
  console.log(`\nAll ${step} onboarding checks passed. Screenshots: ${artifacts}`)
}

main()
  .catch(async (error) => {
    for (const session of sessions) {
      if (session.page) await session.page.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => undefined)
    }
    console.error(error)
    process.exitCode = 1
  })
  .finally(async () => {
    for (const session of sessions) await session.app.close().catch(() => undefined)
    for (const dir of dataDirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  })
