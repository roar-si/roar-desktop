import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentRuntime, type ToolOutcome } from '../../src/main/agent'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const never = new AbortController().signal

/** A minimal but valid two-page PDF with real text, its xref offsets computed. */
function makePdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    null,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Title (Roar Test Paper) /Author (Ada Lovelace) >>'
  ]
  const stream = (text: string): string => {
    const body = `BT /F1 12 Tf 20 150 Td (${text}) Tj ET`
    return `<< /Length ${body.length} >>\nstream\n${body}\nendstream`
  }
  objects[3] = stream('First page about engines')
  objects[5] = stream('Second page with results')
  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 8 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

const ARTICLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Engines of Search</title>
<meta name="description" content="How search engines rank pages.">
<meta name="author" content="Grace Hopper">
<meta property="article:published_time" content="2026-11-01T10:00:00Z">
<link rel="canonical" href="/articles/engines">
<link rel="alternate" type="application/rss+xml" title="Feed" href="/feed.xml">
<script type="application/ld+json">{"@type":"Article","headline":"Engines of Search"}</script>
<style>body{color:red}</style><script>window.tracking = true</script></head>
<body><nav><a href="/">Home</a> <a href="/about">About</a> MENU-NAVIGATION</nav>
<article><h1>Engines of Search</h1>
<p>Search engines crawl the web, build an index and rank pages. This paragraph is long enough to be the main content of the page, and it keeps going so that Reader View recognises it as an article worth extracting rather than boilerplate.</p>
<p>Ranking uses <a href="/ranking?x=1">many signals</a>, including links and text relevance. Another sentence adds more words for the readability scoring so the article clearly wins over the navigation and footer.</p>
<h2>Comparison</h2>
<table><thead><tr><th>Engine</th><th>Features</th></tr></thead>
<tbody><tr><td>Alpha</td><td><ul><li>fast</li><li>free</li></ul></td></tr><tr><td>Beta</td><td><div><p>accurate</p></div><code>beta()</code></td></tr></tbody></table>
<p><img data-src="/img/diagram.png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Diagram"></p>
<pre><code class="language-python">print("hello")</code></pre>
<p>More text so the article is substantial. Indexes are inverted lists mapping terms to documents, and the ranking combines them with link analysis for the final order.</p>
</article><footer>FOOTER-BOILERPLATE &copy; 2026</footer></body></html>`

const LATIN1 = Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"><title>Caf'), Buffer.from([0xe9]), Buffer.from('</title></head><body><p>Cr'), Buffer.from([0xe8]), Buffer.from('me br'), Buffer.from([0xfb]), Buffer.from('l'), Buffer.from([0xe9]), Buffer.from(' '), Buffer.from([0x80]), Buffer.from('5</p></body></html>')])

const LIST_PAGE = `<html><body><ul id="products">
<li class="product" data-id="1"><h2><a href="/p/1">Widget</a></h2><span class="price">$5</span><span class="tag">new</span><span class="tag">sale</span></li>
<li class="product" data-id="2"><h2><a href="/p/2">Gadget</a></h2><span class="price">$9</span></li>
<li class="product" data-id="3"><h2><a href="/p/3">Doohickey</a></h2><span class="price">$2</span><span class="tag">old</span></li>
</ul><h1 id="top">Shop</h1><h2>Section</h2><img src="/a.png" alt="A"><table><caption>Prices</caption><tr><th>Item</th><th>Price</th></tr><tr><td>Widget</td><td>5</td></tr></table></body></html>`

function sitePage(title: string, links: string[], text = title): string {
  return `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${text} ${'content '.repeat(30)}</p>${links.map((link) => `<a href="${link}">${link}</a>`).join(' ')}</main></body></html>`
}

const SITE: Record<string, string> = {
  '/docs/': sitePage('Docs home', ['/docs/a', '/docs/b', '/docs/index.html', '/blog/x', 'https://elsewhere.example/', '/docs/logo.png', '/docs/a#section'], 'home'),
  '/docs/index.html': sitePage('Docs home', ['/docs/a', '/docs/b', '/docs/index.html', '/blog/x', 'https://elsewhere.example/', '/docs/logo.png', '/docs/a#section'], 'home'),
  '/docs/a': sitePage('Page A', ['/docs/c', '/docs/']),
  '/docs/b': sitePage('Page B', ['/docs/private/secret']),
  '/docs/c': sitePage('Page C', ['/docs/d']),
  '/docs/d': sitePage('Page D', []),
  '/docs/private/secret': sitePage('Secret', []),
  '/docs/from-sitemap': sitePage('From sitemap', []),
  '/blog/x': sitePage('Blog X', [])
}

interface Recorded {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

let server: Server
let base: string
let work: string
let runtime: AgentRuntime
let searxng = ''
const requests: Recorded[] = []

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': type, ...headers })
  res.end(body)
}

function handle(req: IncomingMessage, res: ServerResponse, body: string): void {
  const url = new URL(req.url ?? '/', base)
  const q = url.searchParams
  requests.push({ method: req.method ?? 'GET', url: url.toString(), headers: req.headers, body })
  const path = url.pathname

  if (path === '/article') return send(res, 200, 'text/html; charset=utf-8', ARTICLE)
  if (path === '/latin1') return send(res, 200, 'text/html', LATIN1)
  if (path === '/list') return send(res, 200, 'text/html', LIST_PAGE)
  if (path === '/long') return send(res, 200, 'text/plain; charset=utf-8', Array.from({ length: 1000 }, (_, i) => `line ${i}`).join('\n'))
  if (path === '/data.json') return send(res, 200, 'application/json', '{"name":"roar","tags":["a","b"]}')
  if (path === '/paper.pdf') return send(res, 200, 'application/pdf', makePdf())
  if (path === '/image') return send(res, 200, 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
  if (path === '/missing') return send(res, 404, 'text/html', '<html><body><main><h1>Not here</h1><p>The page was removed.</p></main></body></html>')
  if (path === '/empty404') return send(res, 404, 'text/html', '')
  if (path === '/redirect') return send(res, 302, 'text/plain', '', { location: '/article' })
  if (path === '/slow') return void setTimeout(() => send(res, 200, 'text/plain', 'late'), 3000)
  if (path === '/echo') return send(res, 200, 'application/json', JSON.stringify({ method: req.method, body, auth: req.headers['authorization'] ?? null }))
  if (path === '/script-app') return send(res, 200, 'text/html', '<html><body><div id="root"></div><script src="/app.js"></script></body></html>')
  if (path === '/feed.xml') {
    return send(res, 200, 'application/rss+xml', '<?xml version="1.0"?><rss><channel><item><title>One</title><link>https://x.example/1</link></item><item><title>Two</title><link>https://x.example/2</link></item></channel></rss>')
  }

  if (path === '/robots.txt') return send(res, 200, 'text/plain', `User-agent: *\nSitemap: ${base}/sitemap_index.xml\n`)
  if (path === '/sitemap_index.xml') return send(res, 200, 'application/xml', `<?xml version="1.0"?><sitemapindex><sitemap><loc>${base}/sitemap1.xml.gz</loc></sitemap></sitemapindex>`)
  if (path === '/sitemap1.xml.gz') {
    return send(res, 200, 'application/x-gzip', gzipSync(`<?xml version="1.0"?><urlset><url><loc>${base}/docs/from-sitemap</loc></url><url><loc>${base}/blog/x</loc></url></urlset>`))
  }
  if (SITE[path]) return send(res, 200, 'text/html', SITE[path])

  /* ── Search sources ── */
  if (path === '/mwmbl') {
    const results = Array.from({ length: 25 }, (_, i) => ({
      url: i === 3 ? 'https://blocked.example/page' : i === 4 ? 'https://docs.wanted.example/x' : `https://site${i}.example/${q.get('s')?.replace(/\s+/g, '-')}`,
      title: [{ value: `Result ${i} `, is_bold: false }, { value: q.get('s') ?? '', is_bold: true }],
      extract: [{ value: `Snippet ${i}`, is_bold: false }],
      source: 'mwmbl'
    }))
    return send(res, 200, 'application/json', JSON.stringify(results))
  }
  if (path === '/ddg') {
    return send(res, 200, 'application/json', JSON.stringify({ Heading: 'Tokio (software)', AbstractText: 'Tokio is a Rust runtime.', AbstractURL: 'https://en.wikipedia.org/wiki/Tokio_(software)', Answer: '', Definition: '' }))
  }
  if (path === '/bing') {
    const now = new Date().toUTCString()
    const old = new Date(Date.now() - 40 * 86_400_000).toUTCString()
    return send(
      res,
      200,
      'application/xml',
      `<?xml version="1.0"?><rss xmlns:News="x"><channel>
<item><title>Fresh story</title><link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;url=https%3a%2f%2fnews.example%2ffresh&amp;c=1</link><description>New &amp; hot</description><pubDate>${now}</pubDate><News:Source>Example News</News:Source></item>
<item><title>Old story</title><link>https://news.example/old</link><description>Stale</description><pubDate>${old}</pubDate></item>
</channel></rss>`
    )
  }
  if (path === '/wiki') {
    return send(res, 200, 'application/json', JSON.stringify({ query: { searchinfo: { suggestion: 'tokyo' }, search: [{ title: 'Tokio (software)', snippet: 'A <span class="searchmatch">Rust</span> library', timestamp: '2026-01-01T00:00:00Z', wordcount: 1372 }] } }))
  }
  if (path === '/github') {
    // Recency filters compare against now, so the push date is relative to it
    // and the result survives the 'week' window however long this file lives.
    return send(res, 200, 'application/json', JSON.stringify({ total_count: 1, items: [{ full_name: 'tokio-rs/tokio', html_url: 'https://github.com/tokio-rs/tokio', description: 'Runtime', stargazers_count: 30000, language: 'Rust', pushed_at: new Date(Date.now() - 86_400_000).toISOString() }] }))
  }
  if (path === '/se') {
    return send(res, 200, 'application/json', JSON.stringify({ quota_remaining: 5, items: [{ title: 'How to use &quot;spawn&quot;?', link: 'https://stackoverflow.com/q/1', body: '<p>Question <b>body</b></p>', score: 7, answer_count: 2, is_answered: true, tags: ['rust', 'tokio'], creation_date: 1_700_000_000 }] }))
  }
  if (path === '/hn') {
    return send(res, 200, 'application/json', JSON.stringify({ hits: [{ objectID: '42', title: 'Show HN: Thing', url: '', points: 10, num_comments: 3, created_at: '2026-11-01T00:00:00Z', story_text: '<p>Text post</p>' }] }))
  }
  if (path === '/arxiv') {
    return send(
      res,
      200,
      'application/atom+xml',
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/1706.03762v7</id><published>2017-06-12T17:57:34Z</published><title>Attention Is All
 You Need</title><summary>  The dominant sequence transduction models...  </summary><author><name>Ashish Vaswani</name></author><author><name>Noam Shazeer</name></author><link title="pdf" href="http://arxiv.org/pdf/1706.03762v7"/></entry></feed>`
    )
  }
  if (path === '/searx/search') {
    if (q.get('format') !== 'json') return send(res, 400, 'text/plain', 'bad')
    return send(
      res,
      200,
      'application/json',
      JSON.stringify({
        query: q.get('q'),
        number_of_results: 2,
        results: [
          { url: 'https://searx-result.example/1', title: 'SearX one', content: 'First <b>hit</b>', engine: 'google', engines: ['google', 'bing'], publishedDate: null },
          { url: 'https://searx-result.example/2', title: 'SearX two', content: 'Second', engine: 'duckduckgo', engines: ['duckduckgo'] }
        ],
        answers: ['42'],
        infoboxes: [{ infobox: 'Tokio', content: '<p>An async runtime</p>', id: 'https://tokio.rs' }],
        suggestions: ['tokio tutorial'],
        unresponsive_engines: [['brave', 'timeout']]
      })
    )
  }
  if (path === '/searx-closed/search') return send(res, 403, 'text/html', 'Forbidden')
  if (path === '/searx-empty/search') return send(res, 200, 'application/json', JSON.stringify({ results: [], answers: [], infoboxes: [], suggestions: [] }))
  return send(res, 404, 'text/plain', 'not found')
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  work = await mkdtemp(join(tmpdir(), 'roar-web-'))
  runtime = new AgentRuntime(silent, globalThis.fetch, undefined, {
    settings: () => ({ searxngUrl: searxng }),
    downloadDir: join(work, 'downloads'),
    endpoints: {
      mwmbl: `${base}/mwmbl`,
      duckduckgo: `${base}/ddg`,
      bingNews: `${base}/bing`,
      wikipedia: `${base}/wiki?lang={lang}`,
      github: `${base}/github`,
      stackexchange: `${base}/se`,
      hackernews: `${base}/hn`,
      arxiv: `${base}/arxiv`
    }
  })
})
afterAll(async () => {
  runtime.dispose()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(work, { recursive: true, force: true })
})

let counter = 0
function call(name: string, input: Record<string, unknown>, signal = never): Promise<ToolOutcome> {
  return runtime.execute({ id: `w${++counter}`, name, input }, { cwd: work, signal })
}
function lastRequest(path: string): URL {
  const found = [...requests].reverse().find((request) => new URL(request.url).pathname === path)
  if (!found) throw new Error(`no request to ${path}`)
  return new URL(found.url)
}

describe('tool registration', () => {
  it('offers the four web tools with JSON schemas', async () => {
    const names = (await runtime.definitions()).map((definition) => definition.name)
    expect(names).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'web_scrape', 'web_crawl']))
    expect(await runtime.systemPrompt(work)).toContain('web_search')
  })

  it('validates arguments', async () => {
    expect(await call('web_search', {})).toMatchObject({ isError: true, output: expect.stringContaining('query') })
    expect(await call('web_search', { query: 'x', source: 'altavista' })).toMatchObject({ isError: true })
    expect(await call('web_fetch', { url: 'ftp://example.com/file' })).toMatchObject({ isError: true, output: expect.stringContaining('Only http and https') })
  })
})

describe('web_search', () => {
  it('searches the web through Mwmbl, adds instant answers, and pages locally', async () => {
    const first = await call('web_search', { query: 'tokio runtime', max_results: 5 })
    expect(first.isError).toBe(false)
    expect(first.output).toContain('[web · mwmbl · page 1]')
    expect(first.output).toContain('## Tokio (software)\nTokio is a Rust runtime.')
    expect(first.output).toContain('1. Result 0 tokio runtime\n   https://site0.example/tokio-runtime\n   Snippet 0')
    expect(first.output).toContain('More results: page 2.')
    expect(lastRequest('/mwmbl').searchParams.get('s')).toBe('tokio runtime')
    const second = await call('web_search', { query: 'tokio runtime', max_results: 5, page: 2 })
    expect(second.output).toContain('6. Result 5')
    expect(second.output).not.toContain('Result 4 ')
    expect(second.output).not.toContain('## Tokio')
  })

  it('applies domain filters, including subdomains', async () => {
    const blocked = await call('web_search', { query: 'q', max_results: 25, blocked_domains: ['blocked.example'] })
    expect(blocked.output).not.toContain('blocked.example')
    expect(blocked.output).toContain('1 results outside the domain or date filters were left out.')
    const allowed = await call('web_search', { query: 'q', allowed_domains: ['https://wanted.example/'] })
    expect(allowed.output).toContain('https://docs.wanted.example/x')
    expect(allowed.output).not.toContain('site0.example')
  })

  it('says when a recency filter cannot be applied by Mwmbl', async () => {
    expect((await call('web_search', { query: 'q', recency: 'week' })).output).toContain('Mwmbl has no date filter')
  })

  it('finds news, unwraps tracking links, and filters by date', async () => {
    const result = await call('web_search', { query: 'chips', source: 'news', recency: 'month', allowed_domains: ['news.example'] })
    expect(result.output).toContain('[news · bing-news · page 1]')
    expect(result.output).toContain('1. Fresh story\n   https://news.example/fresh')
    expect(result.output).toContain('Example News')
    expect(result.output).toContain('New & hot')
    expect(result.output).not.toContain('Old story')
    const request = lastRequest('/bing')
    expect(request.searchParams.get('q')).toBe('chips site:news.example')
    expect(request.searchParams.get('qft')).toBe('interval="9"')
    expect(request.searchParams.get('setlang')).toBe('en-US')
    expect(request.searchParams.get('cc')).toBe('US')
    await call('web_search', { query: 'chips', source: 'news', language: 'de-AT', page: 3 })
    expect(lastRequest('/bing').searchParams.get('cc')).toBe('AT')
    expect(lastRequest('/bing').searchParams.get('first')).toBe('21')
  })

  it('searches Wikipedia in the requested language', async () => {
    const result = await call('web_search', { query: 'tokio', source: 'wikipedia', language: 'de' })
    expect(result.output).toContain('wikipedia (de)')
    expect(result.output).toContain('https://de.wikipedia.org/wiki/Tokio_(software)')
    expect(result.output).toContain('A Rust library')
    expect(result.output).toContain('Suggested queries: tokyo')
    expect(lastRequest('/wiki').searchParams.get('lang')).toBe('de')
    expect(await call('web_search', { query: 'x', source: 'wikipedia', language: '../evil' })).toMatchObject({ isError: true })
  })

  it('searches GitHub, Stack Overflow, Hacker News and arXiv', async () => {
    const github = await call('web_search', { query: 'runtime', source: 'github', recency: 'week' })
    expect(github.output).toContain('tokio-rs/tokio\n   https://github.com/tokio-rs/tokio')
    expect(github.output).toContain('★ 30000 · Rust')
    expect(lastRequest('/github').searchParams.get('q')).toMatch(/^runtime pushed:>=\d{4}-\d{2}-\d{2}$/)

    const so = await call('web_search', { query: 'spawn', source: 'stackoverflow' })
    expect(so.output).toContain('How to use "spawn"?')
    expect(so.output).toContain('score 7 · 2 answers · answered · rust, tokio')
    expect(so.output).toContain('Question body')
    expect(so.output).toContain('Stack Exchange quota left today: 5.')

    const hn = await call('web_search', { query: 'thing', source: 'hackernews', page: 2 })
    expect(hn.output).toContain('https://news.ycombinator.com/item?id=42')
    expect(hn.output).toContain('10 points · 3 comments')
    expect(lastRequest('/hn').searchParams.get('page')).toBe('1')

    const arxiv = await call('web_search', { query: 'attention transformer', source: 'arxiv' })
    expect(arxiv.output).toContain('1. Attention Is All You Need\n   http://arxiv.org/abs/1706.03762v7')
    expect(arxiv.output).toContain('Ashish Vaswani, Noam Shazeer · PDF http://arxiv.org/pdf/1706.03762v7')
    expect(lastRequest('/arxiv').searchParams.get('search_query')).toBe('all:attention AND all:transformer')
  })

  it('uses a configured SearXNG instance, with answers, infoboxes and engine reports', async () => {
    searxng = `${base}/searx/`
    try {
      const result = await call('web_search', { query: 'tokio', recency: 'day', language: 'en', allowed_domains: ['searx-result.example'] })
      expect(result.output).toContain(`searxng (127.0.0.1:`)
      expect(result.output).toContain('## Answer\n42')
      expect(result.output).toContain('## Tokio\nAn async runtime\nhttps://tokio.rs')
      expect(result.output).toContain('1. SearX one\n   https://searx-result.example/1\n   via google, bing\n   First hit')
      expect(result.output).toContain('Suggested queries: tokio tutorial')
      expect(result.output).toContain('Engines that did not answer: brave: timeout')
      const request = lastRequest('/searx/search')
      expect(request.searchParams.get('format')).toBe('json')
      expect(request.searchParams.get('time_range')).toBe('day')
      expect(request.searchParams.get('categories')).toBe('general')
      expect(request.searchParams.get('q')).toBe('tokio site:searx-result.example')
      await call('web_search', { query: 'tokio', source: 'news' })
      expect(lastRequest('/searx/search').searchParams.get('categories')).toBe('news')
    } finally {
      searxng = ''
    }
  })

  it('falls back to the built-in sources when SearXNG refuses JSON or finds nothing', async () => {
    searxng = `${base}/searx-closed`
    try {
      const closed = await call('web_search', { query: 'tokio' })
      expect(closed.isError).toBe(false)
      expect(closed.output).toContain('mwmbl')
      expect(closed.output).toContain('Add "json" to search.formats')
      searxng = `${base}/searx-empty`
      expect((await call('web_search', { query: 'tokio' })).output).toContain('SearXNG returned nothing; showing Mwmbl results instead.')
    } finally {
      searxng = ''
    }
  })
})

describe('web_fetch', () => {
  it('returns the main content as Markdown with metadata, absolute links and Markdown tables', async () => {
    const result = await call('web_fetch', { url: `${base}/article` })
    expect(result.isError).toBe(false)
    const output = result.output
    expect(output).toContain(`URL: ${base}/article`)
    expect(output).toContain('Status: 200 OK · text/html; charset=utf-8')
    expect(output).toContain('Title: Engines of Search')
    expect(output).toContain('Author: Grace Hopper')
    expect(output).toContain('Published: 2026-11-01T10:00:00Z')
    expect(output).toContain('Description: How search engines rank pages.')
    expect(output).toContain(`[many signals](${base}/ranking?x=1)`)
    expect(output).toContain('## Comparison')
    expect(output).toMatch(/\| Engine \| Features \|\n\| --- \| --- \|\n\| Alpha \| - fast<br>- free \|/)
    expect(output).toContain('beta()')
    expect(output).not.toContain('joplin-table-wrapper')
    expect(output).toContain(`![Diagram](${base}/img/diagram.png)`)
    expect(output).toContain('```python\nprint("hello")\n```')
    expect(output).not.toContain('MENU-NAVIGATION')
    expect(output).not.toContain('FOOTER-BOILERPLATE')
    expect(output).not.toContain('window.tracking')
  })

  it('keeps navigation with full_page, converts a selector, and offers text, html and raw', async () => {
    expect((await call('web_fetch', { url: `${base}/article`, full_page: true })).output).toContain('MENU-NAVIGATION')
    const selected = await call('web_fetch', { url: `${base}/article`, selector: 'table' })
    expect(selected.output).toContain('| Engine | Features |')
    expect(selected.output).not.toContain('crawl the web')
    expect(await call('web_fetch', { url: `${base}/article`, selector: '.nothing' })).toMatchObject({ isError: true, output: expect.stringContaining('No element') })
    expect(await call('web_fetch', { url: `${base}/article`, selector: '[[[' })).toMatchObject({ isError: true, output: expect.stringContaining('not valid CSS') })
    const text = await call('web_fetch', { url: `${base}/article`, format: 'text' })
    expect(text.output).toContain('Engines of Search\n')
    expect(text.output).not.toContain('](')
    expect((await call('web_fetch', { url: `${base}/article`, format: 'html' })).output).toMatch(/<h2[^>]*>Comparison<\/h2>/)
    const raw = await call('web_fetch', { url: `${base}/article`, format: 'raw' })
    expect(raw.output).toContain('<script>window.tracking = true</script>')
  })

  it('decodes legacy charsets declared in the page', async () => {
    const result = await call('web_fetch', { url: `${base}/latin1`, full_page: true })
    expect(result.output).toContain('Title: Café')
    expect(result.output).toContain('Crème brûlé €5')
  })

  it('pages through long content and serves repeat reads from the cache', async () => {
    const before = requests.filter((request) => request.url.endsWith('/long')).length
    const first = await call('web_fetch', { url: `${base}/long`, max_chars: 100 })
    expect(first.output).toContain('line 0\nline 1')
    expect(first.output).toMatch(/\(Characters 0–100 of \d+\. Call again with offset=100 to continue\.\)/)
    const next = await call('web_fetch', { url: `${base}/long`, offset: 100, max_chars: 50 })
    expect(next.output).toMatch(/Characters 100–150 of/)
    const end = await call('web_fetch', { url: `${base}/long`, offset: 1_000_000 })
    expect(end.output).not.toContain('Call again')
    expect(requests.filter((request) => request.url.endsWith('/long')).length).toBe(before + 1)
  })

  it('sizes a default page to the run’s result budget, so it pages instead of being saved to a file', async () => {
    const page = await runtime.execute(
      { id: 'budget', name: 'web_fetch', input: { url: `${base}/long` } },
      { cwd: work, signal: never, resultLimit: 4_000, outputDir: join(work, 'saved') }
    )
    expect(page.outputPath).toBeUndefined()
    expect(page.output.length).toBeLessThanOrEqual(4_000)
    expect(page.output).toMatch(/\(Characters 0–1000 of \d+\. Call again with offset=1000 to continue\.\)/)
  })

  it('extracts PDF text page by page with its metadata', async () => {
    const result = await call('web_fetch', { url: `${base}/paper.pdf` })
    expect(result.isError).toBe(false)
    expect(result.output).toContain('Title: Roar Test Paper')
    expect(result.output).toContain('Author: Ada Lovelace')
    expect(result.output).toContain('Pages: 2')
    expect(result.output).toContain('--- Page 1 of 2 ---\nFirst page about engines')
    expect(result.output).toContain('--- Page 2 of 2 ---\nSecond page with results')
  })

  it('pretty-prints JSON, follows redirects, and sends any method, headers and body', async () => {
    expect((await call('web_fetch', { url: `${base}/data.json` })).output).toContain('{\n  "name": "roar",\n  "tags": [\n    "a",')
    const redirected = await call('web_fetch', { url: `${base}/redirect` })
    expect(redirected.output).toContain(`URL: ${base}/article\nRedirected from: ${base}/redirect`)
    const posted = await call('web_fetch', { url: `${base}/echo`, method: 'post', body: 'a=1', headers: { authorization: 'Bearer t' } })
    expect(JSON.parse(posted.output.slice(posted.output.indexOf('{')))).toEqual({ method: 'POST', body: 'a=1', auth: 'Bearer t' })
  })

  it('saves binary responses to disk and downloads with save_to', async () => {
    const image = await call('web_fetch', { url: `${base}/image` })
    expect(image.output).toContain('The response is binary (image/png), so it was saved to')
    const saved = image.output.slice(image.output.indexOf('saved to ') + 9).trim()
    expect(saved.endsWith('image.png')).toBe(true)
    expect((await readFile(saved))[1]).toBe(0x50)

    const download = await call('web_fetch', { url: `${base}/paper.pdf`, save_to: 'nested/dir/paper.pdf' })
    expect(download.output).toMatch(/^Downloaded \d+(\.\d)? (B|KB) \(application\/pdf, HTTP 200\)/)
    expect((await readFile(join(work, 'nested', 'dir', 'paper.pdf'))).subarray(0, 5).toString()).toBe('%PDF-')
    expect(await readdir(join(work, 'nested', 'dir'))).toEqual(['paper.pdf'])
  })

  it('reports HTTP errors with their content, network failures, timeouts and empty pages', async () => {
    const missing = await call('web_fetch', { url: `${base}/missing` })
    expect(missing).toMatchObject({ isError: true, output: expect.stringContaining('Status: 404 Not Found') })
    expect(missing.output).toContain('The page was removed.')
    expect((await call('web_fetch', { url: `${base}/empty404` })).output).toContain('(The response body is empty.)')
    expect((await call('web_fetch', { url: `${base}/script-app` })).output).toContain('may be built by scripts')
    const refused = await call('web_fetch', { url: 'http://127.0.0.1:1/' })
    expect(refused).toMatchObject({ isError: true, output: expect.stringContaining('The request to http://127.0.0.1:1/ failed') })
    const slow = await call('web_fetch', { url: `${base}/slow`, timeout_ms: 300 })
    expect(slow).toMatchObject({ isError: true, output: expect.stringContaining('timed out after 0 s') })
    const failedDownload = await call('web_fetch', { url: `${base}/missing`, save_to: 'missing.html' })
    expect(failedDownload.isError).toBe(true)
    expect(await stat(join(work, 'missing.html'))).toBeTruthy()
  })

  it('stops when the run is stopped', async () => {
    const controller = new AbortController()
    const pending = call('web_fetch', { url: `${base}/slow` }, controller.signal)
    setTimeout(() => controller.abort(), 100)
    const outcome = await pending
    expect(outcome.isError).toBe(true)
  })
})

describe('web_scrape', () => {
  it('extracts items with fields, attributes, lists and Markdown', async () => {
    const result = await call('web_scrape', {
      url: `${base}/list`,
      selector: 'li.product',
      fields: { name: 'h2', link: 'a@href', id: '@data-id', 'tags[]': '.tag', price: '.price@text', heading: 'h2@markdown', self: '' },
      limit: 2
    })
    const data = JSON.parse(result.output) as { count: number; items: Array<Record<string, unknown>> }
    expect(data.count).toBe(3)
    expect(data.items).toHaveLength(2)
    expect(data.items[0]).toMatchObject({ name: 'Widget', link: `${base}/p/1`, id: '1', tags: ['new', 'sale'], price: '$5', heading: `## [Widget](${base}/p/1)` })
    expect(data.items[1]).toMatchObject({ tags: [] })
    expect(String(data.items[0]?.['self'])).toContain('Widget')
  })

  it('describes matched elements by default and supports attribute selectors in fields', async () => {
    const data = JSON.parse((await call('web_scrape', { url: `${base}/list`, selector: 'a[href="/p/2"]' })).output) as { items: Array<Record<string, unknown>> }
    expect(data.items[0]).toEqual({ tag: 'a', text: 'Gadget', attributes: { href: '/p/2' }, url: `${base}/p/2` })
    const fielded = JSON.parse((await call('web_scrape', { url: `${base}/list`, selector: '#products', fields: { second: 'li[data-id="2"] .price' } })).output) as { items: Array<Record<string, unknown>> }
    expect(fielded.items[0]).toEqual({ second: '$9' })
  })

  it('extracts metadata, links, headings, images, tables and feeds', async () => {
    const page = JSON.parse((await call('web_scrape', { url: `${base}/article` })).output) as Record<string, any>
    expect(page.metadata).toMatchObject({ title: 'Engines of Search', author: 'Grace Hopper', canonical: `${base}/articles/engines`, language: 'en' })
    expect(page.metadata.jsonLd).toEqual([{ '@type': 'Article', headline: 'Engines of Search' }])
    expect(page.links).toEqual(expect.arrayContaining([{ url: `${base}/ranking?x=1`, text: 'many signals' }]))
    const parts = JSON.parse((await call('web_scrape', { url: `${base}/list`, extract: ['headings', 'images', 'tables'] })).output) as Record<string, any>
    expect(parts.headings[0]).toEqual({ level: 2, text: 'Widget' })
    expect(parts.headings).toEqual(expect.arrayContaining([{ level: 1, text: 'Shop', id: 'top' }]))
    expect(parts.images).toEqual([{ src: `${base}/a.png`, alt: 'A' }])
    expect(parts.tables).toEqual([{ caption: 'Prices', headers: ['Item', 'Price'], rows: [['Widget', '5']] }])
    const feeds = JSON.parse((await call('web_scrape', { url: `${base}/article`, extract: ['feeds'] })).output) as Record<string, any>
    expect(feeds.feeds).toEqual([{ title: 'Feed', url: `${base}/feed.xml`, type: 'application/rss+xml' }])
  })

  it('scrapes XML feeds and refuses content without elements', async () => {
    const feed = JSON.parse((await call('web_scrape', { url: `${base}/feed.xml`, selector: 'item', fields: { title: 'title', link: 'link' } })).output) as Record<string, any>
    expect(feed.items).toEqual([
      { title: 'One', link: 'https://x.example/1' },
      { title: 'Two', link: 'https://x.example/2' }
    ])
    expect(await call('web_scrape', { url: `${base}/data.json`, selector: 'x' })).toMatchObject({ isError: true, output: expect.stringContaining('web_fetch') })
  })
})

