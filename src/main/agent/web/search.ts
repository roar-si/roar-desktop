import { load } from 'cheerio'
import { ToolError } from '../files'
import { requestJson, requestText, type HttpClient } from './http'

export const SEARCH_SOURCES = ['web', 'news', 'wikipedia', 'github', 'stackoverflow', 'hackernews', 'arxiv'] as const
export type SearchSource = (typeof SEARCH_SOURCES)[number]
export type Recency = 'day' | 'week' | 'month' | 'year'

export interface SearchQuery {
  query: string
  source: SearchSource
  maxResults: number
  page: number
  allowedDomains: string[]
  blockedDomains: string[]
  recency?: Recency
  language?: string
}

export interface SearchResult {
  title: string
  url: string
  snippet: string
  date?: string
  /** Extra facts worth a glance: stars, score, authors, publisher… */
  extra?: string
}

export interface SearchAnswer {
  title: string
  text: string
  url?: string
}

export interface SearchResponse {
  engine: string
  results: SearchResult[]
  answers: SearchAnswer[]
  suggestions: string[]
  notes: string[]
}

/** Where each source lives; tests point these at a local server. */
export interface SearchEndpoints {
  mwmbl: string
  duckduckgo: string
  bingNews: string
  wikipedia: string
  github: string
  stackexchange: string
  hackernews: string
  arxiv: string
}

export const DEFAULT_ENDPOINTS: SearchEndpoints = {
  mwmbl: 'https://api.mwmbl.org/search',
  duckduckgo: 'https://api.duckduckgo.com/',
  bingNews: 'https://www.bing.com/news/search',
  wikipedia: 'https://{lang}.wikipedia.org/w/api.php',
  github: 'https://api.github.com/search/repositories',
  stackexchange: 'https://api.stackexchange.com/2.3/search/advanced',
  hackernews: 'https://hn.algolia.com/api/v1/search',
  arxiv: 'https://export.arxiv.org/api/query'
}

export interface SearchSettings {
  /** A SearXNG instance with the JSON format enabled; used for web and news when set. */
  searxngUrl: string
  /** Explains a selected-but-unavailable SearXNG service, shown with fallback results. */
  searxngHint?: string
  /** Raises GitHub's rate limit when present. */
  githubToken?: string
}

const RECENCY_MS: Record<Recency, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 31 * 86_400_000, year: 366 * 86_400_000 }

function since(recency: Recency | undefined): Date | undefined {
  return recency ? new Date(Date.now() - RECENCY_MS[recency]) : undefined
}

function stripHtml(html: string): string {
  return load(`<div>${html}</div>`).text().replace(/\s+/g, ' ').trim()
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '')
}

/** True when the URL's host is the domain or one of its subdomains. */
export function matchesDomain(url: string, domain: string): boolean {
  const host = hostOf(url)
  const wanted = normalizeDomain(domain)
  return wanted.length > 0 && (host === wanted || host.endsWith(`.${wanted}`))
}

function siteOperators(domains: string[]): string {
  const sites = domains.map(normalizeDomain).filter(Boolean)
  if (sites.length === 0) return ''
  return sites.length === 1 ? ` site:${sites[0]}` : ` (${sites.map((site) => `site:${site}`).join(' OR ')})`
}

/* ───────────── Engines ───────────── */

interface EngineContext {
  client: HttpClient
  signal: AbortSignal
  endpoints: SearchEndpoints
  settings: SearchSettings
}

type EngineResult = Omit<SearchResponse, 'notes'> & { notes?: string[] }

