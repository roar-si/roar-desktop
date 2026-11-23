import { Info, TriangleExclamationPoint, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** A settings section: one page title, then labelled groups of cards. */
export function SettingsPage({
  title,
  description,
  children,
  testId
}: {
  title: string
  description?: ReactNode
  children: ReactNode
  testId?: string
}) {
  return (
    <div className="animate-fade-in" data-testid={testId}>
      <header className="mb-7">
        <h2 className="text-title font-semibold tracking-[-0.01em] text-fg">{title}</h2>
        {description ? <p className="mt-1 max-w-[560px] text-ui leading-relaxed text-muted">{description}</p> : null}
      </header>
      <div className="flex flex-col gap-7">{children}</div>
    </div>
  )
}

export function SettingsGroup({
  label,
  action,
  children,
  className,
  setting
}: {
  label: string
  action?: ReactNode
  children: ReactNode
  className?: string
  /** Search target when the visible label carries a count or other suffix. */
  setting?: string
}) {
  return (
    <section>
      <div className="mb-2 flex min-h-5 items-center justify-between gap-3">
        <h3 data-setting-title={setting ?? label} tabIndex={-1} className="text-secondary font-normal text-muted">
          {label}
        </h3>
        {action}
      </div>
      <div className={cn('overflow-hidden rounded-settings border border-line bg-control', className)}>{children}</div>
    </section>
  )
}

/**
 * A single card row. The 61px minimum and 12px vertical padding leave room for
 * a title plus two lines of description, matching Cursor's settings density.
 */
export function SettingsRow({
  title,
  description,
  children,
  mono,
  align = 'center',
  className,
  titleClassName,
  setting
}: {
  title: string
  description?: ReactNode
  children?: ReactNode
  mono?: boolean
  align?: 'center' | 'start'
  className?: string
  titleClassName?: string
  /** Search target; defaults to the visible title. */
  setting?: string
}) {
  return (
    <div
      data-setting-title={setting ?? title}
      tabIndex={-1}
      className={cn(
        'flex min-h-[61px] items-center justify-between gap-5 border-b border-line px-3 py-3 last:border-b-0',
        align === 'start' && 'items-start',
        className
      )}
    >
      <div className="min-w-0">
        <p className={cn('text-ui text-fg', mono && 'font-mono text-secondary', titleClassName)}>{title}</p>
        {description ? <p className="mt-0.5 text-secondary leading-[1.5] text-subtle">{description}</p> : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  )
}

/** A card block for a field that needs more width than a right-hand control. */
export function SettingsField({
  title,
  description,
  children,
  htmlFor,
  className,
  setting
}: {
  title: string
  description?: ReactNode
  children: ReactNode
  htmlFor?: string
  className?: string
  setting?: string
}) {
  return (
    <div
      data-setting-title={setting ?? title}
      tabIndex={-1}
      className={cn('border-b border-line px-3 py-3 last:border-b-0', className)}
    >
      <label htmlFor={htmlFor} className="block text-ui text-fg">
        {title}
      </label>
      {/* Outside the label: links in a description must not focus the field. */}
      {description ? <div className="mt-0.5 text-secondary leading-[1.5] text-subtle">{description}</div> : null}
      <div className="mt-2.5">{children}</div>
    </div>
  )
}

/** A tinted, dismissible notice for a state the app already reports. */
export function SettingsBanner({
  title,
  children,
  tone = 'info',
  action,
  onDismiss,
  className
}: {
  title?: string
  children?: ReactNode
  tone?: 'info' | 'danger' | 'warning'
  action?: ReactNode
  onDismiss?: () => void
  className?: string
}) {
  const tint =
    tone === 'danger'
      ? 'border-danger/20 bg-danger-soft text-danger'
      : tone === 'warning'
        ? 'border-warning/20 bg-warning-soft text-warning'
        : 'border-info-line bg-info text-info-fg'
  const iconTint = tone === 'info' ? 'text-info-accent' : tone === 'danger' ? 'text-danger' : 'text-warning'
  return (
    <div role={tone === 'danger' ? 'alert' : 'status'} className={cn('flex items-start gap-3 rounded-settings border px-3.5 py-3', tint, className)}>
      <span className={cn('mt-0.5 shrink-0', iconTint)}>
        {tone === 'info' ? <Info className="size-4" /> : <TriangleExclamationPoint className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        {title ? <p className="text-ui font-medium text-fg">{title}</p> : null}
        {children ? <div className={cn('text-secondary leading-[1.5]', title && 'mt-0.5', tone === 'info' ? 'text-muted' : 'opacity-90')}>{children}</div> : null}
      </div>
      {action ? <div className="shrink-0 pt-0.5">{action}</div> : null}
      {onDismiss ? (
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="-mr-1 -mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  )
}

/** A quiet explanatory block for text that is not a state notice. */
export function SettingsNote({ title, children, setting }: { title?: string; children: ReactNode; setting?: string }) {
  return (
    <div
      data-setting-title={setting ?? title}
      tabIndex={-1}
      className="border-b border-line px-3 py-3 text-secondary leading-[1.5] text-muted last:border-b-0"
    >
      {title ? <p className="mb-0.5 text-ui text-fg">{title}</p> : null}
      {children}
    </div>
  )
}

/** The muted "nothing here yet" row inside a group card. */
export function SettingsEmpty({ children }: { children: ReactNode }) {
  return <div className="px-3 py-4 text-secondary text-subtle">{children}</div>
}
