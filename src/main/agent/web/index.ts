import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { load, type CheerioAPI } from 'cheerio'
import type { AnyNode } from 'domhandler'
import { z } from 'zod'
import type { Logger } from '../../logger'
import type { ToolDefinition } from '../../providers/types'
import { ToolError } from '../files'
import {
  classify,
  convertHtml,
  convertPdf,
  decodeText,
  extractLinks,
  extractMetadata,
  htmlToMarkdown,
  loadHtml,
  type ConvertedPage,
  type OutputFormat,
  type PageMetadata
} from './content'
import { DEFAULT_TIMEOUT_MS, TtlCache, download, parseUrl, request, type HttpResponse } from './http'
import { DEFAULT_ENDPOINTS, SEARCH_SOURCES, formatSearch, search, type SearchEndpoints, type SearchSettings } from './search'

export interface WebOutcome {
  output: string
  isError: boolean
}

export interface WebOptions {
  /** Read on every search, so a settings change applies at once. */
  settings: () => SearchSettings
  endpoints?: Partial<SearchEndpoints>
  /** Where binary responses fetched without save_to are written. */
  downloadDir?: string
}

const DEFAULT_MAX_CHARS = 50_000
const MAX_TOOL_OUTPUT = 120_000
const CACHE_TTL_MS = 15 * 60_000

/* ───────────── Tool inputs ───────────── */

const headersField = z.record(z.string(), z.string())
const timeoutField = z.number().int().min(1)

export const webInputs = {
  web_search: z.object({
    query: z.string().min(1),
    source: z.enum(SEARCH_SOURCES).optional(),
    max_results: z.number().int().min(1).max(200).optional(),
    page: z.number().int().min(1).optional(),
    allowed_domains: z.array(z.string().min(1)).optional(),
    blocked_domains: z.array(z.string().min(1)).optional(),
    recency: z.enum(['day', 'week', 'month', 'year']).optional(),
    language: z.string().min(2).max(16).optional()
  }),
  web_fetch: z.object({
    url: z.string().min(1),
    format: z.enum(['markdown', 'text', 'html', 'raw']).optional(),
    full_page: z.boolean().optional(),
    selector: z.string().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    max_chars: z.number().int().min(1).optional(),
    method: z.string().min(1).optional(),
    headers: headersField.optional(),
    body: z.string().optional(),
    save_to: z.string().min(1).optional(),
    timeout_ms: timeoutField.optional()
  }),
  web_scrape: z.object({
    url: z.string().min(1),
    selector: z.string().min(1).optional(),
    fields: z.record(z.string(), z.string()).optional(),
    extract: z.array(z.enum(['metadata', 'links', 'images', 'headings', 'tables', 'feeds'])).optional(),
    limit: z.number().int().min(1).optional(),
    headers: headersField.optional(),
    timeout_ms: timeoutField.optional()
  }),
  web_crawl: z.object({
    url: z.string().min(1),
    max_pages: z.number().int().min(1).optional(),
    max_depth: z.number().int().min(0).optional(),
    scope: z.enum(['host', 'domain', 'path', 'any']).optional(),
    include: z.array(z.string().min(1)).optional(),
    exclude: z.array(z.string().min(1)).optional(),
    sitemap: z.boolean().optional(),
    concurrency: z.number().int().min(1).max(32).optional(),
    content_chars: z.number().int().min(0).optional(),
    save_dir: z.string().min(1).optional(),
    headers: headersField.optional(),
    timeout_ms: timeoutField.optional()
  })
} as const
export type WebToolName = keyof typeof webInputs