async function searxng(base: string, query: SearchQuery, context: EngineContext, category: 'general' | 'news'): Promise<EngineResult> {
  const url = new URL(`${base.replace(/\/+$/, '')}/search`)
  url.searchParams.set('q', query.query + siteOperators(query.allowedDomains))
  url.searchParams.set('format', 'json')
  url.searchParams.set('pageno', String(query.page))
  url.searchParams.set('categories', category)
  if (query.recency) url.searchParams.set('time_range', query.recency)
  if (query.language) url.searchParams.set('language', query.language)
  let data: Record<string, unknown>
  try {
    data = await requestJson<Record<string, unknown>>(context.client, { url: url.toString() }, context.signal)
  } catch (error) {
    if (error instanceof ToolError && / 403 /.test(error.message)) {
      throw new ToolError(`${error.message}\nThe SearXNG instance refuses JSON. Add "json" to search.formats in its settings.yml and restart it.`)
    }
    throw error
  }
  const results = (Array.isArray(data['results']) ? data['results'] : []) as Array<Record<string, unknown>>
  const infoboxes = (Array.isArray(data['infoboxes']) ? data['infoboxes'] : []) as Array<Record<string, unknown>>
  const answers: SearchAnswer[] = []
  for (const answer of Array.isArray(data['answers']) ? data['answers'] : []) {
    if (typeof answer === 'string') answers.push({ title: 'Answer', text: answer })
    else if (answer && typeof answer === 'object') {
      const record = answer as Record<string, unknown>
      const text = String(record['answer'] ?? record['content'] ?? '')
      if (text) answers.push({ title: 'Answer', text, url: typeof record['url'] === 'string' ? record['url'] : undefined })
    }
  }
  for (const box of infoboxes) {
    const text = stripHtml(String(box['content'] ?? ''))
    if (text) answers.push({ title: String(box['infobox'] ?? 'Infobox'), text, url: typeof box['id'] === 'string' && box['id'].startsWith('http') ? box['id'] : undefined })
  }
  const unresponsive = (Array.isArray(data['unresponsive_engines']) ? data['unresponsive_engines'] : [])
    .map((entry) => (Array.isArray(entry) ? entry.join(': ') : String(entry)))
    .filter(Boolean)
  return {
    engine: `searxng (${new URL(base).host})`,
    results: results
      .filter((result) => typeof result['url'] === 'string')
      .map((result) => {
        const engines = Array.isArray(result['engines']) ? (result['engines'] as unknown[]).join(', ') : String(result['engine'] ?? '')
        return {
          title: String(result['title'] ?? '').trim() || String(result['url']),
          url: String(result['url']),
          snippet: stripHtml(String(result['content'] ?? '')),
          date: typeof result['publishedDate'] === 'string' && result['publishedDate'] ? result['publishedDate'] : undefined,
          extra: engines ? `via ${engines}` : undefined
        }
      }),
    answers,
    suggestions: (Array.isArray(data['suggestions']) ? data['suggestions'] : []).map(String),
    notes: unresponsive.length > 0 ? [`Engines that did not answer: ${unresponsive.join('; ')}`] : []
  }
}

/** Mwmbl: a free, open-source, non-commercial web index with a public API. It has no paging, so pages are sliced here. */
async function mwmbl(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const url = new URL(context.endpoints.mwmbl)
  url.searchParams.set('s', query.query)
  const data = await requestJson<unknown>(context.client, { url: url.toString() }, context.signal)
  const joined = (value: unknown): string =>
    (Array.isArray(value) ? value : [])
      .map((part) => (part && typeof part === 'object' ? String((part as Record<string, unknown>)['value'] ?? '') : ''))
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
  const results = (Array.isArray(data) ? data : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && typeof (item as Record<string, unknown>)['url'] === 'string')
    .map((item) => ({ title: joined(item['title']) || String(item['url']), url: String(item['url']), snippet: joined(item['extract']) }))
  const notes: string[] = []
  if (query.recency) notes.push('Mwmbl has no date filter, so these results are not limited by recency. Configure a SearXNG instance in Settings for date filtering.')
  return { engine: 'mwmbl', results, answers: [], suggestions: [], notes }
}

