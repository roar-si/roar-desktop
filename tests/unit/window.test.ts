import { describe, expect, it } from 'vitest'
import { DEFAULT_WINDOW_SIZE, MIN_WINDOW_SIZE, TITLE_BAR_HEIGHT, WINDOW_SYMBOL, launchBounds, titleBarOptions } from '../../src/main/window'

/** A display's work area in device-independent pixels (what Electron reports and windows are sized in). */
const area = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })

describe('launchBounds for a new install', () => {
  it('opens the default 1280×840 window centred on the primary display when it has room', () => {
    const primary = area(0, 0, 1920, 1040)
    expect(launchBounds(null, [primary], primary)).toEqual({ bounds: { x: 320, y: 100, width: 1280, height: 840 }, maximized: false })
  })

  it('looks the same size whatever the resolution: a 4K display at 200% scaling has the same work area as 1080p', () => {
    // 3840×2160 at 200% is 1920×1080 device-independent pixels, minus the taskbar.
    const hiDpi = area(0, 0, 1920, 1032)
    const { bounds } = launchBounds(null, [hiDpi], hiDpi)
    expect({ width: bounds.width, height: bounds.height }).toEqual(DEFAULT_WINDOW_SIZE)
    // A very large display at 100% gets the same window, centred, not a stretched one.
    const large = area(0, 0, 3840, 2080)
    expect(launchBounds(null, [large], large).bounds).toEqual({ x: 1280, y: 620, width: 1280, height: 840 })
  })

  it('fits a smaller display, leaving a margin, and never goes below the minimum size the display allows', () => {
    const laptop = area(0, 0, 1366, 728)
    expect(launchBounds(null, [laptop], laptop).bounds).toEqual({ x: 69, y: 37, width: 1229, height: 655 })
    const small = area(0, 0, 800, 560)
    expect(launchBounds(null, [small], small).bounds).toEqual({ x: 20, y: 20, width: MIN_WINDOW_SIZE.width, height: MIN_WINDOW_SIZE.height })
    const tiny = area(0, 0, 700, 480)
    expect(launchBounds(null, [tiny], tiny).bounds).toEqual({ x: 0, y: 0, width: 700, height: 480 })
  })

  it('centres on the primary display even when it is not the first or at the origin', () => {
    const left = area(-1920, 0, 1920, 1040)
    const primary = area(0, 0, 2560, 1400)
    expect(launchBounds(null, [left, primary], primary).bounds).toEqual({ x: 640, y: 280, width: 1280, height: 840 })
  })
})

describe('launchBounds for a saved window', () => {
  const primary = area(0, 0, 1920, 1040)
  const secondary = area(1920, 0, 2560, 1400)

  it('reopens exactly where and how it was left, on any connected display', () => {
    expect(launchBounds({ x: 2100, y: 200, width: 1600, height: 1000, maximized: false }, [primary, secondary], primary)).toEqual({
      bounds: { x: 2100, y: 200, width: 1600, height: 1000 },
      maximized: false
    })
    expect(launchBounds({ x: 100, y: 50, width: 900, height: 600, maximized: true }, [primary], primary)).toEqual({
      bounds: { x: 100, y: 50, width: 900, height: 600 },
      maximized: true
    })
  })

  it('keeps a window that is partly off screen where it was, while it can still be grabbed', () => {
    expect(launchBounds({ x: 1700, y: 100, width: 1000, height: 700, maximized: false }, [primary], primary).bounds).toEqual({ x: 1700, y: 100, width: 1000, height: 700 })
  })

  it('shrinks a window larger than its display to the work area, and keeps it inside', () => {
    // Saved on a large monitor, now on a laptop.
    const laptop = area(0, 0, 1366, 728)
    expect(launchBounds({ x: 40, y: 30, width: 1600, height: 1000, maximized: false }, [laptop], laptop).bounds).toEqual({ x: 0, y: 0, width: 1366, height: 728 })
    expect(launchBounds({ x: 300, y: 20, width: 1200, height: 900, maximized: false }, [laptop], laptop).bounds).toEqual({ x: 166, y: 0, width: 1200, height: 728 })
  })

  it('centres on the primary display when its display is gone or no position was saved, keeping the size that fits', () => {
    expect(launchBounds({ x: 2100, y: 200, width: 1600, height: 1000, maximized: false }, [primary], primary).bounds).toEqual({ x: 160, y: 20, width: 1600, height: 1000 })
    expect(launchBounds({ width: 1000, height: 700, maximized: false }, [primary], primary).bounds).toEqual({ x: 460, y: 170, width: 1000, height: 700 })
    expect(launchBounds({ width: 2400, height: 1300, maximized: true }, [primary], primary)).toEqual({ bounds: { x: 0, y: 0, width: 1920, height: 1040 }, maximized: true })
  })

  it('does not reopen a window whose title bar would be above the display or out of reach', () => {
    expect(launchBounds({ x: 100, y: -200, width: 1000, height: 700, maximized: false }, [primary], primary).bounds).toEqual({ x: 460, y: 170, width: 1000, height: 700 })
    expect(launchBounds({ x: -950, y: 100, width: 1000, height: 700, maximized: false }, [primary], primary).bounds).toEqual({ x: 460, y: 170, width: 1000, height: 700 })
  })
})

describe('titleBarOptions', () => {
  it("hides the title bar and keeps the system's own window controls, coloured for the theme", () => {
    expect(titleBarOptions('dark', 'win32')).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: WINDOW_SYMBOL.dark, height: TITLE_BAR_HEIGHT }
    })
    expect(titleBarOptions('light', 'linux')).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: WINDOW_SYMBOL.light, height: TITLE_BAR_HEIGHT }
    })
    expect(titleBarOptions('dark', 'darwin')).toEqual({ titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 11 } })
  })
})
