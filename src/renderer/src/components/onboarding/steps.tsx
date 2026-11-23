import { AppWindow, Check, FolderLock, Globe, HatGlasses, Link, ShieldCheck, type LucideIcon } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { BrowserProfile } from '@shared/browser'
import { accentSchema, type Accent, type AppSettings } from '@shared/schemas'
import { onRadioGroupKeyDown } from '@/lib/radioGroup'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Range, Toggle, useMediaQuery } from '../ui'
import { prefersReducedMotion } from './motion'

/** The step's heading; each step's control group is named by it. */
export const STEP_TITLE_ID = 'onboarding-step-title'

export interface OnboardingStep {
  id: 'theme' | 'accent' | 'text-size' | 'browser-profile' | 'browser-agent'
  title: string
  description: string
  Content: ComponentType
}

type Theme = AppSettings['theme']

/** The theme on screen now: `system` follows the operating system. */
function useResolvedTheme(): 'light' | 'dark' {
  const theme = useApp((state) => state.settings.theme)
  const systemDark = useMediaQuery('(prefers-color-scheme: dark)')
  return theme === 'system' ? (systemDark ? 'dark' : 'light') : theme
}

/** A radio's state, drawn without colour alone: a filled ring with a dot, or an empty ring. */
function RadioMark({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-150 ease-ui',
        checked ? 'border-accent bg-accent forced-colors:border-[Highlight]' : 'border-line-strong'
      )}
    >
      <span
        className={cn(
          'size-1.5 rounded-full bg-accent-fg transition-opacity duration-150 ease-ui forced-colors:bg-[Highlight]',
          checked ? 'opacity-100' : 'opacity-0'
        )}
      />
    </span>
  )
}

/* ───────────── 1. Theme ───────────── */

const THEMES: Array<{ value: Theme; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' }
]

/**
 * Applies a theme. Where view transitions exist and motion is welcome, the window cross-fades from
 * the old theme to the new one instead of switching every colour in one frame.
 */
function switchTheme(theme: Theme, apply: () => void): void {
  if (typeof document.startViewTransition !== 'function' || prefersReducedMotion()) {
    apply()
    return
  }
  document.startViewTransition(() => {
    // The new theme must be on screen when this returns: render the choice now, and set the theme
    // the app's theme effect sets a moment later (it also updates the window frame).
    flushSync(apply)
    const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  })
}

/**
 * Roar in miniature, in the tokens of `theme`: title bar, sidebar, a reply, and the message box.
 * It is a picture of the theme, so forced colours leave it as it is.
 */
function MiniApp({ theme, accent, className }: { theme: 'light' | 'dark'; accent: Accent; className?: string }) {
  return (
    <span data-theme={theme} data-accent={accent} className={cn('absolute inset-0 flex flex-col bg-bg forced-color-adjust-none', className)}>
      <span className="h-[11%] shrink-0 border-b border-line bg-surface" />
      <span className="flex min-h-0 flex-1">
        <span className="flex w-[29%] shrink-0 flex-col gap-[9%] border-r border-line bg-surface px-[5%] pt-[9%]">
          <span className="h-1 w-4/5 rounded-full bg-fg/30" />
          <span className="h-1 w-3/5 rounded-full bg-fg/15" />
          <span className="h-1 w-2/3 rounded-full bg-fg/15" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col px-[7%] pt-[8%] pb-[7%]">
          <span className="ml-auto h-2 w-1/2 rounded-full bg-raised" />
          <span className="mt-[9%] h-1 w-[88%] rounded-full bg-fg/35" />
          <span className="mt-[5%] h-1 w-3/4 rounded-full bg-fg/20" />
          <span className="mt-[5%] flex items-center gap-[3px]">
            <span className="h-1 w-2/5 rounded-full bg-fg/20" />
            <span className="h-1.5 w-[3px] rounded-[1px] bg-accent" />
          </span>
          <span className="mt-auto h-3 rounded-[3px] border border-line bg-elevated" />
        </span>
      </span>
    </span>
  )
}

