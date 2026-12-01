import type { BrowserInput, ConsoleEntry, ElementInfo, NetworkDetail, NetworkEntry, SourceLocation, Viewport } from '@shared/browser'
import { VIEWPORT_PRESETS } from '@shared/browser'
import { TAB_HEADER } from '@shared/network'
import { CdpError, type CdpSession } from './cdp'
import { DESCRIBE_NODE, ELEMENT_FACTS, PAUSE_FACTS, SAME_TARGET, SELECT_CONTENT, SELECT_OPTIONS } from './page'
import type { ElementFacts } from './policy'

/**
 * One browser tab, driven through the DevTools protocol. It keeps what a
 * developer reads in DevTools — the console, the network log with headers,
 * timing and bodies, the accessibility tree — in bounded buffers, and acts on
 * the page the way a person does: real mouse and keyboard input at an
 * element's position, after scrolling it into view.
 */

const MAX_CONSOLE = 1_000
const MAX_NETWORK = 1_500
const MAX_TEXT = 4_000
const NAVIGATION_TIMEOUT_MS = 30_000
const SETTLE_QUIET_MS = 350
const SETTLE_LIMIT_MS = 4_000

export class TabError extends Error {}

/** What the tab reports to whoever shows it. */
export interface TabObserver {
  changed(tab: BrowserTab): void
  console(tab: BrowserTab, entries: ConsoleEntry[]): void
  network(tab: BrowserTab, entries: NetworkEntry[]): void
  frame?(tab: BrowserTab, data: string, width: number, height: number): void
  picked?(tab: BrowserTab, element: ElementInfo): void
  closed(tab: BrowserTab, reason: string): void
}

interface NetRecord {
  entry: NetworkEntry
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  postData?: string
  remoteAddress?: string
  protocol?: string
  initiator?: string
  startMono: number
  timing?: Record<string, number>
  frameId?: string
  inflight: boolean
}

type RemoteObject = { type?: string; subtype?: string; value?: unknown; description?: string; unserializableValue?: string; preview?: { properties?: Array<{ name: string; value?: string; type?: string }>; overflow?: boolean; subtype?: string }; objectId?: string }

/** A short readable form of a value the page logged. */
export function remoteText(value: RemoteObject): string {
  if (value.unserializableValue !== undefined) return value.unserializableValue
  if (value.type === 'string') return String(value.value)
  if (value.type === 'undefined') return 'undefined'
  if (value.value !== undefined && (value.type === 'number' || value.type === 'boolean' || value.subtype === 'null')) return String(value.value)
  if (value.subtype === 'null') return 'null'
  if (value.subtype === 'error') return value.description ?? 'Error'
  const preview = value.preview
  if (preview?.properties && (value.type === 'object' || value.subtype === 'array')) {
    const array = value.subtype === 'array'
    const body = preview.properties.map((property) => (array ? (property.value ?? '') : `${property.name}: ${property.type === 'string' ? JSON.stringify(property.value ?? '') : (property.value ?? '')}`)).join(', ')
    const more = preview.overflow ? ', …' : ''
    return array ? `[${body}${more}]` : `{${body}${more}}`
  }
  return value.description ?? value.type ?? ''
}

/** printf-style console formatting: %s %d %i %f %o %O %c with the remaining arguments appended. */
export function consoleText(args: RemoteObject[]): string {
  if (args.length === 0) return ''
  const [first, ...rest] = args
  if (first?.type !== 'string' || !/%[sdifoOc]/.test(String(first.value))) return args.map(remoteText).join(' ')
  let index = 0
  const formatted = String(first.value).replace(/%[sdifoOc]/g, (token) => {
    const arg = rest[index++]
    if (!arg) return token
    if (token === '%c') return ''
    if (token === '%d' || token === '%i') return String(Math.trunc(Number(arg.value)))
    if (token === '%f') return String(Number(arg.value))
    return remoteText(arg)
  })
  return [formatted, ...rest.slice(index).map(remoteText)].join(' ')
}

function clip(text: string, limit = MAX_TEXT): string {
  return text.length > limit ? `${text.slice(0, limit)}… (${text.length - limit} more characters)` : text
}

function headerRecord(headers: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (headers && typeof headers === 'object') for (const [key, value] of Object.entries(headers)) result[key] = String(value)
  return result
}

/** Width and height of a PNG or JPEG from its header, without decoding it. */
export function imageSize(data: Buffer): { width: number; height: number } {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  // JPEG: walk the segments to the first start-of-frame marker.
  let offset = 2
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) break
    const marker = data[offset + 1]!
    const length = data.readUInt16BE(offset + 2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) }
    offset += 2 + length
  }
  return { width: 0, height: 0 }
}

/* ───────────── Keys ───────────── */

interface KeyDefinition {
  key: string
  code: string
  keyCode: number
  text?: string
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  f5: { key: 'F5', code: 'F5', keyCode: 116 }
}
const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 }

/** Parses "Enter", "a", "Control+A", "Shift+Tab" into a key and modifier bits. */
export function parseKey(chord: string): { definition: KeyDefinition; modifiers: number } {
  const parts = chord.split('+').map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) throw new TabError('No key given.')
  const name = parts.pop()!
  let modifiers = 0
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()]
    if (bit === undefined) throw new TabError(`"${part}" is not a modifier; use Control, Shift, Alt or Meta.`)
    modifiers |= bit
  }
  const named = NAMED_KEYS[name.toLowerCase()]
  if (named) return { definition: named, modifiers }
  if ([...name].length !== 1) throw new TabError(`"${name}" is not a key Roar knows. Use a single character or one of: ${Object.values(NAMED_KEYS).map((key) => key.key.trim() || 'Space').filter((value, index, list) => list.indexOf(value) === index).join(', ')}.`)
  const upper = name.toUpperCase()
  const letter = /^[A-Z]$/.test(upper)
  const digit = /^[0-9]$/.test(name)
  return {
    definition: {
      key: name,
      code: letter ? `Key${upper}` : digit ? `Digit${name}` : '',
      keyCode: letter || digit ? upper.charCodeAt(0) : 0,
      // With Control or Meta held a character is a shortcut, not text.
      ...(modifiers & 6 ? {} : { text: name })
    },
    modifiers
  }
}

/* ───────────── Accessibility snapshot ───────────── */

interface AxValue {
  value?: unknown
}
interface AxNode {
  nodeId: string
  ignored?: boolean
  role?: AxValue
  name?: AxValue
  value?: AxValue
  description?: AxValue
  properties?: Array<{ name: string; value: AxValue }>
  childIds?: string[]
  parentId?: string
  backendDOMNodeId?: number
}

