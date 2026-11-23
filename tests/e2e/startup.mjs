// Launch helpers shared by the end-to-end tests. Every launch opens on the startup splash, a
// regular window in the app window's place; the app window is created hidden and takes the
// splash's place once the splash has been up for its 3–5 seconds.

const APP_PAGE = /\/index\.html(?:[?#].*)?$/
const SPLASH_PAGE = /\/splash\.html(?:[?#].*)?$/

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Every window as the main process sees it: its page, whether it shows, where it is, and its controls. */
function windowStates(app) {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => ({
      url: window.webContents.getURL(),
      visible: window.isVisible(),
      bounds: window.getBounds(),
      chrome: {
        minimumSize: window.getMinimumSize(),
        resizable: window.isResizable(),
        movable: window.isMovable(),
        minimizable: window.isMinimizable(),
        maximizable: window.isMaximizable(),
        closable: window.isClosable()
      }
    }))
  )
}

/** Where the splash page draws its logo, and the size of the page around it. */
function splashLogo(page) {
  return page.evaluate(() => {
    const box = document.querySelector('.splash-logo')?.getBoundingClientRect()
    return box ? { width: box.width, height: box.height, cx: box.left + box.width / 2, cy: box.top + box.height / 2, viewport: { width: innerWidth, height: innerHeight } } : null
  })
}

/**
 * Follows a launch from the first window to the app on screen and returns the app's page with
 * what was seen of the splash: when it and the app window became visible, whether the app window
 * showed while the splash was still up, the splash's size, controls and logo, and where the app
 * window appeared.
 */
export async function waitForApp(app, { timeout = 60_000, splashShot = null } = {}) {
  const started = Date.now()
  const deadline = started + timeout
  const splash = { seen: false, visibleAt: null, closedAt: null, bounds: null, chrome: null, logo: null, renderer: null, appShownEarly: false, appBounds: null }
  let appVisibleAt = null

  while (appVisibleAt === null || !splash.closedAt) {
    if (Date.now() > deadline) throw new Error(`The app window did not appear within ${timeout} ms (splash: ${JSON.stringify(splash)})`)
    const states = await windowStates(app)
    const now = Date.now()
    const splashWindow = states.find((state) => SPLASH_PAGE.test(state.url))
    const appWindow = states.find((state) => APP_PAGE.test(state.url))
    if (splashWindow) {
      splash.seen = true
      splash.bounds = splashWindow.bounds
      splash.chrome = splashWindow.chrome
      if (splashWindow.visible && splash.visibleAt === null) splash.visibleAt = now
      const page = app.windows().find((candidate) => SPLASH_PAGE.test(candidate.url()))
      if (splash.renderer === null) {
        splash.renderer = (await page?.evaluate(() => document.body.dataset.renderer ?? null).catch(() => null)) ?? null
      }
      if (page && splashWindow.visible) splash.logo = (await splashLogo(page).catch(() => null)) ?? splash.logo
      // Once the logo has faded in, keep a picture of the splash.
      if (splashShot && page && splash.visibleAt !== null && now - splash.visibleAt > 1200) {
        await page.screenshot({ path: splashShot }).catch(() => undefined)
        splashShot = null
      }
    } else if (splash.seen && !splash.closedAt) {
      splash.closedAt = now
    } else if (!splash.seen && appWindow?.visible) {
      // No splash at all: report it rather than wait forever.
      splash.closedAt = now
    }
    if (appWindow?.visible && appVisibleAt === null) {
      appVisibleAt = now
      splash.appBounds = appWindow.bounds
      // The app window shows a moment before the splash closes; any earlier is too early.
      if (splash.visibleAt === null || now - splash.visibleAt < 2900) splash.appShownEarly = true
    }
    await delay(25)
  }

  const page = app.windows().find((candidate) => APP_PAGE.test(candidate.url()))
  if (!page) throw new Error('The app window has no page')
  return { page, splash: { ...splash, onScreenMs: splash.visibleAt === null ? 0 : splash.closedAt - splash.visibleAt, appVisibleAt, started } }
}

/**
 * A new install opens on first-launch onboarding. Skips it from its welcome screen, so a test
 * starts in the app with the default settings, and returns once the app is on screen.
 */
export async function skipOnboarding(page) {
  await page.getByTestId('onboarding-welcome').waitFor({ timeout: 30_000 })
  await page.getByTestId('onboarding-skip').click()
  await page.getByTestId('onboarding').waitFor({ state: 'detached', timeout: 10_000 })
}

/** The splash's own record from the app log: how long it was required and was on screen. */
export function splashLogEntries(text) {
  return [...text.matchAll(/Startup splash closed after (\d+) ms on screen \(required (\d+) ms\)/g)].map((match) => ({
    onScreen: Number(match[1]),
    required: Number(match[2])
  }))
}
