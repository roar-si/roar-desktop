import { z } from 'zod'

/**
 * The integrated browser, as the main process and the UI share it. Pages run
 * in the main process (an embedded Chromium view, or the user's own Chrome
 * attached over the DevTools protocol); the UI shows them and sends input.
 */

/**
 * Which browser and profile the browser pane and the agent use.
 * - `roar`: an embedded browser with Roar's own persistent profile (cookies,
 *   storage and sign-ins persist; nothing is shared with any other browser).
 * - `private`: an embedded browser whose profile lives in memory and is gone when Roar quits.
 * - `extension`: the user's own Chrome (or Edge, Brave…), with their real profile and
 *   sign-ins, driven through the Roar extension and its native-messaging bridge. The
 *   user installs the extension once from Roar's settings; every tab Roar touches is
 *   mirrored into the pane and Chrome shows that it is being controlled.
 */
export const browserProfileSchema = z.enum(['roar', 'private', 'extension'])
export type BrowserProfile = z.infer<typeof browserProfileSchema>

/** When the agent's browser actions wait for the user's approval. */
export const browserApprovalSchema = z.enum(['sensitive', 'always'])
export type BrowserApproval = z.infer<typeof browserApprovalSchema>

export const viewportSchema = z.object({
  /** `fill`: the page takes the pane's size. */
  preset: z.enum(['fill', 'desktop', 'laptop', 'tablet', 'mobile', 'custom']),
  width: z.number().int().min(200).max(4000),
  height: z.number().int().min(200).max(4000)
})
export type Viewport = z.infer<typeof viewportSchema>

export const VIEWPORT_PRESETS: Record<Exclude<Viewport['preset'], 'fill' | 'custom'>, { width: number; height: number; mobile: boolean; label: string }> = {
  desktop: { width: 1440, height: 900, mobile: false, label: 'Desktop 1440×900' },
  laptop: { width: 1280, height: 800, mobile: false, label: 'Laptop 1280×800' },
  tablet: { width: 820, height: 1180, mobile: true, label: 'Tablet 820×1180' },
  mobile: { width: 390, height: 844, mobile: true, label: 'Phone 390×844' }
}

export interface BrowserTabInfo {
  id: string
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  /** Unread console errors and uncaught exceptions. */
  errors: number
  /** Requests that failed or answered 4xx/5xx. */
  failedRequests: number
  /** Opened by the agent (shown with a marker). */
  agent: boolean
  /**
   * The page is waiting for the user: a sign-in, or a bot check the agent must
   * not fill in or solve. The user finishes it in the browser, then continues.
   */
  paused?: 'login' | 'captcha'
}

export type BrowserConnection =
  | { state: 'idle' }
  | { state: 'connecting'; detail: string }
  | { state: 'ready'; browser: string }
  | { state: 'failed'; error: string; hint?: string }

export interface BrowserState {
  profile: BrowserProfile
  connection: BrowserConnection
  tabs: BrowserTabInfo[]
  activeTab: string | null
  viewport: Viewport
  /** The page is shown by streaming frames (an attached browser), not as an embedded view. */
  mirrored: boolean
  /** Element picking (Design Mode) is on in the active tab. */
  picking: boolean
  /** CSS rules applied to the active tab for experiments; removed on Reset or navigation. */
  cssExperiments: number
}

export interface ConsoleEntry {
  seq: number
  time: number
  level: 'error' | 'warning' | 'info' | 'log' | 'debug'
  /** `console` (console API), `exception` (uncaught), `network`, `browser` (interventions, CSP, deprecations…). */
  source: 'console' | 'exception' | 'network' | 'browser'
  text: string
  url?: string
  line?: number
  /** A few frames of the stack, "fn (url:line:col)". */
  stack?: string[]
}

export interface NetworkEntry {
  id: string
  seq: number
  method: string
  url: string
  /** Document, Script, XHR, Fetch, Image, Stylesheet, WebSocket… */
  type: string
  status?: number
  statusText?: string
  mimeType?: string
  /** Total time from sending the request to the last byte, when it finished. */
  durationMs?: number
  /** Bytes received over the network. */
  size?: number
  failed?: string
  fromCache?: boolean
  startedAt: number
  /** This hop was redirected to the next entry. */
  redirected?: boolean
}

export interface NetworkDetail extends NetworkEntry {
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  /** The request body (form or JSON), bounded. */
  requestBody?: string
  remoteAddress?: string
  protocol?: string
  /** Phases in milliseconds, as DevTools shows them. */
  timing?: { blocked?: number; dns?: number; connect?: number; tls?: number; send?: number; wait?: number; receive?: number }
  initiator?: string
}

/** A page element, as Design Mode and the agent see it. */
export interface ElementInfo {
  /** A selector that finds the element again. */
  selector: string
  tag: string
  id?: string
  classes: string[]
  /** Attributes other than id, class and style, bounded. */
  attributes: Record<string, string>
  role?: string
  name?: string
  /** Its first 200 characters of visible text. */
  text: string
  box: { x: number; y: number; width: number; height: number }
  styles: Record<string, string>
  /** Component names from React, Vue or Svelte development builds, innermost first. */
  components: string[]
  /** Where the element is defined in source, when a framework or the workspace says so. */
  source?: SourceLocation[]
}

export interface SourceLocation {
  file: string
  line?: number
  column?: number
  /** How it was found: framework debug metadata, or matching the element's identifiers in the workspace. */
  via: 'react' | 'vue' | 'svelte' | 'workspace'
  /** The text that matched, for workspace matches. */
  match?: string
}

/** A screenshot taken in the browser, shown beside the agent's work. */
export interface BrowserCapture {
  path: string
  url: string
  width: number
  height: number
  takenAt: number
}

export type BrowserEvent =
  | { type: 'state'; state: BrowserState }
  | { type: 'frame'; tabId: string; data: string; width: number; height: number }
  | { type: 'console'; tabId: string; entries: ConsoleEntry[] }
  | { type: 'network'; tabId: string; entries: NetworkEntry[] }
  | { type: 'picked'; tabId: string; element: ElementInfo; additive: boolean }
  /**
   * A key pressed while a page had the keyboard that belongs to Roar:
   * `focus-address`, `new-tab`, `close-tab`, `find`, or `app:<chord>` for a
   * workbench shortcut (`app:k`, `app:shift+r`…).
   */
  | { type: 'key'; key: string; tabId: string }
  /** The agent started using the browser: the pane should be shown. */
  | { type: 'reveal' }

/** Input the UI forwards to a mirrored page, in frame coordinates. */
export const browserInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('mouse'),
    type: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved']),
    x: z.number(),
    y: z.number(),
    button: z.enum(['none', 'left', 'middle', 'right']),
    clickCount: z.number().int().min(0).max(3),
    modifiers: z.number().int().min(0).max(15)
  }),
  z.object({ kind: z.literal('wheel'), x: z.number(), y: z.number(), deltaX: z.number(), deltaY: z.number(), modifiers: z.number().int().min(0).max(15) }),
  z.object({
    kind: z.literal('key'),
    type: z.enum(['keyDown', 'keyUp']),
    key: z.string().max(32),
    code: z.string().max(32),
    text: z.string().max(8).optional(),
    keyCode: z.number().int().min(0).max(255),
    modifiers: z.number().int().min(0).max(15)
  }),
  z.object({ kind: z.literal('text'), text: z.string().max(10_000) })
])
export type BrowserInput = z.infer<typeof browserInputSchema>