const SKIPPED_ROLES = new Set(['InlineTextBox', 'LineBreak'])
const PASS_THROUGH_ROLES = new Set(['generic', 'none', 'presentation', 'GenericContainer', 'Section', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell'])
const STATE_PROPERTIES = ['checked', 'pressed', 'expanded', 'selected', 'disabled', 'required', 'invalid', 'focused', 'level', 'readonly', 'modal']

export interface Snapshot {
  text: string
  refs: Map<string, number>
  truncated: boolean
  nodes: number
}

/**
 * Renders an accessibility tree as an indented outline, one element per line:
 * `- button "Save" [disabled] [ref=e12]`. Containers without a role or name
 * are left out and their children lifted, text that only repeats its parent's
 * name is dropped, and every element that can be acted on gets a ref.
 */
export function renderAxTree(nodes: AxNode[], options: { rootBackendId?: number; maxChars: number; startRef?: number }): Snapshot {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]))
  const refs = new Map<string, number>()
  let next = options.startRef ?? 1
  const lines: string[] = []
  let length = 0
  let truncated = false
  let count = 0

  let root = nodes.find((node) => node.parentId === undefined || !byId.has(node.parentId))
  if (options.rootBackendId !== undefined) {
    root = nodes.find((node) => node.backendDOMNodeId === options.rootBackendId)
    if (!root) return { text: '', refs, truncated: false, nodes: 0 }
  }
  if (!root) return { text: '', refs, truncated: false, nodes: 0 }

  const push = (line: string): boolean => {
    if (length + line.length + 1 > options.maxChars) {
      truncated = true
      return false
    }
    lines.push(line)
    length += line.length + 1
    return true
  }

  const visit = (node: AxNode, depth: number, parentName: string): void => {
    if (truncated) return
    const role = String(node.role?.value ?? '')
    const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((child): child is AxNode => child !== undefined)
    if (SKIPPED_ROLES.has(role)) return
    const name = String(node.name?.value ?? '').replace(/\s+/g, ' ').trim()
    if (node.ignored || (PASS_THROUGH_ROLES.has(role) && name === '')) {
      for (const child of children) visit(child, depth, parentName)
      return
    }
    if (role === 'StaticText') {
      if (name !== '' && name !== parentName && !parentName.includes(name)) {
        count++
        push(`${'  '.repeat(depth)}- text: ${JSON.stringify(name.length > 300 ? `${name.slice(0, 300)}…` : name)}`)
      }
      return
    }
    count++
    const parts = [`${'  '.repeat(depth)}- ${role === 'RootWebArea' ? 'document' : role}`]
    if (name) parts.push(JSON.stringify(name.length > 200 ? `${name.slice(0, 200)}…` : name))
    const value = node.value?.value
    if (value !== undefined && value !== '' && String(value) !== name) parts.push(`value=${JSON.stringify(String(value).slice(0, 200))}`)
    for (const property of node.properties ?? []) {
      if (!STATE_PROPERTIES.includes(property.name)) continue
      const raw = property.value?.value
      if (raw === false || raw === undefined || raw === 'false') continue
      parts.push(raw === true || raw === 'true' ? `[${property.name}]` : `[${property.name}=${String(raw)}]`)
    }
    if (node.backendDOMNodeId !== undefined && role !== 'RootWebArea') {
      const ref = `e${next++}`
      refs.set(ref, node.backendDOMNodeId)
      parts.push(`[ref=${ref}]`)
    }
    if (!push(parts.join(' '))) return
    for (const child of children) visit(child, depth + 1, name)
  }
  visit(root, 0, '')
  return { text: lines.join('\n'), refs, truncated, nodes: count }
}

/* ───────────── The tab ───────────── */

export interface ActTarget {
  ref?: string
  selector?: string
}

export interface ResolvedTarget {
  backendNodeId: number
  describe: string
  /** The DOM node id, when the element was found by selector. */
  nodeId?: number
}

export class BrowserTab {
  url = 'about:blank'
  title = ''
  loading = false
  canGoBack = false
  canGoForward = false
  unreadErrors = 0
  failedRequests = 0
  /** Status of the latest main document. */
  documentStatus: number | undefined
  /** The page is waiting for the person: a sign-in, or a bot check the agent must not do. */
  paused: 'login' | 'captcha' | null = null
  private mainFrameId: string | null = null
  private consoleEntries: ConsoleEntry[] = []
  private consoleSeq = 0
  private readonly records = new Map<string, NetRecord>()
  private networkSeq = 0
  private redirectHops = new Map<string, number>()
  private refs = new Map<string, number>()
  private refGeneration = 0
  private cssSheet: string | null = null
  private cssRules: string[] = []
  private readonly sheets = new Map<string, { url: string; startLine: number }>()
  private cssEnabled = false
  private picking = false
  private screencast = false
  /** Frames of a mirrored page: when the last arrived, the last input, and the fallback poller. */
  private lastFrameAt = 0
  private pokedAt = 0
  private mirrorTimer: NodeJS.Timeout | null = null
  private polling = false
  private viewport: { width: number; height: number; mobile: boolean } | null = null
  private pendingConsole: ConsoleEntry[] = []
  private pendingNetwork = new Set<string>()
  private flushTimer: NodeJS.Timeout | null = null
  private loadWaiters: Array<() => void> = []
  private readonly unsubscribe: Array<() => void> = []
  private disposed = false
  private openDialog: { type: string; message: string } | null = null
  private dialogWaiters: Array<() => void> = []
  /** Raw headers that arrived before (or apart from) their request's main event. */
  private readonly extraRequest = new Map<string, Record<string, string>>()
  private readonly extraResponse = new Map<string, Record<string, string>>()

  constructor(
    readonly id: string,
    readonly session: CdpSession,
    private readonly observer: TabObserver,
    readonly agent: boolean
  ) {
    this.unsubscribe.push(session.on((method, params) => this.event(method, params)))
    this.unsubscribe.push(session.onClose((reason) => this.dispose(reason)))
  }

  get closed(): boolean {
    return this.disposed || this.session.closed
  }

  get cssExperiments(): number {
    return this.cssRules.length
  }

  get isPicking(): boolean {
    return this.picking
  }

  /**
   * Adds the header the proxy uses to name this tab, or removes it. The header
   * is only safe while every request travels through the proxy and is stripped
   * there; sent directly, it would tell the site which Roar tab made a request.
   */
  async setNetworkTag(enabled: boolean): Promise<void> {
    if (this.closed) return
    await this.session.send('Network.setExtraHTTPHeaders', { headers: enabled ? { [TAB_HEADER]: this.id } : {} })
  }

  /** Turns on the domains the tab records. */
  async init(): Promise<void> {
    await Promise.all([
      this.session.send('Page.enable'),
      this.session.send('Runtime.enable'),
      this.session.send('Log.enable').catch(() => undefined),
      this.session.send('Network.enable', { maxTotalBufferSize: 50_000_000, maxResourceBufferSize: 10_000_000 }),
      this.session.send('DOM.enable').catch(() => undefined)
    ])
    const tree = await this.session.send<{ frameTree: { frame: { id: string; url: string } } }>('Page.getFrameTree')
    this.mainFrameId = tree.frameTree.frame.id
    this.url = tree.frameTree.frame.url || this.url
    await this.refreshHistory()
  }

  /* ── events ── */

