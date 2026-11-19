import { gfm } from '@joplin/turndown-plugin-gfm'
import { Readability } from '@mozilla/readability'
import { load, loadBuffer, type CheerioAPI } from 'cheerio'
import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'
import { ToolError } from '../files'
import type { HttpResponse } from './http'

export type ContentKind = 'html' | 'pdf' | 'json' | 'xml' | 'text' | 'binary'
export type OutputFormat = 'markdown' | 'text' | 'html'

export interface PageMetadata {
  title?: string
  description?: string
  author?: string
  siteName?: string
  published?: string
  modified?: string
  language?: string
  canonical?: string
  image?: string
  type?: string
  keywords?: string
  feeds?: Array<{ title: string; url: string; type: string }>
  jsonLd?: unknown[]
  pdfPages?: number
}

export interface PageLink {
  url: string
  text: string
}

export interface ConvertedPage {
  kind: ContentKind
  title: string
  content: string
  metadata: PageMetadata
}

/* ───────────── Classification ───────────── */

function charsetOf(contentType: string): string | undefined {
  return /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1]
}

function looksBinary(body: Buffer): boolean {
  const sample = body.subarray(0, 4096)
  let control = 0
  for (const byte of sample) {
    if (byte === 0) return true
    if (byte < 9 || (byte > 13 && byte < 32)) control++
  }
  return sample.length > 0 && control / sample.length > 0.1
}

export function classify(response: HttpResponse): ContentKind {
  const type = response.contentType.split(';')[0]?.trim() ?? ''
  const head = response.body.subarray(0, 1024).toString('latin1').trimStart().toLowerCase()
  if (type === 'application/pdf' || head.startsWith('%pdf-')) return 'pdf'
  if (type === 'text/html' || type === 'application/xhtml+xml' || head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html'
  if (type.endsWith('json') || type.endsWith('+json')) return 'json'
  if (type.endsWith('xml') || type.endsWith('+xml') || head.startsWith('<?xml') || head.startsWith('<rss') || head.startsWith('<feed')) return 'xml'
  if (type.startsWith('text/') || type === 'application/javascript' || type === 'application/x-javascript' || type === 'application/ecmascript') return 'text'
  if (type === '' || type === 'application/octet-stream') return looksBinary(response.body) ? 'binary' : 'text'
  return looksBinary(response.body) ? 'binary' : 'text'
}

/** Decodes a non-HTML text body using the declared charset, falling back to UTF-8. */
export function decodeText(response: HttpResponse): string {
  const label = charsetOf(response.contentType) ?? 'utf-8'
  try {
    return new TextDecoder(label).decode(response.body).replace(/^﻿/, '')
  } catch {
    return new TextDecoder('utf-8').decode(response.body).replace(/^﻿/, '')
  }
}

/** Parses HTML with full charset sniffing (HTTP header, BOM, <meta charset>). */
export function loadHtml(response: HttpResponse): CheerioAPI {
  return loadBuffer(response.body, { baseURI: response.url, encoding: { transportLayerEncodingLabel: charsetOf(response.contentType) } })
}

/* ───────────── HTML preparation ───────────── */

const URL_ATTRIBUTES: Array<[string, string]> = [
  ['a', 'href'],
  ['area', 'href'],
  ['img', 'src'],
  ['source', 'src'],
  ['video', 'src'],
  ['audio', 'src'],
  ['iframe', 'src'],
  ['link', 'href'],
  ['form', 'action']
]

function absolute(value: string, base: string): string | undefined {
  try {
    return new URL(value.trim(), base).toString()
  } catch {
    return undefined
  }
}

/** The document's base URL: <base href> if present, else the response URL. */
function baseOf($: CheerioAPI, url: string): string {
  const declared = $('base[href]').first().attr('href')
  return (declared && absolute(declared, url)) || url
}

/** Rewrites relative links and image sources to absolute URLs, and resolves lazy-loaded images. */
function absolutize($: CheerioAPI, url: string): void {
  const base = baseOf($, url)
  $('img').each((_, element) => {
    const img = $(element)
    const lazy = img.attr('data-src') ?? img.attr('data-lazy-src') ?? img.attr('data-original')
    const src = img.attr('src') ?? ''
    if (lazy && (!src || src.startsWith('data:'))) img.attr('src', lazy)
    img.removeAttr('srcset')
  })
  for (const [tag, attribute] of URL_ATTRIBUTES) {
    $(`${tag}[${attribute}]`).each((_, element) => {
      const node = $(element)
      const value = node.attr(attribute) ?? ''
      if (/^(data|javascript|mailto|tel):/i.test(value.trim()) || value.trim().startsWith('#')) return
      const resolved = absolute(value, base)
      if (resolved) node.attr(attribute, resolved)
    })
  }
  // Inline images carry no information as text and can be enormous.
  $('img[src^="data:"]').remove()
}

const NON_CONTENT = 'script, style, noscript, template, svg, canvas, iframe, object, embed, link, meta'

/**
 * Markdown tables hold only inline content. Cells with lists, paragraphs or
 * code would otherwise be kept as raw HTML by the GFM plugin, so their block
 * structure is flattened to inline text first.
 */
function flattenTableCells($: CheerioAPI): void {
  $('td, th').each((_, cell) => {
    const node = $(cell)
    // Elements are unwrapped in place (their children moved, not re-parsed), so nested matches stay attached.
    node.find('br').replaceWith(' ')
    node.find('pre, code').each((__, item) => {
      $(item).replaceWith($('<span></span>').text($(item).text()))
    })
    node.find('li').each((__, item) => {
      $(item).append('; ')
    })
    node.find('ul, ol, li, p, div, section, h1, h2, h3, h4, h5, h6, blockquote, dl, dt, dd, figure, figcaption').each((__, item) => {
      const element = $(item)
      element.after(' ')
      element.replaceWith(element.contents())
    })
    node.find('hr, style').remove()
  })
}

let turndown: TurndownService | null = null
function markdownConverter(): TurndownService {
  if (turndown) return turndown
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*',
    linkStyle: 'inlined'
  })
  service.use(gfm)
  service.remove(['script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'canvas'])
  // Images without a source or description add nothing to the text.
  service.addRule('images', {
    filter: 'img',
    replacement: (_content, node) => {
      const element = node as unknown as { getAttribute(name: string): string | null }
      const src = element.getAttribute('src') ?? ''
      const alt = (element.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim()
      if (!src) return alt
      return `![${alt.replace(/[[\]]/g, '')}](${src})`
    }
  })
  turndown = service
  return service
}

/** Converts an HTML fragment to GitHub-flavoured Markdown; with baseUrl, relative links become absolute. */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  const $ = load(html)
  if (baseUrl) absolutize($, baseUrl)
  flattenTableCells($)
  const markdown = markdownConverter().turndown($.html())
  return markdown.replace(/\n{3,}/g, '\n\n').trim()
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul'
])

