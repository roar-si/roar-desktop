import { gfm } from '@joplin/turndown-plugin-gfm'
import { Readability } from '@mozilla/readability'
import { load, loadBuffer, type CheerioAPI } from 'cheerio'
import { parseHTML } from 'linkedom'
import type { AnyNode } from 'domhandler'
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
 * Tables need more than the GFM plugin gives: it copies cells one-to-one, so
 * rowspans and colspans silently shift every later value into the wrong
 * column, and block content in a cell makes it fall back to raw HTML. These
 * helpers build the real grid first, then render it.
 */
type Align = 'left' | 'center' | 'right' | undefined

interface TableCell {
  /** Plain text, with nested tables flattened to a readable line. */
  text: string
  /** Inline Markdown for the cell (links, emphasis, code preserved). */
  markdown: string
  header: boolean
  colspan: number
  rowspan: number
  align: Align
}

interface TableSlot {
  cell: TableCell
  /** False for the slots a spanning cell covers beyond its top-left one. */
  origin: boolean
}

export interface ParsedTable {
  caption: string
  columns: number
  /** Slot matrix; every row has `columns` entries. */
  rows: Array<Array<TableSlot | null>>
  /** Number of leading rows that form the table's header. */
  headerRows: number
  aligns: Align[]
  /** True when the grid exceeded the safety budget and was cut short. */
  truncated: boolean
}

/** A marker that survives Turndown so a <br> can become an explicit <br> inside a cell. */
const BREAK_TOKEN = 'ROARBRK7Q'
/**
 * A single colspan is capped separately, but rows × cells × colspan can still
 * describe millions of slots. The whole grid is bounded as well: a table
 * beyond this is flattened to plain text instead of exhausting memory.
 */
const MAX_TABLE_COLUMNS = 512
const MAX_TABLE_CELLS = 50_000

function parseSpan(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback
  const number = Number.parseInt(value.trim(), 10)
  if (!Number.isFinite(number) || number < 1) return fallback
  return Math.min(number, max)
}

function alignmentOf($: CheerioAPI, cell: AnyNode): Align {
  const node = $(cell)
  const declared = (node.attr('align') ?? '').trim().toLowerCase()
  if (declared === 'left' || declared === 'center' || declared === 'right') return declared
  const style = node.attr('style') ?? ''
  const match = /text-align\s*:\s*(left|center|right)/i.exec(style)
  return match?.[1] ? (match[1].toLowerCase() as 'left' | 'center' | 'right') : undefined
}

function directRows($: CheerioAPI, table: AnyNode): AnyNode[] {
  const self = $(table)[0]
  return $(table)
    .find('tr')
    .toArray()
    .filter((row) => $(row).closest('table')[0] === self)
}

function captionOf($: CheerioAPI, table: AnyNode): string {
  return $(table).children('caption').first().text().replace(/\s+/g, ' ').trim()
}

/** A nested table cannot be a Markdown table inside a Markdown cell, so it becomes a compact line. */
function nestedTableText($: CheerioAPI, table: AnyNode, depth: number): string {
  if (depth > 6) return ''
  const parsed = parseTable($, table, 'text', depth + 1)
  return parsed.rows
    .map((row) => row.map((slot) => (slot?.origin ? slot.cell.text : '')).filter(Boolean).join(' · '))
    .filter(Boolean)
    .join(' / ')
}

function cellPlainText($: CheerioAPI, cell: AnyNode, depth: number): string {
  const clone = $(cell).clone()
  clone.find('table').each((_, nested) => {
    $(nested).replaceWith($('<span></span>').text(` ${nestedTableText($, nested, depth)} `))
  })
  clone.find(NON_CONTENT).remove()
  clone.find('br').replaceWith(' ')
  // Lists and blocks are separated so their words cannot run together.
  clone.find('li').each((_, item) => {
    $(item).append('; ')
  })
  clone.find('p, div, section, article, aside, header, footer, h1, h2, h3, h4, h5, h6, blockquote, dl, dt, dd, figcaption, caption, pre').each((_, block) => {
    $(block).before(' ').after(' ')
  })
  return clone
    .text()
    .replace(/\s+/g, ' ')
    .replace(/(?:;\s*)+$/, ';')
    .replace(/;\s*;/g, ';')
    .trim()
}

