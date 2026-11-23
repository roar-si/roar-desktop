import { ArrowLeft, ArrowRight } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react'
import type { OnboardingOutcome } from '@shared/schemas'
import { api, cn, logError } from '@/lib/utils'
import { useApp } from '@/store/app'
import { playExit } from './motion'
import { STEP_TITLE_ID, STEPS } from './steps'
import { Welcome } from './Welcome'

/** The screen index of the welcome; the steps are 0 to `STEPS.length - 1`. */
const WELCOME = -1

/** The step bar: one segment per step, filled up to the current one. */
function Progress({ index }: { index: number }) {
  return (
    <div aria-hidden="true" className="mt-3 flex gap-1.5">
      {STEPS.map((step, position) => (
        <span key={step.id} className="h-[3px] flex-1 overflow-hidden rounded-full bg-line-strong forced-colors:bg-[GrayText]">
          <span
            className={cn(
              'block h-full rounded-full bg-accent transition-[width] duration-500 ease-emphasized forced-colors:bg-[Highlight]',
              position <= index ? 'w-full' : 'w-0'
            )}
          />
        </span>
      ))}
    </div>
  )
}

/**
 * Whether the scroll area has more content below what is visible. In a short window a step can
 * outgrow its frame; its lower edge then fades, so the cut reads as "more below", not as a clip.
 */