/** Plain text with line breaks where the blocks of the page break. */
export function htmlToText(html: string): string {
  const $ = load(html)
  $(NON_CONTENT).remove()
  const parts: string[] = []
  interface Node {
    type: string
    name?: string
    data?: string
    children?: Node[]
  }
  const walk = (nodes: Node[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') parts.push((node.data ?? '').replace(/\s+/g, ' '))
      else if (node.type === 'tag' || node.type === 'root') {
        const block = node.name !== undefined && BLOCK_TAGS.has(node.name)
        if (block) parts.push('\n')
        if (node.name === 'td' || node.name === 'th') parts.push('\t')
        walk(node.children ?? [])
        if (block) parts.push('\n')
      }
    }
  }
  walk($.root().toArray() as unknown as Node[])
  return parts
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, (run) => (run.includes('\t') ? '\t' : ' ')).trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/* ───────────── Metadata and links ───────────── */

export function extractMetadata($: CheerioAPI, url: string): PageMetadata {
  const meta = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = $(`meta[property="${key}"], meta[name="${key}"], meta[itemprop="${key}"]`).first().attr('content')?.trim()
      if (value) return value
    }
    return undefined
  }
  const base = baseOf($, url)
  const feeds = $('link[rel~="alternate"][href]')
    .toArray()
    .map((element) => {
      const node = $(element)
      const type = node.attr('type') ?? ''
      return { title: node.attr('title')?.trim() ?? '', url: absolute(node.attr('href') ?? '', base) ?? '', type }
    })
    .filter((feed) => feed.url && /rss|atom|feed\+json/i.test(feed.type))
  const jsonLd: unknown[] = []
  $('script[type="application/ld+json"]').each((_, element) => {
    try {
      jsonLd.push(JSON.parse($(element).text()))
    } catch {
      // Malformed structured data is common and is simply skipped.
    }
  })
  const canonical = $('link[rel="canonical"][href]').first().attr('href')
  const image = meta('og:image', 'twitter:image')
  const metadata: PageMetadata = {
    title: meta('og:title', 'twitter:title') ?? ($('title').first().text().replace(/\s+/g, ' ').trim() || undefined),
    description: meta('description', 'og:description', 'twitter:description'),
    author: meta('author', 'article:author', 'parsely-author'),
    siteName: meta('og:site_name', 'application-name'),
    published: meta('article:published_time', 'datePublished', 'date', 'pubdate', 'dc.date', 'DC.date.issued'),
    modified: meta('article:modified_time', 'og:updated_time', 'dateModified', 'last-modified'),
    language: $('html').attr('lang')?.trim() || meta('og:locale', 'language'),
    canonical: canonical ? absolute(canonical, base) : undefined,
    image: image ? absolute(image, base) : undefined,
    type: meta('og:type'),
    keywords: meta('keywords'),
    feeds: feeds.length > 0 ? feeds : undefined,
    jsonLd: jsonLd.length > 0 ? jsonLd : undefined
  }
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined)) as PageMetadata
}

