import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EXTENSION_ID,
  EXTENSION_ORIGIN,
  EXTENSION_PROTOCOL_VERSION,
  extensionToAppSchema,
  bridgeHostHelloSchema
} from '../../src/shared/extension'

/** Chrome's rule: SHA-256 of the DER public key, first 16 bytes, hex digits mapped 0-f to a-p. */
function idFromManifestKey(): string {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'extension', 'manifest.json'), 'utf8')) as { key: string }
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest()
  let id = ''
  for (let index = 0; index < 16; index++) {
    id += String.fromCharCode(97 + (digest[index]! >> 4))
    id += String.fromCharCode(97 + (digest[index]! & 0xf))
  }
  return id
}

describe('extension identity', () => {
  it('is the 32-character ID Chrome derives from the committed manifest key', () => {
    expect(EXTENSION_ID).toBe(idFromManifestKey())
    expect(EXTENSION_ID).toMatch(/^[a-p]{32}$/)
    expect(EXTENSION_ORIGIN).toBe(`chrome-extension://${EXTENSION_ID}/`)
  })
})

describe('extension protocol schemas', () => {
  it('accepts the messages each side sends', () => {
    const fromExtension = [
      { type: 'hello', protocol: EXTENSION_PROTOCOL_VERSION, extensionVersion: '1.0.0', userAgent: 'Mozilla/5.0 Chrome/140.0.0.0', grantedOrigins: ['https://example.com/*'] },
      { type: 'tabs', tabs: [{ id: 3, url: 'https://example.com/', title: 'Example', active: true }] },
      { type: 'granted', origins: ['http://*/*', 'https://*/*'] },
      { type: 'tabs.created', id: 't1', tabId: 9 },
      { type: 'cdp.attached', id: 'a1', tabId: 3 },
      { type: 'cdp.result', id: 'c1', result: { title: 'Example' } },
      { type: 'cdp.event', tabId: 3, method: 'Page.frameNavigated', params: { frame: { id: 'F' } } },
      { type: 'cdp.detached', tabId: 3, reason: 'canceled_by_user' },
      { type: 'bridge.error', error: 'Roar is not running' }
    ]
    for (const message of fromExtension) expect(extensionToAppSchema.safeParse(message).success).toBe(true)

    const hostHello = { type: 'host-hello', protocol: 1, hostVersion: '1.0.0', origin: EXTENSION_ORIGIN, token: 'tok', pid: 123 }
    expect(bridgeHostHelloSchema.safeParse(hostHello).success).toBe(true)
  })

  it('rejects junk and out-of-range values', () => {
    expect(extensionToAppSchema.safeParse({ type: 'nonsense' }).success).toBe(false)
    expect(extensionToAppSchema.safeParse({ type: 'tabs', tabs: [{ id: -1, url: '', title: '', active: true }] }).success).toBe(false)
    expect(extensionToAppSchema.safeParse({ type: 'tabs', tabs: 'all' }).success).toBe(false)
    expect(extensionToAppSchema.safeParse({ type: 'cdp.result', id: '', result: {} }).success).toBe(false)
    expect(bridgeHostHelloSchema.safeParse({ type: 'host-bye', error: 'x' }).success).toBe(false)
    expect(bridgeHostHelloSchema.safeParse({ type: 'host-hello', protocol: 1, origin: 7 }).success).toBe(false)
  })

  it('carries errors as plain strings so a reason survives the relay', () => {
    const parsed = extensionToAppSchema.parse({ type: 'cdp.attach.err', id: 'a1', error: 'Cannot attach to this target' })
    if (parsed.type !== 'cdp.attach.err') throw new Error('wrong arm')
    expect(parsed.error).toBe('Cannot attach to this target')
  })
})