function cellMarkdown($: CheerioAPI, cell: AnyNode, depth: number): string {
  const clone = $(cell).clone()
  clone.find('table').each((_, nested) => {
    $(nested).replaceWith($('<span></span>').text(` [${nestedTableText($, nested, depth)}] `))
  })
  clone.find(NON_CONTENT).remove()
  clone.find('hr, style').remove()
  // A fenced block cannot live in a GFM table cell: its lines would be read as
  // table rows and the fence would show literally. Each pre block becomes
  // inline code, one span per line, joined by <br>, so the code and its line
  // structure survive inside the cell.
  let blockPrefix = 'ROARPRB'
  while (($(cell).html() ?? '').includes(blockPrefix)) blockPrefix += 'X'
  const blocks: string[] = []
  clone.find('pre').each((_, pre) => {
    const block = $(pre).clone()
    block.find('br').replaceWith($('<span></span>').text('\n'))
    const text = block.text().replace(/\r/g, '').replace(/\n+$/, '')
    // The fence must be longer than any backtick run in the content.
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
    const fence = '`'.repeat(longest + 1)
    const code = text
      .split('\n')
      .map((line) => `${fence}${line.trim() === '' ? ' ' : line}${fence}`)
      .join(BREAK_TOKEN)
    blocks.push(code)
    $(pre).replaceWith($('<span></span>').text(` ${blockPrefix}${blocks.length - 1}Q `))
  })
  clone.find('br').replaceWith($('<span></span>').text(BREAK_TOKEN))
  const html = clone.html() ?? ''
  let markdown = markdownConverter()
    .turndown(html)
    .replace(/\r/g, '')
  blocks.forEach((code, index) => {
    markdown = markdown.split(`${blockPrefix}${index}Q`).join(code)
  })
  markdown = markdown
    // Turndown pads list markers to the width of the marker; inside one cell
    // the extra spaces only add noise.
    .replace(/^(\s*)[-*+]\s{2,}/gm, '$1- ')
    .replace(/^(\s*)(\d+)\.\s{2,}/gm, '$1$2. ')
    .replace(new RegExp(`\\s*${BREAK_TOKEN}\\s*`, 'g'), '<br>')
    .replace(/^\s+|\s+$/g, '')
  return markdown
}

function parseTable($: CheerioAPI, table: AnyNode, mode: 'text' | 'markdown', depth = 0): ParsedTable {
  const rows = directRows($, table)
  const matrix: Array<Array<TableSlot | null>> = rows.map(() => [])
  let headerRows = 0
  let leading = true
  let cellsUsed = 0
  let truncated = false

  rows.forEach((row, rowIndex) => {
    const cells = $(row).children('th, td').toArray()
    const inHead = $(row).closest('thead').length > 0
    const allHeader = cells.length > 0 && cells.every((cell) => $(cell).is('th'))
    if (leading && (inHead || allHeader)) headerRows = rowIndex + 1
    else leading = false

    let column = 0
    for (const element of cells) {
      while (matrix[rowIndex]?.[column]) column++
      if (column >= MAX_TABLE_COLUMNS || cellsUsed >= MAX_TABLE_CELLS) {
        truncated = true
        break
      }
      const node = $(element)
      const cell: TableCell = {
        text: cellPlainText($, element, depth),
        markdown: mode === 'markdown' ? cellMarkdown($, element, depth) : '',
        header: node.is('th'),
        colspan: parseSpan(node.attr('colspan'), 1, Math.min(100, MAX_TABLE_COLUMNS - column)),
        rowspan: parseSpan(node.attr('rowspan'), 1, Math.max(1, rows.length - rowIndex)),
        align: alignmentOf($, element)
      }
      // Never let a span push the grid past the budget.
      const span = Math.min(cell.colspan, MAX_TABLE_COLUMNS - column)
      const rowspan = Math.min(cell.rowspan, Math.max(1, Math.floor((MAX_TABLE_CELLS - cellsUsed) / span)))
      cell.colspan = span
      cell.rowspan = rowspan
      cellsUsed += span * Math.min(rowspan, rows.length - rowIndex)
      for (let dr = 0; dr < rowspan && rowIndex + dr < rows.length; dr++) {
        for (let dc = 0; dc < span; dc++) {
          matrix[rowIndex + dr] ??= []
          const target = matrix[rowIndex + dr]!
          if (!target[column + dc]) target[column + dc] = { cell, origin: dr === 0 && dc === 0 }
        }
      }
      column += span
    }
  })

  const columns = Math.min(MAX_TABLE_COLUMNS, matrix.reduce((max, row) => Math.max(max, row.length), 0))
  for (const row of matrix) {
    for (let column = 0; column < columns; column++) row[column] ??= null
  }
  const aligns: Align[] = Array.from({ length: columns }, (_, column) => {
    for (const row of matrix) {
      const align = row[column]?.cell.align
      if (align) return align
    }
    return undefined
  })
  return { caption: captionOf($, table), columns, rows: matrix, headerRows, aligns, truncated }
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n+/g, '<br>').trim()
}