function ThemeArt({ theme, accent }: { theme: Theme; accent: Accent }) {
  if (theme !== 'system') return <MiniApp theme={theme} accent={accent} />
  // System follows the computer, so it shows both: light above the diagonal, dark below it.
  return (
    <>
      <MiniApp theme="light" accent={accent} />
      <MiniApp theme="dark" accent={accent} className="[clip-path:polygon(100%_0,100%_100%,0_100%)]" />
    </>
  )
}

function ThemeStep() {
  const theme = useApp((state) => state.settings.theme)
  const accent = useApp((state) => state.settings.accent)
  const update = useApp((state) => state.updateSettings)

  return (
    <div role="radiogroup" aria-labelledby={STEP_TITLE_ID} onKeyDown={onRadioGroupKeyDown} className="grid grid-cols-3 gap-3">
      {THEMES.map((option) => {
        const checked = option.value === theme
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              if (!checked) switchTheme(option.value, () => void update({ theme: option.value }))
            }}
            className="group flex flex-col gap-3 rounded-settings p-1 text-left"
          >
            <span
              className={cn(
                'relative block aspect-[4/3] overflow-hidden rounded-card border transition-[border-color,box-shadow] duration-150 ease-ui',
                checked ? 'border-accent shadow-[0_0_0_1px_var(--accent)] forced-colors:border-[Highlight]' : 'border-line group-hover:border-line-strong'
              )}
            >
              <ThemeArt theme={option.value} accent={accent} />
            </span>
            <span className="flex items-center gap-2 px-0.5">
              <RadioMark checked={checked} />
              <span className={cn('text-ui transition-colors duration-150 ease-ui', checked ? 'text-fg' : 'text-muted group-hover:text-fg')}>
                {option.label}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

/* ───────────── 2. Accent colour ───────────── */

const ACCENT_LABELS: Record<Accent, string> = {
  amber: 'Amber',
  coral: 'Coral',
  violet: 'Violet',
  blue: 'Blue',
  green: 'Green'
}

/** Where the accent shows up in Roar: a link and the caret in a streaming reply, and a switch. */
function AccentPreview() {
  return (
    <div aria-hidden="true" inert className="mt-7 overflow-hidden rounded-settings border border-line bg-control [@media(max-height:40rem)]:mt-5">
      <div className="px-4 pt-3.5 pb-4">
        <div className="mb-2 flex items-center gap-2 text-secondary">
          <span className="size-1.5 rounded-full bg-subtle opacity-60" />
          <span className="text-muted">Assistant</span>
        </div>
        <p className="text-ui leading-relaxed text-fg">
          All 214 tests pass.{' '}
          <span className="text-accent underline decoration-accent/40 underline-offset-[3px]">Review the changes</span> before
          you merge
          <span className="ml-[3px] inline-block h-[1.05em] w-[0.5em] animate-[caret_1s_ease-in-out_infinite] rounded-[2px] bg-accent align-text-bottom" />
        </p>
      </div>
      <div className="flex items-center justify-between gap-4 border-t border-line px-4 py-3">
        <span className="text-ui text-fg">Verify agent changes</span>
        <span className="relative h-5 w-8 shrink-0 rounded-full bg-accent">
          <span className="absolute top-0.5 left-0.5 size-4 translate-x-3 rounded-full bg-white shadow-knob" />
        </span>
      </div>
    </div>
  )
}

function AccentStep() {
  const accent = useApp((state) => state.settings.accent)
  const update = useApp((state) => state.updateSettings)
  // Each swatch shows the accent as the current theme draws it (light themes use deeper tones).
  const theme = useResolvedTheme()

  return (
    <div>
      <div role="radiogroup" aria-labelledby={STEP_TITLE_ID} onKeyDown={onRadioGroupKeyDown} className="flex justify-between px-3">
        {accentSchema.options.map((id) => {
          const checked = id === accent
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              onClick={() => {
                if (!checked) void update({ accent: id })
              }}
              className="group flex w-16 flex-col items-center gap-2.5 rounded-settings pt-1 pb-0.5"
            >
              {/* A swatch is the colour itself, so forced colours leave it as it is. */}
              <span
                data-theme={theme}
                data-accent={id}
                className={cn(
                  'flex size-10 items-center justify-center rounded-full bg-accent ring-offset-[3px] ring-offset-bg transition-shadow duration-150 ease-ui forced-color-adjust-none forced-colors:ring-offset-[Canvas]',
                  checked ? 'ring-2 ring-accent forced-colors:ring-[Highlight]' : 'group-hover:ring-1 group-hover:ring-line-strong'
                )}
              >
                <Check
                  aria-hidden="true"
                  strokeWidth={2.5}
                  className={cn('size-4 text-accent-fg transition-opacity duration-150 ease-ui', checked ? 'opacity-100' : 'opacity-0')}
                />
              </span>
              <span className={cn('text-secondary transition-colors duration-150 ease-ui', checked ? 'text-fg' : 'text-muted group-hover:text-fg')}>
                {ACCENT_LABELS[id]}
              </span>
            </button>
          )
        })}
      </div>
      <AccentPreview />
    </div>
  )
}

/* ───────────── 3. Message text size ───────────── */

/** A short exchange drawn with the message styles themselves, so it scales exactly as chats do. */
function MessagePreview() {
  return (
    <div aria-hidden="true" inert className="mt-6 rounded-settings border border-line bg-control px-4 pt-4 pb-5 [@media(max-height:40rem)]:mt-4">
      <div className="flex justify-end">
        <div className="message-text max-w-[85%] rounded-[20px] bg-raised px-3 py-2 leading-6 text-fg">Why does this test fail only on CI?</div>
      </div>
      <div className="mt-4">
        <div className="mb-2 flex items-center gap-2 text-secondary">
          <span className="size-1.5 rounded-full bg-subtle opacity-60" />
          <span className="text-muted">Assistant</span>
        </div>
        <div className="md">
          <p>
            It reads <code>process.env.TZ</code>, which CI leaves unset, so every date shifts by your time zone.
          </p>
        </div>
      </div>
    </div>
  )
}

function TextSizeStep() {
  const fontScale = useApp((state) => state.settings.fontScale)
  const update = useApp((state) => state.updateSettings)
  const percent = `${Math.round(fontScale * 100)}%`

  return (
    <div>
      <div className="flex items-center gap-3 px-0.5">
        <span aria-hidden="true" className="w-4 text-center text-[11px] leading-none text-muted">
          A
        </span>
        <Range
          min={0.85}
          max={1.3}
          step={0.05}
          value={fontScale}
          onChange={(next) => void update({ fontScale: next })}
          label="Message text size"
          valueText={percent}
          className="flex-1"
        />
        <span aria-hidden="true" className="w-4 text-center text-[17px] leading-none text-muted">
          A
        </span>
        <span data-testid="onboarding-text-size" className="w-10 text-right text-secondary text-muted tabular-nums">
          {percent}
        </span>
      </div>
      <MessagePreview />
    </div>
  )
}

/* ───────────── 4. Browser profile ───────────── */

const PROFILES: Array<{ id: BrowserProfile; title: string; body: string; icon: LucideIcon }> = [
  {
    id: 'roar',
    title: "Roar's browser profile",
    body: 'Built in, with its own profile: sign-ins and history persist.',
    icon: AppWindow
  },
  {
    id: 'private',
    title: 'Private profile',
    body: 'Built in, kept only in memory. Everything is gone when Roar quits.',
    icon: HatGlasses
  },
  {
    id: 'chrome',
    title: 'Your Chrome',
    body: 'Attaches to your running Chrome with your sign-ins, once you allow it.',
    icon: Link
  },
  {
    id: 'chrome-roar',
    title: 'Chrome with a Roar profile',
    body: 'Starts your installed Chrome with a separate profile that Roar keeps.',
    icon: FolderLock
  }
]

function BrowserProfileStep() {
  const profile = useApp((state) => state.settings.browserProfile)
  const update = useApp((state) => state.updateSettings)

  return (
    <div role="radiogroup" aria-labelledby={STEP_TITLE_ID} onKeyDown={onRadioGroupKeyDown} className="flex flex-col gap-2">
      {PROFILES.map((option) => {
        const checked = option.id === profile
        const Icon = option.icon
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-labelledby={`profile-${option.id}-title`}
            aria-describedby={`profile-${option.id}-body`}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              if (!checked) void update({ browserProfile: option.id })
            }}
            className={cn(
              'flex w-full items-center gap-3.5 rounded-settings border px-3.5 py-3 text-left transition-[background-color,border-color,box-shadow] duration-150 ease-ui [@media(max-height:40rem)]:py-2.5',
              checked
                ? 'border-accent bg-accent/[0.06] shadow-[0_0_0_1px_var(--accent)] forced-colors:border-[Highlight]'
                : 'border-line hover:border-line-strong hover:bg-hover'
            )}
          >
            <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-card transition-colors duration-150 ease-ui', checked ? 'bg-accent/15 text-accent' : 'bg-hover text-icon')}>
              <Icon aria-hidden="true" className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span id={`profile-${option.id}-title`} className="flex items-center gap-2 text-ui text-fg">
                {option.title}
                {option.id === 'roar' ? <span className="rounded-full border border-line-strong px-1.5 text-meta leading-4 text-muted">Default</span> : null}
              </span>
              <span id={`profile-${option.id}-body`} className="mt-0.5 block text-secondary leading-[1.45] text-subtle">
                {option.body}
              </span>
            </span>
            <RadioMark checked={checked} />
          </button>
        )
      })}
    </div>
  )
}

