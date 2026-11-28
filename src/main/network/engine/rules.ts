import type { NetworkRule, NetworkRuleAction } from '@shared/network'
import type { ProwlRule, ProwlRulesUpdateParams } from '@shared/prowl'

/**
 * The rule snapshot the daemon runs, built from the rule store's rules. The
 * control plane stays the source of truth for authoring, versioning and history;
 * the daemon receives this compiled form and nothing else.
 *
 * Every rule is sent, disabled ones included, in the reference engine's order:
 * the daemon's trace explains a disabled rule as disabled, exactly as the
 * TypeScript engine does, and the two engines are held to the same output by
 * the conformance corpus.
 */

function sortRules(rules: NetworkRule[]): NetworkRule[] {
  return [...rules].sort((left, right) => left.order - right.order || left.createdAt - right.createdAt || left.id.localeCompare(right.id))
}

function toProwlAction(action: NetworkRuleAction): ProwlRule['actions'][number] {
  switch (action.type) {
    case 'set_header':
      return { type: action.type, name: action.name, value: action.value }
    case 'remove_header':
      return { type: action.type, name: action.name }
    case 'rewrite_url':
      return { type: action.type, url: action.url }
    case 'redirect':
      return action.status === undefined ? { type: action.type, to: action.to } : { type: action.type, to: action.to, status: action.status }
    case 'block':
      return action.reason === undefined ? { type: action.type } : { type: action.type, reason: action.reason }
    case 'abort':
      return { type: action.type }
    case 'mock': {
      const mock: ProwlRule['actions'][number] = { type: action.type, status: action.status }
      if (action.headers !== undefined) mock.headers = { ...action.headers }
      if (action.body !== undefined) mock.body = action.body
      if (action.mimeType !== undefined) mock.mimeType = action.mimeType
      return mock
    }
    case 'delay':
      return { type: action.type, ms: action.ms }
    case 'set_body':
      return action.mimeType === undefined ? { type: action.type, body: action.body } : { type: action.type, body: action.body, mimeType: action.mimeType }
    case 'breakpoint':
      return { type: action.type }
    case 'passthrough':
      return { type: action.type }
  }
}

/** One rule as the daemon applies it. */
export function toProwlRule(rule: NetworkRule): ProwlRule {
  const match: ProwlRule['match'] = {
    methods: rule.match.methods ? [...rule.match.methods] : [],
    hosts: rule.match.hosts ? [...rule.match.hosts] : [],
    status: rule.match.status ? [...rule.match.status] : [],
    protocols: rule.match.protocols ? [...rule.match.protocols] : []
  }
  if (rule.match.url !== undefined) match.url = rule.match.url
  if (rule.match.header !== undefined) {
    match.header = rule.match.header.value === undefined ? { name: rule.match.header.name } : { name: rule.match.header.name, value: rule.match.header.value }
  }
  if (rule.match.bodyContains !== undefined) match.bodyContains = rule.match.bodyContains
  return {
    id: rule.id,
    name: rule.name,
    order: rule.order,
    enabled: rule.enabled,
    createdAt: rule.createdAt,
    stage: rule.stage,
    match,
    actions: rule.actions.map(toProwlAction),
    stop: rule.stop
  }
}

/** The whole snapshot for `rules.update`, ordered as the reference engine orders it. */
export function toProwlRules(version: number, rules: NetworkRule[]): ProwlRulesUpdateParams {
  return { version, rules: sortRules(rules).map(toProwlRule) }
}
