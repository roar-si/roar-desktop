import { create } from 'zustand'
import type {
  NetworkBreakpoint,
  NetworkDiagnostic,
  NetworkEvent,
  NetworkFlowDetail,
  NetworkFlowQuery,
  NetworkFlowSummary,
  NetworkLiveCapture,
  NetworkPacketSummary,
  NetworkRuleState,
  NetworkSendApprovalDecision,
  NetworkSendApprovalRequest,
  NetworkSession,
  NetworkStatus
} from '@shared/network'
import { api, errorMessage, formatBytes, logError } from '@/lib/utils'
import { useApp } from './app'
import { removalAdjustment } from './networkRemoval'

/** Rows the panel keeps in memory; the main process keeps the whole bounded history. */
const MAX_FLOWS = 1_000
const MAX_DIAGNOSTICS = 200
/** Flows fetched per query; older ones stay in the store and are found through the filters. */
const PAGE = 200
/** A burst of pruning is reconciled with one filtered count, not one per removed flow. */
const PRUNE_REFRESH_MS = 250

let pruneRefreshTimer: ReturnType<typeof setTimeout> | null = null

function scheduleFlowsRefresh(refresh: () => void): void {
  if (pruneRefreshTimer) return
  pruneRefreshTimer = setTimeout(() => {
    pruneRefreshTimer = null
    refresh()
  }, PRUNE_REFRESH_MS)
}

export interface NetworkFilters {
  search: string
  /** An exact method, or '' for every method. */
  method: string
  status: NonNullable<NetworkFlowQuery['status']>
  /** Only exchanges a rule changed or answered. */
  changed: boolean
  /** A capture session, or null for all of them. */
  sessionId: string | null
}

const DEFAULT_FILTERS: NetworkFilters = { search: '', method: '', status: 'all', changed: false, sessionId: null }

export function statusGroup(flow: NetworkFlowSummary): Exclude<NetworkFilters['status'], 'all'> {
  if (flow.error) return 'failed'
  if (flow.status === undefined) return 'pending'
  if (flow.status >= 500) return 'server-error'
  if (flow.status >= 400) return 'client-error'
  if (flow.status >= 300) return 'redirect'
  return 'success'
}

/** Whether a live flow belongs in the list under the current filters. */
export function flowMatches(flow: NetworkFlowSummary, filters: NetworkFilters): boolean {
  if (filters.sessionId && flow.sessionId !== filters.sessionId) return false
  if (filters.method && flow.method !== filters.method) return false
  if (filters.changed && flow.rules.length === 0 && !flow.mocked) return false
  if (filters.status !== 'all' && statusGroup(flow) !== filters.status) return false
  const search = filters.search.trim().toLowerCase()
  if (search && !flow.url.toLowerCase().includes(search)) return false
  return true
}

function queryOf(filters: NetworkFilters): NetworkFlowQuery {
  return {
    ...(filters.search.trim() ? { search: filters.search.trim() } : {}),
    ...(filters.method ? { methods: [filters.method] } : {}),
    ...(filters.status !== 'all' ? { status: filters.status } : {}),
    ...(filters.changed ? { changed: true } : {}),
    ...(filters.sessionId ? { sessionId: filters.sessionId } : {}),
    limit: PAGE
  }
}

function mergeFlows(current: NetworkFlowSummary[], incoming: NetworkFlowSummary[]): NetworkFlowSummary[] {
  const byId = new Map(current.map((flow) => [flow.id, flow]))
  for (const flow of incoming) byId.set(flow.id, flow)
  return [...byId.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_FLOWS)
}

interface NetworkStore {
  status: NetworkStatus | null
  diagnostics: NetworkDiagnostic[]
  flows: NetworkFlowSummary[]
  total: number
  latest: number
  sessions: NetworkSession[]
  rules: NetworkRuleState | null
  breakpoints: NetworkBreakpoint[]
  packets: NetworkPacketSummary[]
  /** Live pcapng captures the daemon wrote, newest first. */
  liveCaptures: NetworkLiveCapture[]
  /** Sends waiting for the person's decision. The first one is shown. */
  approvals: NetworkSendApprovalRequest[]
  filters: NetworkFilters
  selectedFlow: string | null
  detail: NetworkFlowDetail | null
  loading: boolean
  detailLoading: boolean
  error: string | null
  started: boolean

  start(): void
  refreshStatus(): Promise<void>
  refreshFlows(): Promise<void>
  refreshRules(): Promise<void>
  refreshPackets(): Promise<void>
  refreshLiveCaptures(): Promise<void>
  refreshSessions(): Promise<void>
  setFilters(patch: Partial<NetworkFilters>): void
  selectFlow(id: string | null): Promise<void>
  startCapture(): Promise<void>
  stopCapture(): Promise<void>
  startLiveCapture(): Promise<void>
  stopLiveCapture(): Promise<void>
  removeLiveCapture(id: string): Promise<void>
  exportLiveCapture(id: string): Promise<void>
  clearFlows(sessionId?: string): Promise<void>
  startSession(name?: string): Promise<void>
  deleteSession(id: string): Promise<void>
  resolveSendApproval(id: string, decision: NetworkSendApprovalDecision): Promise<{ accepted: boolean; message?: string }>
}

