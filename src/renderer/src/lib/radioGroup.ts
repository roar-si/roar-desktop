import type { KeyboardEvent } from 'react'

/**
 * Where a key moves the selection in a radio group of `count` options, starting from `index`.
 * Right and Down go to the next option and Left and Up to the previous one, wrapping at the ends
 * as in the WAI-ARIA radio group pattern; Home and End go to the first and the last option.
 * Null for any other key, or when `index` is not an option.
 */
export function radioStep(key: string, index: number, count: number): number | null {
  if (!Number.isInteger(count) || count <= 0 || !Number.isInteger(index) || index < 0 || index >= count) return null
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (index + 1) % count
    case 'ArrowLeft':
    case 'ArrowUp':
      return (index - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

/**
 * Keyboard handling for a `role="radiogroup"` whose options are `role="radio"` buttons with a
 * roving tabindex: a navigation key focuses another option and selects it.
 */
export function onRadioGroupKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const radios = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')]
  const index = radios.indexOf(event.target as HTMLElement)
  const next = radioStep(event.key, index, radios.length)
  if (next === null) return
  event.preventDefault()
  if (next === index) return
  radios[next]?.focus()
  radios[next]?.click()
}
