import { Check, ChevronDown, ChevronRight, Info, LoaderCircle, TriangleExclamationPoint, X } from 'lucide-react'
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes
} from 'react'
import { createPortal } from 'react-dom'
import brandSymbol from '@/assets/brand/roar-symbol.svg'
import brandWordmark from '@/assets/brand/roar-wordmark.svg'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'

/* ───────────── Buttons ───────────── */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger'

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'border border-fg bg-fg text-bg hover:bg-fg/90 active:bg-fg/80',
  secondary: 'border border-line bg-transparent text-fg hover:bg-hover active:bg-active',
  ghost: 'text-muted hover:bg-hover hover:text-fg active:bg-active',
  danger: 'border border-danger/20 bg-danger-soft text-danger hover:bg-danger/15 active:bg-danger/20'
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'sm' | 'md'
  loading?: boolean
  icon?: ReactNode
}

export function Button({ variant = 'secondary', size = 'md', loading, icon, className, children, disabled, title, ...rest }: ButtonProps) {
  const button = (
    <button
      type="button"
      {...rest}
      disabled={disabled || loading}
      className={cn(
        'no-drag inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-control whitespace-nowrap transition-colors duration-150 ease-ui',
        'disabled:opacity-45',
        size === 'sm' ? 'px-2.5 text-secondary' : 'px-3 text-ui',
        BUTTON_VARIANTS[variant],
        className
      )}
    >
      {loading ? <LoaderCircle className="size-3.5 animate-spin" /> : icon}
      {children}
    </button>
  )
  return title ? (
    <Tooltip label={title}>
      {button}
    </Tooltip>
  ) : (
    button
  )
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string
  /** Painted as engaged; also announced with `aria-pressed`. */
  active?: boolean
  /** Whether this is a toggle, and its on/off value. Omit for momentary buttons. */
  pressed?: boolean
}

export function IconButton({ label, active, pressed, className, children, ...rest }: IconButtonProps) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        {...rest}
        className={cn(
          'no-drag inline-flex size-7 shrink-0 items-center justify-center rounded-control transition-colors duration-150 ease-ui disabled:opacity-40 active:bg-active',
          active ? 'bg-active text-fg' : 'text-icon hover:bg-active hover:text-fg',
          className
        )}
      >
        {children}
      </button>
    </Tooltip>
  )
}

/* ───────────── Form controls ───────────── */

const FIELD =
  'w-full rounded-control border border-line bg-control px-3 text-ui text-fg placeholder:text-subtle transition-colors duration-150 ease-ui selectable focus:border-fg/25 focus-visible:outline-none'

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input spellCheck={false} {...rest} className={cn(FIELD, 'h-9', className)} />
}

export function TextArea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea dir="auto" {...rest} className={cn(FIELD, 'resize-y py-2 leading-relaxed', className)} />
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-secondary text-muted">{label}</span>
      {children}
      {hint ? <span className="mt-1.5 block text-secondary leading-relaxed text-subtle">{hint}</span> : null}
    </label>
  )
}

export function Toggle({
  checked,
  onChange,
  label,
  describedBy,
  disabled
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  /** The id of the text that explains the switch, read after its name. */
  describedBy?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        // Forced colours replace these fills, so there the track is outlined and filled with system colours.
        'relative h-5 w-8 shrink-0 rounded-full transition-colors duration-150 ease-ui disabled:opacity-40 forced-colors:border forced-colors:border-[CanvasText]',
        checked ? 'bg-accent forced-colors:bg-[Highlight]' : 'bg-line-strong forced-colors:bg-[Canvas]'
      )}
    >
      <span
        className={cn(
          'absolute top-0.5 left-0.5 size-4 rounded-full bg-white shadow-knob transition-transform duration-150 ease-ui',
          checked ? 'translate-x-3 forced-colors:bg-[HighlightText]' : 'forced-colors:bg-[CanvasText]'
        )}
      />
    </button>
  )
}