/** DuckDuckGo's Instant Answer API: abstracts, definitions and direct answers for well-known topics. */
async function instantAnswer(query: string, context: EngineContext): Promise<SearchAnswer[]> {
  const url = new URL(context.endpoints.duckduckgo)
  url.searchParams.set('q', query)
  url.searchParams.set('format', 'json')
  url.searchParams.set('no_html', '1')
  url.searchParams.set('skip_disambig', '1')
  url.searchParams.set('no_redirect', '1')
  const data = await requestJson<Record<string, unknown>>(context.client, { url: url.toString() }, context.signal)
  const answers: SearchAnswer[] = []
  const text = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string).trim() : '')
  if (text('Answer')) answers.push({ title: `Answer${text('AnswerType') ? ` (${text('AnswerType')})` : ''}`, text: text('Answer') })
  if (text('AbstractText')) answers.push({ title: text('Heading') || 'Summary', text: text('AbstractText'), url: text('AbstractURL') || undefined })
  if (text('Definition')) answers.push({ title: 'Definition', text: text('Definition'), url: text('DefinitionURL') || undefined })
  return answers
}

async function bingNews(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const url = new URL(context.endpoints.bingNews)
  url.searchParams.set('format', 'rss')
  url.searchParams.set('q', query.query + siteOperators(query.allowedDomains))
  // Without a market Bing mixes languages; "en" alone means US English, and a region (de-AT) picks the country.
  const language = query.language?.trim() || 'en-US'
  const [lang, region] = language.split(/[-_]/)
  url.searchParams.set('setlang', language)
  const country = region ?? (lang?.toLowerCase() === 'en' ? 'US' : undefined)
  if (country) url.searchParams.set('cc', country.toUpperCase())
  if (query.page > 1) url.searchParams.set('first', String((query.page - 1) * 10 + 1))
  const interval = { day: '7', week: '8', month: '9' } as const
  if (query.recency && query.recency !== 'year') url.searchParams.set('qft', `interval="${interval[query.recency]}"`)
  const xml = await requestText(context.client, { url: url.toString() }, context.signal)
  const $ = load(xml, { xml: true })
  const results: SearchResult[] = $('item')
    .toArray()
    .map((element) => {
      const item = $(element)
      const raw = item.children('link').text().trim()
      let link = raw
      try {
        // Bing wraps each article in a click-tracking URL that carries the real one.
        const target = new URL(raw).searchParams.get('url')
        if (target) link = target
      } catch {
        // The link is used as given.
      }
      const source = item.children('News\\:Source').text().trim()
      return { title: item.children('title').text().trim(), url: link, snippet: item.children('description').text().trim(), date: item.children('pubDate').text().trim() || undefined, extra: source || undefined }
    })
    .filter((result) => result.url)
  return { engine: 'bing-news', results, answers: [], suggestions: [] }
}

async function wikipedia(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const language = (query.language ?? 'en').toLowerCase().split('-')[0] || 'en'
  if (!/^[a-z]{2,12}$/.test(language)) throw new ToolError(`"${query.language}" is not a Wikipedia language code (such as en, de, ja).`)
  const url = new URL(context.endpoints.wikipedia.replace('{lang}', language))
  url.searchParams.set('action', 'query')
  url.searchParams.set('list', 'search')
  url.searchParams.set('format', 'json')
  url.searchParams.set('utf8', '1')
  url.searchParams.set('srsearch', query.query)
  url.searchParams.set('srlimit', String(Math.min(query.maxResults, 500)))
  url.searchParams.set('sroffset', String((query.page - 1) * query.maxResults))
  url.searchParams.set('srprop', 'snippet|timestamp|wordcount')
  const data = await requestJson<{ query?: { search?: Array<Record<string, unknown>>; searchinfo?: { suggestion?: string } } }>(context.client, { url: url.toString() }, context.signal)
  const site = `https://${language}.wikipedia.org/wiki/`
  return {
    engine: `wikipedia (${language})`,
    results: (data.query?.search ?? []).map((item) => ({
      title: String(item['title']),
      url: site + encodeURIComponent(String(item['title']).replace(/ /g, '_')).replace(/%2F/g, '/').replace(/%3A/g, ':'),
      snippet: stripHtml(String(item['snippet'] ?? '')),
      date: typeof item['timestamp'] === 'string' ? item['timestamp'] : undefined,
      extra: typeof item['wordcount'] === 'number' ? `${item['wordcount']} words` : undefined
    })),
    answers: [],
    suggestions: data.query?.searchinfo?.suggestion ? [data.query.searchinfo.suggestion] : []
  }
}