/** Every distinct link on the page, absolute, in document order. */
export function extractLinks($: CheerioAPI, url: string): PageLink[] {
  const base = baseOf($, url)
  const seen = new Set<string>()
  const links: PageLink[] = []
  $('a[href], area[href]').each((_, element) => {
    const node = $(element)
    const href = (node.attr('href') ?? '').trim()
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return
    const resolved = absolute(href, base)
    if (!resolved) return
    const key = resolved.replace(/#.*$/, '')
    if (seen.has(key)) return
    seen.add(key)
    const text = (node.text() || node.attr('title') || node.attr('aria-label') || node.find('img').attr('alt') || '').replace(/\s+/g, ' ').trim()
    links.push({ url: resolved, text })
  })
  return links
}

/* ───────────── Conversion ───────────── */

interface ReadableArticle {
  title: string
  html: string
  siteName?: string
  published?: string
}

/** The page's main content, as Firefox Reader View finds it. */
function readable($: CheerioAPI): ReadableArticle | null {
  const { document } = parseHTML($.html())
  // Classes stay so code blocks keep their language-* class; Markdown conversion ignores the rest.
  const article = new Readability(document as unknown as Document, { charThreshold: 300, keepClasses: true }).parse()
  if (!article?.content) return null
  return {
    title: article.title ?? '',
    html: article.content,
    siteName: article.siteName ?? undefined,
    published: article.publishedTime ?? undefined
  }
}

export interface HtmlOptions {
  format: OutputFormat
  /** Keep navigation, headers and footers instead of extracting the main content. */
  fullPage: boolean
  /** Only the elements matching this CSS selector. */
  selector?: string
}

export function convertHtml(response: HttpResponse, options: HtmlOptions): ConvertedPage {
  const $ = loadHtml(response)
  const metadata = extractMetadata($, response.url)
  absolutize($, response.url)
  const title = metadata.title ?? ''

  let html: string
  if (options.selector) {
    let matches
    try {
      matches = $(options.selector)
    } catch (error) {
      throw new ToolError(`The selector "${options.selector}" is not valid CSS: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (matches.length === 0) throw new ToolError(`No element on ${response.url} matches the selector "${options.selector}".`)
    html = matches
      .toArray()
      .map((element) => $.html(element))
      .join('\n<hr>\n')
  } else if (options.fullPage) {
    $(NON_CONTENT).remove()
    html = $('body').html() ?? $.html()
  } else {
    const article = readable($)
    // Reader View can miss on index pages, app shells and listings; the whole body is the better answer there.
    const bodyText = $('body').text().replace(/\s+/g, ' ').length
    const articleText = article ? load(article.html).text().replace(/\s+/g, ' ').length : 0
    if (article && articleText >= Math.min(500, bodyText * 0.25)) {
      html = article.html
      // Reader View's byline is a guess from page text and often picks up headings; authors come from metadata only.
      if (article.published && !metadata.published) metadata.published = article.published
    } else {
      $(NON_CONTENT).remove()
      $('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]').remove()
      html = $('body').html() ?? $.html()
    }
  }

  const content = options.format === 'html' ? html.trim() : options.format === 'text' ? htmlToText(html) : htmlToMarkdown(html)
  return { kind: 'html', title, content, metadata }
}

type Unpdf = typeof import('unpdf')
let unpdf: Promise<Unpdf> | null = null

export async function convertPdf(body: Buffer): Promise<ConvertedPage> {
  unpdf ??= import('unpdf')
  const { getDocumentProxy, extractText, getMeta } = await unpdf
  let document
  try {
    document = await getDocumentProxy(new Uint8Array(body))
  } catch (error) {
    throw new ToolError(`The PDF could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const { totalPages, text } = await extractText(document, { mergePages: false })
    const info = await getMeta(document).catch(() => null)
    const record = (info?.info ?? {}) as Record<string, unknown>
    const title = typeof record['Title'] === 'string' ? record['Title'].trim() : ''
    const pages = text.map((page, index) => `--- Page ${index + 1} of ${totalPages} ---\n${page.trim()}`)
    const metadata: PageMetadata = { pdfPages: totalPages }
    if (title) metadata.title = title
    if (typeof record['Author'] === 'string' && record['Author'].trim()) metadata.author = record['Author'].trim()
    return { kind: 'pdf', title, content: pages.join('\n\n'), metadata }
  } finally {
    await document.loadingTask.destroy().catch(() => undefined)
  }
}
