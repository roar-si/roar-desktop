import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings } from '../../src/shared/schemas'

/**
 * The browser manager's lifecycle with Electron replaced by the little it
 * uses: embedded views whose debugger answers like a blank page, and sessions.
 */

const cdp = vi.hoisted(() => ({ calls: [] as Array<{ method: string; params: Record<string, unknown> }> }))

vi.mock('electron', () => {
  class FakeContents {
    url = 'about:blank'
    destroyed = false
    listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
    debugger = {
      attached: false,
      isAttached: () => this.debugger.attached,
      attach: () => {
        this.debugger.attached = true
      },
      detach: () => {
        this.debugger.attached = false
      },
      messages: [] as Array<(...args: unknown[]) => void>,
      on: (event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'message') this.debugger.messages.push(listener)
      },
      sendCommand: async (method: string, params: Record<string, unknown>) => {
        cdp.calls.push({ method, params })
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN', url: this.url } } }
        if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: this.url, title: '' }] }
        if (method === 'Page.navigate') {
          this.url = String(params['url'])
          // The page reports its navigation, as Chromium does.
          setTimeout(() => {
            for (const listener of this.debugger.messages) listener({}, 'Page.frameNavigated', { frame: { id: 'MAIN', url: this.url } })
          }, 5)
          return { frameId: 'MAIN' }
        }
        return {}
      }
    }
    loadURL = async () => undefined
    setWindowOpenHandler = () => undefined
    on = (event: string, listener: (...args: unknown[]) => void) => {
      ;(this.listeners[event] ??= []).push(listener)
    }
    once = this.on
    isDestroyed = () => this.destroyed
    close = () => {
      this.destroyed = true
    }
    openDevTools = () => undefined
  }
  class WebContentsView {
    webContents = new FakeContents()
    setBackgroundColor() {}
    setVisible() {}
    setBounds() {}
  }
  const session = {
    fromPartition: () => ({
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      getUserAgent: () => 'Mozilla/5.0 Chrome/140 Electron/45.0.0 roar/1.0.0',
      setUserAgent: () => undefined,
      setProxy: async () => undefined,
      setCertificateVerifyProc: () => undefined,
      webRequest: { onBeforeRequest: () => undefined },
      on: () => undefined,
      clearStorageData: async () => undefined,
      clearCache: async () => undefined
    })
  }
  return { WebContentsView, session, default: { WebContentsView, session } }
})

const { BrowserManager } = await import('../../src/main/browser/manager')

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const window = { isDestroyed: () => false, contentView: { addChildView: () => undefined, removeChildView: () => undefined }, webContents: { getZoomFactor: () => 1 } }

let dir = ''
let settings: AppSettings

function manager() {
  return new BrowserManager({ dataDir: dir, log: silent, fetch: globalThis.fetch, settings: () => settings, getWindow: () => window as never, emit: () => undefined })
}

