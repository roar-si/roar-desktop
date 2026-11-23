import { useEffect, useRef, useState, type CSSProperties } from 'react'
import symbolUrl from '@/assets/brand/roar-symbol.svg'
import { api, cn, errorMessage } from '@/lib/utils'
import { SMOKE_FALLBACK_TONE, startLogoShader, type LogoShader } from '@/splash/shader'
import { BrandSymbol, useMediaQuery } from '../ui'
import { prefersReducedMotion } from './motion'

type Renderer = 'pending' | 'shader' | 'fallback' | 'forced-colors'

/**
 * Roar's animated logo, the smoke shader the startup splash shows, drawn in a `box`-pixel square
 * with the symbol `mark` pixels wide at its centre. The canvas is transparent around the mark, so
 * it sits on the page without a box of its own; the smoke is light, so it belongs on a dark
 * backdrop. Where WebGL2 is unavailable or its context is lost, the still symbol in the smoke's
 * tone takes its place; with reduced motion the shader draws one still frame. With forced colours
 * the backdrop is the system's, so the still symbol is drawn in the system's text colour instead.
 */
export function AnimatedLogo({ box, mark, className, style }: { box: number; mark: number; className?: string; style?: CSSProperties }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)
  const [drawn, setDrawn] = useState(false)
  const forcedColors = useMediaQuery('(forced-colors: active)')
  const renderer: Renderer = forcedColors ? 'forced-colors' : failed ? 'fallback' : drawn ? 'shader' : 'pending'

  useEffect(() => {
    const canvas = canvasRef.current
    if (forcedColors || !canvas) return
    let shader: LogoShader | null = null
    let disposed = false
    const fallBack = (reason: string): void => {
      if (disposed) return
      api.app.log('warn', `Onboarding: the animated logo is unavailable (${reason}); showing the still symbol`)
      setFailed(true)
    }

    const logo = new Image()
    logo.src = symbolUrl
    logo.decode().then(
      () => {
        if (disposed) return
        try {
          shader = startLogoShader(canvas, {
            logo,
            background: null,
            markScale: mark / box,
            still: prefersReducedMotion(),
            onFirstFrame: () => {
              if (!disposed) setDrawn(true)
            },
            onContextLost: () => fallBack('the WebGL context was lost')
          })
        } catch (error) {
          fallBack(errorMessage(error))
        }
      },
      (error: unknown) => fallBack(`the symbol did not load: ${errorMessage(error)}`)
    )

    return () => {
      disposed = true
      setDrawn(false)
      if (!shader) return
      shader.dispose()
      // Release the GPU context now rather than whenever the canvas is collected.
      const gl = canvas.getContext('webgl2')
      if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }, [box, mark, forcedColors])

  return (
    <div
      aria-hidden="true"
      data-testid="onboarding-logo"
      data-renderer={renderer}
      className={cn('relative shrink-0', className)}
      style={{ ...style, width: box, height: box }}
    >
      {renderer === 'fallback' || renderer === 'forced-colors' ? (
        <span className="absolute inset-0 flex items-center justify-center" style={{ color: SMOKE_FALLBACK_TONE }}>
          <span className="flex" style={{ width: mark, height: mark }}>
            <BrandSymbol className="size-full" />
          </span>
        </span>
      ) : (
        <canvas
          ref={canvasRef}
          className={cn(
            'absolute inset-0 block size-full transition-opacity duration-700 ease-out',
            renderer === 'shader' ? 'opacity-100' : 'opacity-0'
          )}
        />
      )}
    </div>
  )
}