export function Range({
  value,
  min,
  max,
  step = 1,
  onChange,
  label,
  valueText,
  disabled,
  className,
  id
}: {
  value: number
  min: number
  max: number
  step?: number
  onChange: (next: number) => void
  label: string
  /** How assistive technology reads the value, such as "115%"; the raw number by default. */
  valueText?: string
  disabled?: boolean
  className?: string
  id?: string
}) {
  const fill = max > min ? ((value - min) / (max - min)) * 100 : 0
  return (
    <input
      id={id}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      disabled={disabled}
      aria-label={label}
      aria-valuetext={valueText}
      onChange={(event) => onChange(Number(event.target.value))}
      className={cn('settings-range', className)}
      style={{ '--range-fill': `${fill}%` } as CSSProperties}
    />
  )
}

export function Segmented<Value extends string>({
  value,
  options,
  onChange
}: {
  value: Value
  options: Array<{ value: Value; label: string }>
  onChange: (next: Value) => void
}) {
  return (
    <div className="inline-flex h-7 rounded-control border border-line bg-transparent p-0.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn(
            'h-6 rounded-[4px] px-2.5 text-secondary transition-colors duration-150 ease-ui',
            option.value === value ? 'bg-active text-fg' : 'text-muted hover:text-fg'
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cn('size-4 animate-spin text-muted', className)} />
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-control border border-line bg-transparent px-1 font-sans text-meta text-muted">
      {children}
    </kbd>
  )
}

/* ───────────── Popover ───────────── */

interface PopoverProps {
  trigger: (props: { onClick: () => void; 'aria-expanded': boolean }, open: boolean) => ReactNode
  children: (close: () => void) => ReactNode
  align?: 'start' | 'end'
  side?: 'bottom' | 'top'
  className?: string
  onOpenChange?: (open: boolean) => void
}

/**
 * A floating panel anchored to its trigger. It is portalled to <body> and
 * positioned with fixed coordinates so scroll containers never clip it, and it
 * flips or shifts to stay inside the window.
 */
export function Popover({ trigger, children, align = 'start', side = 'bottom', className, onOpenChange }: PopoverProps) {
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' })
  const anchorRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const change = useCallback(
    (next: boolean) => {
      setOpen(next)
      // Each opening is measured afresh, hidden until it is placed.
      if (!next) setStyle({ visibility: 'hidden' })
      onOpenChange?.(next)
    },
    [onOpenChange]
  )
  const close = useCallback(() => change(false), [change])
  const focusTrigger = useCallback(() => {
    focusable(anchorRef.current)[0]?.focus()
  }, [])
  // A keyboard or menu exit returns to the control that opened the panel;
  // an outside click leaves focus wherever the user clicked.
  const closeAndRestore = useCallback(() => {
    change(false)
    focusTrigger()
  }, [change, focusTrigger])

  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const anchor = anchorRef.current?.getBoundingClientRect()
      const panel = panelRef.current
      if (!anchor || !panel) return
      const gap = 6
      const margin = 8
      const { offsetWidth: width, offsetHeight: height } = panel
      let top = side === 'bottom' ? anchor.bottom + gap : anchor.top - height - gap
      if (top + height > window.innerHeight - margin) top = Math.max(margin, anchor.top - height - gap)
      if (top < margin) top = Math.min(anchor.bottom + gap, window.innerHeight - height - margin)
      let left = align === 'start' ? anchor.left : anchor.right - width
      left = Math.max(margin, Math.min(left, window.innerWidth - width - margin))
      setStyle({ top: Math.max(margin, top), left, visibility: 'visible' })
    }
    place()
    const observer = new ResizeObserver(place)
    if (panelRef.current) observer.observe(panelRef.current)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [open, align, side])

  // The panel is measured while hidden, and a hidden element cannot take focus,
  // so a field marked `data-autofocus` (or the first control) is focused once it is shown.
  const visible = open && style.visibility === 'visible'
  useEffect(() => {
    if (!visible) return
    const panel = panelRef.current
    if (!panel) return
    const target = panel.querySelector<HTMLElement>('[data-autofocus]') ?? focusable(panel)[0]
    target?.focus()
  }, [visible])

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent): void => {
      const target = event.target as Node
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return
      close()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        // Close only the popover, not a modal it sits in.
        event.preventDefault()
        event.stopPropagation()
        close()
        // Escape is a keyboard exit, so focus goes back to the control that opened it.
        focusTrigger()
      }
    }
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, close, focusTrigger])

  return (
    <>
      <span ref={anchorRef} className="no-drag inline-flex min-w-0" data-popover-open={open ? 'true' : undefined}>
        {trigger({ onClick: () => change(!open), 'aria-expanded': open }, open)}
      </span>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              style={style}
              data-overlay=""
              className={cn(
                'no-drag fixed z-50 animate-pop-in rounded-menu bg-menu text-ui shadow-pop',
                className
              )}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
                // Text fields and selects keep their own arrow behavior.
                if ((event.target as HTMLElement).matches('input, textarea, select, [contenteditable="true"]')) return
                const items = focusable(panelRef.current)
                const current = items.indexOf(event.target as HTMLElement)
                if (current === -1) return
                event.preventDefault()
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? items.length - 1
                      : event.key === 'ArrowDown'
                        ? (current + 1) % items.length
                        : (current - 1 + items.length) % items.length
                items[next]?.focus()
              }}
            >
              {children(closeAndRestore)}
            </div>,
            document.body
          )
        : null}
    </>
  )
}