function useMoreBelow(scroller: RefObject<HTMLElement | null>, key: string): boolean {
  const [more, setMore] = useState(false)
  useLayoutEffect(() => {
    const element = scroller.current
    if (!element) return
    const measure = (): void => setMore(element.scrollHeight - element.scrollTop - element.clientHeight > 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    // The content's own size changes too (text size scales the preview).
    for (const child of element.children) observer.observe(child)
    element.addEventListener('scroll', measure, { passive: true })
    return () => {
      observer.disconnect()
      element.removeEventListener('scroll', measure)
    }
  }, [scroller, key])
  return more
}

/**
 * The frame every step shares: where you are, a way out, the step itself, and Back and Continue.
 * The frame has a fixed height, so Back and Continue stay in one place from step to step; only
 * the step's own content changes, sliding in from the side it was approached from.
 */
function StepScreen({
  index,
  direction,
  headingRef,
  onBack,
  onNext,
  onSkip
}: {
  index: number
  direction: 1 | -1
  headingRef: Ref<HTMLHeadingElement>
  onBack: () => void
  onNext: () => void
  onSkip: () => void
}) {
  const step = STEPS[index]!
  const last = index === STEPS.length - 1
  const Content = step.Content
  const scrollerRef = useRef<HTMLDivElement>(null)
  const more = useMoreBelow(scrollerRef, step.id)

  return (
    <section
      aria-labelledby={STEP_TITLE_ID}
      data-testid="onboarding-step"
      data-step={step.id}
      className="absolute inset-0 flex animate-onboard-fade items-center justify-center px-6"
    >
      <div className="flex h-[min(35rem,calc(100%-5.5rem))] w-full max-w-[32.5rem] flex-col">
        <div className="flex h-7 items-center justify-between">
          <p id="onboarding-position" className="text-secondary text-subtle tabular-nums" data-testid="onboarding-position">
            Step {index + 1} of {STEPS.length}
          </p>
          <button
            type="button"
            onClick={onSkip}
            data-testid="onboarding-step-skip"
            className="-mr-2 h-7 rounded-control border border-transparent px-[7px] text-secondary text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
          >
            Skip
          </button>
        </div>
        <Progress index={index} />

        <div
          key={step.id}
          className={cn(
            'mt-10 flex min-h-0 flex-1 flex-col [@media(max-height:40rem)]:mt-6',
            direction > 0 ? 'animate-onboard-next' : 'animate-onboard-back'
          )}
        >
          {/* Focused on arrival, so it carries where you are and what the step is for. */}
          <h1
            ref={headingRef}
            id={STEP_TITLE_ID}
            tabIndex={-1}
            aria-describedby="onboarding-position onboarding-step-description"
            className="text-display font-semibold tracking-[-0.015em] text-fg outline-none"
          >
            {step.title}
          </h1>
          <p id="onboarding-step-description" className="mt-2 text-heading leading-[1.375rem] text-muted">
            {step.description}
          </p>
          {/* Inset by a few pixels so rings around the first and last options are not clipped. */}
          <div
            ref={scrollerRef}
            data-more-below={more || undefined}
            className="onboard-scroll -mx-1 mt-7 min-h-0 flex-1 overflow-y-auto px-1 pt-1 pb-2 [@media(max-height:40rem)]:mt-5"
          >
            <Content />
          </div>
        </div>

        <div className="flex items-center justify-between pt-6 [@media(max-height:40rem)]:pt-4">
          <button
            type="button"
            onClick={onBack}
            data-testid="onboarding-back"
            className="group -ml-3 inline-flex h-9 items-center gap-1.5 rounded-card border border-transparent px-[11px] text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
          >
            <ArrowLeft aria-hidden="true" className="size-3.5 transition-transform duration-150 ease-ui group-hover:-translate-x-0.5" />
            Back
          </button>
          <button
            type="button"
            onClick={onNext}
            data-testid="onboarding-next"
            className="group inline-flex h-9 items-center gap-1.5 rounded-card border border-transparent bg-fg pr-[13px] pl-[15px] text-ui font-medium text-bg transition-colors duration-150 ease-ui hover:bg-fg/90 active:bg-fg/80"
          >
            {last ? 'Finish' : 'Continue'}
            <ArrowRight aria-hidden="true" className="size-3.5 transition-transform duration-150 ease-ui group-hover:translate-x-0.5" />
          </button>
        </div>
      </div>
    </section>
  )
}

/**
 * First-launch onboarding. It opens on the welcome screen, then walks through theme, accent colour,
 * message text size, browser profile, and the agent's browser access. Each choice is applied and
 * saved as it is made; finishing or skipping records the outcome, and onboarding never returns.
 */
export function Onboarding() {
  const finishOnboarding = useApp((state) => state.finishOnboarding)
  const closeOnboarding = useApp((state) => state.closeOnboarding)
  const [screen, setScreen] = useState(WELCOME)
  const [direction, setDirection] = useState<1 | -1>(1)
  const [shown, setShown] = useState(false)
  /** The welcome reveal plays once: on the first appearance, not when coming back to it. */
  const [intro, setIntro] = useState(true)
  const [leaving, setLeaving] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const welcomeRef = useRef<HTMLElement>(null)
  const startRef = useRef<HTMLButtonElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  /** An exit is playing; input waits for it. */
  const busy = useRef(false)
  /** Focus follows the person's navigation, never the first render. */
  const navigated = useRef(false)

  // The window is painted while hidden behind the splash; the welcome waits to be seen.
  useEffect(() => {
    let active = true
    api.app.whenShown().then(
      () => {
        if (active) setShown(true)
      },
      (error: unknown) => {
        logError('app.whenShown', error)
        if (active) setShown(true)
      }
    )
    return () => {
      active = false
    }
  }, [])

  // Focus lands where the new screen begins: the step's title (announced with its description),
  // or Start onboarding when back on the welcome.
  useEffect(() => {
    if (!navigated.current) return
    if (screen === WELCOME) startRef.current?.focus()
    else headingRef.current?.focus()
  }, [screen])

  const go = (next: number): void => {
    navigated.current = true
    setDirection(next > screen ? 1 : -1)
    setScreen(next)
  }

  const start = async (): Promise<void> => {
    if (busy.current) return
    busy.current = true
    await playExit(welcomeRef.current, [{ opacity: 1 }, { opacity: 0, transform: 'translateY(-6px)' }], 220)
    busy.current = false
    setIntro(false)
    go(0)
  }

  const leave = async (outcome: OnboardingOutcome): Promise<void> => {
    if (busy.current) return
    busy.current = true
    setLeaving(true)
    // Saved while the exit plays; a failure is reported once the app is on screen.
    void finishOnboarding(outcome)
    await playExit(rootRef.current, [{ opacity: 1 }, { opacity: 0 }], 260)
    closeOnboarding()
  }

  return (
    <div
      ref={rootRef}
      data-testid="onboarding"
      className={cn('relative h-full overflow-hidden bg-bg text-fg', leaving && 'pointer-events-none')}
    >
      {/* The window has no frame: this strip moves it, clear of the window controls. */}
      <div aria-hidden="true" className="drag absolute inset-x-0 top-0 z-10 h-9" />
      {screen === WELCOME ? (
        <Welcome
          intro={intro}
          revealed={shown}
          sectionRef={welcomeRef}
          startRef={startRef}
          onStart={() => void start()}
          onSkip={() => void leave('skipped')}
        />
      ) : (
        <StepScreen
          index={screen}
          direction={direction}
          headingRef={headingRef}
          onBack={() => {
            if (!busy.current) go(screen - 1)
          }}
          onNext={() => {
            if (busy.current) return
            if (screen === STEPS.length - 1) void leave('completed')
            else go(screen + 1)
          }}
          onSkip={() => void leave('skipped')}
        />
      )}
    </div>
  )
}