/* ───────────── 5. The agent in the browser ───────────── */

/** A switch with its title and description; the whole row toggles it. */
function SwitchRow({
  id,
  icon: Icon,
  title,
  description,
  checked,
  onChange
}: {
  id: string
  icon: LucideIcon
  title: string
  description: ReactNode
  checked: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3.5 border-b border-line px-4 py-4 transition-colors duration-150 ease-ui last:border-b-0 hover:bg-hover">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-card bg-hover text-icon">
        <Icon aria-hidden="true" className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-ui text-fg">{title}</span>
        <span id={`${id}-description`} className="mt-0.5 block text-secondary leading-[1.45] text-subtle">
          {description}
        </span>
      </span>
      <span className="pt-1.5">
        <Toggle label={title} describedBy={`${id}-description`} checked={checked} onChange={onChange} />
      </span>
    </label>
  )
}

function BrowserAgentStep() {
  const browserAgent = useApp((state) => state.settings.browserAgent)
  const approvals = useApp((state) => state.settings.browserApprovals)
  const update = useApp((state) => state.updateSettings)

  return (
    <div className="overflow-hidden rounded-settings border border-line bg-control">
      <SwitchRow
        id="onboarding-browser-agent"
        icon={Globe}
        title="The agent can use the browser"
        description="It can open pages, read and act on them, read the console and network, and take screenshots."
        checked={browserAgent}
        onChange={(next) => void update({ browserAgent: next })}
      />
      <SwitchRow
        id="onboarding-browser-approvals"
        icon={ShieldCheck}
        title="Approve every browser action"
        description="Off: only sensitive actions wait for you, such as submitting a form or typing a password. On: every action that changes a page waits."
        checked={approvals === 'always'}
        onChange={(next) => void update({ browserApprovals: next ? 'always' : 'sensitive' })}
      />
    </div>
  )
}

/** The onboarding sequence, in order. */
export const STEPS: OnboardingStep[] = [
  {
    id: 'theme',
    title: 'Choose a theme',
    description: 'Pick how Roar looks. Everything you choose here can be changed later in Settings.',
    Content: ThemeStep
  },
  {
    id: 'accent',
    title: 'Pick an accent colour',
    description: 'Used for focus rings, switches, links and the caret that follows a streaming reply.',
    Content: AccentStep
  },
  {
    id: 'text-size',
    title: 'Set the message text size',
    description: 'Scales the text of chat messages and the message box.',
    Content: TextSizeStep
  },
  {
    id: 'browser-profile',
    title: 'Choose a browser profile',
    description: 'The browser pane and the agent share one browser. Choose its profile.',
    Content: BrowserProfileStep
  },
  {
    id: 'browser-agent',
    title: "Set the agent's browser access",
    description: 'Decide whether the agent can use the browser, and which actions wait for you.',
    Content: BrowserAgentStep
  }
]