export function MenuItem({
  icon,
  children,
  onClick,
  danger,
  trailing
}: {
  icon?: ReactNode
  children: ReactNode
  onClick: () => void
  danger?: boolean
  trailing?: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-7 w-full items-center gap-2 rounded-control px-2 text-left text-ui transition-colors duration-150 ease-ui active:bg-active',
        danger ? 'text-danger hover:bg-danger-soft' : 'text-fg hover:bg-hover'
      )}
    >
      {icon ? <span className={cn('shrink-0', danger ? 'text-danger' : 'text-icon')}>{icon}</span> : null}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing ? <span className="ml-auto pl-4 text-meta text-subtle">{trailing}</span> : null}
    </button>
  )
}

/* ───────────── Tooltip ───────────── */

/** How long a hover lingers before the hint appears; keyboard focus shows it sooner. */
const TOOLTIP_HOVER_DELAY = 400
const TOOLTIP_FOCUS_DELAY = 150

type TooltipSide = 'top' | 'bottom'

interface TooltipProps {
  /** The hint's text. A string keeps its line breaks. */
  label: ReactNode
  side?: TooltipSide
  /** The single element that anchors the hint; it keeps its own props and handlers. */
  children: ReactElement
}

/**
 * The app's hover hint, in place of the browser's unstyled `title` tooltip. It
 * follows hover and keyboard focus (never touch input), is portalled and kept
 * on screen like a popover, and hides on leave, press, scroll and Escape.
 */