/** Keeps the panel current from the main process's events, whether or not it is on screen. */
export const useNetwork = create<NetworkStore>((set, get) => ({
  status: null,
  diagnostics: [],
  flows: [],
  total: 0,
  latest: 0,
  sessions: [],
  rules: null,
  breakpoints: [],
  packets: [],
  liveCaptures: [],
  approvals: [],
  filters: DEFAULT_FILTERS,
  selectedFlow: null,
  detail: null,
  loading: false,
  detailLoading: false,
  error: null,
  started: false,

  start() {
    if (get().started) return
    set({ started: true })
    api.network.onEvent((event: NetworkEvent) => {
      switch (event.type) {
        case 'status':
          set({ status: event.status })
          return
        case 'flow': {
          const { filters, selectedFlow } = get()
          const matches = flowMatches(event.flow, filters)
          set((current) => {
            const existing = current.flows.some((flow) => flow.id === event.flow.id)
            // A flow is announced when it starts and again when it completes or is
            // changed; the count moves only when a flow enters or leaves the filter.
            if (matches) {
              return {
                flows: mergeFlows(current.flows, [event.flow]),
                total: existing ? current.total : current.total + 1,
                latest: Math.max(current.latest, event.flow.seq)
              }
            }
            return {
              flows: existing ? current.flows.filter((flow) => flow.id !== event.flow.id) : current.flows,
              total: existing ? Math.max(0, current.total - 1) : current.total,
              latest: Math.max(current.latest, event.flow.seq)
            }
          })
          // The open exchange keeps growing: its response arrived, a rule paused it, or a body was rewritten.
          if (selectedFlow === event.flow.id) void get().selectFlow(event.flow.id)
          return
        }
        case 'flows-removed': {
          const removed = new Set(event.ids)
          // Without a filter every removed flow was counted; under a filter
          // only the removed flows already in the list are known to match, so
          // ask for the filtered total once the pruning burst settles.
          const adjustment = removalAdjustment(get().filters, get().flows, event.ids)
          set((current) => ({
            flows: current.flows.filter((flow) => !removed.has(flow.id)),
            total: Math.max(0, current.total - adjustment.removed),
            detail: current.detail && removed.has(current.detail.id) ? null : current.detail,
            selectedFlow: current.selectedFlow && removed.has(current.selectedFlow) ? null : current.selectedFlow
          }))
          if (adjustment.refresh) scheduleFlowsRefresh(() => void get().refreshFlows())
          return
        }
        case 'breakpoint':
          set((current) => ({
            breakpoints: [...current.breakpoints.filter((held) => held.id !== event.breakpoint.id), event.breakpoint].sort((a, b) => a.createdAt - b.createdAt)
          }))
          return
        case 'breakpoint-gone':
          set((current) => ({ breakpoints: current.breakpoints.filter((held) => held.id !== event.id) }))
          return
        case 'send-approval':
          set((current) => ({
            approvals: [...current.approvals.filter((entry) => entry.id !== event.approval.id), event.approval].sort((a, b) => a.createdAt - b.createdAt)
          }))
          return
        case 'send-approval-gone':
          set((current) => ({ approvals: current.approvals.filter((entry) => entry.id !== event.id) }))
          return
        case 'diagnostic':
          set((current) => ({ diagnostics: [event.diagnostic, ...current.diagnostics.filter((entry) => entry.id !== event.diagnostic.id)].slice(0, MAX_DIAGNOSTICS) }))
          return
        case 'rules':
          void get().refreshRules()
          return
        case 'packets':
          void get().refreshPackets()
          return
        case 'captures':
          void get().refreshLiveCaptures()
          return
        case 'cleared':
          set({ flows: [], total: 0, detail: null, selectedFlow: null })
          return
      }
    })
    void get().refreshStatus()
    void get().refreshFlows()
    void get().refreshRules()
    void get().refreshPackets()
    void get().refreshLiveCaptures()
    void get().refreshSessions()
    void api.network
      .breakpoints()
      .then((breakpoints) => set({ breakpoints }))
      .catch((error) => logError('network.breakpoints', error))
    void api.network
      .diagnostics()
      .then((diagnostics) => set({ diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS) }))
      .catch((error) => logError('network.diagnostics', error))
    // A question asked before this window loaded is still waiting for an answer.
    void api.network
      .sendApprovals()
      .then((approvals) => set({ approvals }))
      .catch((error) => logError('network.sendApprovals', error))
  },

  async refreshStatus() {
    try {
      set({ status: await api.network.status(), error: null })
    } catch (error) {
      logError('network.status', error)
      set({ error: errorMessage(error) })
    }
  },

  async refreshFlows() {
    set({ loading: true })
    try {
      const page = await api.network.flows(queryOf(get().filters))
      set({ flows: page.flows, total: page.total, latest: page.latest, loading: false, error: null })
    } catch (error) {
      logError('network.flows', error)
      set({ loading: false, error: errorMessage(error) })
    }
  },

  async refreshRules() {
    try {
      set({ rules: await api.network.rules() })
    } catch (error) {
      logError('network.rules', error)
    }
  },

  async refreshPackets() {
    try {
      set({ packets: await api.network.packets() })
    } catch (error) {
      logError('network.packets', error)
    }
  },

  async refreshLiveCaptures() {
    try {
      set({ liveCaptures: await api.network.liveCaptures() })
    } catch (error) {
      logError('network.liveCaptures', error)
    }
  },

  async startLiveCapture() {
    try {
      const liveCaptures = await api.network.startLiveCapture()
      set({ liveCaptures, error: null })
      useApp.getState().toast('success', 'Live packet capture started.')
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', `Live capture could not start: ${errorMessage(error)}`)
    }
  },

  async stopLiveCapture() {
    try {
      const liveCaptures = await api.network.stopLiveCapture()
      set({ liveCaptures })
      useApp.getState().toast('success', 'Live packet capture stopped.')
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', `Live capture could not stop: ${errorMessage(error)}`)
    }
  },

  async removeLiveCapture(id) {
    try {
      const removed = await api.network.removeLiveCapture(id)
      if (removed) set({ liveCaptures: get().liveCaptures.filter((capture) => capture.id !== id) })
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', errorMessage(error))
    }
  },

  async exportLiveCapture(id) {
    try {
      const result = await api.network.exportLiveCapture(id)
      if (result) useApp.getState().toast('success', `Wrote ${formatBytes(result.bytes)} of pcapng to ${result.path}.`)
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', errorMessage(error))
    }
  },

  async refreshSessions() {
    try {
      set({ sessions: await api.network.sessions() })
    } catch (error) {
      logError('network.sessions', error)
    }
  },

  setFilters(patch) {
    set((current) => ({ filters: { ...current.filters, ...patch } }))
    void get().refreshFlows()
  },

  async selectFlow(id) {
    if (!id) {
      set({ selectedFlow: null, detail: null })
      return
    }
    set({ selectedFlow: id, detailLoading: true })
    try {
      const detail = await api.network.flow(id)
      // A later selection won the race; its own request fills the pane.
      if (get().selectedFlow !== id) return
      set({ detail, detailLoading: false })
    } catch (error) {
      if (get().selectedFlow !== id) return
      logError('network.flow', error)
      set({ detail: null, detailLoading: false, error: errorMessage(error) })
    }
  },

  async startCapture() {
    try {
      const status = await api.network.start()
      set({ status, error: null })
      await Promise.all([get().refreshFlows(), get().refreshSessions()])
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', `Capture could not start: ${errorMessage(error)}`)
    }
  },

  async stopCapture() {
    try {
      const status = await api.network.stop()
      set({ status, error: null })
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', `Capture could not stop: ${errorMessage(error)}`)
    }
  },

  async clearFlows(sessionId) {
    try {
      await api.network.clearFlows(sessionId)
      if (sessionId === undefined) set({ flows: [], total: 0, detail: null, selectedFlow: null })
      else if (get().detail?.sessionId === sessionId) set({ detail: null, selectedFlow: null })
      await Promise.all([get().refreshFlows(), get().refreshSessions()])
    } catch (error) {
      set({ error: errorMessage(error) })
      useApp.getState().toast('error', errorMessage(error))
    }
  },

  async startSession(name) {
    try {
      const session = await api.network.startSession(name)
      await Promise.all([get().refreshSessions(), get().refreshFlows()])
      useApp.getState().toast('success', `Capture session "${session.name}" started.`)
    } catch (error) {
      useApp.getState().toast('error', errorMessage(error))
    }
  },

  async deleteSession(id) {
    try {
      await api.network.deleteSession(id)
      if (get().filters.sessionId === id) get().setFilters({ sessionId: null })
      await Promise.all([get().refreshSessions(), get().refreshFlows()])
    } catch (error) {
      useApp.getState().toast('error', errorMessage(error))
    }
  },

  async resolveSendApproval(id, decision) {
    const result = await api.network.resolveSendApproval(id, decision)
    // The service announces `send-approval-gone`; removing it here too makes
    // the dialog close without waiting for the event to make the round trip.
    if (result.accepted) set((current) => ({ approvals: current.approvals.filter((entry) => entry.id !== id) }))
    return result
  }
}))

/** The panel's open state lives in the saved layout, like the browser's. */
export const networkPane = {
  toggle(): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, network: { ...layout.network, open: !layout.network.open } }))
  },
  open(): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, network: { ...layout.network, open: true } }))
  },
  close(): void {
    useApp.getState().updateLayout((layout) => ({ ...layout, network: { ...layout.network, open: false } }))
  }
}