function tableRow(cells: string[]): string {
  return `| ${cells.map(escapeCell).join(' | ')} |`
}

function separator(aligns: Align[]): string {
  return `| ${aligns.map((align) => (align === 'left' ? ':---' : align === 'center' ? ':---:' : align === 'right' ? '---:' : '---')).join(' | ')} |`
}

/** A table flattened to "row / row" text, for a grid too large to render as pipes. */
function flattenedTable(parsed: ParsedTable): string {
  return parsed.rows
    .map((row) => row.map((slot) => (slot?.origin ? slot.cell.text : '')).filter(Boolean).join(' · '))
    .filter(Boolean)
    .join(' / ')
}

/** Renders a table as a GFM pipe table, expanding spanning cells across the grid. */
export function tableToMarkdown($: CheerioAPI, table: AnyNode): string {
  const parsed = parseTable($, table, 'markdown')
  if (parsed.columns === 0) return ''
  if (parsed.truncated) return flattenedTable(parsed)

  const header = Array.from({ length: parsed.columns }, (_, column) => {
    if (parsed.headerRows === 0) return ''
    const labels: string[] = []
    for (let row = 0; row < parsed.headerRows; row++) {
      const slot = parsed.rows[row]?.[column]
      const value = slot?.cell.markdown.trim() ?? ''
      if (value && !labels.includes(value)) labels.push(value)
    }
    return labels.join(' / ')
  })

  const body = parsed.rows.slice(parsed.headerRows).filter((row) => row.some((slot) => slot?.origin))
  const lines: string[] = []
  if (parsed.caption) lines.push(`*${parsed.caption}*`, '')
  lines.push(tableRow(header), separator(parsed.aligns))
  for (const row of body) {
    lines.push(tableRow(row.map((slot) => (slot?.origin ? slot.cell.markdown : ''))))
  }
  return lines.join('\n')
}

/** A table as plain rows of tab-separated cells, for the text format. */
export function tableToText($: CheerioAPI, table: AnyNode): string {
  const parsed = parseTable($, table, 'text')
  if (parsed.columns === 0) return ''
  if (parsed.truncated) return flattenedTable(parsed)
  const lines: string[] = []
  if (parsed.caption) lines.push(parsed.caption)
  for (const row of parsed.rows) {
    lines.push(row.map((slot) => (slot?.origin ? slot.cell.text : '')).join('\t'))
  }
  return lines.join('\n')
}

/** The structured form returned by web_scrape's tables extraction. */
export function tableData($: CheerioAPI, table: AnyNode): { caption?: string; headers: string[]; rows: string[][]; align?: string[] } {
  const parsed = parseTable($, table, 'text')
  const headers = Array.from({ length: parsed.columns }, (_, column) => {
    if (parsed.headerRows === 0) return ''
    const labels: string[] = []
    for (let row = 0; row < parsed.headerRows; row++) {
      const value = parsed.rows[row]?.[column]?.cell.text ?? ''
      if (value && !labels.includes(value)) labels.push(value)
    }
    return labels.join(' / ')
  })
  const rows = parsed.rows
    .slice(parsed.headerRows)
    .filter((row) => row.some((slot) => slot?.origin))
    .map((row) => row.map((slot) => (slot?.origin ? slot.cell.text : '')))
  const result: { caption?: string; headers: string[]; rows: string[][]; align?: string[] } = {
    ...(parsed.caption ? { caption: parsed.caption } : {}),
    headers,
    rows
  }
  if (parsed.aligns.some((align) => align !== undefined)) result.align = parsed.aligns.map((align) => align ?? '')
  return result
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

/**
 * The prefix a continued line needs to stay inside the same container as the
 * line a table was found on: blockquote markers are kept, and a list marker or
 * indentation becomes spaces of the same width.
 */
function continuationPrefix(before: string): string {
  let out = ''
  let index = 0
  while (index < before.length) {
    const char = before[index] ?? ''
    if (char === '>') {
      out += '> '
      index += 1
      if (before[index] === ' ') index += 1
      continue
    }
    if (char === ' ' || char === '\t') {
      out += ' '
      index += 1
      continue
    }
    const marker = /^(?:[-*+]|\d+[.)])/.exec(before.slice(index))
    out += ' '.repeat(marker ? marker[0].length : 1)
    index += marker ? marker[0].length : 1
  }
  return out
}