async function github(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const url = new URL(context.endpoints.github)
  const after = since(query.recency)
  url.searchParams.set('q', query.query + (after ? ` pushed:>=${after.toISOString().slice(0, 10)}` : ''))
  url.searchParams.set('per_page', String(Math.min(query.maxResults, 100)))
  url.searchParams.set('page', String(query.page))
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
  if (context.settings.githubToken) headers['authorization'] = `Bearer ${context.settings.githubToken}`
  const data = await requestJson<{ total_count?: number; items?: Array<Record<string, unknown>> }>(context.client, { url: url.toString(), headers }, context.signal)
  return {
    engine: 'github',
    results: (data.items ?? []).map((item) => ({
      title: String(item['full_name']),
      url: String(item['html_url']),
      snippet: String(item['description'] ?? ''),
      date: typeof item['pushed_at'] === 'string' ? item['pushed_at'] : undefined,
      extra: [`★ ${String(item['stargazers_count'] ?? 0)}`, item['language'] ? String(item['language']) : '', item['archived'] ? 'archived' : ''].filter(Boolean).join(' · ')
    })),
    answers: [],
    suggestions: [],
    notes: typeof data.total_count === 'number' ? [`${data.total_count} repositories match.`] : []
  }
}

async function stackoverflow(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const url = new URL(context.endpoints.stackexchange)
  url.searchParams.set('order', 'desc')
  url.searchParams.set('sort', 'relevance')
  url.searchParams.set('q', query.query)
  url.searchParams.set('site', 'stackoverflow')
  url.searchParams.set('pagesize', String(Math.min(query.maxResults, 100)))
  url.searchParams.set('page', String(query.page))
  url.searchParams.set('filter', 'withbody')
  const after = since(query.recency)
  if (after) url.searchParams.set('fromdate', String(Math.floor(after.getTime() / 1000)))
  const data = await requestJson<{ items?: Array<Record<string, unknown>>; quota_remaining?: number }>(context.client, { url: url.toString() }, context.signal)
  return {
    engine: 'stackoverflow',
    results: (data.items ?? []).map((item) => ({
      title: stripHtml(String(item['title'] ?? '')),
      url: String(item['link']),
      snippet: stripHtml(String(item['body'] ?? '')).slice(0, 400),
      date: typeof item['creation_date'] === 'number' ? new Date(item['creation_date'] * 1000).toISOString() : undefined,
      extra: [
        `score ${String(item['score'] ?? 0)}`,
        `${String(item['answer_count'] ?? 0)} answers`,
        item['is_answered'] ? 'answered' : 'unanswered',
        Array.isArray(item['tags']) ? (item['tags'] as unknown[]).join(', ') : ''
      ]
        .filter(Boolean)
        .join(' · ')
    })),
    answers: [],
    suggestions: [],
    notes: typeof data.quota_remaining === 'number' && data.quota_remaining < 20 ? [`Stack Exchange quota left today: ${data.quota_remaining}.`] : []
  }
}

