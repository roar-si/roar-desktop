import { SPLASH_BACKGROUND, SPLASH_MARK_SCALE } from '@shared/splash'
import symbolUrl from '@/assets/brand/roar-symbol.svg'
import { SMOKE_FALLBACK_TONE, startLogoShader } from './shader'

const root = document.querySelector<HTMLElement>('#splash .splash-logo')
if (!root) throw new Error('The splash page has no logo element')
document.documentElement.style.background = SPLASH_BACKGROUND
document.documentElement.style.setProperty('--mark-scale', String(SPLASH_MARK_SCALE))

function reveal(element: HTMLElement): void {
  element.dataset.ready = 'true'
}

/** The symbol without the shader: a still mark in the smoke's tone, at the same size and place. */
function showFallback(): void {
  root!.replaceChildren()
  const mark = document.createElement('div')
  mark.className = 'splash-fallback'
  mark.style.background = SMOKE_FALLBACK_TONE
  mark.style.maskImage = `url("${symbolUrl}")`
  root!.append(mark)
  document.body.dataset.renderer = 'fallback'
  requestAnimationFrame(() => reveal(mark))
}

async function start(): Promise<void> {
  const logo = new Image()
  logo.src = symbolUrl
  await logo.decode()

  const canvas = document.createElement('canvas')
  canvas.className = 'splash-canvas'
  root!.append(canvas)
  try {
    startLogoShader(canvas, {
      logo,
      // The page is the backdrop: the canvas only draws the symbol, so it has no edge of its own.
      background: null,
      markScale: SPLASH_MARK_SCALE,
      still: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      onFirstFrame: () => {
        document.body.dataset.renderer = 'shader'
        reveal(canvas)
      },
      onContextLost: () => {
        console.warn('Splash: the WebGL context was lost; showing the still symbol')
        showFallback()
      }
    })
  } catch (error) {
    // The main process records the splash page's warnings in the app log.
    console.warn(`Splash: the animated symbol is unavailable (${error instanceof Error ? error.message : String(error)}); showing the still symbol`)
    showFallback()
  }
}

start().catch((error: unknown) => {
  console.warn(`Splash: could not start (${error instanceof Error ? error.message : String(error)}); showing the still symbol`)
  showFallback()
})