/**
 * Puts a rendered table where its placeholder is, keeping it inside the list
 * item or blockquote the source table belonged to. (Replacing the placeholder
 * with a bare multi-line string would break the table out of that container.)
 */
function insertTable(markdown: string, token: string, table: string): string {
  return markdown
    .split('\n')
    .flatMap((line) => {
      const at = line.indexOf(token)
      if (at === -1) return [line]
      const lines = table.split('\n')
      const prefix = continuationPrefix(line.slice(0, at))
      return [
        line.slice(0, at) + (lines[0] ?? ''),
        ...lines.slice(1).map((entry) => `${prefix}${entry}`),
        line.slice(at + token.length)
      ]
    })
    .join('\n')
}

/** Converts an HTML fragment to GitHub-flavoured Markdown; with baseUrl, relative links become absolute. */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
  const $ = load(html)
  if (baseUrl) absolutize($, baseUrl)

  // Tables are rendered independently so spans can be expanded and inline
  // formatting kept. Placeholders survive Turndown untouched and are swapped
  // for the finished table afterwards.
  const tables = $('table')
    .toArray()
    .filter((table) => $(table).parents('table').length === 0)
  let prefix = 'ROARTBLX'
  while ($.html().includes(prefix)) prefix += 'X'
  const tokens = tables.map((_, index) => `${prefix}${index}QZ`)
  const rendered = tables.map((table) => tableToMarkdown($, table))
  tables.forEach((table, index) => {
    $(table).replaceWith($('<p></p>').text(tokens[index] ?? ''))
  })

  let markdown = markdownConverter().turndown($.html())
  tokens.forEach((token, index) => {
    markdown = insertTable(markdown, token, rendered[index] ?? '')
  })
  return markdown.replace(/\n{3,}/g, '\n\n').trim()
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tr', 'ul'
])

/** Plain text with line breaks where the blocks of the page break, and tables as tab-separated rows. */
export function htmlToText(html: string): string {
  const $ = load(html)
  $(NON_CONTENT).remove()
  // Replace tables with text lines first; the walker tree below is plain nodes.
  $('table').each((_, table) => {
    const lines = tableToText($, table).split('\n')
    const replacement = $('<div></div>')
    lines.forEach((line, index) => {
      if (index > 0) replacement.append('<br>')
      replacement.append($('<span></span>').text(line))
    })
    $(table).replaceWith(replacement)
  })
  const parts: string[] = []
  interface Node {
    type: string
    name?: string
    data?: string
    children?: Node[]
  }
  const walk = (nodes: Node[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') parts.push((node.data ?? '').replace(/[^\S\t\n]+/g, ' '))
      else if (node.type === 'tag' || node.type === 'root') {
        // <br> is a line break inside the block, not a block of its own.
        if (node.name === 'br') {
          parts.push('\n')
          continue
        }
        const block = node.name !== undefined && BLOCK_TAGS.has(node.name)
        if (block) parts.push('\n')
        walk(node.children ?? [])
        if (block) parts.push('\n')
      }
    }
  }
  walk($.root().toArray() as unknown as Node[])
  const lines = parts
    .join('')
    .split('\n')
    // Collapse runs of spaces (HTML layout whitespace) and trim them from the
    // line edges, but keep tabs: they separate table cells, and an empty cell
    // at either end of a row ("a\t\tc", "\tb\t") must not disappear.
    .map((line) => line.replace(/ {2,}/g, ' ').replace(/^ +| +$/g, ''))
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')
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