async function hackernews(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const url = new URL(context.endpoints.hackernews)
  url.searchParams.set('query', query.query)
  url.searchParams.set('tags', 'story')
  url.searchParams.set('hitsPerPage', String(Math.min(query.maxResults, 1000)))
  url.searchParams.set('page', String(query.page - 1))
  const after = since(query.recency)
  if (after) url.searchParams.set('numericFilters', `created_at_i>${Math.floor(after.getTime() / 1000)}`)
  const data = await requestJson<{ hits?: Array<Record<string, unknown>> }>(context.client, { url: url.toString() }, context.signal)
  return {
    engine: 'hackernews',
    results: (data.hits ?? []).map((hit) => {
      const discussion = `https://news.ycombinator.com/item?id=${String(hit['objectID'])}`
      const link = typeof hit['url'] === 'string' && hit['url'] ? hit['url'] : discussion
      return {
        title: String(hit['title'] ?? ''),
        url: link,
        snippet: stripHtml(String(hit['story_text'] ?? '')).slice(0, 300),
        date: typeof hit['created_at'] === 'string' ? hit['created_at'] : undefined,
        extra: `${String(hit['points'] ?? 0)} points · ${String(hit['num_comments'] ?? 0)} comments${link !== discussion ? ` · discussion ${discussion}` : ''}`
      }
    }),
    answers: [],
    suggestions: []
  }
}

/** arXiv asks clients to leave three seconds between calls. */
let arxivLast = 0
async function arxivTurn(signal: AbortSignal): Promise<void> {
  const wait = arxivLast + 3100 - Date.now()
  arxivLast = Math.max(Date.now(), arxivLast + 3100)
  if (wait > 0) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, wait)
      signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true })
    })
  }
}

function arxivDate(date: Date): string {
  return date.toISOString().replace(/[-:T]/g, '').slice(0, 12)
}

async function arxiv(query: SearchQuery, context: EngineContext): Promise<EngineResult> {
  const terms = query.query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `all:${term.replace(/[():"]/g, '')}`)
  let search = terms.join(' AND ')
  const after = since(query.recency)
  if (after) search = `(${search}) AND submittedDate:[${arxivDate(after)} TO ${arxivDate(new Date())}]`
  const url = new URL(context.endpoints.arxiv)
  url.searchParams.set('search_query', search)
  url.searchParams.set('start', String((query.page - 1) * query.maxResults))
  url.searchParams.set('max_results', String(Math.min(query.maxResults, 200)))
  url.searchParams.set('sortBy', after ? 'submittedDate' : 'relevance')
  let xml: string | undefined
  for (let attempt = 0; xml === undefined; attempt++) {
    await arxivTurn(context.signal)
    try {
      xml = await requestText(context.client, { url: url.toString(), timeoutMs: 60_000 }, context.signal)
    } catch (error) {
      if (attempt >= 2 || !(error instanceof ToolError) || !/ (429|503) /.test(error.message)) throw error
    }
  }
  const $ = load(xml, { xml: true })
  return {
    engine: 'arxiv',
    results: $('entry')
      .toArray()
      .map((element) => {
        const entry = $(element)
        const authors = entry
          .find('author > name')
          .toArray()
          .map((name) => $(name).text().trim())
        const pdf = entry.find('link[title="pdf"]').attr('href')
        return {
          title: entry.children('title').text().replace(/\s+/g, ' ').trim(),
          url: entry.children('id').text().trim(),
          snippet: entry.children('summary').text().replace(/\s+/g, ' ').trim(),
          date: entry.children('published').text().trim() || undefined,
          extra: [authors.slice(0, 6).join(', ') + (authors.length > 6 ? ' et al.' : ''), pdf ? `PDF ${pdf}` : ''].filter(Boolean).join(' · ')
        }
      })
      .filter((result) => result.url),
    answers: [],
    suggestions: []
  }
}

/* ───────────── Entry point ───────────── */