export function webDefinitions(): ToolDefinition[] {
  const object = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> => ({ type: 'object', properties, required })
  const str = (description: string): Record<string, unknown> => ({ type: 'string', description })
  const int = (description: string): Record<string, unknown> => ({ type: 'integer', description })
  const bool = (description: string): Record<string, unknown> => ({ type: 'boolean', description })
  const strings = (description: string): Record<string, unknown> => ({ type: 'array', items: { type: 'string' }, description })
  const headers = { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra request headers, such as Authorization, Cookie or Accept.' }
  const timeout = int(`Request timeout in milliseconds. Default ${DEFAULT_TIMEOUT_MS}.`)
  return [
    {
      name: 'web_search',
      description:
        'Search the web and return ranked results with titles, URLs, dates and snippets, plus direct answers when available. ' +
        'Sources: "web" (general web: the configured SearXNG metasearch instance, otherwise the Mwmbl index, with DuckDuckGo instant answers), ' +
        '"news" (current news articles), "wikipedia", "github" (repositories), "stackoverflow", "hackernews" (stories and discussions), "arxiv" (papers). ' +
        'Run several searches with different wording or sources for thorough research, then read the best results with web_fetch.',
      parameters: object(
        {
          query: str('The search query. Operators such as quotes and site: work where the source supports them.'),
          source: { type: 'string', enum: [...SEARCH_SOURCES], description: 'Where to search. Default "web".' },
          max_results: int('Results to return (default 10).'),
          page: int('Results page, starting at 1.'),
          allowed_domains: strings('Only return results from these domains (subdomains included).'),
          blocked_domains: strings('Never return results from these domains.'),
          recency: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only results from this recent period.' },
          language: str('Language or locale for results, such as "en", "de" or "fr-CA". For wikipedia, the wiki language.')
        },
        ['query']
      )
    },
    {
      name: 'web_fetch',
      description:
        'Fetch a URL and return its content. Web pages become clean Markdown of the main content (links and tables kept); PDFs become text page by page; JSON is pretty-printed; other text is returned as is. ' +
        'Long content is paged: read on with offset. Repeat reads of the same URL within 15 minutes come from a cache. ' +
        'Any HTTP method, headers and body can be sent, so APIs work too. save_to downloads the response (any size, any type) to a file instead.',
      parameters: object(
        {
          url: str('The http(s) URL. A bare domain gets https://.'),
          format: {
            type: 'string',
            enum: ['markdown', 'text', 'html', 'raw'],
            description: '"markdown" (default), "text" (plain text), "html" (cleaned HTML of the same content), "raw" (the response body exactly as received).'
          },
          full_page: bool('Convert the whole page, including navigation, headers and footers, instead of only the main content.'),
          selector: str('CSS selector: convert only the matching elements, such as "article", "#content" or "table.prices".'),
          offset: int('Character offset to start from, for reading long content in parts.'),
          max_chars: int(`Characters to return from offset (default ${DEFAULT_MAX_CHARS}).`),
          method: str('HTTP method. Default GET.'),
          headers,
          body: str('Request body, for POST, PUT and similar.'),
          save_to: str('Write the response body to this file path instead of returning it. Parent folders are created.'),
          timeout_ms: timeout
        },
        ['url']
      )
    },
    {
      name: 'web_scrape',
      description:
        'Extract structured data from a web page (or XML feed) as JSON. With selector, returns one item per matching element: by default its text, attributes and link; ' +
        'with fields, an object per element whose values are picked by sub-selectors. Without selector, returns the parts named in extract (default metadata and links).',
      parameters: object(
        {
          url: str('The http(s) URL.'),
          selector: str('CSS selector for the items to extract, such as "article.post", "table tr" or "item" (for RSS).'),
          fields: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description:
              'Field name → "sub-selector", "sub-selector@attribute" or "@attribute", evaluated inside each item. Special attributes: @text (default), @html, @markdown. ' +
              'An empty string means the item itself. End a field name with [] to collect every match as a list. Example: {"title": "h2", "url": "a@href", "tags[]": ".tag"}.'
          },
          extract: {
            type: 'array',
            items: { type: 'string', enum: ['metadata', 'links', 'images', 'headings', 'tables', 'feeds'] },
            description: 'Without selector: which parts of the page to return.'
          },
          limit: int('Maximum items to return.'),
          headers,
          timeout_ms: timeout
        },
        ['url']
      )
    },
    {
      name: 'web_crawl',
      description:
        'Crawl a website breadth-first from a start URL, following links, and return each page\'s title, URL and the start of its content as Markdown. ' +
        'Crawled pages are cached, so web_fetch on them afterwards is instant. With save_dir, every page is also saved as a Markdown file plus an index.json, which suits crawling whole documentation sites.',
      parameters: object(
        {
          url: str('Start URL.'),
          max_pages: int('Maximum pages to fetch (default 25).'),
          max_depth: int('Maximum link depth from the start page (default 2; 0 fetches only the start page and sitemap URLs).'),
          scope: {
            type: 'string',
            enum: ['host', 'domain', 'path', 'any'],
            description: 'Which links to follow: "host" (same host, default), "domain" (same site including subdomains), "path" (under the start URL\'s path), "any".'
          },
          include: strings('Only follow URLs matching at least one of these regular expressions.'),
          exclude: strings('Never follow URLs matching any of these regular expressions.'),
          sitemap: bool('Also seed the crawl with the URLs in the site\'s sitemap (from robots.txt or /sitemap.xml).'),
          concurrency: int('Pages fetched in parallel (default 4).'),
          content_chars: int('Characters of each page\'s Markdown to include in the result (default 400; 0 for titles and URLs only).'),
          save_dir: str('Save each page as a Markdown file in this folder, with an index.json listing them.'),
          headers,
          timeout_ms: timeout
        },
        ['url']
      )
    }
  ]
}

