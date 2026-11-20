import { describe, expect, it } from 'vitest'
import { holdQuitForCleanup, type QuitSource } from '../../src/main/shutdown'

/** A stand-in for Electron's app: records quits and lets the test send quit requests. */
function fakeApp(): QuitSource & { request(): boolean; quits: number } {
  let listener: ((event: { preventDefault(): void }) => void) | null = null
  const app = {
    quits: 0,
    on(_event: 'before-quit', next: (event: { preventDefault(): void }) => void) {
      listener = next
      return app
    },
    quit() {
      app.quits++
      app.request()
    },
    /** Sends a quit request; returns whether it was held. */
    request(): boolean {
      let held = false
      listener?.({ preventDefault: () => (held = true) })
      return held
    }
  }
  return app
}

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('quitting', () => {
  it('holds the quit until cleanup has finished, runs cleanup once, then quits for real', async () => {
    const app = fakeApp()
    let finish = (): void => {}
    let runs = 0
    holdQuitForCleanup(app, () => {
      runs++
      return new Promise<void>((resolve) => (finish = resolve))
    }, 5000, () => {})
    expect(app.request()).toBe(true)
    expect(app.request()).toBe(true) // A second request while cleaning up is held as well.
    await tick(20)
    expect(runs).toBe(1)
    expect(app.quits).toBe(0)
    finish()
    await tick()
    expect(app.quits).toBe(1)
    expect(app.request()).toBe(false) // After cleanup, quitting goes ahead.
  })

  it('quits after the time limit when cleanup does not finish, and after a cleanup error', async () => {
    const stuck = fakeApp()
    holdQuitForCleanup(stuck, () => new Promise<void>(() => {}), 50, () => {})
    stuck.request()
    await tick(120)
    expect(stuck.quits).toBe(1)

    const failing = fakeApp()
    const errors: unknown[] = []
    holdQuitForCleanup(failing, async () => {
      throw new Error('could not close')
    }, 5000, (error) => errors.push(error))
    failing.request()
    await tick(20)
    expect(failing.quits).toBe(1)
    expect(errors).toHaveLength(1)
  })
})