export function Tooltip({ label, side = 'top', children }: TooltipProps) {
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' })
  const timer = useRef<number | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const id = useId()
  // Hover-only input has no way to summon a hint; the labels stay on the controls.
  const coarse = useRef(window.matchMedia('(hover: none), (any-pointer: coarse)').matches)

  const clear = useCallback((): void => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }, [])
  const show = useCallback(
    (event: { currentTarget: HTMLElement }, delay: number): void => {
      if (coarse.current) return
      if (label === undefined || label === null || label === '') return
      clear()
      // The anchor is the trigger's box at summon time; the hint never re-anchors.
      const rect = event.currentTarget.getBoundingClientRect()
      timer.current = window.setTimeout(() => {
        setAnchor(rect)
        setOpen(true)
      }, delay)
    },
    [clear, label]
  )
  const hide = useCallback((): void => {
    clear()
    setOpen(false)
  }, [clear])

  useLayoutEffect(() => {
    if (!open || !anchor) return
    const place = (): void => {
      const panel = panelRef.current
      if (!panel) return
      const gap = 6
      const margin = 8
      const { offsetWidth: width, offsetHeight: height } = panel
      let top = side === 'top' ? anchor.top - height - gap : anchor.bottom + gap
      if (side === 'top' && top < margin) top = anchor.bottom + gap
      if (side === 'bottom' && top + height > window.innerHeight - margin) top = anchor.top - height - gap
      const left = Math.max(margin, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - margin))
      setStyle({ top: Math.max(margin, top), left, visibility: 'visible' })
    }
    place()
    const observer = new ResizeObserver(place)
    if (panelRef.current) observer.observe(panelRef.current)
    // The anchor is a snapshot: scrolling or resizing leaves it behind, so hide.
    const onGone = (): void => hide()
    window.addEventListener('resize', onGone)
    window.addEventListener('scroll', onGone, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onGone)
      window.removeEventListener('scroll', onGone, true)
    }
  }, [open, anchor, side, hide])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // The hint yields quietly: it hides without consuming the key, so the
      // panel below (a popover, Settings, a modal) keeps its own Escape.
      hide()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open, hide])

  useEffect(() => clear, [clear])

  const child = children as ReactElement<Record<string, unknown>>
  const describedBy = child.props['aria-describedby']
  const anchorProps = {
    onPointerEnter: composeHandler(child.props.onPointerEnter, (event: React.PointerEvent<HTMLElement>) => show(event, TOOLTIP_HOVER_DELAY)),
    onPointerLeave: composeHandler(child.props.onPointerLeave, () => hide()),
    onPointerDown: composeHandler(child.props.onPointerDown, () => hide()),
    onFocus: composeHandler(child.props.onFocus, (event: React.FocusEvent<HTMLElement>) => {
      // A click also focuses: only the keyboard's durable focus ring asks for the hint.
      if (event.target.matches?.(':focus-visible')) show(event, TOOLTIP_FOCUS_DELAY)
    }),
    onBlur: composeHandler(child.props.onBlur, () => hide())
  }

  return (
    <>
      {cloneElement(children, {
        ...anchorProps,
        'aria-describedby': open ? (describedBy ? `${describedBy} ${id}` : id) : describedBy
      } as Partial<Record<string, unknown>>)}
      {open
        ? createPortal(
            <div
              ref={panelRef}
              id={id}
              role="tooltip"
              style={style}
              // No data-overlay: an inert hint neither blocks the app's Escape
              // paths nor needs the browser pane to step its page aside.
              className="pointer-events-none fixed z-[70] max-w-72 animate-fade-in rounded-control border border-line bg-menu px-2 py-1 text-secondary leading-snug whitespace-pre-line text-fg shadow-pop"
            >
              {label}
            </div>,
            document.body
          )
        : null}
    </>
  )
}

/** Runs the child's own handler first, then the tooltip's. */
function composeHandler<T>(theirs: unknown, mine: (event: T) => void): (event: T) => void {
  return (event) => {
    if (typeof theirs === 'function') (theirs as (event: T) => void)(event)
    mine(event)
  }
}

/* ───────────── Select menu ───────────── */

export interface SelectOption {
  value: string
  label: string
}

/**
 * A dropdown in the app's own language, replacing the platform-styled
 * `<select>`: a popover listbox with a check on the chosen row, arrow-key
 * focus movement, Home/End, typeahead and Escape to dismiss.
 */
