import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'

import type { AppUpdateState } from '../../src/shared/ipc'
import { Updater, type UpdaterLike } from '../../src/main/updater'

const silent = { debug() {}, info() {}, warn() {}, error() {} }

class FakeUpdater extends EventEmitter implements UpdaterLike {
  autoDownload = false
  autoInstallOnAppQuit = false
  logger: unknown = null
  checks = 0
  installs: Array<[boolean | undefined, boolean | undefined]> = []
  next: () => Promise<unknown> = async () => undefined
  async checkForUpdates(): Promise<unknown> {
    this.checks++
    return this.next()
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.installs.push([isSilent, isForceRunAfter])
  }
}

function make(options: { packaged?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const fake = new FakeUpdater()
  const states: AppUpdateState[] = []
  const updater = new Updater({
    updater: fake,
    packaged: options.packaged ?? true,
    env: options.env ?? {},
    log: silent,
    currentVersion: '1.0.0',
    emit: (state) => states.push(state),
    intervalMs: 60_000
  })
  return { fake, states, updater }
}

describe('application updates', () => {
  it('stays off in a development build and says why', () => {
    const { fake, updater } = make({ packaged: false })
    updater.start()
    expect(updater.state()).toMatchObject({ state: 'disabled', error: expect.stringMatching(/installed builds/) })
    expect(fake.checks).toBe(0)
    updater.dispose()
  })

  it('stays off when a deployment manages updates', () => {
    const { fake, updater } = make({ env: { ROAR_DISABLE_UPDATES: '1' } })
    updater.start()
    expect(updater.state()).toMatchObject({ state: 'disabled', error: expect.stringMatching(/ROAR_DISABLE_UPDATES/) })
    expect(fake.checks).toBe(0)
    updater.dispose()
  })

  it('downloads automatically, installs on quit, and reports each step', async () => {
    const { fake, states, updater } = make()
    updater.start()
    expect(fake.autoDownload).toBe(true)
    expect(fake.autoInstallOnAppQuit).toBe(true)
    expect(fake.checks).toBe(1)
    fake.emit('checking-for-update')
    fake.emit('update-available', { version: '1.1.0' })
    fake.emit('download-progress', { percent: 41.6 })
    expect(updater.state()).toMatchObject({ state: 'downloading', version: '1.1.0', progress: 42 })
    expect(() => updater.install()).toThrow(/No update has been downloaded/)
    fake.emit('update-downloaded', { version: '1.1.0' })
    expect(updater.state()).toMatchObject({ state: 'ready', version: '1.1.0', progress: 100 })
    // A ready update is not checked over.
    await updater.check()
    expect(fake.checks).toBe(1)
    updater.install()
    expect(fake.installs).toEqual([[false, true]])
    expect(states.map((state) => state.state)).toEqual(['checking', 'downloading', 'downloading', 'ready'])
    updater.dispose()
  })

  it('reports a failed check and recovers on the next one', async () => {
    const { fake, updater } = make()
    fake.next = async () => {
      throw new Error('net::ERR_INTERNET_DISCONNECTED')
    }
    updater.start()
    await new Promise((resolve) => setImmediate(resolve))
    expect(updater.state()).toMatchObject({ state: 'error', error: 'net::ERR_INTERNET_DISCONNECTED' })
    fake.next = async () => {
      fake.emit('update-not-available', { version: '1.0.0' })
    }
    expect(await updater.check()).toMatchObject({ state: 'current', error: null })
    updater.dispose()
  })

  it('runs one check at a time', async () => {
    const { fake, updater } = make()
    let release: () => void = () => undefined
    fake.next = () => new Promise<void>((resolve) => (release = resolve))
    const first = updater.check()
    const second = updater.check()
    expect(fake.checks).toBe(1)
    release()
    await Promise.all([first, second])
    updater.dispose()
  })
})
