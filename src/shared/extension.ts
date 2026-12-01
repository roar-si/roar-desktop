import { z } from 'zod'

/**
 * The Roar extension bridge: how the Roar extension in the user's browser,
 * the `roar-bridge` native-messaging host, and Roar talk.
 *
 * One transport carries all of it: Chrome's native-messaging framing (a
 * little-endian uint32 length followed by UTF-8 JSON) between the extension
 * and the host, and the same framing between the host and Roar over a local
 * pipe or socket. The host relays bytes; everything here is JSON.
 *
 * Connection lifecycle: the host connects to Roar and sends `host-hello`
 * (origin Chrome reported, token from Roar's discovery file); Roar answers
 * `host-welcome` or closes with `host-bye`. From then on every frame is an
 * `ExtensionToApp` or `AppToExtension` message. The extension sends `hello`
 * as its first message whenever the native port opens.
 */

export const EXTENSION_PROTOCOL_VERSION = 1

/**
 * The extension's pinned identity. The single source of truth is the `key` in
 * `extension/manifest.json`: Chrome derives the ID as the SHA-256 of that
 * public key, first 16 bytes, each hex digit mapped 0-f to a-p. Keep these in
 * step; `tests/unit/extension-protocol.test.ts` derives it and fails otherwise.
 */
export const EXTENSION_ID = 'eoddaabikhiiemijnacaoacllioapeha'
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}/`
/** The native-messaging host name, shared by the manifest and the extension. */
export const NATIVE_HOST_NAME = 'app.roar.bridge'

/** A tab in the user's browser, as the extension reports it. */
export interface ExtensionTabInfo {
  /** Chrome's tab id. */
  id: number
  url: string
  title: string
  /** The tab the person is looking at. */
  active: boolean
}

export const extensionTabSchema = z.object({
  id: z.number().int().min(0),
  url: z.string().max(4096),
  title: z.string().max(2048),
  active: z.boolean()
})

/** Extension → Roar. */
export type ExtensionToApp =
  | { type: 'hello'; protocol: number; extensionVersion: string; userAgent: string; grantedOrigins: string[] }
  | { type: 'tabs'; tabs: ExtensionTabInfo[] }
  | { type: 'granted'; origins: string[] }
  | { type: 'tabs.created'; id: string; tabId: number }
  | { type: 'tabs.create.err'; id: string; error: string }
  | { type: 'cdp.attached'; id: string; tabId: number }
  | { type: 'cdp.attach.err'; id: string; error: string }
  | { type: 'cdp.result'; id: string; result: Record<string, unknown> }
  | { type: 'cdp.error'; id: string; error: string }
  | { type: 'cdp.event'; tabId: number; method: string; params: Record<string, unknown> }
  | { type: 'cdp.detached'; tabId: number; reason: string }
  /** Sent by the `roar-bridge` host itself when setup is wrong; the extension shows it. */
  | { type: 'bridge.error'; error: string }

export const extensionToAppSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocol: z.number().int(),
    extensionVersion: z.string().min(1).max(64),
    userAgent: z.string().max(512),
    grantedOrigins: z.array(z.string().max(2048)).max(256)
  }),
  z.object({ type: z.literal('tabs'), tabs: z.array(extensionTabSchema).max(500) }),
  z.object({ type: z.literal('granted'), origins: z.array(z.string().max(2048)).max(256) }),
  z.object({ type: z.literal('tabs.created'), id: z.string().min(1).max(64), tabId: z.number().int().min(0) }),
  z.object({ type: z.literal('tabs.create.err'), id: z.string().min(1).max(64), error: z.string().max(2000) }),
  z.object({ type: z.literal('cdp.attached'), id: z.string().min(1).max(64), tabId: z.number().int().min(0) }),
  z.object({ type: z.literal('cdp.attach.err'), id: z.string().min(1).max(64), error: z.string().max(2000) }),
  z.object({ type: z.literal('cdp.result'), id: z.string().min(1).max(64), result: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('cdp.error'), id: z.string().min(1).max(64), error: z.string().max(2000) }),
  z.object({
    type: z.literal('cdp.event'),
    tabId: z.number().int().min(0),
    method: z.string().max(128),
    params: z.record(z.string(), z.unknown())
  }),
  z.object({ type: z.literal('cdp.detached'), tabId: z.number().int().min(0), reason: z.string().max(200) }),
  z.object({ type: z.literal('bridge.error'), error: z.string().max(2000) })
])

/** Roar → extension. */
export type AppToExtension =
  | { type: 'hello'; protocol: number; appVersion: string }
  | { type: 'tabs.refresh' }
  | { type: 'tabs.create'; id: string; url: string; background: boolean }
  | { type: 'tabs.close'; tabId: number }
  | { type: 'cdp.attach'; id: string; tabId: number }
  | { type: 'cdp.command'; id: string; tabId: number; method: string; params?: Record<string, unknown> }
  | { type: 'cdp.detach'; tabId: number }

/** Host → Roar, the first frame on the bridge connection. */
export interface BridgeHostHello {
  type: 'host-hello'
  protocol: number
  hostVersion?: string
  origin: string
  token?: string
  pid?: number
}

export const bridgeHostHelloSchema = z.object({
  type: z.literal('host-hello'),
  protocol: z.number().int(),
  hostVersion: z.string().max(64).optional(),
  origin: z.string().max(512),
  token: z.string().max(256).optional(),
  pid: z.number().int().optional()
})

/** Roar → host, answering the handshake. */
export type BridgeHostReply =
  | { type: 'host-welcome'; protocol: number; appVersion: string }
  | { type: 'host-bye'; error: string }

/** What Roar records so the host can find it (written to `<userData>/bridge.json`). */
export interface BridgeDiscovery {
  version: number
  endpoint: string
  token: string
  pid?: number
  appVersion?: string
}

/** What one browser got from "Set up Roar in Chrome". */
export interface ExtensionInstall {
  browser: string
  ok: boolean
  detail?: string
}

export interface ExtensionSetupReport {
  manifestPath: string
  extensionPath: string
  hostPath: string
  installs: ExtensionInstall[]
}

/** The bridge's state, for Settings → Browser and the browser pane. */
export interface ExtensionBridgeStatus {
  listening: boolean
  /** The live extension connection, when a browser with the extension is running. */
  extension: { version: string; browser: string; connectedAt: number } | null
  install: { staged: boolean; manifest: string | null; extension: string | null } | null
  lastError: string | null
  grantedOrigins: string[]
  tabs: ExtensionTabInfo[]
}