export function SelectMenu({
  value,
  onChange,
  options,
  label,
  className,
  align = 'start',
  id,
  testId
}: {
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
  /** The accessible name of both the trigger and its listbox. */
  label: string
  className?: string
  align?: 'start' | 'end'
  /** On the trigger, for `<label htmlFor>` associations. */
  id?: string
  testId?: string
}) {
  const listId = useId()
  const current = options.find((option) => option.value === value)

  const onTypeAhead = (event: ReactKeyboardEvent): void => {
    if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return
    const panel = event.currentTarget as HTMLElement
    const typed = ((panel.dataset.typeahead ?? '') + event.key.toLowerCase()).slice(-16)
    panel.dataset.typeahead = typed
    window.clearTimeout(Number(panel.dataset.typeaheadTimer ?? 0))
    panel.dataset.typeaheadTimer = String(window.setTimeout(() => delete panel.dataset.typeahead, 600))
    const match = options.find((option) => option.label.toLowerCase().startsWith(typed))
    if (!match) return
    const target = panel.querySelector<HTMLElement>(`[data-option-value="${CSS.escape(match.value)}"]`)
    if (target) {
      event.preventDefault()
      target.focus()
    }
  }

  return (
    <Popover
      side="bottom"
      align={align}
      className="w-64 max-w-[80vw]"
      trigger={(props, open) => (
        <button
          type="button"
          id={id}
          data-testid={testId}
          {...props}
          aria-haspopup="listbox"
          aria-controls={open ? listId : undefined}
          aria-label={label}
          className={cn(
            'flex h-7 min-w-0 items-center gap-1.5 rounded-control border border-line bg-control px-2 text-ui text-fg transition-colors duration-150 ease-ui hover:bg-hover',
            className
          )}
        >
          <span className="min-w-0 flex-1 truncate text-left">{current?.label ?? ''}</span>
          <ChevronDown className="size-3 shrink-0 opacity-60" />
        </button>
      )}
    >
      {(close) => (
        <div role="listbox" id={listId} aria-label={label} onKeyDown={onTypeAhead} className="max-h-64 overflow-y-auto p-1">
          {options.map((option) => {
            const selected = option.value === value
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selected}
                data-option-value={option.value}
                data-autofocus={selected || undefined}
                onClick={() => {
                  onChange(option.value)
                  close()
                }}
                className="flex h-7 w-full items-center gap-2 rounded-control px-2 text-left text-ui text-fg transition-colors duration-150 ease-ui hover:bg-hover"
              >
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {selected ? <Check className="size-3.5 shrink-0 text-accent" /> : null}
              </button>
            )
          })}
        </div>
      )}
    </Popover>
  )
}

/* ───────────── Disclosure ───────────── */

/**
 * A progressive-disclosure section that keeps the native `<details>` keyboard
 * and semantics but swaps the platform's marker triangle for the app's chevron.
 */
export function Disclosure({
  label,
  children,
  className,
  contentClassName
}: {
  label: ReactNode
  children: ReactNode
  className?: string
  contentClassName?: string
}) {
  return (
    <details className={cn('group/disclosure', className)}>
      <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1 text-secondary transition-colors duration-150 ease-ui hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3 shrink-0 text-subtle transition-transform duration-150 ease-ui group-open/disclosure:rotate-90" />
        <span className="min-w-0 truncate">{label}</span>
      </summary>
      <div className={contentClassName}>{children}</div>
    </details>
  )
}

/* ───────────── Modal ───────────── */

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/** Tab-reachable, visible controls only: option rows with tabindex -1 are not Tab stops. */
function focusable(root: ParentNode | null | undefined): HTMLElement[] {
  if (!root) return []
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((item) => item.tabIndex >= 0 && item.offsetParent !== null)
}

/** Open modals, innermost last: Escape closes only the topmost one. */
const modalStack: symbol[] = []