function headerCalls(): Array<Record<string, string>> {
  return cdp.calls.filter((call) => call.method === 'Network.setExtraHTTPHeaders').map((call) => call.params['headers'] as Record<string, string>)
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-manager-'))
  settings = { ...DEFAULT_SETTINGS }
  cdp.calls.length = 0
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('BrowserManager', () => {
  it("keeps the saved tabs through a reset and reopens them on the next connection", async () => {
    const browser = manager()
    await browser.newTab('https://a.example/')
    await browser.newTab('https://b.example/')
    await new Promise((resolve) => setTimeout(resolve, 50))
    // A reset in the same profile (the executable or address setting changed).
    await browser.reset()
    expect(browser.state().tabs).toEqual([])
    // Closing the tabs during the reset must not overwrite the saved session a moment later.
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    const saved = JSON.parse(await readFile(join(dir, 'session.json'), 'utf8')) as { tabs: string[] }
    expect(saved.tabs).toEqual(['https://a.example/', 'https://b.example/'])
    await browser.ready()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(browser.state().tabs.map((tab) => tab.url)).toEqual(['https://a.example/', 'https://b.example/'])
    await browser.dispose()
  })

  it('tags a tab for the proxy only while the proxy runs and decrypts HTTPS', async () => {
    const browser = manager()
    const tab = await browser.newTab('https://a.example/')
    // With no proxy, a fresh tab carries no tag: the header is cleared, not set.
    expect(headerCalls().at(-1)).toEqual({})

    await browser.setNetworkProxy({ host: '127.0.0.1', port: 8899 })
    expect(headerCalls().at(-1)).toEqual({ 'x-roar-tab': tab.id })

    // Decryption off leaves CONNECT tunnels opaque, so the tag would reach the
    // site; it is removed even though the proxy still runs.
    settings = { ...settings, network: { ...settings.network, captureHttps: false } }
    await browser.setNetworkProxy({ host: '127.0.0.1', port: 8899 })
    expect(headerCalls().at(-1)).toEqual({})

    settings = { ...settings, network: { ...settings.network, captureHttps: true } }
    await browser.setNetworkProxy({ host: '127.0.0.1', port: 8899 })
    expect(headerCalls().at(-1)).toEqual({ 'x-roar-tab': tab.id })

    // Stopping the proxy clears the tag from tabs that are already open.
    await browser.setNetworkProxy(null)
    expect(headerCalls().at(-1)).toEqual({})
    await browser.dispose()
  })

  it('keeps the saved tabs when Roar quits', async () => {
    const browser = manager()
    await browser.newTab('https://c.example/')
    await new Promise((resolve) => setTimeout(resolve, 50))
    await browser.dispose()
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect((JSON.parse(await readFile(join(dir, 'session.json'), 'utf8')) as { tabs: string[] }).tabs).toEqual(['https://c.example/'])
  })

  describe('a reset while connecting', () => {
    /** A bridge whose extension never answers until the test releases it. */
    function fakeBridge() {
      let release: ((value: { version: string; browser: string }) => void) | null = null
      return {
        status: () => ({ listening: true, extension: null, install: { staged: true, manifest: 'm', extension: 'e' }, lastError: null, grantedOrigins: [], tabs: [] }),
        waitForExtension: (_timeout: number, onWait?: (detail: string) => void) => {
          onWait?.('Waiting for the Roar extension in your browser…')
          return new Promise<{ version: string; browser: string }>((resolve) => {
            release = resolve
          })
        },
        onStatus: (_listener: (status: unknown) => void) => () => undefined,
        refreshTabs: () => undefined,
        release: () => release?.({ version: '1.0.0', browser: 'Chrome 140' })
      }
    }

    it('abandons the old attempt: no stale connection, and the new profile owns the state', async () => {
      const bridge = fakeBridge()
      settings = { ...settings, browserProfile: 'extension' }
      const browser = new BrowserManager({
        dataDir: dir,
        log: silent,
        fetch: globalThis.fetch,
        settings: () => settings,
        getWindow: () => window as never,
        emit: () => undefined,
        extension: bridge as never
      })
      const attempt = browser.ready()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(browser.state().connection.state).toBe('connecting')

      settings = { ...settings, browserProfile: 'roar' }
      await browser.reset()
      bridge.release()
      await expect(attempt).rejects.toThrow(/settings changed while connecting/)
      expect(browser.state()).toMatchObject({ profile: 'roar', connection: { state: 'idle' }, mirrored: false })

      // The new profile connects normally.
      await browser.ready()
      expect(browser.state().connection.state).toBe('ready')
      await browser.dispose()
    })

    it('reports a connection that fails because no extension appeared', async () => {
      settings = { ...settings, browserProfile: 'extension' }
      const bridge = fakeBridge()
      // Nobody ever releases it: shrink the wait so the test stays quick.
      bridge.waitForExtension = async () => {
        throw new Error('No browser with the Roar extension connected.')
      }
      const browser = new BrowserManager({
        dataDir: dir,
        log: silent,
        fetch: globalThis.fetch,
        settings: () => settings,
        getWindow: () => window as never,
        emit: () => undefined,
        extension: bridge as never
      })
      await expect(browser.ready()).rejects.toThrow(/No browser with the Roar extension connected/)
      const connection = browser.state().connection
      expect(connection.state).toBe('failed')
      if (connection.state === 'failed') expect(connection.hint).toMatch(/extension/i)
      await browser.dispose()
    })
  })
})
