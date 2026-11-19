import type { SearchTestResult } from '@shared/ipc'

/** Identifies Roar to SearXNG outbound requests; never carries user details. */
export const SEARCH_USER_AGENT = 'Roar/1.0 (desktop research agent)'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runs one real query against a SearXNG JSON endpoint and reports what came
 * back. This is the same request the agent's `web_search` tool makes, so a
 * successful test proves the whole path — configuration, engines and network.
 */
export async function probeSearch(
  baseUrl: string,
  query: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000
): Promise<SearchTestResult> {
  const started = Date.now()
  const base = baseUrl.replace(/\/+$/, '')
  try {
    const target = `${base}/search?format=json&categories=general&q=${encodeURIComponent(query)}`
    const response = await fetchImpl(target, {
      headers: { 'User-Agent': SEARCH_USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    })
    const latencyMs = Date.now() - started
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return { ok: false, message: `The search server answered HTTP ${response.status}.`, latencyMs, results: 0 }
    }
    const body = (await response.json()) as { results?: unknown[] }
    const results = Array.isArray(body.results) ? body.results.length : 0
    return {
      ok: results > 0,
      message:
        results > 0
          ? `Search returned ${results} result${results === 1 ? '' : 's'} in ${(latencyMs / 1000).toFixed(1)} s.`
          : 'Search returned no results; the search engines may be unreachable.',
      latencyMs,
      results
    }
  } catch (error) {
    return { ok: false, message: messageOf(error), latencyMs: Date.now() - started, results: 0 }
  }
}
