import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

/**
 * The extension's page-access rule, loaded from the shipped service worker.
 * Roar creates every new tab at about:blank before navigating it, so that one
 * page must be attachable while browser-internal pages stay refused.
 */

function loadBackground(): vm.Context {
  const noop = (): void => undefined
  const event = { addListener: noop }
  const port = { postMessage: noop, onMessage: event, onDisconnect: event }
  const chrome = {
    runtime: { connectNative: () => port, getManifest: () => ({ version: '1.0.0' }), onMessage: event, lastError: null },
    permissions: { getAll: (callback: (granted: { origins: string[] }) => void) => callback({ origins: [] }), onAdded: event, onRemoved: event },
    tabs: {
      query: (_query: unknown, callback: (tabs: unknown[]) => void) => callback([]),
      create: (_options: unknown, callback: (tab: { id: number }) => void) => callback({ id: 1 }),
      remove: (_id: number, callback: () => void) => callback(),
      onCreated: event,
      onUpdated: event,
      onRemoved: event,
      onActivated: event,
      onReplaced: event
    },
    debugger: { attach: (_target: unknown, _version: string, callback: () => void) => callback(), sendCommand: (_target: unknown, _method: string, _params: unknown, callback: (result: object) => void) => callback({}), detach: (_target: unknown, callback: () => void) => callback(), onEvent: event, onDetach: event },
    action: { setBadgeText: noop }
  }
  const context = vm.createContext({ chrome, navigator: { userAgent: 'test' }, console, setTimeout, clearTimeout, Promise })
  vm.runInContext(readFileSync(join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8'), context)
  return context
}

describe('extension page access', () => {
  it('allows the new about:blank tab but refuses browser-internal pages', () => {
    const context = loadBackground()
    const denied = (url: string): string | null => vm.runInContext(`deniedReason(${JSON.stringify(url)})`, context) as string | null
    expect(denied('')).toBeNull()
    expect(denied('about:blank')).toBeNull()
    expect(denied('https://example.com/page')).toBeNull()
    expect(denied('about:settings')).toMatch(/does not control/)
    expect(denied('chrome://settings')).toMatch(/does not control/)
    expect(denied('devtools://devtools/bundled/inspector.html')).toMatch(/does not control/)
  })
})
