import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SPLASH_BACKGROUND, SPLASH_MARK_SCALE, SPLASH_MAX_MS, SPLASH_MIN_MS } from '../../src/shared/splash'
import type { Logger } from '../../src/main/logger'
import { MIN_WINDOW_SIZE, TITLE_BAR_HEIGHT, WINDOW_BACKGROUND, WINDOW_SYMBOL } from '../../src/main/window'

/**
 * The startup splash's timing and window lifecycle, with Electron replaced by the little the
 * splash uses: a window that emits events and keeps its state, and the app's quit.
 */

const fake = vi.hoisted(() => ({ windows: [] as unknown[], app: null as unknown }))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  class FakeContents extends EventEmitter {
    setWindowOpenHandler(): void {}
  }
  class FakeWindow extends EventEmitter {
    options: Record<string, unknown>
    webContents = new FakeContents()
    bounds: { x: number; y: number; width: number; height: number }
    visible = false
    maximized = false
    minimized = false
    destroyed = false
    focused = 0
    constructor(options: Record<string, unknown>) {
      super()
      this.options = options
      this.bounds = { x: options['x'] as number, y: options['y'] as number, width: options['width'] as number, height: options['height'] as number }
      fake.windows.push(this)
    }
    show(): void {
      this.visible = true
    }
    maximize(): void {
      this.visible = true
      this.maximized = true
    }
    minimize(): void {
      this.minimized = true
    }
    restore(): void {
      this.minimized = false
    }
    isMaximized(): boolean {
      return this.maximized
    }
    isMinimized(): boolean {
      return this.minimized
    }
    isVisible(): boolean {
      return this.visible
    }
    isDestroyed(): boolean {
      return this.destroyed
    }
    getNormalBounds(): { x: number; y: number; width: number; height: number } {
      return { ...this.bounds }
    }
    focus(): void {
      this.focused++
    }
    close(): void {
      const event = { defaultPrevented: false, preventDefault: () => (event.defaultPrevented = true) }
      this.emit('close', event)
      if (event.defaultPrevented) return
      this.destroyed = true
      this.emit('closed')
    }
  }
  const app = Object.assign(new EventEmitter(), { quit: vi.fn() })
  fake.app = app
  return { BrowserWindow: FakeWindow, app }
})

const { openSplash, splashDuration } = await import('../../src/main/splash')

interface FakeWindow extends EventEmitter {
  options: Record<string, unknown>
  webContents: EventEmitter
  bounds: { x: number; y: number; width: number; height: number }
  visible: boolean
  maximized: boolean
  minimized: boolean
  destroyed: boolean
  focused: number
  minimize(): void
  close(): void
}

const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
const lastWindow = (): FakeWindow => fake.windows[fake.windows.length - 1] as FakeWindow
const fakeApp = (): EventEmitter & { quit: ReturnType<typeof vi.fn> } => fake.app as EventEmitter & { quit: ReturnType<typeof vi.fn> }
/** Where a new install's app window opens on a 1920×1040 work area. */
const APP_BOUNDS = { x: 320, y: 100, width: 1280, height: 840 }

