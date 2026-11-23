import { describe, expect, it } from 'vitest'
import { radioStep } from '../../src/renderer/src/lib/radioGroup'

describe('radioStep', () => {
  it('moves to the next option with Right and Down, wrapping from the last to the first', () => {
    expect(radioStep('ArrowRight', 0, 3)).toBe(1)
    expect(radioStep('ArrowDown', 1, 3)).toBe(2)
    expect(radioStep('ArrowRight', 2, 3)).toBe(0)
    expect(radioStep('ArrowDown', 4, 5)).toBe(0)
  })

  it('moves to the previous option with Left and Up, wrapping from the first to the last', () => {
    expect(radioStep('ArrowLeft', 2, 3)).toBe(1)
    expect(radioStep('ArrowUp', 1, 3)).toBe(0)
    expect(radioStep('ArrowLeft', 0, 3)).toBe(2)
    expect(radioStep('ArrowUp', 0, 5)).toBe(4)
  })

  it('jumps to the ends with Home and End', () => {
    expect(radioStep('Home', 3, 4)).toBe(0)
    expect(radioStep('End', 0, 4)).toBe(3)
  })

  it('stays put in a group of one', () => {
    for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End']) expect(radioStep(key, 0, 1)).toBe(0)
  })

  it('ignores other keys, and positions that are not an option', () => {
    for (const key of ['Enter', ' ', 'Tab', 'a', 'PageDown']) expect(radioStep(key, 0, 3)).toBeNull()
    expect(radioStep('ArrowRight', -1, 3)).toBeNull()
    expect(radioStep('ArrowRight', 3, 3)).toBeNull()
    expect(radioStep('ArrowRight', 0, 0)).toBeNull()
    expect(radioStep('ArrowRight', 0.5, 3)).toBeNull()
    expect(radioStep('ArrowRight', 0, Number.NaN)).toBeNull()
  })
})