function applyFilters(results: SearchResult[], query: SearchQuery): { results: SearchResult[]; dropped: number } {
  const after = since(query.recency)
  const seen = new Set<string>()
  let dropped = 0
  const kept = results.filter((result) => {
    const key = result.url.replace(/#.*$/, '').replace(/\/$/, '')
    if (seen.has(key)) return false
    seen.add(key)
    if (query.allowedDomains.length > 0 && !query.allowedDomains.some((domain) => matchesDomain(result.url, domain))) return (dropped++, false)
    if (query.blockedDomains.some((domain) => matchesDomain(result.url, domain))) return (dropped++, false)
    if (after && result.date) {
      const time = Date.parse(result.date)
      if (Number.isFinite(time) && time < after.getTime()) return (dropped++, false)
    }
    return true
  })
  return { results: kept, dropped }
}

export async function search(query: SearchQuery, context: EngineContext): Promise<SearchResponse> {
  const searx = context.settings.searxngUrl.trim()
  const notes: string[] = []
  let outcome: EngineResult

  if (query.source === 'web' || query.source === 'news') {
    const fallback = query.source === 'web' ? () => mwmbl(query, context) : () => bingNews(query, context)
    const answers = query.source === 'web' && query.page === 1 ? instantAnswer(query.query, context).catch(() => [] as SearchAnswer[]) : Promise.resolve([])
    if (searx) {
      try {
        outcome = await searxng(searx, query, context, query.source === 'web' ? 'general' : 'news')
        if (outcome.results.length === 0 && outcome.answers.length === 0) {
          notes.push(`SearXNG returned nothing; showing ${query.source === 'web' ? 'Mwmbl' : 'Bing News'} results instead.`)
          outcome = await fallback()
        }
      } catch (error) {
        if (context.signal.aborted) throw error
        notes.push(`SearXNG failed (${error instanceof Error ? error.message : String(error)}); showing ${query.source === 'web' ? 'Mwmbl' : 'Bing News'} results instead.`)
        outcome = await fallback()
      }
    } else {
      if (context.settings.searxngHint) notes.push(context.settings.searxngHint)
      outcome = await fallback()
    }
    outcome = { ...outcome, answers: [...(await answers), ...outcome.answers] }
  } else {
    const engines = { wikipedia, github, stackoverflow, hackernews, arxiv } as const
    outcome = await engines[query.source](query, context)
  }

  const { results, dropped } = applyFilters(outcome.results, query)
  // Mwmbl returns its whole ranking in one response, so its pages are cut here.
  const paged = outcome.engine === 'mwmbl' ? results.slice((query.page - 1) * query.maxResults, query.page * query.maxResults) : results.slice(0, query.maxResults)
  if (dropped > 0) notes.push(`${dropped} results outside the domain or date filters were left out.`)
  if (outcome.engine === 'mwmbl' && results.length > query.page * query.maxResults) notes.push(`More results: page ${query.page + 1}.`)
  return { engine: outcome.engine, results: paged, answers: outcome.answers, suggestions: outcome.suggestions, notes: [...(outcome.notes ?? []), ...notes] }
}

export function formatSearch(query: SearchQuery, response: SearchResponse): string {
  const lines: string[] = [`Search: ${query.query}  [${query.source} · ${response.engine} · page ${query.page}]`, '']
  for (const answer of response.answers) {
    lines.push(`## ${answer.title}`, answer.text)
    if (answer.url) lines.push(answer.url)
    lines.push('')
  }
  if (response.results.length === 0) lines.push('No results.')
  response.results.forEach((result, index) => {
    lines.push(`${(query.page - 1) * query.maxResults + index + 1}. ${result.title}`, `   ${result.url}`)
    const meta = [result.date, result.extra].filter(Boolean).join(' · ')
    if (meta) lines.push(`   ${meta}`)
    if (result.snippet) lines.push(`   ${result.snippet}`)
    lines.push('')
  })
  if (response.suggestions.length > 0) lines.push(`Suggested queries: ${response.suggestions.join(' | ')}`)
  for (const note of response.notes) lines.push(`Note: ${note}`)
  return lines.join('\n').trimEnd()
}