describe('SPLASH_BACKGROUND', () => {
  it("is the dark theme's background, so the splash hands over to the app without a seam", async () => {
    const css = await readFile(resolve(import.meta.dirname, '../../src/renderer/src/styles.css'), 'utf8')
    const dark = /:root,\s*\[data-theme='dark'\]\s*\{([^}]*)\}/.exec(css)?.[1]
    expect(dark, 'the dark theme block').toBeDefined()
    expect(/--bg:\s*(#[0-9a-f]{6})\s*;/i.exec(dark ?? '')?.[1]?.toLowerCase()).toBe(SPLASH_BACKGROUND)
    expect(WINDOW_BACKGROUND.dark).toBe(SPLASH_BACKGROUND)
  })
})

describe('the splash page', () => {
  it('centres a small logo that keeps one size in ordinary windows and only shrinks in small ones', async () => {
    const html = await readFile(resolve(import.meta.dirname, '../../src/renderer/splash.html'), 'utf8')
    const box = /\.splash-logo\s*\{[^}]*--box:\s*clamp\((\d+)px,\s*([\d.]+)vmin,\s*(\d+)px\)/.exec(html)
    expect(box, 'the logo square is clamped').not.toBeNull()
    const [min, vmin, max] = [Number(box![1]), Number(box![2]), Number(box![3])]
    const markAt = (shorterSide: number): number => Math.min(max, Math.max(min, (shorterSide * vmin) / 100)) * SPLASH_MARK_SCALE
    // A normal window (1280×840) and a large one show the same 128 px symbol; the smallest window a 96 px one.
    expect(markAt(840)).toBeCloseTo(128, 5)
    expect(markAt(2000)).toBeCloseTo(128, 5)
    expect(markAt(MIN_WINDOW_SIZE.height)).toBeCloseTo(96, 5)
    expect(markAt(700)).toBeGreaterThan(96)
    expect(markAt(700)).toBeLessThan(128)
    // A drag strip as tall as the app's title bar.
    expect(html).toMatch(new RegExp(`\\.splash-titlebar\\s*\\{[^}]*height:\\s*${TITLE_BAR_HEIGHT}px;[^}]*-webkit-app-region:\\s*drag`))
  })
})

describe('splashDuration', () => {
  it('asks for a whole number of ms between the minimum and the maximum, both included', () => {
    const calls: Array<[number, number]> = []
    const duration = splashDuration((min, max) => {
      calls.push([min, max])
      return min
    })
    expect(calls).toEqual([[SPLASH_MIN_MS, SPLASH_MAX_MS + 1]])
    expect(duration).toBe(3000)
  })

  it('stays within 3–5 seconds with the real random source', () => {
    for (let i = 0; i < 500; i++) {
      const duration = splashDuration()
      expect(Number.isInteger(duration)).toBe(true)
      expect(duration).toBeGreaterThanOrEqual(3000)
      expect(duration).toBeLessThanOrEqual(5000)
    }
  })
})

describe('openSplash', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    fake.windows.length = 0
    fakeApp().quit.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
    fakeApp().removeAllListeners()
  })

  it("opens a regular app window in the app window's place: its size, title bar and controls, on the dark backdrop", async () => {
    const load = vi.fn(async () => {})
    openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load })
    const window = lastWindow()
    expect(window.options).toMatchObject({ ...APP_BOUNDS, minWidth: MIN_WINDOW_SIZE.width, minHeight: MIN_WINDOW_SIZE.height })
    expect(window.options).toMatchObject({ show: false, title: 'Roar', backgroundColor: SPLASH_BACKGROUND, titleBarStyle: 'hidden' })
    if (process.platform === 'darwin') expect(window.options['trafficLightPosition']).toEqual({ x: 14, y: 11 })
    else expect(window.options['titleBarOverlay']).toEqual({ color: '#00000000', symbolColor: WINDOW_SYMBOL.dark, height: TITLE_BAR_HEIGHT })
    // Nothing that would make it a floating, fixed or hidden-from-the-taskbar box.
    for (const option of ['frame', 'resizable', 'movable', 'minimizable', 'maximizable', 'closable', 'skipTaskbar', 'alwaysOnTop']) {
      expect(window.options, option).not.toHaveProperty(option)
    }
    expect((window.options['webPreferences'] as Record<string, unknown>)['sandbox']).toBe(true)
    expect(load).toHaveBeenCalledWith(window)
  })

  it('shows once painted and resolves only after its full duration on screen', async () => {
    const splash = openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    const window = lastWindow()
    let done = false
    void splash.elapsed.then(() => (done = true))

    await vi.advanceTimersByTimeAsync(200)
    expect(window.visible).toBe(false)
    window.emit('ready-to-show')
    expect(window.visible).toBe(true)
    expect(window.maximized).toBe(false)

    await vi.advanceTimersByTimeAsync(splash.duration - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })

  it('opens maximized when the app window will', async () => {
    openSplash({ log: silent, bounds: APP_BOUNDS, maximized: true, load: async () => {} })
    const window = lastWindow()
    expect(window.visible).toBe(false)
    window.emit('ready-to-show')
    expect(window.visible && window.maximized).toBe(true)
  })

  it('shows anyway when its page never paints, and counts the time from then', async () => {
    const warnings: string[] = []
    const splash = openSplash({ log: { ...silent, warn: (message) => warnings.push(message) }, bounds: APP_BOUNDS, maximized: false, load: async () => {}, paintTimeout: 1000 })
    const window = lastWindow()
    let done = false
    void splash.elapsed.then(() => (done = true))

    await vi.advanceTimersByTimeAsync(1000)
    expect(window.visible).toBe(true)
    expect(warnings.some((message) => message.includes('did not paint'))).toBe(true)
    await vi.advanceTimersByTimeAsync(splash.duration - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })

  it('closing it by hand quits Roar: it stays until the quit closes every window', async () => {
    const splash = openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    const window = lastWindow()
    window.emit('ready-to-show')
    window.close()
    expect(fakeApp().quit).toHaveBeenCalledTimes(1)
    expect(splash.isOpen()).toBe(true)
    // Electron then emits before-quit and closes the windows.
    fakeApp().emit('before-quit')
    window.close()
    expect(splash.isOpen()).toBe(false)
    expect(fakeApp().quit).toHaveBeenCalledTimes(1)
  })

  it('closes without quitting when the app takes its place, and closes with any quit', async () => {
    const first = openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    first.close()
    expect(first.isOpen()).toBe(false)
    expect(fakeApp().quit).not.toHaveBeenCalled()

    const second = openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    const secondWindow = lastWindow()
    fakeApp().emit('before-quit')
    secondWindow.close()
    expect(second.isOpen()).toBe(false)
    expect(fakeApp().quit).not.toHaveBeenCalled()
  })

  it('reports where it is, so the app window opens exactly in its place', async () => {
    const splash = openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    const window = lastWindow()
    window.emit('ready-to-show')
    expect(splash.placement()).toEqual({ bounds: APP_BOUNDS, maximized: false, minimized: false })

    // The person moves and resizes it while Roar starts, then maximizes and minimizes it.
    window.bounds = { x: 40, y: 60, width: 1000, height: 700 }
    window.maximized = true
    window.minimize()
    expect(splash.placement()).toEqual({ bounds: { x: 40, y: 60, width: 1000, height: 700 }, maximized: true, minimized: true })
    splash.close()
    expect(splash.placement()).toBeNull()
  })

  it('records its page warnings in the app log', async () => {
    const warnings: string[] = []
    openSplash({ log: { ...silent, warn: (message) => warnings.push(message) }, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    const window = lastWindow()
    window.webContents.emit('console-message', { level: 'warning', message: 'Splash: WebGL2 is not available' })
    window.webContents.emit('console-message', { level: 'info', message: 'ignored' })
    expect(warnings).toEqual(['Startup splash: Splash: WebGL2 is not available'])
  })

  it('comes to the front for a second launch once shown, restoring it when minimized', async () => {
    const splash = openSplash({ log: silent, bounds: APP_BOUNDS, maximized: false, load: async () => {} })
    const window = lastWindow()
    splash.focus()
    expect(window.focused).toBe(0)
    window.emit('ready-to-show')
    window.minimize()
    splash.focus()
    expect(window.minimized).toBe(false)
    expect(window.focused).toBe(1)
  })
})
