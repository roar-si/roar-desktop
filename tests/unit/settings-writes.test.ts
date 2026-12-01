import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../../src/shared/schemas'

/**
 * Regression: a rapid slider sends several settings patches at once. A save
 * that resolves late must not echo its own older snapshot over the newer
 * optimistic state — the onboarding text-size step ended one press behind
 * exactly that way, with an earlier save's echo snapping the control back.
 */

type AppStoreModule = typeof import('../../src/renderer/src/store/app')

let useApp: AppStoreModule['useApp']
const writes: Array<Record<string, unknown>> = []
let holdNextWrite = false
let releaseHeld: (() => void) | null = null

beforeEach(async () => {
  writes.length = 0
  holdNextWrite = false
  releaseHeld = null
  vi.stubGlobal('window', {
    roar: {
      log: () => {},
      settings: {
        update: async (patch: Record<string, unknown>) => {
          writes.push(patch)
          if (holdNextWrite) {
            holdNextWrite = false
            await new Promise<void>((resolve) => {
              releaseHeld = resolve
            })
          }
          return { ...DEFAULT_SETTINGS, ...patch }
        }
      }
    },
    setTimeout: (handler: () => void, delay?: number) => setTimeout(handler, delay),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    requestAnimationFrame: (handler: () => void) => {
      handler()
      return 1
    },
    cancelAnimationFrame: () => {}
  })
  vi.resetModules()
  useApp = (await import('../../src/renderer/src/store/app')).useApp
  useApp.setState({ settings: { ...DEFAULT_SETTINGS } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('settings writes', () => {
  it('never applies an older save over newer optimistic state', async () => {
    holdNextWrite = true
    const first = useApp.getState().updateSettings({ fontScale: 1.05 })
    // Wait until the first write is genuinely held in the bridge before
    // issuing the newer patch behind it.
    await vi.waitFor(() => expect(releaseHeld).toBeTypeOf('function'))
    const second = useApp.getState().updateSettings({ fontScale: 1.15 })
    expect(useApp.getState().settings.fontScale).toBe(1.15)

    // The older save resolves now, carrying its older snapshot.
    releaseHeld!()
    await first
    await second

    expect(useApp.getState().settings.fontScale).toBe(1.15)
    // The writes themselves reached the bridge in the order they were made.
    expect(writes.map((write) => write.fontScale)).toEqual([1.05, 1.15])
  })

  it('saves the latest settings when the write succeeds', async () => {
    await useApp.getState().updateSettings({ fontScale: 1.15 })
    expect(useApp.getState().settings.fontScale).toBe(1.15)
    expect(writes).toEqual([{ fontScale: 1.15 }])
  })
})
