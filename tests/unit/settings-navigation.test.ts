import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  navigateSettings,
  runSettingsNavigation,
  setSettingsNavigationGuard
} from '../../src/renderer/src/components/settings/unsaved'

afterEach(() => {
  setSettingsNavigationGuard(null)
})

describe('settings navigation guard', () => {
  it('runs navigation immediately when no section has unsaved changes', () => {
    const proceed = vi.fn()
    runSettingsNavigation(proceed)
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it('holds navigation until the guard confirms', () => {
    let release = (): void => {}
    setSettingsNavigationGuard((proceed) => {
      release = proceed
    })
    const proceed = vi.fn()
    runSettingsNavigation(proceed)
    expect(proceed).not.toHaveBeenCalled()
    release()
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it('drops navigation when the guard declines', () => {
    setSettingsNavigationGuard(() => undefined)
    const proceed = vi.fn()
    runSettingsNavigation(proceed)
    expect(proceed).not.toHaveBeenCalled()
  })

  it('runs immediately again once the section unmounts', () => {
    setSettingsNavigationGuard(() => undefined)
    setSettingsNavigationGuard(null)
    const proceed = vi.fn()
    runSettingsNavigation(proceed)
    expect(proceed).toHaveBeenCalledTimes(1)
  })

  it('never asks when Settings is closed or the section stays the same', () => {
    const guard = vi.fn()
    setSettingsNavigationGuard(guard)
    const fromClosed = vi.fn()
    navigateSettings(null, 'general', fromClosed)
    const sameSection = vi.fn()
    navigateSettings('providers', 'providers', sameSection)
    expect(guard).not.toHaveBeenCalled()
    expect(fromClosed).toHaveBeenCalledTimes(1)
    expect(sameSection).toHaveBeenCalledTimes(1)
  })

  it('asks before leaving a section for another one', () => {
    let release = (): void => {}
    setSettingsNavigationGuard((proceed) => {
      release = proceed
    })
    const proceed = vi.fn()
    navigateSettings('providers', 'general', proceed)
    expect(proceed).not.toHaveBeenCalled()
    release()
    expect(proceed).toHaveBeenCalledTimes(1)
  })
})
