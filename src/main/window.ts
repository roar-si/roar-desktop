import type { BrowserWindowConstructorOptions, Rectangle } from 'electron'
import type { WindowState } from './store/config'

/**
 * The app window's size, placement and chrome. The startup splash uses the same, so it is the
 * app's own window as far as the person can tell, and the app window takes its place exactly.
 * All sizes are in device-independent pixels, so a window looks the same size on any display
 * resolution and scaling.
 */

/** The window's own title bar: the strip that moves it, with the system's controls drawn over the page. */
export const TITLE_BAR_HEIGHT = 36
/** Native chrome mirrors the renderer's semantic theme tokens before CSS loads. */
export const WINDOW_BACKGROUND = { dark: '#141414', light: '#fcfcfc' } as const
export const WINDOW_SYMBOL = { dark: '#a1a1a1', light: '#666666' } as const
export const MIN_WINDOW_SIZE = { width: 760, height: 520 } as const
/** A new install's window, on displays with room for it. */
export const DEFAULT_WINDOW_SIZE = { width: 1280, height: 840 } as const
/** A new install's window never takes more than this share of a smaller display. */
const DEFAULT_SHARE = 0.9

/** A hidden title bar with the system's own window controls, coloured for `theme`. */
export function titleBarOptions(
  theme: 'light' | 'dark',
  platform: NodeJS.Platform = process.platform
): Pick<BrowserWindowConstructorOptions, 'titleBarStyle' | 'trafficLightPosition' | 'titleBarOverlay'> {
  return platform === 'darwin'
    ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 11 } }
    : { titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: WINDOW_SYMBOL[theme], height: TITLE_BAR_HEIGHT } }
}

/** Whether a saved window would still be reachable on `area`: its title bar on screen, and enough of it to grab. */
function reachable(state: WindowState & { x: number; y: number }, area: Rectangle): boolean {
  return (
    state.x + 80 < area.x + area.width &&
    state.x + state.width - 80 > area.x &&
    state.y >= area.y - 10 &&
    state.y + 40 < area.y + area.height
  )
}

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), Math.max(low, high))

/** `size` centred in `area`. */
function centred(size: { width: number; height: number }, area: Rectangle): Rectangle {
  return {
    x: area.x + Math.round((area.width - size.width) / 2),
    y: area.y + Math.round((area.height - size.height) / 2),
    width: size.width,
    height: size.height
  }
}

/**
 * Where the app window opens: where it was last time while that is still on a connected display,
 * otherwise centred on the primary display. A saved size is kept but never larger than its
 * display's work area; a new install gets the default size, up to 90% of a smaller work area
 * and no less than the minimum size the display allows.
 *
 * @param displays the work areas of the connected displays
 * @param primary the primary display's work area
 */
export function launchBounds(saved: WindowState | null, displays: readonly Rectangle[], primary: Rectangle): { bounds: Rectangle; maximized: boolean } {
  if (!saved) {
    const fit = (preferred: number, minimum: number, available: number): number =>
      Math.min(available, Math.max(minimum, Math.min(preferred, Math.round(available * DEFAULT_SHARE))))
    const size = {
      width: fit(DEFAULT_WINDOW_SIZE.width, MIN_WINDOW_SIZE.width, primary.width),
      height: fit(DEFAULT_WINDOW_SIZE.height, MIN_WINDOW_SIZE.height, primary.height)
    }
    return { bounds: centred(size, primary), maximized: false }
  }

  const position = saved.x === undefined || saved.y === undefined ? null : { ...saved, x: saved.x, y: saved.y }
  const area = position ? displays.find((candidate) => reachable(position, candidate)) : undefined
  if (!position || !area) {
    const size = { width: Math.min(saved.width, primary.width), height: Math.min(saved.height, primary.height) }
    return { bounds: centred(size, primary), maximized: saved.maximized }
  }

  const width = Math.min(saved.width, area.width)
  const height = Math.min(saved.height, area.height)
  // A window that still fits stays exactly where it was left; one that had to shrink is kept inside the display.
  const fits = width === saved.width && height === saved.height
  return {
    bounds: {
      x: fits ? position.x : clamp(position.x, area.x, area.x + area.width - width),
      y: fits ? position.y : clamp(position.y, area.y, area.y + area.height - height),
      width,
      height
    },
    maximized: saved.maximized
  }
}
