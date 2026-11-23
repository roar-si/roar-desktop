import type { SettingsTab } from '@/store/app'

/**
 * A settings section registers this while it holds unsaved edits. Every way
 * out of the section runs through `runSettingsNavigation`, so a draft can
 * never be discarded without the section's confirmation.
 */
type NavigationGuard = (proceed: () => void) => void

let guard: NavigationGuard | null = null

/** Registers the guard for the section on screen; `null` clears it. */
export function setSettingsNavigationGuard(next: NavigationGuard | null): void {
  guard = next
}

/** Runs `proceed` now, or after the user confirms discarding unsaved changes. */
export function runSettingsNavigation(proceed: () => void): void {
  if (guard) guard(proceed)
  else proceed()
}

/**
 * Opens a section. Changing sections while the current one has unsaved edits
 * asks first; staying on the same section never discards anything.
 */
export function navigateSettings(current: SettingsTab | null, next: SettingsTab, proceed: () => void): void {
  if (current === null || current === next) proceed()
  else runSettingsNavigation(proceed)
}
