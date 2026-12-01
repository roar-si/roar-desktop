import type { NetworkFlowSummary, NetworkRule, NetworkRuleAction, NetworkRuleMatch } from '@shared/network'
import { cn } from '@/lib/utils'

/** Colours a method the way the list reads at a glance. */
export function methodTone(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET':
    case 'HEAD':
      return 'text-info-accent'
    case 'POST':
      return 'text-ok'
    case 'PUT':
    case 'PATCH':
      return 'text-warning'
    case 'DELETE':
      return 'text-danger'
    default:
      return 'text-muted'
  }
}

/** Colours a status by class, or a failure in red. */
export function statusTone(flow: Pick<NetworkFlowSummary, 'status' | 'error'>): string {
  if (flow.error) return 'text-danger'
  if (flow.status === undefined) return 'text-subtle'
  if (flow.status >= 500) return 'text-danger'
  if (flow.status >= 400) return 'text-warning'
  if (flow.status >= 300) return 'text-info-accent'
  return 'text-ok'
}

export function statusText(flow: Pick<NetworkFlowSummary, 'status' | 'error'>): string {
  if (flow.error) return 'ERR'
  return flow.status === undefined ? '···' : String(flow.status)
}

/** The path and query, or the whole address when there is no parseable host. */
export function flowPath(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return url
  }
}

export function flowHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** `HH:MM:SS.mmm`, in the computer's time zone. */
export function clockTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number, size = 2): string => String(value).padStart(size, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

export function matchSummary(match: NetworkRuleMatch): string {
  const parts: string[] = []
  if (match.methods && match.methods.length > 0) parts.push(match.methods.join('/'))
  if (match.hosts && match.hosts.length > 0) parts.push(match.hosts.join(', '))
  if (match.url) parts.push(match.url)
  if (match.header) parts.push(`header ${match.header.name}${match.header.value ? ` ${match.header.value}` : ''}`)
  if (match.status && match.status.length > 0) parts.push(`status ${match.status.join('/')}`)
  if (match.bodyContains) parts.push(`body contains ${match.bodyContains}`)
  if (match.protocols && match.protocols.length > 0) parts.push(match.protocols.join('/'))
  return parts.length > 0 ? parts.join(' · ') : 'every exchange'
}

export function actionSummary(action: NetworkRuleAction): string {
  switch (action.type) {
    case 'set_header':
      return `set ${action.name}: ${action.value}`
    case 'remove_header':
      return `remove ${action.name}`
    case 'rewrite_url':
      return `rewrite to ${action.url}`
    case 'redirect':
      return action.status === undefined ? `send the connection to ${action.to}` : `redirect ${action.status} to ${action.to}`
    case 'block':
      return action.reason ? `block (${action.reason})` : 'block'
    case 'abort':
      return 'abort the connection'
    case 'mock':
      return `answer ${action.status}${action.mimeType ? ` ${action.mimeType}` : ''}`
    case 'delay':
      return `delay ${action.ms}ms`
    case 'set_body':
      return `replace the body${action.mimeType ? ` as ${action.mimeType}` : ''}`
    case 'breakpoint':
      return 'pause at a breakpoint'
    case 'passthrough':
      return 'pass through without decryption'
  }
}

export function ruleSummary(rule: NetworkRule): string {
  const actions = rule.actions.map(actionSummary).join(', ')
  return `${rule.stage} · ${matchSummary(rule.match)} → ${actions}${rule.stop ? ' · stop' : ''}`
}

/** A rule draft without the identity and timestamps the editor does not submit. */
export function ruleDraftOf(rule: NetworkRule): unknown {
  return {
    name: rule.name,
    enabled: rule.enabled,
    order: rule.order,
    stage: rule.stage,
    match: rule.match,
    actions: rule.actions,
    stop: rule.stop
  }
}

export const EXAMPLE_RULE = {
  name: 'Mock the example API',
  enabled: true,
  stage: 'request' as const,
  match: { hosts: ['api.example.com'], methods: ['GET'] },
  actions: [{ type: 'mock' as const, status: 200, body: '{"ok":true}', mimeType: 'application/json' }],
  stop: false
}

export function toneClass(tone: 'ok' | 'warning' | 'danger' | 'muted'): string {
  return cn(tone === 'ok' && 'text-ok', tone === 'warning' && 'text-warning', tone === 'danger' && 'text-danger', tone === 'muted' && 'text-muted')
}