  private event(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const type = String(params['type'])
        if (type === 'clear') return
        const level: ConsoleEntry['level'] = type === 'error' || type === 'assert' ? 'error' : type === 'warning' ? 'warning' : type === 'info' ? 'info' : type === 'debug' ? 'debug' : 'log'
        const frames = (params['stackTrace'] as { callFrames?: Array<{ functionName: string; url: string; lineNumber: number; columnNumber: number }> } | undefined)?.callFrames ?? []
        const top = frames[0]
        this.addConsole({
          level,
          source: 'console',
          text: clip(consoleText((params['args'] as RemoteObject[]) ?? [])),
          ...(top?.url ? { url: top.url, line: top.lineNumber + 1 } : {}),
          ...(level === 'error' && frames.length > 0 ? { stack: frames.slice(0, 6).map((frame) => `${frame.functionName || '(anonymous)'} (${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`) } : {})
        })
        return
      }
      case 'Runtime.exceptionThrown': {
        const details = params['exceptionDetails'] as { text?: string; exception?: RemoteObject; url?: string; lineNumber?: number; stackTrace?: { callFrames?: Array<{ functionName: string; url: string; lineNumber: number; columnNumber: number }> } }
        const description = details.exception?.description ?? details.exception?.value
        this.addConsole({
          level: 'error',
          source: 'exception',
          text: clip(typeof description === 'string' ? description : (details.text ?? 'Uncaught exception')),
          ...(details.url ? { url: details.url, line: (details.lineNumber ?? 0) + 1 } : {}),
          ...(details.stackTrace?.callFrames?.length ? { stack: details.stackTrace.callFrames.slice(0, 6).map((frame) => `${frame.functionName || '(anonymous)'} (${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`) } : {})
        })
        return
      }
      case 'Log.entryAdded': {
        const entry = params['entry'] as { source: string; level: string; text: string; url?: string; lineNumber?: number }
        const level: ConsoleEntry['level'] = entry.level === 'error' ? 'error' : entry.level === 'warning' ? 'warning' : entry.level === 'verbose' ? 'debug' : 'info'
        this.addConsole({ level, source: entry.source === 'network' ? 'network' : 'browser', text: clip(entry.text), ...(entry.url ? { url: entry.url, ...(entry.lineNumber !== undefined ? { line: entry.lineNumber + 1 } : {}) } : {}) })
        return
      }
      case 'Network.requestWillBeSent':
        this.requestStarted(params)
        return
      case 'Network.requestWillBeSentExtraInfo': {
        // The headers as sent, including Cookie, which the main event leaves out.
        const record = this.records.get(String(params['requestId']))
        if (record) record.requestHeaders = { ...record.requestHeaders, ...headerRecord(params['headers']) }
        else this.extraRequest.set(String(params['requestId']), headerRecord(params['headers']))
        return
      }
      case 'Network.responseReceivedExtraInfo': {
        // The headers as received, including Set-Cookie, which the main event leaves out.
        const record = this.records.get(String(params['requestId']))
        const headers = headerRecord(params['headers'])
        if (record && Object.keys(record.responseHeaders).length > 0) record.responseHeaders = { ...record.responseHeaders, ...headers }
        else this.extraResponse.set(String(params['requestId']), headers)
        return
      }
      case 'Network.responseReceived': {
        const record = this.records.get(String(params['requestId']))
        if (!record) return
        const response = params['response'] as { status: number; statusText: string; headers: unknown; mimeType: string; remoteIPAddress?: string; remotePort?: number; protocol?: string; timing?: Record<string, number>; fromDiskCache?: boolean; fromServiceWorker?: boolean; fromPrefetchCache?: boolean }
        record.entry.status = response.status
        record.entry.statusText = response.statusText
        record.entry.mimeType = response.mimeType
        record.entry.fromCache = response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache || undefined
        record.responseHeaders = { ...headerRecord(response.headers), ...(this.extraResponse.get(record.entry.id) ?? {}) }
        this.extraResponse.delete(record.entry.id)
        if (response.remoteIPAddress) record.remoteAddress = `${response.remoteIPAddress}${response.remotePort ? `:${response.remotePort}` : ''}`
        record.protocol = response.protocol
        record.timing = response.timing
        if (record.entry.type === 'Document' && record.frameId === this.mainFrameId) this.documentStatus = response.status
        if (response.status >= 400) this.failedRequests++
        this.touch(record.entry.id)
        return
      }
      case 'Network.loadingFinished': {
        const record = this.records.get(String(params['requestId']))
        if (!record) return
        record.inflight = false
        record.entry.durationMs = Math.max(0, Math.round((Number(params['timestamp']) - record.startMono) * 1000))
        record.entry.size = Number(params['encodedDataLength'] ?? 0)
        this.touch(record.entry.id)
        return
      }
      case 'Network.loadingFailed': {
        const record = this.records.get(String(params['requestId']))
        if (!record) return
        record.inflight = false
        const canceled = params['canceled'] === true
        record.entry.failed = canceled ? 'canceled' : `${String(params['errorText'] ?? 'failed')}${params['blockedReason'] ? ` (blocked: ${String(params['blockedReason'])})` : ''}`
        record.entry.durationMs = Math.max(0, Math.round((Number(params['timestamp']) - record.startMono) * 1000))
        if (!canceled) this.failedRequests++
        this.touch(record.entry.id)
        return
      }
      case 'Page.frameNavigated': {
        const frame = params['frame'] as { id: string; parentId?: string; url: string; urlFragment?: string }
        if (frame.parentId) return
        this.mainFrameId = frame.id
        this.url = `${frame.url}${frame.urlFragment ?? ''}`
        // A new document: refs, experiments and the picker belong to the old one.
        this.refs.clear()
        this.refGeneration++
        this.cssSheet = null
        this.cssRules = []
        this.sheets.clear()
        this.cssEnabled = false
        this.picking = false
        void this.refreshHistory()
        this.observer.changed(this)
        return
      }
      case 'Page.navigatedWithinDocument':
        this.url = String(params['url'])
        void this.refreshHistory()
        return
      case 'Page.frameStartedLoading':
        if (params['frameId'] === this.mainFrameId) {
          this.loading = true
          this.observer.changed(this)
        }
        return
      case 'Page.frameStoppedLoading':
        if (params['frameId'] === this.mainFrameId) {
          this.loading = false
          void this.refreshHistory()
          this.resolveLoad()
        }
        return
      case 'Page.loadEventFired':
        this.resolveLoad()
        void this.refreshHistory()
        return
      case 'Page.screencastFrame': {
        void this.session.send('Page.screencastFrameAck', { sessionId: params['sessionId'] }).catch(() => undefined)
        const meta = params['metadata'] as { deviceWidth: number; deviceHeight: number }
        this.lastFrameAt = Date.now()
        this.observer.frame?.(this, String(params['data']), meta.deviceWidth, meta.deviceHeight)
        return
      }
      case 'Overlay.inspectNodeRequested': {
        const backendNodeId = Number(params['backendNodeId'])
        void this.elementInfo(backendNodeId)
          .then((element) => this.observer.picked?.(this, element))
          .catch(() => undefined)
          .finally(() => {
            // Picking stays on until it is turned off, so several elements can be chosen.
            if (this.picking) void this.setPicking(true).catch(() => undefined)
          })
        return
      }
      case 'Page.javascriptDialogOpening': {
        this.openDialog = { type: String(params['type'] ?? 'alert'), message: String(params['message'] ?? '').slice(0, 1000) }
        const waiters = this.dialogWaiters
        this.dialogWaiters = []
        for (const waiter of waiters) waiter()
        this.observer.changed(this)
        return
      }
      case 'Page.javascriptDialogClosed':
        this.openDialog = null
        this.observer.changed(this)
        return
      case 'CSS.styleSheetAdded': {
        const header = params['header'] as { styleSheetId: string; sourceURL?: string; startLine?: number; origin?: string }
        this.sheets.set(header.styleSheetId, { url: header.sourceURL || (header.origin === 'inspector' ? '(Roar experiment)' : '(inline)'), startLine: header.startLine ?? 0 })
        return
      }
      default:
        return
    }
  }

  private requestStarted(params: Record<string, unknown>): void {
    const requestId = String(params['requestId'])
    const request = params['request'] as { url: string; method: string; headers: unknown; postData?: string; hasPostData?: boolean }
    const existing = this.records.get(requestId)
    const redirect = params['redirectResponse'] as { status: number; statusText: string; headers: unknown } | undefined
    if (existing && redirect) {
      // The same request id continues after a redirect: the hop so far becomes its own entry.
      const hop = (this.redirectHops.get(requestId) ?? 0) + 1
      this.redirectHops.set(requestId, hop)
      this.records.delete(requestId)
      existing.entry.id = `${requestId}#${hop}`
      existing.entry.status = redirect.status
      existing.entry.statusText = redirect.statusText
      existing.entry.redirected = true
      existing.responseHeaders = headerRecord(redirect.headers)
      existing.inflight = false
      existing.entry.durationMs = Math.max(0, Math.round((Number(params['timestamp']) - existing.startMono) * 1000))
      this.records.set(existing.entry.id, existing)
      this.touch(existing.entry.id)
    }
    const initiator = params['initiator'] as { type?: string; url?: string; lineNumber?: number; stack?: { callFrames?: Array<{ url: string; lineNumber: number }> } } | undefined
    const frame = initiator?.stack?.callFrames?.[0]
    const record: NetRecord = {
      entry: {
        id: requestId,
        seq: ++this.networkSeq,
        method: request.method,
        url: request.url,
        type: String(params['type'] ?? 'Other'),
        startedAt: Math.round(Number(params['wallTime'] ?? Date.now() / 1000) * 1000)
      },
      requestHeaders: { ...headerRecord(request.headers), ...(this.extraRequest.get(requestId) ?? {}) },
      responseHeaders: {},
      ...(request.postData ? { postData: request.postData.slice(0, 200_000) } : {}),
      initiator: frame ? `${frame.url}:${frame.lineNumber + 1}` : initiator?.url ? `${initiator.url}${initiator.lineNumber !== undefined ? `:${initiator.lineNumber + 1}` : ''}` : initiator?.type,
      startMono: Number(params['timestamp'] ?? 0),
      frameId: typeof params['frameId'] === 'string' ? params['frameId'] : undefined,
      inflight: true
    }
    this.extraRequest.delete(requestId)
    this.records.set(requestId, record)
    while (this.extraRequest.size > 200) this.extraRequest.delete(this.extraRequest.keys().next().value!)
    while (this.extraResponse.size > 200) this.extraResponse.delete(this.extraResponse.keys().next().value!)
    while (this.records.size > MAX_NETWORK) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
    }
    this.touch(requestId)
  }

  private addConsole(entry: Omit<ConsoleEntry, 'seq' | 'time'>): void {
    const full: ConsoleEntry = { seq: ++this.consoleSeq, time: Date.now(), ...entry }
    this.consoleEntries.push(full)
    if (this.consoleEntries.length > MAX_CONSOLE) this.consoleEntries.splice(0, this.consoleEntries.length - MAX_CONSOLE)
    if (full.level === 'error') this.unreadErrors++
    this.pendingConsole.push(full)
    this.scheduleFlush()
  }

  private touch(id: string): void {
    this.pendingNetwork.add(id)
    this.scheduleFlush()
  }

  /** Console and network changes go out at most four times a second. */
  private scheduleFlush(): void {
    if (this.flushTimer || this.disposed) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      if (this.pendingConsole.length > 0) {
        const entries = this.pendingConsole
        this.pendingConsole = []
        this.observer.console(this, entries)
      }
      if (this.pendingNetwork.size > 0) {
        const entries = [...this.pendingNetwork].map((id) => this.records.get(id)?.entry).filter((entry): entry is NetworkEntry => entry !== undefined)
        this.pendingNetwork.clear()
        this.observer.network(this, entries.map((entry) => ({ ...entry })))
      }
      this.observer.changed(this)
    }, 250)
  }

  private resolveLoad(): void {
    const waiters = this.loadWaiters
    this.loadWaiters = []
    for (const waiter of waiters) waiter()
  }

  private async refreshHistory(): Promise<void> {
    try {
      const history = await this.session.send<{ currentIndex: number; entries: Array<{ url: string; title: string }> }>('Page.getNavigationHistory')
      const current = history.entries[history.currentIndex]
      this.canGoBack = history.currentIndex > 0
      this.canGoForward = history.currentIndex < history.entries.length - 1
      if (current) {
        this.url = current.url || this.url
        this.title = current.title || ''
      }
      this.observer.changed(this)
    } catch {
      // The page is going away; the next event will refresh it.
    }
  }

  /* ── navigation ── */

  /** Waits for the page to finish loading (or the time limit). */
  private waitForLoad(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false
      const finish = (loaded: boolean): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(loaded)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.loadWaiters.push(() => finish(true))
    })
  }

  /** Waits until no document, script or data request has been in flight for a moment. */
  async settle(limitMs = SETTLE_LIMIT_MS): Promise<void> {
    const deadline = Date.now() + limitMs
    let quietSince = Date.now()
    await new Promise((resolve) => setTimeout(resolve, 120))
    while (Date.now() < deadline && !this.closed) {
      const busy = this.loading || [...this.records.values()].some((record) => record.inflight && ['Document', 'XHR', 'Fetch', 'Script', 'Stylesheet'].includes(record.entry.type))
      if (busy) quietSince = Date.now()
      else if (Date.now() - quietSince >= SETTLE_QUIET_MS) return
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
  }

  /** Asks the page whether it is waiting for the person: a sign-in or a bot check. */
  async detectPause(): Promise<'login' | 'captcha' | null> {
    if (this.closed) return null
    try {
      const result = await this.session.send<{ result: { value?: { login?: boolean; captcha?: boolean } } }>('Runtime.evaluate', {
        expression: `(${PAUSE_FACTS})()`,
        returnByValue: true,
        userGesture: true
      })
      const facts = result.result?.value
      if (facts?.captcha) return 'captcha'
      if (facts?.login) return 'login'
      return null
    } catch {
      return null
    }
  }

  async navigate(url: string, timeoutMs = NAVIGATION_TIMEOUT_MS): Promise<{ loaded: boolean; error?: string }> {
    this.documentStatus = undefined
    this.paused = null
    const loaded = this.waitForLoad(timeoutMs)
    const result = await this.session.send<{ errorText?: string; loaderId?: string }>('Page.navigate', { url })
    if (result.errorText) {
      this.resolveLoad()
      return { loaded: false, error: result.errorText }
    }
    // A same-document navigation (only the fragment changed) has no load.
    if (!result.loaderId) {
      this.resolveLoad()
      return { loaded: true }
    }
    return { loaded: await loaded }
  }

  async goBack(): Promise<boolean> {
    return this.historyStep(-1)
  }

  async goForward(): Promise<boolean> {
    return this.historyStep(1)
  }

  private async historyStep(step: number): Promise<boolean> {
    const history = await this.session.send<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory')
    const target = history.entries[history.currentIndex + step]
    if (!target) return false
    const loaded = this.waitForLoad(NAVIGATION_TIMEOUT_MS)
    await this.session.send('Page.navigateToHistoryEntry', { entryId: target.id })
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 5_000))])
    return true
  }

  async reload(ignoreCache = false): Promise<boolean> {
    this.documentStatus = undefined
    const loaded = this.waitForLoad(NAVIGATION_TIMEOUT_MS)
    await this.session.send('Page.reload', { ignoreCache })
    return loaded
  }

  async stop(): Promise<void> {
    await this.session.send('Page.stopLoading')
  }

  /* ── reading ── */

  consoleSince(seq = 0): ConsoleEntry[] {
    return this.consoleEntries.filter((entry) => entry.seq > seq)
  }

  get lastConsoleSeq(): number {
    return this.consoleSeq
  }

  get lastNetworkSeq(): number {
    return this.networkSeq
  }

  markErrorsRead(): void {
    this.unreadErrors = 0
    this.observer.changed(this)
  }

  clearConsole(): void {
    this.consoleEntries = []
    this.unreadErrors = 0
    this.observer.changed(this)
  }

  clearNetwork(): void {
    for (const [id, record] of this.records) if (!record.inflight) this.records.delete(id)
    this.failedRequests = 0
    this.observer.changed(this)
  }

  networkEntries(): NetworkEntry[] {
    return [...this.records.values()].map((record) => ({ ...record.entry })).sort((a, b) => a.seq - b.seq)
  }

  networkDetail(id: string): NetworkDetail | null {
    const record = this.records.get(id)
    if (!record) return null
    const timing = record.timing
    let phases: NetworkDetail['timing']
    if (timing) {
      const at = (key: string): number => timing[key] ?? -1
      const span = (start: string, end: string): number | undefined => (at(start) >= 0 && at(end) >= 0 ? Math.round((at(end) - at(start)) * 10) / 10 : undefined)
      const first = [at('dnsStart'), at('connectStart'), at('sendStart')].find((value) => value >= 0)
      const total = record.entry.durationMs
      phases = {
        ...(first !== undefined ? { blocked: Math.round(first * 10) / 10 } : {}),
        ...(span('dnsStart', 'dnsEnd') !== undefined ? { dns: span('dnsStart', 'dnsEnd') } : {}),
        ...(span('connectStart', 'connectEnd') !== undefined ? { connect: span('connectStart', 'connectEnd') } : {}),
        ...(span('sslStart', 'sslEnd') !== undefined ? { tls: span('sslStart', 'sslEnd') } : {}),
        ...(span('sendStart', 'sendEnd') !== undefined ? { send: span('sendStart', 'sendEnd') } : {}),
        ...(span('sendEnd', 'receiveHeadersEnd') !== undefined ? { wait: span('sendEnd', 'receiveHeadersEnd') } : {}),
        ...(total !== undefined && at('receiveHeadersEnd') >= 0 ? { receive: Math.max(0, Math.round((total - at('receiveHeadersEnd')) * 10) / 10) } : {})
      }
    }
    return {
      ...record.entry,
      requestHeaders: { ...record.requestHeaders },
      responseHeaders: { ...record.responseHeaders },
      ...(record.postData ? { requestBody: record.postData } : {}),
      ...(record.remoteAddress ? { remoteAddress: record.remoteAddress } : {}),
      ...(record.protocol ? { protocol: record.protocol } : {}),
      ...(phases ? { timing: phases } : {}),
      ...(record.initiator ? { initiator: record.initiator } : {})
    }
  }

  /** A response body, decoded when it is text. Bodies stay available while the page keeps them. */
  async responseBody(id: string, limit = 200_000): Promise<{ text: string; base64: boolean; truncated: boolean; size: number } | null> {
    const record = this.records.get(id)
    if (!record || record.entry.redirected) return null
    try {
      const result = await this.session.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: id.split('#')[0] })
      const textual = /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|[\w.+-]+\+(json|xml))|image\/svg)/i.test(record.entry.mimeType ?? '')
      if (result.base64Encoded && !textual) return { text: '', base64: true, truncated: false, size: Buffer.from(result.body, 'base64').length }
      const text = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body
      return { text: text.slice(0, limit), base64: false, truncated: text.length > limit, size: text.length }
    } catch (error) {
      throw new TabError(`The body of this response is not available: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The accessibility outline of the page, or of the element a target names. */
  async snapshot(options: { target?: ActTarget; maxChars: number }): Promise<Snapshot> {
    const { nodes } = await this.session.send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree')
    let rootBackendId: number | undefined
    if (options.target && (options.target.ref || options.target.selector)) rootBackendId = (await this.resolve(options.target)).backendNodeId
    const snapshot = renderAxTree(nodes, { maxChars: options.maxChars, ...(rootBackendId !== undefined ? { rootBackendId } : {}) })
    if (rootBackendId !== undefined && snapshot.nodes === 0) throw new TabError('That element is not in the accessibility tree (it is hidden or has no role). Use format "html" to read it.')
    // Refs name the elements of the latest snapshot.
    this.refs = snapshot.refs
    this.refGeneration++
    return snapshot
  }

  /** The text a person sees, or the HTML of the page or of one element. */
  async content(format: 'text' | 'html', target?: ActTarget): Promise<string> {
    if (target && (target.ref || target.selector)) {
      const objectId = await this.objectFor((await this.resolve(target)).backendNodeId)
      const result = await this.call<string>(objectId, format === 'text' ? 'function () { return this.innerText ?? this.textContent ?? "" }' : 'function () { return this.outerHTML ?? "" }')
      return result ?? ''
    }
    return (await this.evaluate(format === 'text' ? 'document.body ? document.body.innerText : ""' : 'document.documentElement.outerHTML')) as string
  }

  /* ── elements ── */

  /** The element a ref or CSS selector names. */
  async resolve(target: ActTarget): Promise<ResolvedTarget> {
    if (target.ref) {
      const backendNodeId = this.refs.get(target.ref)
      if (backendNodeId === undefined) throw new TabError(`There is no element ${target.ref} in the latest snapshot. Take a new snapshot (refs change when the page navigates or is snapshotted again).`)
      return { backendNodeId, describe: target.ref }
    }
    if (target.selector) {
      const { root } = await this.session.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 })
      let nodeId: number
      try {
        nodeId = (await this.session.send<{ nodeId: number }>('DOM.querySelector', { nodeId: root.nodeId, selector: target.selector })).nodeId
      } catch (error) {
        throw new TabError(`"${target.selector}" is not a valid CSS selector: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!nodeId) throw new TabError(`Nothing on the page matches ${target.selector}.`)
      const { node } = await this.session.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { nodeId })
      return { backendNodeId: node.backendNodeId, describe: target.selector }
    }
    throw new TabError('Name an element: a ref from browser_snapshot or a selector.')
  }

  /** Gives real files to a file input, as the picker would; the site receives them when it reads the input. */
  async upload(files: string[], target: ActTarget): Promise<void> {
    const resolved = await this.resolve(target)
    await this.session.send('DOM.setFileInputFiles', {
      files,
      ...(resolved.backendNodeId ? { backendNodeId: resolved.backendNodeId } : {}),
      ...(resolved.nodeId ? { nodeId: resolved.nodeId } : {})
    })
  }

  private async objectFor(backendNodeId: number): Promise<string> {
    try {
      const { object } = await this.session.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId })
      if (!object.objectId) throw new TabError('The element is gone from the page.')
      return object.objectId
    } catch (error) {
      if (error instanceof TabError) throw error
      throw new TabError('The element is gone from the page (it was removed or the page changed). Take a new snapshot.')
    }
  }

  private async call<T>(objectId: string, source: string, args: unknown[] = []): Promise<T> {
    const result = await this.session.send<{ result: RemoteObject; exceptionDetails?: { exception?: RemoteObject; text?: string } }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: source,
      arguments: args.map((value) => (value !== null && typeof value === 'object' && 'objectId' in (value as object) ? value : { value })),
      returnByValue: true,
      awaitPromise: true
    })
    if (result.exceptionDetails) {
      const message = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'failed'
      throw new TabError(message.split('\n')[0] ?? message)
    }
    return result.result.value as T
  }

  /** Facts about an element for Design Mode, the agent and the approval rules. */
  async elementInfo(backendNodeId: number): Promise<ElementInfo & { facts: ElementFacts }> {
    const objectId = await this.objectFor(backendNodeId)
    const raw = await this.call<(ElementInfo & { facts: ElementFacts; source: SourceLocation[] }) | null>(objectId, ELEMENT_FACTS)
    if (!raw) throw new TabError('That node is not an element.')
    return { ...raw, ...(raw.source.length > 0 ? {} : { source: undefined }) } as ElementInfo & { facts: ElementFacts }
  }

  /** The element that has the keyboard, with its facts; null when it is the page itself. */
  async focusedFacts(): Promise<{ backendNodeId: number; facts: ElementFacts } | null> {
    try {
      const { result } = await this.session.send<{ result: RemoteObject }>('Runtime.evaluate', { expression: 'document.activeElement && document.activeElement !== document.body ? document.activeElement : null' })
      if (!result.objectId) return null
      const { node } = await this.session.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId: result.objectId })
      const info = await this.elementInfo(node.backendNodeId)
      return { backendNodeId: node.backendNodeId, facts: info.facts }
    } catch {
      return null
    }
  }

  async facts(target: ActTarget): Promise<{ resolved: ResolvedTarget; info: ElementInfo & { facts: ElementFacts } }> {
    const resolved = await this.resolve(target)
    return { resolved, info: await this.elementInfo(resolved.backendNodeId) }
  }

  /** The CSS rules that apply to an element, with the stylesheet and line each comes from. */
  async matchedRules(backendNodeId: number): Promise<Array<{ selector: string; source: string; declarations: string[] }>> {
    await this.enableCss()
    await this.session.send('DOM.getDocument', { depth: 0 })
    const { nodeIds } = await this.session.send<{ nodeIds: number[] }>('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] })
    const nodeId = nodeIds[0]
    if (!nodeId) return []
    const matched = await this.session.send<{ matchedCSSRules?: Array<{ rule: { selectorList: { text: string }; origin: string; styleSheetId?: string; style: { range?: { startLine: number }; cssProperties: Array<{ name: string; value: string; disabled?: boolean; implicit?: boolean; parsedOk?: boolean }> } } }> }>('CSS.getMatchedStylesForNode', { nodeId })
    return (matched.matchedCSSRules ?? [])
      .filter((match) => match.rule.origin !== 'user-agent')
      .reverse()
      .slice(0, 20)
      .map((match) => {
        const sheet = match.rule.styleSheetId ? this.sheets.get(match.rule.styleSheetId) : undefined
        const line = match.rule.style.range ? match.rule.style.range.startLine + 1 : undefined
        return {
          selector: match.rule.selectorList.text,
          source: sheet ? `${sheet.url}${line !== undefined ? `:${line}` : ''}` : match.rule.origin,
          declarations: match.rule.style.cssProperties.filter((property) => !property.implicit && property.parsedOk !== false && property.value !== '').map((property) => `${property.name}: ${property.value}${property.disabled ? ' /* disabled */' : ''}`)
        }
      })
  }

  private async enableCss(): Promise<void> {
    if (this.cssEnabled) return
    await this.session.send('DOM.enable').catch(() => undefined)
    await this.session.send('CSS.enable')
    this.cssEnabled = true
  }

  /**
   * Adds CSS to the page as an inspector stylesheet: it applies like the
   * page's own rules (the page's Content-Security-Policy does not block it),
   * changes nothing on disk, and is gone on reset or the next navigation.
   */
  async applyCss(css: string): Promise<number> {
    await this.enableCss()
    if (!this.cssSheet) {
      if (!this.mainFrameId) throw new TabError('The page has no frame yet.')
      this.cssSheet = (await this.session.send<{ styleSheetId: string }>('CSS.createStyleSheet', { frameId: this.mainFrameId })).styleSheetId
    }
    this.cssRules.push(css)
    await this.session.send('CSS.setStyleSheetText', { styleSheetId: this.cssSheet, text: this.cssRules.join('\n\n') })
    this.observer.changed(this)
    return this.cssRules.length
  }

  async resetCss(): Promise<void> {
    if (this.cssSheet) await this.session.send('CSS.setStyleSheetText', { styleSheetId: this.cssSheet, text: '' }).catch(() => undefined)
    this.cssRules = []
    this.observer.changed(this)
  }

  get cssText(): string {
    return this.cssRules.join('\n\n')
  }

  /* ── acting ── */

  /**
   * Input the page answers by opening a dialog does not complete until the
   * dialog is answered, so input commands end when either happens.
   */
  private untilDialog<T>(work: Promise<T>): Promise<T | undefined> {
    if (this.openDialog) return Promise.resolve(undefined)
    let release: (() => void) | undefined
    const opened = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined)
      this.dialogWaiters.push(release)
    })
    return Promise.race([work, opened]).finally(() => {
      this.dialogWaiters = this.dialogWaiters.filter((waiter) => waiter !== release)
    })
  }

  /** An alert, confirm, prompt or beforeunload dialog the page has open (it waits for an answer). */
  get dialog(): { type: string; message: string } | null {
    return this.openDialog
  }

  async answerDialog(accept: boolean, text?: string): Promise<void> {
    await this.session.send('Page.handleJavaScriptDialog', { accept, ...(text !== undefined ? { promptText: text } : {}) })
    this.openDialog = null
    this.observer.changed(this)
  }

  /** The element at a point of the viewport, with the facts the approval rules judge. */
  async elementAt(x: number, y: number): Promise<{ backendNodeId: number; facts: ElementFacts } | null> {
    try {
      const { backendNodeId } = await this.session.send<{ backendNodeId: number }>('DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: false })
      const info = await this.elementInfo(backendNodeId)
      return { backendNodeId, facts: info.facts }
    } catch {
      return null
    }
  }

  /** The middle of an element in viewport coordinates, after scrolling it into view. */
  async point(backendNodeId: number): Promise<{ x: number; y: number }> {
    await this.session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined)
    let quads: number[][] = []
    try {
      quads = (await this.session.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId })).quads
    } catch {
      // Falls through to the error below.
    }
    const quad = quads.find((candidate) => candidate.length === 8)
    if (!quad) throw new TabError('The element is not visible (it has no size on the page, or is hidden).')
    const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!]
    const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!]
    return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 }
  }

  /** Refuses a click that would land on another element covering the target (a dialog, an overlay). */
  async assertHittable(backendNodeId: number, point: { x: number; y: number }): Promise<void> {
    let hit: number | undefined
    try {
      hit = (await this.session.send<{ backendNodeId: number }>('DOM.getNodeForLocation', { x: Math.round(point.x), y: Math.round(point.y), includeUserAgentShadowDOM: false })).backendNodeId
    } catch {
      return
    }
    if (hit === undefined || hit === backendNodeId) return
    const [target, other] = await Promise.all([this.objectFor(backendNodeId), this.objectFor(hit)])
    if (await this.call<boolean>(target, SAME_TARGET, [{ objectId: other }])) return
    const cover = await this.call<string>(other, DESCRIBE_NODE).catch(() => 'another element')
    throw new TabError(`The element is covered by ${cover} at that point, so a click would land there instead. Close or scroll past what covers it, or click by coordinates.`)
  }

  async mouse(type: 'mousePressed' | 'mouseReleased' | 'mouseMoved', x: number, y: number, button: 'left' | 'right' | 'middle' | 'none' = 'none', clickCount = 0, modifiers = 0): Promise<void> {
    if (this.openDialog) return
    await this.untilDialog(this.session.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount, modifiers, ...(type !== 'mouseMoved' ? { buttons: button === 'left' ? 1 : button === 'right' ? 2 : button === 'middle' ? 4 : 0 } : {}) }))
  }

  async click(point: { x: number; y: number }, button: 'left' | 'right' | 'middle' = 'left', count = 1): Promise<void> {
    await this.mouse('mouseMoved', point.x, point.y)
    for (let index = 1; index <= count; index++) {
      await this.mouse('mousePressed', point.x, point.y, button, index)
      await this.mouse('mouseReleased', point.x, point.y, button, index)
    }
  }

  async focus(backendNodeId: number): Promise<void> {
    await this.session.send('DOM.focus', { backendNodeId }).catch(async () => {
      await this.call(await this.objectFor(backendNodeId), 'function () { this.focus() }')
    })
  }

  /** Types text into an element: it is focused, optionally emptied, and the text inserted as a person's input would be. */
  async type(backendNodeId: number, text: string, clear: boolean): Promise<void> {
    await this.focus(backendNodeId)
    if (clear) {
      const selected = await this.call<boolean>(await this.objectFor(backendNodeId), SELECT_CONTENT)
      if (selected) await this.press('Delete')
    }
    if (text.length > 0) await this.session.send('Input.insertText', { text })
  }

  async press(chord: string): Promise<void> {
    const { definition, modifiers } = parseKey(chord)
    const base = { key: definition.key, code: definition.code, windowsVirtualKeyCode: definition.keyCode, nativeVirtualKeyCode: definition.keyCode, modifiers }
    await this.untilDialog(this.session.send('Input.dispatchKeyEvent', { type: definition.text ? 'keyDown' : 'rawKeyDown', ...base, ...(definition.text ? { text: definition.text, unmodifiedText: definition.text } : {}) }))
    if (this.openDialog) return
    await this.untilDialog(this.session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }))
  }

  async select(backendNodeId: number, values: string[]): Promise<string[]> {
    return this.call<string[]>(await this.objectFor(backendNodeId), SELECT_OPTIONS, [values])
  }

  async scroll(point: { x: number; y: number }, deltaX: number, deltaY: number): Promise<void> {
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX, deltaY })
  }

  async viewportCenter(): Promise<{ x: number; y: number }> {
    const metrics = await this.session.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics')
    return { x: metrics.cssLayoutViewport.clientWidth / 2, y: metrics.cssLayoutViewport.clientHeight / 2 }
  }

  /** Waits for text or an element to appear (or, with `gone`, to disappear). */
  async waitFor(condition: { text?: string; selector?: string; gone?: boolean }, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    const expression = condition.selector
      ? `Boolean(document.querySelector(${JSON.stringify(condition.selector)}))`
      : `Boolean(document.body && document.body.innerText.includes(${JSON.stringify(condition.text ?? '')}))`
    while (Date.now() < deadline && !signal?.aborted && !this.closed) {
      const present = await this.evaluate(expression).catch(() => false)
      if (Boolean(present) !== Boolean(condition.gone)) return true
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return false
  }

  /** Runs an expression in the page and returns its value (JSON-serializable values come back as they are). */
  async evaluate(expression: string, awaitPromise = true): Promise<unknown> {
    const result = await this.untilDialog(
      this.session.send<{ result: RemoteObject; exceptionDetails?: { exception?: RemoteObject; text?: string } }>('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise,
        userGesture: true,
        timeout: 20_000
      })
    )
    if (!result) throw new TabError(`The script opened a ${this.openDialog?.type ?? 'dialog'} (${JSON.stringify(this.openDialog?.message ?? '')}), which waits for an answer.`)
    if (result.exceptionDetails) {
      const message = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'failed'
      throw new TabError(`The script threw: ${message}`)
    }
    if (result.result.type === 'undefined') return undefined
    return result.result.value ?? remoteText(result.result)
  }

  /* ── pictures ── */

  async screenshot(options: { fullPage?: boolean; backendNodeId?: number; format?: 'png' | 'jpeg'; quality?: number }): Promise<Buffer> {
    const format = options.format ?? 'png'
    const params: Record<string, unknown> = { format, ...(format === 'jpeg' ? { quality: options.quality ?? 80 } : {}), captureBeyondViewport: options.fullPage === true }
    if (options.backendNodeId !== undefined) {
      await this.session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: options.backendNodeId }).catch(() => undefined)
      const { model } = await this.session.send<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId: options.backendNodeId }).catch(() => {
        throw new TabError('The element is not visible, so it cannot be captured.')
      })
      const xs = [model.border[0]!, model.border[2]!, model.border[4]!, model.border[6]!]
      const ys = [model.border[1]!, model.border[3]!, model.border[5]!, model.border[7]!]
      const metrics = await this.session.send<{ cssVisualViewport: { pageX: number; pageY: number } }>('Page.getLayoutMetrics')
      // The box is in viewport coordinates and may start above or left of the viewport; the clip is in page coordinates.
      const left = Math.max(0, Math.min(...xs) + metrics.cssVisualViewport.pageX - 8)
      const top = Math.max(0, Math.min(...ys) + metrics.cssVisualViewport.pageY - 8)
      const right = Math.max(...xs) + metrics.cssVisualViewport.pageX + 8
      const bottom = Math.max(...ys) + metrics.cssVisualViewport.pageY + 8
      params['clip'] = { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, Math.min(bottom - top, 16_000)), scale: 1 }
      params['captureBeyondViewport'] = true
    } else if (options.fullPage) {
      const metrics = await this.session.send<{ cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics')
      params['clip'] = { x: 0, y: 0, width: Math.min(metrics.cssContentSize.width, 4_000), height: Math.min(metrics.cssContentSize.height, 16_000), scale: 1 }
    }
    const { data } = await this.session.send<{ data: string }>('Page.captureScreenshot', params)
    return Buffer.from(data, 'base64')
  }

  /**
   * Streams frames of the page, for a page shown by mirroring rather than as a
   * view. Chrome sends screencast frames only while it paints the tab, and it
   * does not paint a background tab or a window that is covered, so whenever
   * frames stop (or the user's input is waiting to be seen) the page is
   * captured directly instead, which works for any tab.
   */
  async setScreencast(on: boolean, size?: { width: number; height: number }): Promise<void> {
    if (!on) {
      if (this.mirrorTimer) clearInterval(this.mirrorTimer)
      this.mirrorTimer = null
      if (this.screencast) await this.session.send('Page.stopScreencast').catch(() => undefined)
      this.screencast = false
      return
    }
    if (!this.screencast) {
      await this.session.send('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: Math.round(size?.width ?? 1600), maxHeight: Math.round(size?.height ?? 1200), everyNthFrame: 1 })
      this.screencast = true
      this.lastFrameAt = 0
    }
    this.mirrorTimer ??= setInterval(() => {
      const now = Date.now()
      const stale = now - this.lastFrameAt > 700
      const waiting = this.pokedAt > this.lastFrameAt && now - this.pokedAt > 120
      if ((stale || waiting) && !this.polling && !this.closed) void this.pollFrame()
    }, 150)
  }

  /** One frame of a mirrored page, captured directly. */
  private async pollFrame(): Promise<void> {
    this.polling = true
    try {
      const [shot, metrics] = await Promise.all([
        this.session.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 70, optimizeForSpeed: true }),
        this.session.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics')
      ])
      if (!this.screencast) return
      this.lastFrameAt = Date.now()
      this.observer.frame?.(this, shot.data, metrics.cssLayoutViewport.clientWidth, metrics.cssLayoutViewport.clientHeight)
    } catch {
      // The page is navigating or gone; the next tick tries again.
    } finally {
      this.polling = false
    }
  }

  /** Forwards the user's input to a mirrored page. Coordinates are CSS pixels of the page. */
  async input(event: BrowserInput): Promise<void> {
    // What the input changed is shown promptly even when Chrome is not painting the tab.
    if (!(event.kind === 'mouse' && event.type === 'mouseMoved')) this.pokedAt = Date.now()
    if (event.kind === 'mouse') {
      await this.session.send('Input.dispatchMouseEvent', {
        type: event.type,
        x: event.x,
        y: event.y,
        button: event.button,
        clickCount: event.clickCount,
        modifiers: event.modifiers,
        buttons: event.type === 'mouseReleased' ? 0 : event.button === 'left' ? 1 : event.button === 'right' ? 2 : event.button === 'middle' ? 4 : 0
      })
    } else if (event.kind === 'wheel') {
      await this.session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: event.x, y: event.y, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: event.modifiers })
    } else if (event.kind === 'key') {
      await this.session.send('Input.dispatchKeyEvent', {
        type: event.type === 'keyDown' && !event.text ? 'rawKeyDown' : event.type,
        key: event.key,
        code: event.code,
        windowsVirtualKeyCode: event.keyCode,
        nativeVirtualKeyCode: event.keyCode,
        modifiers: event.modifiers,
        ...(event.text ? { text: event.text, unmodifiedText: event.text } : {})
      })
    } else {
      await this.session.send('Input.insertText', { text: event.text })
    }
  }

  /** Element picking: hovering highlights, a click reports the element (Design Mode). */
  async setPicking(on: boolean): Promise<void> {
    if (on) {
      await this.session.send('DOM.enable').catch(() => undefined)
      await this.session.send('Overlay.enable')
      await this.session.send('Overlay.setInspectMode', {
        mode: 'searchForNode',
        highlightConfig: { showInfo: true, showStyles: true, showAccessibilityInfo: true, contentColor: { r: 111, g: 168, b: 220, a: 0.45 }, paddingColor: { r: 147, g: 196, b: 125, a: 0.4 }, marginColor: { r: 246, g: 178, b: 107, a: 0.4 }, borderColor: { r: 255, g: 180, b: 0, a: 0.9 } }
      })
    } else {
      await this.session.send('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} }).catch(() => undefined)
      await this.session.send('Overlay.hideHighlight').catch(() => undefined)
    }
    this.picking = on
    this.observer.changed(this)
  }

  async highlight(backendNodeId: number | null): Promise<void> {
    if (backendNodeId === null) {
      await this.session.send('Overlay.hideHighlight').catch(() => undefined)
      return
    }
    await this.session.send('Overlay.enable').catch(() => undefined)
    await this.session.send('Overlay.highlightNode', { backendNodeId, highlightConfig: { showInfo: true, contentColor: { r: 255, g: 180, b: 0, a: 0.3 }, borderColor: { r: 255, g: 180, b: 0, a: 0.9 } } })
  }

  /** The backend id of the element a selector names, for highlighting a Design Mode selection. */
  async nodeForSelector(selector: string): Promise<number | null> {
    try {
      return (await this.resolve({ selector })).backendNodeId
    } catch {
      return null
    }
  }

  /** Emulates a device size, or the pane's own size with null. `scale` fits a larger page into the pane. */
  async setViewport(viewport: Viewport, scale = 1): Promise<void> {
    if (viewport.preset === 'fill') {
      this.viewport = null
      await this.session.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined)
      await this.session.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => undefined)
      return
    }
    const preset = viewport.preset === 'custom' ? null : VIEWPORT_PRESETS[viewport.preset]
    const size = { width: preset?.width ?? viewport.width, height: preset?.height ?? viewport.height, mobile: preset?.mobile ?? false }
    this.viewport = size
    await this.session.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: 0, mobile: size.mobile, scale })
    await this.session.send('Emulation.setTouchEmulationEnabled', { enabled: size.mobile, ...(size.mobile ? { maxTouchPoints: 5 } : {}) }).catch(() => undefined)
  }

  get emulated(): { width: number; height: number; mobile: boolean } | null {
    return this.viewport
  }

  dispose(reason = 'closed'): void {
    if (this.disposed) return
    this.disposed = true
    if (this.flushTimer) clearTimeout(this.flushTimer)
    if (this.mirrorTimer) clearInterval(this.mirrorTimer)
    this.resolveLoad()
    for (const unsubscribe of this.unsubscribe) unsubscribe()
    this.observer.closed(this, reason)
  }
}

export { CdpError }