describe('web_crawl', () => {
  it('crawls breadth-first within the path, skipping assets, duplicates and excluded URLs, and saves pages', async () => {
    const result = await call('web_crawl', { url: `${base}/docs/`, scope: 'path', max_depth: 2, exclude: ['/private/'], save_dir: 'crawl', content_chars: 30 })
    expect(result.isError).toBe(false)
    const output = result.output
    expect(output).toMatch(/^Crawled 5 pages from .*\/docs\/ \(4 OK, 1 duplicates, scope path, depth ≤ 2\)\./)
    for (const title of ['Docs home', 'Page A', 'Page B', 'Page C']) expect(output).toContain(title)
    expect(output).toContain(`same content as ${base}/docs/`)
    expect(output).not.toContain('Page D')
    expect(output).not.toContain('Secret')
    expect(output).not.toContain('Blog X')
    expect(requests.some((request) => request.url.endsWith('/docs/logo.png'))).toBe(false)
    expect(output.indexOf('Page A')).toBeLessThan(output.indexOf('Page C'))

    const files = (await readdir(join(work, 'crawl'))).sort()
    expect(files).toContain('index.json')
    expect(files.filter((file) => file.endsWith('.md'))).toHaveLength(4)
    const pageA = await readFile(join(work, 'crawl', files.find((file) => file.endsWith('docs_a.md')) ?? ''), 'utf8')
    expect(pageA).toMatch(/^---\nurl: .*\/docs\/a\ntitle: "Page A"\nstatus: 200\n---\n\n# Page A\n/)
    const index = JSON.parse(await readFile(join(work, 'crawl', 'index.json'), 'utf8')) as { pages: unknown[] }
    expect(index.pages).toHaveLength(5)

    // Crawled pages are cached for web_fetch.
    const before = requests.length
    await call('web_fetch', { url: `${base}/docs/c` })
    expect(requests.length).toBe(before)
  })

  it('limits pages, reports what is left, seeds from gzipped sitemaps, and filters with include', async () => {
    const limited = await call('web_crawl', { url: `${base}/docs/`, max_pages: 2, content_chars: 0 })
    expect(limited.output).toMatch(/^Crawled 2 pages/)
    expect(limited.output).toMatch(/\d+ more in-scope URLs were found but not fetched/)

    const seeded = await call('web_crawl', { url: `${base}/docs/`, max_depth: 0, sitemap: true, scope: 'any', content_chars: 0 })
    expect(seeded.output).toContain('The sitemap listed 2 URLs; 2 are in scope.')
    expect(seeded.output).toContain('From sitemap')
    expect(seeded.output).toContain('Blog X')

    const included = await call('web_crawl', { url: `${base}/docs/`, include: ['/docs/b$'], content_chars: 0 })
    expect(included.output).toContain('Page B')
    expect(included.output).not.toContain('Page A')
    expect(await call('web_crawl', { url: `${base}/docs/`, include: ['('] })).toMatchObject({ isError: true, output: expect.stringContaining('not a valid regular expression') })
  })
})
