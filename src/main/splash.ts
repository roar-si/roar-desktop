import { randomInt } from 'node:crypto'
import { BrowserWindow, app, type Rectangle } from 'electron'
import { SPLASH_BACKGROUND, SPLASH_MAX_MS, SPLASH_MIN_MS } from '@shared/splash'
import type { Logger } from './logger'
import { MIN_WINDOW_SIZE, titleBarOptions } from './window'

/** How long the splash must stay up this launch: a random whole number of ms in [min, max]. */
export function splashDuration(random: (min: number, maxExclusive: number) => number = randomInt): number {
  return random(SPLASH_MIN_MS, SPLASH_MAX_MS + 1)
}

/** Where the splash window is, so the app window can open exactly in its place. */
export interface SplashPlacement {
  /** Its size and position when it is neither maximized nor minimized. */
  bounds: Rectangle
  maximized: boolean
  minimized: boolean
}

export interface StartupSplash {
  /** The time the splash must stay up, in ms. */
  readonly duration: number
  /** Resolves once the splash has been on screen for `duration`. */
  readonly elapsed: Promise<void>
  /** Whether the splash window is still open. */
  isOpen(): boolean
  /** Brings the splash to the front, restoring it if minimized (a second launch while it is up). */
  focus(): void
  /** Where the splash is now (the person may have moved, resized or minimized it); null once closed. */
  placement(): SplashPlacement | null
  /** Closes the splash. The app calls this after its own window is on screen in its place. */
  close(): void
}

export interface SplashOptions {
  log: Logger
  /** Where the app window will open. The splash opens there, the same size, so the app takes its place. */
  bounds: Rectangle
  /** The app window will open maximized; so does the splash. */
  maximized: boolean
  /** Loads the splash page into the window. */
  load: (window: BrowserWindow) => Promise<void>
  /** How long a page that never paints may keep the splash off screen before it shows anyway. */
  paintTimeout?: number
}

/**
 * Opens the startup splash: a regular Roar window, at the app window's size and place, with its
 * title bar and window controls, showing the logo on the dark backdrop. It appears once its page
 * has painted and stays for a random 3–5 seconds, which the app window waits for before taking
 * its place. Closing it by hand cancels the launch: Roar quits.
 */
export function openSplash({ log, bounds, maximized, load, paintTimeout = 1000 }: SplashOptions): StartupSplash {
  const duration = splashDuration()
  const window = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    title: 'Roar',
    backgroundColor: SPLASH_BACKGROUND,
    // The app window's own chrome. The splash is always dark, so its controls are coloured for dark.
    ...titleBarOptions('dark'),
    // It cannot hand a full-screen state over to the app window.
    fullscreenable: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  let released = false
  let shownAt = 0
  let timer: NodeJS.Timeout | null = null
  let paintFallback: NodeJS.Timeout | null = null

  const elapsed = new Promise<void>((resolve) => {
    const begin = (): void => {
      if (shownAt) return
      if (paintFallback) clearTimeout(paintFallback)
      shownAt = Date.now()
      if (!window.isDestroyed()) {
        // Maximizing shows the window, already maximized.
        if (maximized) window.maximize()
        else window.show()
      }
      timer = setTimeout(resolve, duration)
    }
    window.once('ready-to-show', begin)
    paintFallback = setTimeout(() => {
      log.warn(`Startup splash did not paint within ${paintTimeout} ms; showing it anyway`)
      begin()
    }, paintTimeout)
  })

  // The app closes the splash when it takes over, and quitting closes every window. Closing it
  // by hand (its close button, Alt+F4) cancels the launch: that is quitting too, which keeps the
  // hidden app window from staying behind with nothing on screen.
  const allowClose = (): void => {
    released = true
  }
  app.once('before-quit', allowClose)
  window.on('close', (event) => {
    if (released) return
    event.preventDefault()
    log.info('Startup splash closed by the person; quitting')
    app.quit()
  })
  window.on('closed', () => {
    app.off('before-quit', allowClose)
    if (paintFallback) clearTimeout(paintFallback)
  })

  // The splash shows one local page: no navigation, no new windows.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('console-message', (event) => {
    if (event.level === 'warning' || event.level === 'error') log.warn(`Startup splash: ${event.message}`)
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    log.warn(`Startup splash renderer gone: ${details.reason} (exit code ${details.exitCode})`)
  })

  load(window).catch((error) => log.warn('Startup splash page failed to load', error))
  log.info(`Startup splash opened at ${bounds.width}×${bounds.height}${maximized ? ', maximized' : ''}; it stays for ${duration} ms`)

  return {
    duration,
    elapsed,
    isOpen: () => !window.isDestroyed(),
    focus: () => {
      if (window.isDestroyed() || !shownAt) return
      if (window.isMinimized()) window.restore()
      window.focus()
    },
    placement: () =>
      window.isDestroyed() ? null : { bounds: window.getNormalBounds(), maximized: window.isMaximized(), minimized: window.isMinimized() },
    close: () => {
      if (window.isDestroyed()) return
      released = true
      if (timer) clearTimeout(timer)
      log.info(`Startup splash closed after ${shownAt ? Date.now() - shownAt : 0} ms on screen (required ${duration} ms)`)
      window.close()
    }
  }
}
