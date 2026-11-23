/**
 * The startup splash, shared by the main process (its window) and the splash page (its content).
 */

/** The splash backdrop: the dark theme's `--bg`, so the splash hands over to the app without a seam. */
export const SPLASH_BACKGROUND = '#141414'

/**
 * The share of the logo's square the symbol fills, centred; the margin gives the smoke's bevelled
 * edges room. The square itself is sized by the splash page (a 128 px symbol in ordinary windows).
 */
export const SPLASH_MARK_SCALE = 128 / 176

/** The splash stays up for a random whole number of milliseconds in this range, inclusive. */
export const SPLASH_MIN_MS = 3000
export const SPLASH_MAX_MS = 5000
