import type { CSSProperties, Ref } from 'react'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { BrandWordmark } from '../ui'
import { AnimatedLogo } from './AnimatedLogo'

/** The logo's square and the symbol inside it, in CSS pixels. */
const LOGO_BOX = 176
const LOGO_MARK = 128
/** The canvas margin around the symbol, taken back from the stack so spacing measures from the symbol itself. */
const LOGO_INSET = (LOGO_BOX - LOGO_MARK) / 2

/** Each piece of the stack enters in this order once the window appears. */
const order = (index: number): CSSProperties => ({ '--reveal-order': index }) as CSSProperties

/**
 * Onboarding's opening screen: the animated logo, the wordmark, the tagline, and the two ways on,
 * stacked on one centre line. It always uses the dark theme: it continues the startup splash, and
 * the smoke is drawn for a dark backdrop. The first time it appears it waits for the window to
 * be on screen (`revealed`), then brings each piece in, top to bottom.
 */
export function Welcome({
  intro,
  revealed,
  sectionRef,
  startRef,
  onStart,
  onSkip
}: {
  /** The first appearance, which plays the staggered reveal; returning to it only fades it in. */
  intro: boolean
  revealed: boolean
  sectionRef: Ref<HTMLElement>
  startRef: Ref<HTMLButtonElement>
  onStart: () => void
  onSkip: () => void
}) {
  const accent = useApp((state) => state.settings.accent)
  const reveal = intro ? 'onboard-reveal' : undefined

  return (
    <section
      ref={sectionRef}
      data-theme="dark"
      data-accent={accent}
      aria-labelledby="onboarding-welcome-title"
      data-testid="onboarding-welcome"
      className={cn('absolute inset-0 flex items-center justify-center bg-bg px-6 text-fg', !intro && 'animate-onboard-fade')}
    >
      <div className="flex flex-col items-center text-center" data-revealed={intro ? String(revealed) : undefined}>
        <AnimatedLogo box={LOGO_BOX} mark={LOGO_MARK} className={reveal} style={{ ...order(0), margin: -LOGO_INSET }} />
        <h1 id="onboarding-welcome-title" className={cn('mt-8 flex', reveal)} style={order(1)}>
          <BrandWordmark label="Roar" className="h-8 text-fg" />
        </h1>
        <p data-testid="onboarding-tagline" className={cn('mt-4 text-body text-subtle', reveal)} style={order(2)}>
          The unrestricted way to code with AI
        </p>
        <div className="mt-11 flex w-64 flex-col gap-2">
          <button
            ref={startRef}
            type="button"
            onClick={onStart}
            data-testid="onboarding-start"
            className={cn(
              // The transparent border outlines the button where forced colours remove its fill.
              'h-10 rounded-settings border border-transparent bg-fg text-ui font-medium text-bg transition-colors duration-150 ease-ui hover:bg-fg/90 active:bg-fg/80',
              reveal
            )}
            style={order(3)}
          >
            Start onboarding
          </button>
          <button
            type="button"
            onClick={onSkip}
            data-testid="onboarding-skip"
            className={cn(
              'h-10 rounded-settings border border-transparent text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg active:bg-active',
              reveal
            )}
            style={order(4)}
          >
            Skip
          </button>
        </div>
      </div>
    </section>
  )
}