export function Modal({
  onClose,
  children,
  className,
  labelledBy
}: {
  onClose: () => void
  children: ReactNode
  className?: string
  labelledBy?: string
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // The dialog owns the keyboard while it is open: the app behind it is inert,
  // focus starts inside, and closing returns focus to whatever opened it.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const root = document.getElementById('root')
    const token = Symbol('modal')
    modalStack.push(token)
    if (root) root.inert = true
    const panel = panelRef.current
    const autofocus = panel?.querySelector<HTMLElement>('[data-autofocus]')
    ;(autofocus ?? panel)?.focus()

    // Listening on the document (not the panel) keeps Escape working even after
    // focus falls back to <body>, e.g. when the focused button becomes disabled.
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || modalStack[modalStack.length - 1] !== token) return
      event.preventDefault()
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)

    return () => {
      document.removeEventListener('keydown', onKey)
      modalStack.splice(modalStack.indexOf(token), 1)
      if (modalStack.length === 0 && root) root.inert = false
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key !== 'Tab') return
    // Keep keyboard focus inside the dialog.
    const items = focusable(panelRef.current)
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div
      className="no-drag fixed inset-0 z-40 flex animate-fade-in items-center justify-center bg-backdrop p-6"
      data-overlay=""
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={cn(
          'animate-pop-in overflow-hidden rounded-modal border border-line bg-menu shadow-pop outline-none',
          className
        )}
      >
        {children}
      </div>
    </div>,
    document.body
  )
}

export function ConfirmDialog() {
  const request = useApp((state) => state.confirm)
  const close = useApp((state) => state.closeConfirm)
  const [busy, setBusy] = useState(false)
  if (!request) return null
  const run = async (): Promise<void> => {
    setBusy(true)
    try {
      await request.onConfirm()
    } finally {
      setBusy(false)
      close()
    }
  }
  return (
    <Modal onClose={close} className="w-full max-w-sm" labelledBy="confirm-title">
      <div className="p-5">
        <h2 id="confirm-title" className="text-title font-semibold">
          {request.title}
        </h2>
        <p className="mt-2 text-ui leading-relaxed text-muted">{request.message}</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={close} data-autofocus={request.danger ? true : undefined}>
            Cancel
          </Button>
          <Button variant={request.danger ? 'danger' : 'primary'} loading={busy} onClick={() => void run()} data-autofocus={request.danger ? undefined : true}>
            {request.confirmLabel}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

/* ───────────── Toasts ───────────── */

export function Toasts() {
  const toasts = useApp((state) => state.toasts)
  const dismiss = useApp((state) => state.dismissToast)
  return createPortal(
    <div className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-88 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className="pointer-events-auto flex animate-rise-in items-start gap-2.5 rounded-menu border border-line bg-menu p-3 shadow-pop"
        >
          <span className={cn('mt-0.5 shrink-0', toast.kind === 'error' ? 'text-danger' : toast.kind === 'success' ? 'text-ok' : 'text-muted')}>
            {toast.kind === 'error' ? <TriangleExclamationPoint className="size-4" /> : toast.kind === 'success' ? <Check className="size-4" /> : <Info className="size-4" />}
          </span>
          <p className="selectable min-w-0 flex-1 text-ui leading-snug break-words">{toast.message}</p>
          <button type="button" aria-label="Dismiss notification" onClick={() => dismiss(toast.id)} className="flex size-6 shrink-0 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg">
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>,
    document.body
  )
}

/* ───────────── Resizer ───────────── */

interface ResizerProps {
  /** `vertical` separates side-by-side panes (drag left/right); `horizontal` stacks them (drag up/down). */
  orientation: 'vertical' | 'horizontal'
  label: string
  /** Called during a drag with the pointer's distance from where the drag began. */
  onDrag: (delta: number) => void
  /** Called once when a drag (or a key press) is done, to save the result. */
  onCommit: () => void
  /** One keyboard step: -1 for left/up, 1 for right/down. */
  onStep: (direction: -1 | 1) => void
  /** Double-click restores the default size. */
  onReset?: () => void
  value: number
  min: number
  max: number
  className?: string
}

/**
 * A draggable divider between two panes, operable with the keyboard as an ARIA
 * window splitter. The pane owning the size applies it; this only reports the
 * gesture, so live dragging never writes settings until the drag ends.
 */
export function Resizer({ orientation, label, onDrag, onCommit, onStep, onReset, value, min, max, className }: ResizerProps) {
  const [dragging, setDragging] = useState(false)
  const start = useRef(0)
  const handlers = useRef({ onDrag, onCommit })
  handlers.current = { onDrag, onCommit }

  useEffect(() => {
    if (!dragging) return
    const vertical = orientation === 'vertical'
    const onMove = (event: PointerEvent): void => handlers.current.onDrag((vertical ? event.clientX : event.clientY) - start.current)
    const onUp = (): void => {
      setDragging(false)
      handlers.current.onCommit()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    document.body.style.cursor = vertical ? 'col-resize' : 'row-resize'
    // Iframes and editors under the pointer would otherwise swallow the move events.
    document.body.dataset.resizing = 'true'
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      document.body.style.cursor = ''
      delete document.body.dataset.resizing
    }
  }, [dragging, orientation])

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        start.current = orientation === 'vertical' ? event.clientX : event.clientY
        setDragging(true)
      }}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        const back = orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp'
        const forward = orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown'
        if (event.key !== back && event.key !== forward) return
        event.preventDefault()
        onStep(event.key === back ? -1 : 1)
      }}
      className={cn(
        'no-drag group/resizer relative z-20 shrink-0',
        orientation === 'vertical' ? '-mx-[3px] w-[7px] cursor-col-resize' : '-my-[3px] h-[7px] cursor-row-resize',
        className
      )}
    >
      <span
        className={cn(
          'pointer-events-none absolute bg-transparent transition-colors duration-150 group-hover/resizer:bg-accent/50 group-focus-visible/resizer:bg-accent',
          orientation === 'vertical' ? 'inset-y-0 left-[3px] w-px' : 'inset-x-0 top-[3px] h-px',
          dragging && 'bg-accent'
        )}
      />
    </div>
  )
}

