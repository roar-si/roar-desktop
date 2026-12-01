import { copyFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { BrowserProfile, ConsoleEntry, NetworkEntry } from '@shared/browser'
import type { ToolImage } from '@shared/schemas'
import { describeLocation, findSource } from '../browser/source'
import { actionRisks, agentUrl, maskBody, maskHeaders, maskUrl, originOf, secretPage, untrusted, type BrowserAction, type ElementFacts } from '../browser/policy'
import { TabError, imageSize, type ActTarget, type BrowserTab } from '../browser/tab'
import type { ToolDefinition } from '../providers/types'
import { privateDir } from './output'
import { redactSecrets } from './policy'
import { bool, int, object, str, strings } from './toolSchema'

/**
 * The agent's browser tools. They open and read pages, act on them as a
 * person would, and return what a developer reads in DevTools — console,
 * network, accessibility tree, computed styles — bounded and labelled as page
 * data. Sensitive actions wait for the user (see ../browser/policy.ts).
 */

/** What the tools need from the browser (the desktop app's BrowserManager). */
export interface AgentBrowser {
  ready(): Promise<void>
  tab(id?: string | null): BrowserTab
  withTab<T>(id: string | null | undefined, work: (tab: BrowserTab) => Promise<T>): Promise<T>
  newTab(url: string | null, options?: { agent?: boolean; background?: boolean }): Promise<BrowserTab>
  closeTab(id: string): void
  activate(id: string): void
  hasTabs(): boolean
  readonly activeTabId: string | null
  state(): { profile: BrowserProfile; tabs: Array<{ id: string; title: string; url: string; agent: boolean }> }
  /** The user's own browser tabs, when the browser is the extension profile. */
  externalTabs(): Promise<Array<{ targetId: string; title: string; url: string }>>
  /** Shows the browser pane, so the user sees what the agent does. */
  reveal(): void
}

export interface BrowserAccess {
  browser: AgentBrowser
  /** The agent may use the browser, and how its actions are approved. */
  settings(): { enabled: boolean; approvals: 'sensitive' | 'always' }
}

export interface BrowserToolContext {
  cwd: string
  signal: AbortSignal
  outputDir?: string
  resultLimit: number
  approve?: (ask: { tool: 'browser'; command: string; cwd: string; risks: string[] }) => Promise<{ approved: boolean; reason?: string }>
  assertWritable(path: string): Promise<void>
  resolvePath(path: string): string
}

export interface BrowserOutcome {
  output: string
  isError: boolean
  images?: ToolImage[]
}

const tabField = z.string().min(1).max(64).optional()
const targetFields = { ref: z.string().regex(/^e\d+$/).optional(), selector: z.string().min(1).max(2000).optional() }

export const browserInputs = {
  browser_navigate: z.object({
    action: z.enum(['goto', 'back', 'forward', 'reload', 'new_tab', 'close_tab', 'switch_tab', 'list_tabs']).optional(),
    url: z.string().min(1).max(8192).optional(),
    tab: tabField
  }),
  browser_snapshot: z.object({
    format: z.enum(['aria', 'text', 'html']).optional(),
    ...targetFields,
    max_chars: z.number().int().min(500).max(200_000).optional(),
    tab: tabField
  }),
  browser_act: z.object({
    action: z.enum(['click', 'double_click', 'right_click', 'hover', 'type', 'press', 'select', 'scroll', 'wait', 'dialog']),
    ...targetFields,
    x: z.number().optional(),
    y: z.number().optional(),
    text: z.string().max(100_000).optional(),
    key: z.string().min(1).max(64).optional(),
    values: z.array(z.string().max(1000)).min(1).max(50).optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    accept: z.boolean().optional(),
    delta_x: z.number().optional(),
    delta_y: z.number().optional(),
    wait_text: z.string().min(1).max(1000).optional(),
    wait_selector: z.string().min(1).max(2000).optional(),
    gone: z.boolean().optional(),
    timeout_ms: z.number().int().min(0).max(60_000).optional(),
    tab: tabField
  }),
  browser_screenshot: z.object({ full_page: z.boolean().optional(), ...targetFields, save_to: z.string().min(1).max(4096).optional(), tab: tabField }),
  browser_console: z.object({
    level: z.enum(['error', 'warning', 'info', 'all']).optional(),
    since: z.number().int().min(0).optional(),
    pattern: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
    tab: tabField
  }),
  browser_network: z.object({
    id: z.string().min(1).max(200).optional(),
    filter: z.string().min(1).max(500).optional(),
    status: z.enum(['all', 'failed', 'errors']).optional(),
    type: z.string().min(1).max(40).optional(),
    since: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    body: z.boolean().optional(),
    tab: tabField
  }),
  browser_eval: z.object({ expression: z.string().min(1).max(100_000), tab: tabField }),
  browser_upload: z.object({
    ...targetFields,
    files: z.array(z.string().min(1).max(4096)).min(1).max(10),
    tab: tabField
  }),
  browser_inspect: z.object({
    ...targetFields,
    rules: z.boolean().optional(),
    source: z.boolean().optional(),
    css: z.string().min(1).max(50_000).optional(),
    reset_css: z.boolean().optional(),
    tab: tabField
  })
} as const

export type BrowserToolName = keyof typeof browserInputs

export const BROWSER_TOOLS = Object.keys(browserInputs) as BrowserToolName[]

/** Calls that only read a page; they run alongside the other reads of a turn. */
export function browserCallReadsOnly(name: string, input: Record<string, unknown>): boolean {
  if (name === 'browser_snapshot' || name === 'browser_console' || name === 'browser_network') return true
  if (name === 'browser_screenshot') return input['save_to'] === undefined
  if (name === 'browser_inspect') return input['css'] === undefined && input['reset_css'] !== true
  return false
}

export function browserDefinitions(): ToolDefinition[] {
  const tab = str('Tab id from browser_navigate (list_tabs). Default: the active tab.')
  const ref = str('An element ref from the latest browser_snapshot, such as "e12".')
  const selector = str('A CSS selector naming the element, when there is no ref.')
  return [
    {
      name: 'browser_navigate',
      description:
        "Open and move between pages in Roar's browser, which the user sees in the browser pane. action goto (default when url is given) opens an address in the tab; back, forward and reload move in its history; new_tab opens a tab (at url if given); switch_tab and close_tab take a tab id; list_tabs lists the tabs open in Roar and, with the extension profile, the browser's other tabs (not yet controlled; open one with new_tab). Returns the page's title, address, HTTP status, load time, and the console errors and failed requests since it loaded. Addresses: http, https, file (except credential files) and about:blank. Bare hosts such as localhost:3000 work.",
      parameters: object(
        {
          action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload', 'new_tab', 'close_tab', 'switch_tab', 'list_tabs'], description: 'What to do. Default: goto when url is given, else list_tabs.' },
          url: str('The address to open.'),
          tab
        },
        []
      )
    },
    {
      name: 'browser_snapshot',
      description:
        'Read the page. format "aria" (default) gives the accessibility tree as an outline — role, name, state and a ref per element (`- button "Save" [ref=e12]`) — which browser_act and browser_inspect take. "text" gives the visible text; "html" the HTML. With ref or selector, only that element and what is inside it. Refs belong to the latest snapshot and change when the page navigates.',
      parameters: object(
        {
          format: { type: 'string', enum: ['aria', 'text', 'html'], description: 'What to return. Default aria.' },
          ref,
          selector,
          max_chars: int('Most characters to return (default fits one result).'),
          tab
        },
        []
      )
    },
    {
      name: 'browser_act',
      description:
        'Act on the page with real mouse and keyboard input. click, double_click, right_click and hover take an element (ref or selector; or x and y in page pixels); type enters text into an element (clear replaces what is there, submit presses Enter after); press sends a key or chord ("Enter", "Escape", "Control+A") to the focused element or the one named; select chooses options of a <select> by value or label; scroll scrolls by delta_x and delta_y pixels (at the element, or the middle of the page); wait waits for wait_text or wait_selector to appear (or, with gone, to disappear) up to timeout_ms; dialog answers an open alert, confirm or prompt (accept, and text for a prompt). After acting it waits for the page to settle and reports what changed: address, title, new console errors, failed requests, an open dialog. Submitting forms, typing into password or payment fields, pressing buttons that delete, pay or send, and every action in the user\'s own browser profile outside this computer wait for the user\'s approval, and may be denied.',
      parameters: object(
        {
          action: { type: 'string', enum: ['click', 'double_click', 'right_click', 'hover', 'type', 'press', 'select', 'scroll', 'wait', 'dialog'], description: 'The action.' },
          ref,
          selector,
          x: int('Horizontal position in CSS pixels of the viewport, for a click without an element.'),
          y: int('Vertical position in CSS pixels of the viewport.'),
          text: str('Text to type, or the answer to a prompt dialog.'),
          key: str('Key or chord for press, such as "Enter", "Tab", "Control+A".'),
          values: strings('Options to select, by value or visible label.'),
          clear: bool('type: replace the current value instead of adding to it.'),
          submit: bool('type: press Enter afterwards.'),
          accept: bool('dialog: accept (true) or dismiss (false).'),
          delta_x: int('scroll: pixels to the right (negative: left).'),
          delta_y: int('scroll: pixels down (negative: up). Default 600.'),
          wait_text: str('wait: text that must appear on the page.'),
          wait_selector: str('wait: a CSS selector that must match.'),
          gone: bool('wait: wait for it to disappear instead.'),
          timeout_ms: int('wait: how long to wait (default 10000, at most 60000).'),
          tab
        },
        ['action']
      )
    },
    {
      name: 'browser_screenshot',
      description:
        'Capture the visible page, the whole page (full_page), or one element (ref or selector) as a PNG. It is saved in this conversation\'s files and the result names it; a model that accepts images also sees it. save_to copies it to a path in the workspace as well. Use it to see layout and rendering, and to compare before and after a change.',
      parameters: object({ full_page: bool('Capture the whole scrollable page.'), ref, selector, save_to: str('Also save the PNG at this path (inside the workspace).'), tab }, [])
    },
    {
      name: 'browser_console',
      description:
        "The page's console: console API messages, uncaught exceptions with stack frames, and browser messages (network errors, CSP violations, deprecations), each numbered. Filter by level and pattern (a regular expression); pass since (the last number you saw) to read only what is new.",
      parameters: object(
        {
          level: { type: 'string', enum: ['error', 'warning', 'info', 'all'], description: 'Least severe level to include. Default all.' },
          since: int('Only entries after this number.'),
          pattern: str('Regular expression the message must match.'),
          limit: int('Most entries to return (default 100, the newest).'),
          tab
        },
        []
      )
    },
    {
      name: 'browser_network',
      description:
        "The page's network requests: method, status, type, size, duration and address, newest last. Filter by status (failed: errors and 4xx/5xx; errors: only requests that did not complete), type (Document, XHR, Fetch, Script…), a text or /regex/ in the address, or since (a request number). With id: one request in full — request and response headers, timing phases, the request body, and with body the response body. Cookie, authorization and token values are hidden; they never leave the browser.",
      parameters: object(
        {
          id: str('A request id from the list, for its details.'),
          filter: str('Text the address contains, or /regex/.'),
          status: { type: 'string', enum: ['all', 'failed', 'errors'], description: 'Which requests. Default all.' },
          type: str('Resource type, such as Fetch, XHR, Document, Script.'),
          since: int('Only requests after this number.'),
          limit: int('Most requests to list (default 100, the newest).'),
          body: bool('With id: include the response body (text, bounded).'),
          tab
        },
        []
      )
    },
    {
      name: 'browser_eval',
      description:
        'Run a JavaScript expression in the page and return its value as JSON (a Promise is awaited). Use it to read state the other tools do not show. On pages outside this computer, and in the user\'s own browser profile, it waits for the user\'s approval.',
      parameters: object({ expression: str('A JavaScript expression, such as "document.querySelectorAll(\'li\').length" or an async IIFE.'), tab }, ['expression'])
    },
    {
      name: 'browser_upload',
      description:
        "Give real files to a file input on the page (ref or selector), as if the user had chosen them in the picker. files names one or more paths on this computer (relative paths resolve in the workspace). The page receives the files as soon as it reads the input; a submit or upload button may still be needed afterwards, which browser_act can press. Uploading waits for the user's approval.",
      parameters: object({ ref, selector, files: strings('Paths of the files to upload.'), tab }, ['files'])
    },
    {
      name: 'browser_inspect',
      description:
        'Inspect one element (ref or selector): its selector, tag, attributes, text, box and computed styles; the component names of React, Vue and Svelte development builds; where it is defined in the workspace\'s source (from framework metadata, or by matching its id, test id, label, classes and text); and the CSS rules that apply, with the stylesheet and line of each. css tries CSS on the live page without touching any file — it applies until reset_css or the next navigation — so a change can be checked in a screenshot before it is written to the source.',
      parameters: object(
        {
          ref,
          selector,
          rules: bool('Include the CSS rules that apply (default true).'),
          source: bool('Look up the element in the workspace source (default true).'),
          css: str('CSS to add to the page for an experiment, such as ".card { gap: 16px }".'),
          reset_css: bool('Remove every CSS experiment from the page.'),
          tab
        },
        []
      )
    }
  ]
}

/* ───────────── Formatting ───────────── */

function formatConsole(entries: ConsoleEntry[]): string {
  return entries
    .map((entry) => {
      const where = entry.url ? ` (${maskUrl(entry.url)}${entry.line ? `:${entry.line}` : ''})` : ''
      const stack = entry.stack && entry.stack.length > 0 ? `\n${entry.stack.map((frame) => `      at ${frame}`).join('\n')}` : ''
      return `#${entry.seq} [${entry.level}${entry.source !== 'console' ? `/${entry.source}` : ''}] ${entry.text}${where}${stack}`
    })
    .join('\n')
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function formatRequest(entry: NetworkEntry): string {
  const status = entry.failed ? `FAILED (${entry.failed})` : entry.status !== undefined ? `${entry.status}${entry.redirected ? ' →' : ''}` : 'pending'
  return `#${entry.seq} ${entry.id} ${entry.method} ${status} ${entry.type} ${formatBytes(entry.size)} ${entry.durationMs !== undefined ? `${entry.durationMs} ms` : '-'}${entry.fromCache ? ' (cache)' : ''} ${maskUrl(entry.url)}`
}

function isFailure(entry: NetworkEntry): boolean {
  return (entry.failed !== undefined && entry.failed !== 'canceled') || (entry.status !== undefined && entry.status >= 400)
}

function matcher(pattern: string | undefined): ((text: string) => boolean) | null {
  if (!pattern) return null
  const regex = /^\/(.+)\/([a-z]*)$/.exec(pattern)
  if (regex) {
    try {
      const compiled = new RegExp(regex[1]!, regex[2]!.replace(/[gy]/g, ''))
      return (text) => compiled.test(text)
    } catch (error) {
      throw new TabError(`Invalid regular expression ${pattern}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const needle = pattern.toLowerCase()
  return (text) => text.toLowerCase().includes(needle)
}

function regexMatcher(pattern: string | undefined): ((text: string) => boolean) | null {
  if (!pattern) return null
  try {
    const compiled = new RegExp(pattern, 'i')
    return (text) => compiled.test(text)
  } catch (error) {
    throw new TabError(`Invalid regular expression ${pattern}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function json(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value))
  } catch {
    return String(value)
  }
}

/* ───────────── The tools ───────────── */

const LEVELS = { error: 0, warning: 1, info: 2, log: 3, debug: 4 } as const

export class BrowserTools {
  /** Origins the agent itself opened during each reply (keyed by the reply's signal). */
  private readonly visited = new WeakMap<AbortSignal, Set<string>>()

  constructor(private readonly access: BrowserAccess) {}

  enabled(): boolean {
    return this.access.settings().enabled
  }

  private get browser(): AgentBrowser {
    return this.access.browser
  }

  private visitedFor(signal: AbortSignal): Set<string> {
    let set = this.visited.get(signal)
    if (!set) {
      set = new Set()
      this.visited.set(signal, set)
    }
    return set
  }

  /** The tab a call works on; a call that needs a page opens one when none is open. */
  private async tabFor(id: string | undefined, open: boolean): Promise<BrowserTab> {
    await this.browser.ready()
    if (!id && !this.browser.hasTabs() && open) return this.browser.newTab(null, { agent: true })
    return this.browser.tab(id ?? null)
  }

  /** Holds a sensitive action until the user approves it; throws when it is not. */
  private async authorize(action: BrowserAction, description: string, pageUrl: string, context: BrowserToolContext): Promise<void> {
    const settings = this.access.settings()
    const risks = actionRisks(action, { pageUrl, userProfile: this.browser.state().profile === 'extension', visited: this.visitedFor(context.signal), approvals: settings.approvals })
    if (risks.length === 0) return
    if (!context.approve) throw new TabError(`This browser action was not taken because it needs the user's approval (${risks.join('; ')}) and there is no one to approve it here.`)
    const answer = await context.approve({ tool: 'browser', command: description, cwd: maskUrl(pageUrl), risks })
    if (!answer.approved) throw new TabError(`This browser action was not taken: ${answer.reason ?? 'the user did not approve it'}. Do not try it again; ask the user what they want.`)
  }

  /** After a page settles: is it asking for the person (a sign-in or a bot check)? */
  private async pauseNote(tab: BrowserTab): Promise<string | null> {
    // Only the user's own browser holds real sign-ins and real challenges; in
    // Roar's own profiles a sign-in page is usually the app under test, and
    // typing credentials there is already approval-gated.
    if (this.browser.state().profile !== 'extension') return null
    const paused = await tab.detectPause()
    tab.paused = paused
    if (!paused) return null
    return paused === 'login'
      ? 'Paused: this page asks the user to sign in. Do not fill in credentials and do not try to sign in; tell the user to finish signing in, and continue when they say the browser is ready.'
      : 'Paused: this page shows a bot check. Do not try to solve it; tell the user to complete the check, and continue when they say the browser is ready.'
  }

  async run(name: BrowserToolName, input: unknown, context: BrowserToolContext): Promise<BrowserOutcome> {
    if (!this.enabled()) return { output: 'The browser is turned off for the agent in Settings → Browser.', isError: true }
    try {
      const outcome = await this.dispatch(name, input, context)
      // A page can reach a credential file by a link or a redirect; nothing of it is returned.
      // (A tab the call itself closed is gone; the active one is checked then.)
      const tabId = (input as { tab?: string }).tab
      let blocked: string | null = null
      try {
        blocked = this.browser.hasTabs() ? secretPage(this.browser.tab(tabId ?? null).url) : null
      } catch {
        blocked = this.browser.hasTabs() ? secretPage(this.browser.tab(null).url) : null
      }
      if (blocked) return { output: `${blocked}. Credential files are protected in every mode, in the browser too.`, isError: true }
      return outcome
    } catch (error) {
      if (error instanceof TabError) return { output: error.message, isError: true }
      return { output: `The browser could not do this: ${error instanceof Error ? error.message : String(error)}`, isError: true }
    }
  }

  private async dispatch(name: BrowserToolName, input: unknown, context: BrowserToolContext): Promise<BrowserOutcome> {
    {
      switch (name) {
        case 'browser_navigate':
          return await this.navigate(input as z.infer<typeof browserInputs.browser_navigate>, context)
        case 'browser_snapshot':
          return await this.snapshot(input as z.infer<typeof browserInputs.browser_snapshot>, context)
        case 'browser_act':
          return await this.act(input as z.infer<typeof browserInputs.browser_act>, context)
        case 'browser_screenshot':
          return await this.screenshot(input as z.infer<typeof browserInputs.browser_screenshot>, context)
        case 'browser_console':
          return await this.console(input as z.infer<typeof browserInputs.browser_console>)
        case 'browser_network':
          return await this.network(input as z.infer<typeof browserInputs.browser_network>, context)
        case 'browser_eval':
          return await this.evaluate(input as z.infer<typeof browserInputs.browser_eval>, context)
        case 'browser_upload':
          return await this.upload(input as z.infer<typeof browserInputs.browser_upload>, context)
        case 'browser_inspect':
          return await this.inspect(input as z.infer<typeof browserInputs.browser_inspect>, context)
      }
    }
    return { output: `Unknown browser tool ${String(name)}`, isError: true }
  }

  /** The page as the model reads it after navigating or acting. */
  private pageSummary(tab: BrowserTab, since: { console: number; network: number }, extra: string[] = []): string {
    const errors = tab.consoleSince(since.console).filter((entry) => entry.level === 'error')
    const failed = tab.networkEntries().filter((entry) => entry.seq > since.network && isFailure(entry))
    const lines = [untrusted(tab.url), `Tab ${tab.id}: ${JSON.stringify(tab.title || '(no title)')} — ${maskUrl(tab.url)}`]
    const facts = [...extra]
    if (tab.documentStatus !== undefined) facts.unshift(`HTTP ${tab.documentStatus}`)
    facts.push(`${errors.length} new console error${errors.length === 1 ? '' : 's'}`, `${failed.length} failed request${failed.length === 1 ? '' : 's'}`)
    lines.push(facts.join(' · '))
    if (errors.length > 0) lines.push('', 'Console errors:', formatConsole(errors.slice(-5)), ...(errors.length > 5 ? [`… ${errors.length - 5} more (browser_console)`] : []))
    if (failed.length > 0) lines.push('', 'Failed requests:', ...failed.slice(-5).map(formatRequest), ...(failed.length > 5 ? [`… ${failed.length - 5} more (browser_network status: failed)`] : []))
    const dialog = tab.dialog
    if (dialog) lines.push('', `A ${dialog.type} dialog is open: ${JSON.stringify(dialog.message)}. Answer it with browser_act action "dialog".`)
    return redactSecrets(lines.join('\n'))
  }

  private async navigate(args: z.infer<typeof browserInputs.browser_navigate>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const action = args.action ?? (args.url ? 'goto' : 'list_tabs')
    await this.browser.ready()
    if (action === 'list_tabs') {
      const state = this.browser.state()
      const lines = state.tabs.map((item) => `${item.id}${item.id === this.browser.activeTabId ? ' (active)' : ''}: ${JSON.stringify(item.title || '(no title)')} — ${maskUrl(item.url)}`)
      // Roar only drives tabs it opened or the user brought in. Report the
      // browser's other tabs too, so discovery does not claim there are none
      // when the person's browser is full of them.
      const external = await this.browser.externalTabs().catch(() => [])
      if (external.length > 0) {
        lines.push('', 'In your browser (not open in Roar; open one with action "new_tab" and its url):')
        lines.push(...external.map((item) => `browser tab ${item.targetId}: ${JSON.stringify(item.title || '(no title)')} — ${maskUrl(item.url)}`))
      }
      if (lines.length === 0) return { output: 'No tabs are open. Open one with action new_tab or goto.', isError: false }
      return { output: lines.join('\n'), isError: false }
    }
    if (action === 'close_tab' || action === 'switch_tab') {
      if (!args.tab) throw new TabError(`${action} needs the tab id.`)
      this.browser.tab(args.tab)
      if (action === 'close_tab') this.browser.closeTab(args.tab)
      else this.browser.activate(args.tab)
      return { output: action === 'close_tab' ? `Closed ${args.tab}.` : `Switched to ${args.tab}.`, isError: false }
    }
    let url: string | null = null
    if (action === 'goto' || (action === 'new_tab' && args.url)) {
      if (!args.url) throw new TabError('goto needs a url.')
      const decision = agentUrl(args.url)
      if (!decision.ok) throw new TabError(`This address was not opened: ${decision.reason}.`)
      url = decision.url
    }
    this.browser.reveal()
    if (url) await this.authorize({ kind: 'navigate', url }, `open ${maskUrl(url)}`, url, context)
    const tab = action === 'new_tab' ? await this.browser.newTab(null, { agent: true }) : await this.tabFor(args.tab, true)
    const since = { console: tab.lastConsoleSeq, network: tab.lastNetworkSeq }
    const started = Date.now()
    return this.browser.withTab(tab.id, async () => {
      let loaded = true
      let error: string | undefined
      if (url) {
        const result = await tab.navigate(url)
        loaded = result.loaded
        error = result.error
        this.visitedFor(context.signal).add(originOf(url))
      } else if (action === 'back') loaded = await tab.goBack()
      else if (action === 'forward') loaded = await tab.goForward()
      else if (action === 'reload') loaded = await tab.reload()
      if (error) return { output: `${untrusted(url ?? tab.url)}\nThe page did not load: ${error}`, isError: true }
      await tab.settle()
      const elapsed = Date.now() - started
      const extra = action === 'back' || action === 'forward' ? [loaded ? `went ${action}` : `there is no page to go ${action} to`] : [loaded ? `loaded in ${elapsed} ms` : `still loading after ${Math.round(elapsed / 1000)} s`]
      const paused = await this.pauseNote(tab)
      if (paused) extra.push('', paused)
      return { output: this.pageSummary(tab, since, extra), isError: false }
    })
  }

  private async snapshot(args: z.infer<typeof browserInputs.browser_snapshot>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    const maxChars = Math.min(args.max_chars ?? context.resultLimit - 1_000, 200_000)
    const target: ActTarget = { ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}) }
    const format = args.format ?? 'aria'
    const header = [untrusted(tab.url), `Tab ${tab.id}: ${JSON.stringify(tab.title || '(no title)')} — ${maskUrl(tab.url)}`]
    if (format === 'aria') {
      const snapshot = await tab.snapshot({ target, maxChars })
      const note = snapshot.truncated ? `\n\n[Cut at ${maxChars} characters. Snapshot one part with ref or selector, or raise max_chars.]` : ''
      return { output: redactSecrets(`${header.join('\n')}\n\n${snapshot.text || '(the page has no accessible content)'}${note}`), isError: false }
    }
    const content = await tab.content(format, target)
    const cut = content.length > maxChars ? `${content.slice(0, maxChars)}\n\n[Cut at ${maxChars} of ${content.length} characters. Read one part with ref or selector, or raise max_chars.]` : content
    return { output: redactSecrets(`${header.join('\n')}\n\n${cut}`), isError: false }
  }

  private async act(args: z.infer<typeof browserInputs.browser_act>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    const target: ActTarget = { ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}) }
    const hasTarget = Boolean(args.ref || args.selector)
    const since = { console: tab.lastConsoleSeq, network: tab.lastNetworkSeq }
    if (args.action !== 'wait') this.browser.reveal()

    return this.browser.withTab(tab.id, async () => {
      if (args.action === 'wait') {
        if (!args.wait_text && !args.wait_selector) throw new TabError('wait needs wait_text or wait_selector.')
        const found = await tab.waitFor({ ...(args.wait_text ? { text: args.wait_text } : {}), ...(args.wait_selector ? { selector: args.wait_selector } : {}), gone: args.gone === true }, args.timeout_ms ?? 10_000, context.signal)
        const what = args.wait_selector ?? JSON.stringify(args.wait_text)
        return { output: this.pageSummary(tab, since, [found ? `${what} ${args.gone ? 'is gone' : 'appeared'}` : `${what} did not ${args.gone ? 'disappear' : 'appear'} within ${args.timeout_ms ?? 10_000} ms`]), isError: !found }
      }
      if (args.action === 'dialog') {
        const dialog = tab.dialog
        if (!dialog) throw new TabError('No dialog is open.')
        const accept = args.accept !== false
        if (accept) await this.authorize({ kind: 'dialog', type: dialog.type, message: dialog.message }, `accept the page's ${dialog.type}: ${JSON.stringify(dialog.message)}`, tab.url, context)
        await tab.answerDialog(accept, args.text)
        await tab.settle()
        return { output: this.pageSummary(tab, since, [`${accept ? 'accepted' : 'dismissed'} the ${dialog.type}`]), isError: false }
      }

      let facts: ElementFacts | undefined
      let backendNodeId: number | undefined
      let label = ''
      if (hasTarget) {
        const found = await tab.facts(target)
        facts = found.info.facts
        backendNodeId = found.resolved.backendNodeId
        label = `${facts.tag}${facts.label ? ` ${JSON.stringify(facts.label.slice(0, 60))}` : ''} (${args.ref ?? args.selector})`
      } else if (args.action === 'press') {
        // Without a target the key goes to the focused element, which is what is judged (Enter in a form submits it).
        const focused = await tab.focusedFacts()
        if (focused) {
          facts = focused.facts
          label = `${facts.tag}${facts.label ? ` ${JSON.stringify(facts.label.slice(0, 60))}` : ''} (focused)`
        }
      } else if (args.action === 'type' || args.action === 'select') {
        throw new TabError(`${args.action} needs an element: a ref from browser_snapshot or a selector.`)
      } else if ((args.action === 'click' || args.action === 'double_click' || args.action === 'right_click' || args.action === 'hover') && (args.x === undefined || args.y === undefined)) {
        throw new TabError(`${args.action} needs an element (ref or selector) or x and y.`)
      }
      if (!hasTarget && args.x !== undefined && args.y !== undefined && args.action !== 'scroll') {
        // A click by coordinates is judged by the element at that point.
        const at = await tab.elementAt(args.x, args.y)
        if (at) {
          facts = at.facts
          label = `${facts.tag}${facts.label ? ` ${JSON.stringify(facts.label.slice(0, 60))}` : ''} at ${args.x},${args.y}`
        } else label = `the point ${args.x},${args.y}`
      }

      const description =
        args.action === 'type'
          ? `type ${facts && (facts.type === 'password' || /pass/i.test(`${facts.name ?? ''}${facts.id ?? ''}`)) ? `${(args.text ?? '').length} characters` : JSON.stringify((args.text ?? '').slice(0, 80))} into ${label}${args.submit ? ', then press Enter' : ''}`
          : args.action === 'press'
            ? `press ${args.key ?? '?'}${label ? ` in ${label}` : ''}`
            : args.action === 'select'
              ? `select ${JSON.stringify(args.values ?? [])} in ${label}`
              : args.action === 'scroll'
                ? `scroll by ${args.delta_x ?? 0},${args.delta_y ?? 600}`
                : `${args.action.replace('_', ' ')} ${label}`
      const kind: BrowserAction =
        args.action === 'type'
          ? { kind: 'type', ...(facts ? { element: facts } : {}), submit: args.submit === true }
          : args.action === 'press'
            ? { kind: 'press', key: args.key ?? '', ...(facts ? { element: facts } : {}) }
            : args.action === 'select'
              ? { kind: 'select', ...(facts ? { element: facts } : {}) }
              : args.action === 'scroll' || args.action === 'hover'
                ? { kind: 'view' }
                : { kind: 'click', ...(facts ? { element: facts } : {}) }
      await this.authorize(kind, description, tab.url, context)

      const point = async (): Promise<{ x: number; y: number }> => {
        if (backendNodeId !== undefined) {
          const at = await tab.point(backendNodeId)
          return at
        }
        if (args.x !== undefined && args.y !== undefined) return { x: args.x, y: args.y }
        return tab.viewportCenter()
      }

      switch (args.action) {
        case 'click':
        case 'double_click':
        case 'right_click': {
          const at = await point()
          if (backendNodeId !== undefined) await tab.assertHittable(backendNodeId, at)
          await tab.click(at, args.action === 'right_click' ? 'right' : 'left', args.action === 'double_click' ? 2 : 1)
          break
        }
        case 'hover': {
          const at = await point()
          await tab.mouse('mouseMoved', at.x, at.y)
          break
        }
        case 'type': {
          await tab.type(backendNodeId!, args.text ?? '', args.clear === true)
          if (args.submit) await tab.press('Enter')
          break
        }
        case 'press': {
          if (!args.key) throw new TabError('press needs a key.')
          if (backendNodeId !== undefined) await tab.focus(backendNodeId)
          await tab.press(args.key)
          break
        }
        case 'select': {
          if (!args.values) throw new TabError('select needs values.')
          const chosen = await tab.select(backendNodeId!, args.values)
          label = `${label}: chose ${JSON.stringify(chosen)}`
          break
        }
        case 'scroll': {
          await tab.scroll(await point(), args.delta_x ?? 0, args.delta_y ?? 600)
          break
        }
      }
      await tab.settle()
      const paused = await this.pauseNote(tab)
      return { output: this.pageSummary(tab, since, [`did: ${description}`, ...(paused ? ['', paused] : [])]), isError: false }
    })
  }

  /** Gives real files to a file input, after the user approves what is sent where. */
  private async upload(args: z.infer<typeof browserInputs.browser_upload>, context: BrowserToolContext): Promise<BrowserOutcome> {
    if (!args.ref && !args.selector) throw new TabError('browser_upload needs an element: a ref from browser_snapshot or a selector for the file input.')
    const tab = await this.tabFor(args.tab, false)
    const files = args.files.map((file) => context.resolvePath(file))
    for (const file of files) {
      const info = await stat(file).catch(() => null)
      if (!info || !info.isFile()) throw new TabError(`There is no file at ${file}.`)
      if (info.size > 512 * 1024 * 1024) throw new TabError(`${file} is larger than uploads allow (512 MB).`)
    }
    this.browser.reveal()
    const names = files.map((file) => file.replace(/\\/g, '/').split('/').pop() ?? file)
    await this.authorize({ kind: 'upload', files }, `upload ${names.map((name) => JSON.stringify(name)).join(', ')}`, tab.url, context)
    const since = { console: tab.lastConsoleSeq, network: tab.lastNetworkSeq }
    const target: ActTarget = { ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}) }
    return this.browser.withTab(tab.id, async () => {
      await tab.upload(files, target)
      await tab.settle()
      const paused = await this.pauseNote(tab)
      return { output: this.pageSummary(tab, since, [`did: upload ${names.map((name) => JSON.stringify(name)).join(', ')} into the file input`, ...(paused ? ['', paused] : [])]), isError: false }
    })
  }

  private async screenshot(args: z.infer<typeof browserInputs.browser_screenshot>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    if (!context.outputDir) throw new TabError('Screenshots need the conversation\'s output folder, which this run does not have.')
    let backendNodeId: number | undefined
    if (args.ref || args.selector) backendNodeId = (await tab.resolve({ ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}) })).backendNodeId
    let saveTo: string | undefined
    if (args.save_to) {
      saveTo = context.resolvePath(args.save_to)
      if (!/\.png$/i.test(saveTo)) throw new TabError('save_to must name a .png file.')
      await context.assertWritable(saveTo)
    }
    const data = await this.browser.withTab(tab.id, () => tab.screenshot({ ...(args.full_page ? { fullPage: true } : {}), ...(backendNodeId !== undefined ? { backendNodeId } : {}) }))
    const dir = await privateDir(join(context.outputDir, 'browser'))
    const path = join(dir, `screenshot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.png`)
    await writeFile(path, data, { mode: 0o600 })
    if (saveTo) await copyFile(path, saveTo)
    const size = imageSize(data)
    const what = backendNodeId !== undefined ? `the element ${args.ref ?? args.selector}` : args.full_page ? 'the whole page' : 'the visible page'
    return {
      output: `${untrusted(tab.url)}\nScreenshot of ${what} of ${JSON.stringify(tab.title || '(no title)')} — ${maskUrl(tab.url)} (${size.width}×${size.height}). Saved to ${path}${saveTo ? ` and ${saveTo}` : ''}.`,
      isError: false,
      images: [{ path, mimeType: 'image/png', width: size.width, height: size.height }]
    }
  }

  private async console(args: z.infer<typeof browserInputs.browser_console>): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    const ceiling = args.level === 'error' ? 0 : args.level === 'warning' ? 1 : args.level === 'info' ? 2 : 4
    const match = regexMatcher(args.pattern)
    const all = tab.consoleSince(args.since ?? 0)
    const entries = all.filter((entry) => LEVELS[entry.level] <= ceiling && (!match || match(entry.text)))
    const limit = args.limit ?? 100
    const shown = entries.slice(-limit)
    tab.markErrorsRead()
    const counts = (['error', 'warning'] as const).map((level) => `${all.filter((entry) => entry.level === level).length} ${level}${all.filter((entry) => entry.level === level).length === 1 ? '' : 's'}`).join(', ')
    const header = `${untrusted(tab.url)}\nConsole of ${tab.id} (${maskUrl(tab.url)}): ${entries.length} matching entr${entries.length === 1 ? 'y' : 'ies'}${entries.length > shown.length ? `, the newest ${shown.length} shown` : ''} (${counts} in range). Latest number: ${tab.lastConsoleSeq}.`
    return { output: redactSecrets(`${header}\n\n${shown.length > 0 ? formatConsole(shown) : '(nothing)'}`), isError: false }
  }

  private async network(args: z.infer<typeof browserInputs.browser_network>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    if (args.id) {
      const detail = tab.networkDetail(args.id)
      if (!detail) throw new TabError(`There is no request ${args.id} in ${tab.id}'s log (it may have been cleared, or belong to another tab).`)
      const lines = [
        untrusted(tab.url),
        `${detail.method} ${maskUrl(detail.url)}`,
        `Status: ${detail.failed ? `failed (${detail.failed})` : `${detail.status ?? 'pending'} ${detail.statusText ?? ''}`.trim()} · ${detail.type} · ${detail.mimeType ?? 'no type'} · ${formatBytes(detail.size)} · ${detail.durationMs !== undefined ? `${detail.durationMs} ms` : 'not finished'}${detail.fromCache ? ' · from cache' : ''}`,
        ...(detail.remoteAddress ? [`Remote address: ${detail.remoteAddress}${detail.protocol ? ` (${detail.protocol})` : ''}`] : []),
        ...(detail.initiator ? [`Initiator: ${maskUrl(detail.initiator)}`] : []),
        ...(detail.timing ? [`Timing (ms): ${Object.entries(detail.timing).map(([phase, value]) => `${phase} ${value}`).join(', ')}`] : []),
        '',
        'Request headers:',
        ...Object.entries(maskHeaders(detail.requestHeaders)).map(([key, value]) => `  ${key}: ${value}`),
        '',
        'Response headers:',
        ...Object.entries(maskHeaders(detail.responseHeaders)).map(([key, value]) => `  ${key}: ${value}`)
      ]
      if (detail.requestBody) lines.push('', 'Request body:', maskBody(detail.requestBody.slice(0, 20_000)))
      if (args.body) {
        // A body the browser has discarded (an earlier page's) is reported; the headers above still stand.
        const body = await tab.responseBody(args.id, Math.max(2_000, context.resultLimit - 6_000)).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
        if (typeof body === 'string') lines.push('', `Response body: ${body.replace(/^The body of this response is not available: /, 'not available — ')} (the browser keeps bodies of the current page's requests).`)
        else if (!body) lines.push('', 'Response body: not available (a redirect, or the request did not finish).')
        else if (body.base64) lines.push('', `Response body: ${formatBytes(body.size)} of binary data (${detail.mimeType ?? 'unknown type'}).`)
        else lines.push('', `Response body (${formatBytes(body.size)}${body.truncated ? ', cut' : ''}):`, maskBody(body.text))
      }
      return { output: lines.join('\n'), isError: false }
    }
    const match = matcher(args.filter)
    const status = args.status ?? 'all'
    const entries = tab
      .networkEntries()
      .filter((entry) => entry.seq > (args.since ?? 0))
      .filter((entry) => !args.type || entry.type.toLowerCase() === args.type.toLowerCase())
      .filter((entry) => status === 'all' || (status === 'errors' ? entry.failed !== undefined && entry.failed !== 'canceled' : isFailure(entry)))
      .filter((entry) => !match || match(entry.url))
    const limit = args.limit ?? 100
    const shown = entries.slice(-limit)
    const header = `${untrusted(tab.url)}\nNetwork of ${tab.id} (${maskUrl(tab.url)}): ${entries.length} matching request${entries.length === 1 ? '' : 's'}${entries.length > shown.length ? `, the newest ${shown.length} shown` : ''}. Latest number: ${tab.lastNetworkSeq}. Columns: number, id, method, status, type, size, duration, address.`
    return { output: `${header}\n\n${shown.length > 0 ? shown.map(formatRequest).join('\n') : '(nothing)'}`, isError: false }
  }

  private async evaluate(args: z.infer<typeof browserInputs.browser_eval>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    await this.authorize({ kind: 'eval' }, `run JavaScript: ${args.expression.slice(0, 400)}${args.expression.length > 400 ? '…' : ''}`, tab.url, context)
    const value = await this.browser.withTab(tab.id, () => tab.evaluate(args.expression))
    return { output: redactSecrets(`${untrusted(tab.url)}\n${json(value)}`), isError: false }
  }

  private async inspect(args: z.infer<typeof browserInputs.browser_inspect>, context: BrowserToolContext): Promise<BrowserOutcome> {
    const tab = await this.tabFor(args.tab, false)
    const lines: string[] = [untrusted(tab.url)]
    if (args.reset_css) {
      await this.browser.withTab(tab.id, () => tab.resetCss())
      lines.push('Removed every CSS experiment from the page.')
    }
    if (args.css) {
      this.browser.reveal()
      const count = await this.browser.withTab(tab.id, () => tab.applyCss(args.css!))
      lines.push(`Applied the CSS to the live page (${count} experiment${count === 1 ? '' : 's'} active; no file changed). Take a screenshot to see it; reset_css removes them, and so does the next navigation.`)
    }
    if (args.ref || args.selector) {
      const { resolved, info } = await tab.facts({ ...(args.ref ? { ref: args.ref } : {}), ...(args.selector ? { selector: args.selector } : {}) })
      lines.push(
        `Element ${args.ref ?? args.selector}: <${info.tag}${info.id ? ` id="${info.id}"` : ''}${info.classes.length ? ` class="${info.classes.join(' ')}"` : ''}>`,
        `Selector: ${info.selector}`,
        `Box: ${info.box.width}×${info.box.height} at ${info.box.x},${info.box.y}`,
        ...(info.text ? [`Text: ${JSON.stringify(info.text)}`] : []),
        ...(Object.keys(info.attributes).length ? [`Attributes: ${Object.entries(info.attributes).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ')}`] : []),
        ...(info.components.length ? [`Components (innermost first): ${info.components.join(' < ')}`] : []),
        `Computed styles: ${Object.entries(info.styles).filter(([, value]) => value && value !== 'none' && value !== 'normal' && value !== 'auto' && value !== '0px').map(([key, value]) => `${key}: ${value}`).join('; ')}`
      )
      if (args.source !== false) {
        const sources = await findSource(info, context.cwd, context.signal).catch(() => [])
        lines.push(sources.length > 0 ? `Source:\n${sources.map((location) => `  ${describeLocation(location, context.cwd)}`).join('\n')}` : `Source: nothing in ${context.cwd} names this element (no framework metadata, and its id, test id, label, classes and text do not appear in the source files).`)
      }
      if (args.rules !== false) {
        const rules = await this.browser.withTab(tab.id, () => tab.matchedRules(resolved.backendNodeId)).catch(() => [])
        if (rules.length > 0) lines.push('CSS rules that apply (most specific first):', ...rules.map((rule) => `  ${rule.selector}  — ${maskUrl(rule.source)}\n    ${rule.declarations.join('; ')}`))
      }
    } else if (!args.css && !args.reset_css) {
      throw new TabError('Name an element with ref or selector, or pass css or reset_css.')
    }
    return { output: redactSecrets(lines.join('\n')), isError: false }
  }
}