/* ───────────── Helpers ───────────── */

function clip(text: string, max = MAX_TOOL_OUTPUT): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n\n… ${text.length - max} more characters were cut. Narrow the request (limit, selector, fewer pages) to see them.`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function compileAll(patterns: string[] | undefined, label: string): RegExp[] {
  return (patterns ?? []).map((pattern) => {
    try {
      return new RegExp(pattern, 'i')
    } catch (error) {
      throw new ToolError(`The ${label} pattern ${JSON.stringify(pattern)} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

/** The registrable part of a host, approximately: the last two labels, or three for hosts like example.co.uk. */
function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, '').split('.')
  if (labels.length <= 2) return labels.join('.')
  const secondLevel = labels.at(-2) ?? ''
  const short = (labels.at(-1)?.length ?? 0) === 2 && /^(co|com|net|org|gov|edu|ac|or|ne|go)$/.test(secondLevel)
  return labels.slice(short ? -3 : -2).join('.')
}

const SKIPPED_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.ico', '.bmp', '.tif', '.tiff', '.avif',
  '.css', '.js', '.mjs', '.map', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.m4a', '.webm', '.ogg', '.wav', '.avi', '.mov', '.mkv', '.flac',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.exe', '.msi', '.dmg', '.pkg', '.deb', '.rpm', '.apk', '.iso', '.bin'
])

function slugFor(url: URL): string {
  const path = `${url.hostname}${url.pathname}`.replace(/\/+$/, '').replace(/\.(html?|php|aspx?)$/i, '')
  const query = url.search ? `_${url.search.slice(1)}` : ''
  const slug = `${path}${query}`.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
  return (slug || 'index').slice(0, 180)
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/bmp': '.bmp',
  'image/tiff': '.tif',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'application/x-gzip': '.gz',
  'application/x-tar': '.tar',
  'application/x-7z-compressed': '.7z',
  'application/vnd.rar': '.rar',
  'application/wasm': '.wasm',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'font/woff': '.woff',
  'font/woff2': '.woff2',
  'application/octet-stream': '.bin'
}

function extensionFor(contentType: string): string {
  return EXTENSIONS[contentType.split(';')[0]?.trim() ?? ''] ?? '.bin'
}

function describeMetadata(metadata: PageMetadata): string[] {
  const lines: string[] = []
  if (metadata.author) lines.push(`Author: ${metadata.author}`)
  if (metadata.published) lines.push(`Published: ${metadata.published}`)
  if (metadata.modified) lines.push(`Modified: ${metadata.modified}`)
  if (metadata.description) lines.push(`Description: ${metadata.description}`)
  if (metadata.pdfPages) lines.push(`Pages: ${metadata.pdfPages}`)
  return lines
}

/* ───────────── Tools ───────────── */