/** Keeps a pane size that follows a drag live and is saved when the drag ends. */
export function useDragSize(saved: number, clamp: (value: number) => number, save: (value: number) => void) {
  const [live, setLive] = useState<number | null>(null)
  const origin = useRef(saved)
  const value = live ?? saved
  return {
    value,
    drag(delta: number, sign: 1 | -1 = 1) {
      if (live === null) origin.current = saved
      setLive(clamp(origin.current + sign * delta))
    },
    commit() {
      if (live !== null) save(live)
      setLive(null)
    },
    step(next: number) {
      save(clamp(next))
    }
  }
}

/** Whether a media query matches, kept current as the window changes. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = (): void => setMatches(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])
  return matches
}

/** The window's inner width, kept current as it is resized. */
export function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const update = (): void => setWidth(window.innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return width
}

/* ───────────── Brand ───────────── */

/**
 * The brand artwork is drawn as a mask over the current text colour, so each mark follows the
 * theme while the SVG files in `assets/brand` stay the single source of the artwork. Forced-colors
 * mode would repaint the background (and with it the mark) to the canvas colour, so it keeps the
 * system text colour there instead.
 */
function BrandMark({ src, className, label }: { src: string; className?: string; label?: string }) {
  return (
    <span
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn('inline-block shrink-0 bg-current forced-color-adjust-none forced-colors:bg-[CanvasText]', className)}
      style={{ maskImage: `url("${src}")`, maskSize: 'contain', maskRepeat: 'no-repeat', maskPosition: 'center' }}
    />
  )
}

/** The Roar symbol. Size it with a square `size-*` class; it is decorative unless given a label. */
export function BrandSymbol({ className, label }: { className?: string; label?: string }) {
  return <BrandMark src={brandSymbol} className={cn('aspect-square', className)} label={label} />
}

/** The Roar wordmark. Size it by height (`h-*`); the width follows the artwork's proportions. */
export function BrandWordmark({ className, label }: { className?: string; label?: string }) {
  return <BrandMark src={brandWordmark} className={cn('aspect-[1292/309]', className)} label={label} />
}
