import type { NetworkFlowQuery, NetworkFlowSummary } from '@shared/network'

/** The filter state the list is showing; the store's NetworkFilters satisfies it. */
export interface NetworkFilterState {
  search: string
  method: string
  status: NonNullable<NetworkFlowQuery['status']>
  changed: boolean
  sessionId: string | null
}

/** Whether a query is narrowing the history rather than showing all of it. */
export function filtersActive(filters: NetworkFilterState): boolean {
  return Boolean(filters.search.trim() || filters.method || filters.status !== 'all' || filters.changed || filters.sessionId)
}

/**
 * How many entries to subtract from the filtered total when the store removes
 * flows. Without a filter every removed flow was counted, so all are known.
 * Under a filter only the removed flows already in the list are known to have
 * matched; the rest need a fresh count from the main process.
 */
export function removalAdjustment(filters: NetworkFilterState, flows: NetworkFlowSummary[], ids: string[]): { removed: number; refresh: boolean } {
  const unique = new Set(ids)
  if (!filtersActive(filters)) return { removed: unique.size, refresh: false }
  let present = 0
  for (const flow of flows) if (unique.has(flow.id)) present += 1
  return { removed: present, refresh: present < unique.size }
}