/** The agent's web capabilities: search, fetch, scrape and crawl. */
export class WebTools {
  private readonly responses = new TtlCache<HttpResponse>(CACHE_TTL_MS, 200)
  private readonly conversions = new TtlCache<ConvertedPage>(CACHE_TTL_MS, 200)
  private readonly endpoints: SearchEndpoints
  private readonly downloadDir: string

  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly log: Logger,
    private readonly options: WebOptions
  ) {
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...options.endpoints }
    this.downloadDir = options.downloadDir ?? join(tmpdir(), 'roar-downloads')
  }

  async search(input: z.infer<typeof webInputs.web_search>, signal: AbortSignal): Promise<WebOutcome> {
    const query = {
      query: input.query.trim(),
      source: input.source ?? 'web',
      maxResults: input.max_results ?? 10,
      page: input.page ?? 1,
      allowedDomains: input.allowed_domains ?? [],
      blockedDomains: input.blocked_domains ?? [],
      recency: input.recency,
      language: input.language
    }
    const response = await search(query, { fetch: this.fetchImpl, signal, endpoints: this.endpoints, settings: this.options.settings() })
    this.log.debug(`web_search ${query.source} via ${response.engine}: ${response.results.length} results`)
    return { output: clip(formatSearch(query, response)), isError: false }
  }

  /** GET requests without a body are cached by URL and headers. */
  private async load(url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }, signal: AbortSignal): Promise<HttpResponse> {
    const method = (init.method ?? 'GET').toUpperCase()
    const cacheable = method === 'GET' && init.body === undefined
    const key = `${parseUrl(url).toString()} ${JSON.stringify(init.headers ?? {})}`
    if (cacheable) {
      const cached = this.responses.get(key)
      if (cached) return cached
    }
    const response = await request(this.fetchImpl, { url, method, headers: init.headers, body: init.body, timeoutMs: init.timeoutMs }, signal)
    if (cacheable && response.status < 400) {
      this.responses.set(key, response)
      // A redirected URL is also reachable under its final address.
      if (response.url !== parseUrl(url).toString()) this.responses.set(`${response.url} ${JSON.stringify(init.headers ?? {})}`, response)
    }
    return response
  }

  private async convert(response: HttpResponse, format: OutputFormat, fullPage: boolean, selector: string | undefined): Promise<ConvertedPage> {
    const key = `${response.url} ${response.status} ${response.body.length} ${format} ${fullPage} ${selector ?? ''}`
    const cached = this.conversions.get(key)
    if (cached) return cached
    const kind = classify(response)
    let page: ConvertedPage
    if (kind === 'html') page = convertHtml(response, { format, fullPage, selector })
    else if (kind === 'pdf') page = await convertPdf(response.body)
    else if (kind === 'json') {
      const text = decodeText(response)
      let pretty = text
      try {
        pretty = JSON.stringify(JSON.parse(text), null, 2)
      } catch {
        // Invalid JSON is shown as received.
      }
      page = { kind, title: '', content: pretty, metadata: {} }
    } else if (kind === 'xml' && selector) {
      const $ = load(decodeText(response), { xml: true })
      page = { kind, title: '', content: $(selector).toArray().map((element) => $.xml(element)).join('\n'), metadata: {} }
    } else page = { kind, title: '', content: kind === 'binary' ? '' : decodeText(response), metadata: {} }
    this.conversions.set(key, page)
    return page
  }

  private async saveBinary(response: HttpResponse): Promise<string> {
    await mkdir(this.downloadDir, { recursive: true })
    const url = new URL(response.url)
    let name = safeDecode(basename(url.pathname)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'download'
    if (!extname(name)) name += extensionFor(response.contentType)
    const extension = extname(name)
    const stem = extension ? name.slice(0, -extension.length) : name
    let path = join(this.downloadDir, name)
    for (let index = 1; existsSync(path); index++) path = join(this.downloadDir, `${stem} (${index})${extension}`)
    await writeFile(path, response.body)
    return path
  }

  async fetch(input: z.infer<typeof webInputs.web_fetch>, resolvePath: (path: string) => string, signal: AbortSignal): Promise<WebOutcome> {
    const init = { method: input.method, headers: input.headers, body: input.body, timeoutMs: input.timeout_ms }
    if (input.save_to) {
      const path = resolvePath(input.save_to)
      const result = await download(this.fetchImpl, { url: input.url, ...init }, path, signal)
      const failed = result.status >= 400
      return {
        output: `${failed ? 'The server answered with an error; its response body' : 'Downloaded'} ${formatBytes(result.bytes)} (${result.contentType || 'unknown type'}, HTTP ${result.status}) from ${result.url} ${failed ? 'was saved' : ''} to ${path}`.replace(/\s+/g, ' '),
        isError: failed
      }
    }

    const response = await this.load(input.url, init, signal)
    const header: string[] = [`URL: ${response.url}`]
    if (response.url !== parseUrl(input.url).toString()) header.push(`Redirected from: ${input.url}`)
    header.push(`Status: ${`${response.status} ${response.statusText}`.trim()} · ${response.contentType || 'no content type'} · ${formatBytes(response.body.length)}${response.truncated ? ' (cut at 50 MB; use save_to for the whole file)' : ''}`)

    const format = input.format ?? 'markdown'
    let content: string
    if (format === 'raw') {
      const kind = classify(response)
      if (kind === 'binary' || kind === 'pdf') {
        const path = await this.saveBinary(response)
        return { output: `${header.join('\n')}\n\nThe response is binary, so it was saved to ${path}`, isError: response.status >= 400 }
      }
      content = kind === 'html' ? loadHtml(response).html() : decodeText(response)
    } else {
      const page = await this.convert(response, format, input.full_page ?? false, input.selector)
      if (page.kind === 'binary') {
        const path = await this.saveBinary(response)
        return { output: `${header.join('\n')}\n\nThe response is binary (${response.contentType || 'unknown type'}), so it was saved to ${path}`, isError: response.status >= 400 }
      }
      if (page.title) header.push(`Title: ${page.title}`)
      header.push(...describeMetadata(page.metadata))
      content = page.content
    }

    const offset = Math.min(input.offset ?? 0, content.length)
    const maxChars = input.max_chars ?? DEFAULT_MAX_CHARS
    const end = Math.min(content.length, offset + maxChars)
    const slice = content.slice(offset, end)
    const footer: string[] = []
    if (offset > 0 || end < content.length) footer.push(`(Characters ${offset}–${end} of ${content.length}.${end < content.length ? ` Call again with offset=${end} to continue.` : ''})`)
    if (content.trim().length === 0 && response.body.length === 0) footer.push('(The response body is empty.)')
    else if (content.trim().length === 0) footer.push('(The page has no readable content in its HTML; it may be built by scripts. Try full_page, format "raw", or the site\'s API or feed.)')
    return {
      output: `${header.join('\n')}\n\n${slice}${footer.length > 0 ? `\n\n${footer.join('\n')}` : ''}`,
      isError: response.status >= 400
    }
  }

  async scrape(input: z.infer<typeof webInputs.web_scrape>, signal: AbortSignal): Promise<WebOutcome> {
    const response = await this.load(input.url, { headers: input.headers, timeoutMs: input.timeout_ms }, signal)
    const kind = classify(response)
    if (kind !== 'html' && kind !== 'xml') throw new ToolError(`${response.url} returned ${response.contentType || 'content'} (${kind}), which has no elements to scrape. Use web_fetch to read it.`)
    const $ = kind === 'xml' ? load(decodeText(response), { xml: true }) : loadHtml(response)
    const limit = input.limit ?? Number.POSITIVE_INFINITY
    const result: Record<string, unknown> = { url: response.url, status: response.status }

    if (input.selector) {
      const items = select($, input.selector)
      result['count'] = items.length
      result['items'] = items.slice(0, limit).map((element) => (input.fields ? pickFields($, element, input.fields, response.url) : describeElement($, element, response.url)))
    } else {
      const parts = input.extract ?? ['metadata', 'links']
      if (parts.includes('metadata')) result['metadata'] = extractMetadata($, response.url)
      if (parts.includes('feeds')) result['feeds'] = extractMetadata($, response.url).feeds ?? []
      if (parts.includes('headings')) {
        result['headings'] = $('h1, h2, h3, h4, h5, h6')
          .toArray()
          .slice(0, limit)
          .map((element) => ({ level: Number(element.tagName.slice(1)), text: $(element).text().replace(/\s+/g, ' ').trim(), id: $(element).attr('id') }))
      }
      if (parts.includes('links')) result['links'] = extractLinks($, response.url).slice(0, limit)
      if (parts.includes('images')) {
        result['images'] = $('img[src]')
          .toArray()
          .map((element) => ({ src: absoluteUrl($(element).attr('src') ?? '', response.url), alt: $(element).attr('alt') ?? '' }))
          .filter((image) => image.src && !image.src.startsWith('data:'))
          .slice(0, limit)
      }
      if (parts.includes('tables')) result['tables'] = $('table').toArray().slice(0, limit).map((table) => tableData($, table))
    }
    return { output: clip(JSON.stringify(result, null, 2)), isError: response.status >= 400 }
  }

  async crawl(input: z.infer<typeof webInputs.web_crawl>, resolvePath: (path: string) => string, signal: AbortSignal): Promise<WebOutcome> {
    const start = parseUrl(input.url)
    const maxPages = input.max_pages ?? 25
    const maxDepth = input.max_depth ?? 2
    const scope = input.scope ?? 'host'
    const include = compileAll(input.include, 'include')
    const exclude = compileAll(input.exclude, 'exclude')
    const concurrency = input.concurrency ?? 4
    const contentChars = input.content_chars ?? 400
    const saveDir = input.save_dir ? resolvePath(input.save_dir) : null
    const init = { headers: input.headers, timeoutMs: input.timeout_ms }
    const startPath = start.pathname.endsWith('/') ? start.pathname : start.pathname.replace(/[^/]*$/, '')

    const normalize = (raw: string, base?: string): string | null => {
      try {
        const url = new URL(raw, base)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
        url.hash = ''
        return url.toString()
      } catch {
        return null
      }
    }
    const inScope = (raw: string): boolean => {
      const url = new URL(raw)
      if (SKIPPED_EXTENSIONS.has(extname(url.pathname).toLowerCase())) return false
      if (scope === 'host' && url.host !== start.host) return false
      if (scope === 'domain' && siteOf(url.hostname) !== siteOf(start.hostname)) return false
      if (scope === 'path' && (url.host !== start.host || !url.pathname.startsWith(startPath))) return false
      if (include.length > 0 && raw !== start.toString() && !include.some((pattern) => pattern.test(raw))) return false
      return !exclude.some((pattern) => pattern.test(raw))
    }

    const seen = new Set<string>()
    const queue: Array<{ url: string; depth: number }> = []
    const enqueue = (url: string, depth: number): void => {
      if (seen.has(url) || !inScope(url)) return
      seen.add(url)
      queue.push({ url, depth })
    }
    const first = normalize(start.toString())
    if (first) {
      seen.add(first)
      queue.push({ url: first, depth: 0 })
    }
    const notes: string[] = []
    if (input.sitemap) {
      const listed = await this.sitemapUrls(start, init, signal, maxPages * 4)
      const before = queue.length
      for (const url of listed) {
        const normalized = normalize(url)
        if (normalized) enqueue(normalized, 1)
      }
      notes.push(
        listed.length === 0
          ? 'No sitemap was found (robots.txt declares none and /sitemap.xml is missing).'
          : `The sitemap listed ${listed.length} URLs; ${queue.length - before} are in scope.`
      )
    }

    interface CrawledPage {
      url: string
      status: number
      depth: number
      title: string
      chars: number
      excerpt: string
      file?: string
      error?: string
      duplicateOf?: string
    }
    const pages: CrawledPage[] = []
    const contentSeen = new Map<string, string>()
    const usedNames = new Set<string>()
    if (saveDir) await mkdir(saveDir, { recursive: true })

    const visit = async (item: { url: string; depth: number }): Promise<void> => {
      try {
        const response = await this.load(item.url, init, signal)
        const kind = classify(response)
        if (kind !== 'html' && kind !== 'pdf' && kind !== 'text' && kind !== 'json' && kind !== 'xml') {
          pages.push({ url: response.url, status: response.status, depth: item.depth, title: '', chars: 0, excerpt: '', error: `skipped ${kind} content (${response.contentType})` })
          return
        }
        const page = await this.convert(response, 'markdown', false, undefined)
        // The same page is often reachable as /, /index.html, with tracking parameters…
        const fingerprint = createHash('sha1').update(page.content).digest('hex')
        const original = contentSeen.get(fingerprint)
        if (original !== undefined && page.content.length > 0) {
          pages.push({ url: response.url, status: response.status, depth: item.depth, title: page.title, chars: page.content.length, excerpt: '', duplicateOf: original })
          return
        }
        contentSeen.set(fingerprint, response.url)
        const record: CrawledPage = { url: response.url, status: response.status, depth: item.depth, title: page.title, chars: page.content.length, excerpt: page.content.slice(0, contentChars) }
        if (saveDir) {
          let name = slugFor(new URL(response.url))
          for (let index = 2; usedNames.has(name.toLowerCase()); index++) name = `${slugFor(new URL(response.url))}_${index}`
          usedNames.add(name.toLowerCase())
          const file = join(saveDir, `${name}.md`)
          await writeFile(file, `---\nurl: ${response.url}\ntitle: ${JSON.stringify(page.title)}\nstatus: ${response.status}\n---\n\n${page.title ? `# ${page.title}\n\n` : ''}${page.content}\n`, 'utf8')
          record.file = file
        }
        pages.push(record)
        if (kind === 'html' && item.depth < maxDepth) {
          for (const link of extractLinks(loadHtml(response), response.url)) {
            const normalized = normalize(link.url)
            if (normalized) enqueue(normalized, item.depth + 1)
          }
        }
      } catch (error) {
        if (signal.aborted) throw error
        pages.push({ url: item.url, status: 0, depth: item.depth, title: '', chars: 0, excerpt: '', error: error instanceof Error ? error.message : String(error) })
      }
    }

    // Breadth-first: each worker takes the shallowest waiting URL.
    let started = 0
    const active = new Set<Promise<void>>()
    while ((queue.length > 0 || active.size > 0) && !signal.aborted) {
      while (queue.length > 0 && active.size < concurrency && started < maxPages) {
        const item = queue.shift()
        if (!item) break
        started++
        const task: Promise<void> = visit(item).finally(() => active.delete(task))
        active.add(task)
      }
      if (active.size === 0) break
      await Promise.race(active)
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')

    if (saveDir) {
      await writeFile(join(saveDir, 'index.json'), JSON.stringify({ start: start.toString(), crawledAt: new Date().toISOString(), pages }, null, 2), 'utf8')
    }
    const ok = pages.filter((page) => !page.error && !page.duplicateOf && page.status < 400).length
    const duplicates = pages.filter((page) => page.duplicateOf).length
    const lines = [
      `Crawled ${pages.length} pages from ${start.toString()} (${ok} OK${duplicates > 0 ? `, ${duplicates} duplicates` : ''}, scope ${scope}, depth ≤ ${maxDepth}).`
    ]
    lines.push(...notes)
    if (queue.length > 0) lines.push(`${queue.length} more in-scope URLs were found but not fetched; raise max_pages to include them.`)
    if (saveDir) lines.push(`Saved to ${saveDir} (index.json lists every page).`)
    lines.push('')
    pages.forEach((page, index) => {
      const state = page.error ? `error: ${page.error}` : page.duplicateOf ? `same content as ${page.duplicateOf}` : `${page.status} · ${page.chars} chars · depth ${page.depth}`
      lines.push(`${index + 1}. ${page.title || '(untitled)'}`, `   ${page.url}  [${state}]`)
      if (page.file) lines.push(`   saved: ${page.file}`)
      if (page.excerpt) lines.push(page.excerpt.split('\n').map((line) => `   ${line}`).join('\n'))
      lines.push('')
    })
    return { output: clip(lines.join('\n').trimEnd()), isError: ok === 0 }
  }

  /** Page URLs from the site's sitemaps (declared in robots.txt, else /sitemap.xml), following sitemap indexes. */
  private async sitemapUrls(start: URL, init: { headers?: Record<string, string>; timeoutMs?: number }, signal: AbortSignal, limit: number): Promise<string[]> {
    const sitemaps: string[] = []
    try {
      const robots = await this.load(new URL('/robots.txt', start).toString(), init, signal)
      if (robots.status < 400) {
        for (const match of decodeText(robots).matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)) if (match[1]) sitemaps.push(match[1])
      }
    } catch (error) {
      if (signal.aborted) throw error
    }
    if (sitemaps.length === 0) sitemaps.push(new URL('/sitemap.xml', start).toString())
    const urls: string[] = []
    const visited = new Set<string>()
    while (sitemaps.length > 0 && urls.length < limit && visited.size < 50) {
      const next = sitemaps.shift()
      if (!next || visited.has(next)) continue
      visited.add(next)
      try {
        const response = await this.load(next, init, signal)
        if (response.status >= 400) continue
        let body = response.body
        if (body[0] === 0x1f && body[1] === 0x8b) body = (await import('node:zlib')).gunzipSync(body)
        const $ = load(body.toString('utf8'), { xml: true })
        $('sitemap > loc').each((_, element) => void sitemaps.push($(element).text().trim()))
        $('url > loc').each((_, element) => void urls.push($(element).text().trim()))
      } catch (error) {
        if (signal.aborted) throw error
        this.log.debug(`Sitemap ${next} could not be read`, error)
      }
    }
    return urls.slice(0, limit)
  }
}

/* ───────────── Scraping helpers ───────────── */

type Element = AnyNode

function select($: CheerioAPI, selector: string, context?: Element): Element[] {
  try {
    return (context ? $(context).find(selector) : $(selector)).toArray()
  } catch (error) {
    throw new ToolError(`The selector "${selector}" is not valid CSS: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function absoluteUrl(value: string, base: string): string {
  try {
    return new URL(value.trim(), base).toString()
  } catch {
    return value
  }
}

function attributesOf($: CheerioAPI, element: Element): Record<string, string> {
  return 'attribs' in element ? { ...element.attribs } : {}
}

function describeElement($: CheerioAPI, element: Element, base: string): Record<string, unknown> {
  const node = $(element)
  const attributes = attributesOf($, element)
  const description: Record<string, unknown> = { tag: 'tagName' in element ? element.tagName : undefined, text: node.text().replace(/\s+/g, ' ').trim() }
  if (Object.keys(attributes).length > 0) description['attributes'] = attributes
  const href = attributes['href'] ?? node.find('a[href]').first().attr('href')
  if (href) description['url'] = absoluteUrl(href, base)
  const src = attributes['src']
  if (src) description['src'] = absoluteUrl(src, base)
  return description
}

const URL_VALUED = new Set(['href', 'src', 'action', 'poster', 'data-src', 'cite'])

function fieldValue($: CheerioAPI, element: Element, attribute: string, base: string): string | undefined {
  const node = $(element)
  if (attribute === 'text') return node.text().replace(/\s+/g, ' ').trim()
  if (attribute === 'html') return node.html() ?? ''
  if (attribute === 'markdown') return htmlToMarkdown($.html(element), base)
  const value = node.attr(attribute)
  if (value === undefined) return undefined
  return URL_VALUED.has(attribute) ? absoluteUrl(value, base) : value
}

function pickFields($: CheerioAPI, element: Element, fields: Record<string, string>, base: string): Record<string, unknown> {
  const item: Record<string, unknown> = {}
  for (const [rawName, spec] of Object.entries(fields)) {
    const many = rawName.endsWith('[]')
    const name = many ? rawName.slice(0, -2) : rawName
    const at = spec.lastIndexOf('@')
    // An @ inside brackets belongs to an attribute selector, not to the field's attribute.
    const splits = at >= 0 && !spec.slice(at).includes(']')
    const selector = (splits ? spec.slice(0, at) : spec).trim()
    const attribute = splits ? spec.slice(at + 1).trim() || 'text' : 'text'
    const targets = selector ? select($, selector, element) : [element]
    const values = targets.map((target) => fieldValue($, target, attribute, base)).filter((value): value is string => value !== undefined)
    item[name] = many ? values : (values[0] ?? null)
  }
  return item
}

function tableData($: CheerioAPI, table: Element): Record<string, unknown> {
  const node = $(table)
  const rows = node
    .find('tr')
    .toArray()
    .filter((row) => $(row).closest('table').is(node))
    .map((row) =>
      $(row)
        .children('th, td')
        .toArray()
        .map((cell) => $(cell).text().replace(/\s+/g, ' ').trim())
    )
  const headerRow = node.find('thead tr').first()
  const firstRowIsHeader = headerRow.length > 0 || (node.find('tr').first().children('th').length > 0 && node.find('tr').first().children('td').length === 0)
  const caption = node.children('caption').text().replace(/\s+/g, ' ').trim()
  return {
    ...(caption ? { caption } : {}),
    headers: firstRowIsHeader ? (rows[0] ?? []) : [],
    rows: firstRowIsHeader ? rows.slice(1) : rows
  }
}
