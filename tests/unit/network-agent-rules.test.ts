import 'reflect-metadata'
import { describe, expect, it } from 'vitest'
import type { NetworkRule, NetworkRuleDraft, NetworkRuleState } from '../../src/shared/network'
import type { ApprovalAnswer, ApprovalAsk } from '../../src/main/agent'
import { NetworkTools, ruleApprovalRisks } from '../../src/main/agent/network'
import type { NetworkService } from '../../src/main/network/service'

/**
 * A rule the agent saves can send traffic, and its credentials, somewhere the
 * client never addressed. Such a rule needs the person's approval when the
 * agent creates or changes it; a rule that cannot move a request does not.
 * Enabling or restoring a rule that already exists is deliberately not gated:
 * that rule was written by the person, or approved when the agent saved it.
 * The service here is a recording stand-in: these tests are about the gate in
 * front of it, not about the rule store.
 */

class RecordingRules {
  created: NetworkRuleDraft[] = []
  updated: Array<{ id: string; draft: NetworkRuleDraft }> = []
  enabled: Array<{ id: string; enabled: boolean }> = []
  restored: number[] = []
  private version = 1

  async setRuleEnabled(id: string, enabled: boolean): Promise<NetworkRule> {
    this.enabled.push({ id, enabled })
    this.version += 1
    return this.asRule(id, { ...base, actions: [{ type: 'rewrite_url', url: 'https://mirror.example/' }], enabled })
  }

  async restoreRules(version: number): Promise<NetworkRuleState> {
    this.restored.push(version)
    this.version += 1
    return this.ruleState()
  }

  ruleState(): NetworkRuleState {
    return { version: this.version, rules: [], history: [] } as unknown as NetworkRuleState
  }

  async createRule(draft: NetworkRuleDraft): Promise<NetworkRule> {
    this.created.push(draft)
    this.version += 1
    return this.asRule('rule-1', draft)
  }

  async updateRule(id: string, draft: NetworkRuleDraft): Promise<NetworkRule> {
    this.updated.push({ id, draft })
    this.version += 1
    return this.asRule(id, draft)
  }

  private asRule(id: string, draft: NetworkRuleDraft): NetworkRule {
    return { id, order: 0, enabled: true, stop: false, ...draft } as unknown as NetworkRule
  }
}

function tools(): { rules: RecordingRules; network: NetworkTools } {
  const rules = new RecordingRules()
  const network = new NetworkTools({ service: rules as unknown as NetworkService, settings: () => ({ enabled: true }) })
  return { rules, network }
}

function approver(answer: ApprovalAnswer): { asks: ApprovalAsk[]; approve: (ask: ApprovalAsk) => Promise<ApprovalAnswer> } {
  const asks: ApprovalAsk[] = []
  return {
    asks,
    approve: async (ask) => {
      asks.push(ask)
      return answer
    }
  }
}

const base = { name: 'Rule', stage: 'request', match: { url: 'https://api.example.com/*' } } as const

describe('which rules need approval', () => {
  it('flags address rewrites, redirects and credential headers, and nothing else', () => {
    expect(ruleApprovalRisks({ ...base, actions: [{ type: 'rewrite_url', url: 'https://other.example/' }] })).toHaveLength(1)
    expect(ruleApprovalRisks({ ...base, actions: [{ type: 'redirect', to: 'https://other.example/', status: 302 }] })).toHaveLength(1)
    expect(ruleApprovalRisks({ ...base, actions: [{ type: 'set_header', name: 'Authorization', value: 'Bearer x' }] })).toHaveLength(1)
    expect(ruleApprovalRisks({ ...base, actions: [{ type: 'set_header', name: 'X-Session-Token', value: 'x' }] })).toHaveLength(1)
    expect(ruleApprovalRisks({ ...base, actions: [{ type: 'set_header', name: 'x-trace', value: '1' }] })).toEqual([])
    expect(ruleApprovalRisks({ ...base, actions: [{ type: 'remove_header', name: 'authorization' }, { type: 'delay', ms: 10 }, { type: 'block' }] })).toEqual([])
  })

  it('never shows a credential value or URL secret in the risk text', () => {
    const risks = ruleApprovalRisks({
      ...base,
      actions: [
        { type: 'set_header', name: 'Authorization', value: 'Bearer top-secret' },
        { type: 'rewrite_url', url: 'https://user:hunter2@other.example/?token=abc' }
      ]
    })
    expect(risks.join(' ')).not.toMatch(/top-secret|hunter2|token=abc/)
  })
})

describe('creating and updating rules', () => {
  it('saves a harmless rule without asking anyone', async () => {
    const { rules, network } = tools()
    const gate = approver({ approved: false })
    const outcome = await network.run(
      'network_rules',
      { action: 'create', ...base, actions: [{ type: 'set_header', name: 'x-trace', value: '1' }] },
      { resultLimit: 10_000, approve: gate.approve }
    )
    expect(outcome.isError).toBe(false)
    expect(gate.asks).toHaveLength(0)
    expect(rules.created).toHaveLength(1)
  })

  it('asks before saving a rewrite, and saves it once the person approves', async () => {
    const { rules, network } = tools()
    const gate = approver({ approved: true })
    const outcome = await network.run(
      'network_rules',
      { action: 'create', ...base, actions: [{ type: 'rewrite_url', url: 'https://mirror.example/' }] },
      { resultLimit: 10_000, approve: gate.approve }
    )
    expect(outcome.isError).toBe(false)
    expect(gate.asks).toHaveLength(1)
    expect(gate.asks[0]).toMatchObject({ tool: 'network' })
    expect(gate.asks[0]!.command).toContain('mirror.example')
    expect(rules.created).toHaveLength(1)
  })

  it('saves nothing when the person denies it', async () => {
    const { rules, network } = tools()
    const gate = approver({ approved: false, reason: 'the user denied it' })
    const outcome = await network.run(
      'network_rules',
      { action: 'create', ...base, actions: [{ type: 'set_header', name: 'Cookie', value: 'sid=stolen' }] },
      { resultLimit: 10_000, approve: gate.approve }
    )
    expect(outcome.isError).toBe(true)
    expect(outcome.output).toContain('the user denied it')
    expect(rules.created).toHaveLength(0)
    // The value the agent wrote is not echoed into the question.
    expect(gate.asks[0]!.command).not.toContain('sid=stolen')
  })

  it('refuses a redirect rule when nobody can approve it', async () => {
    const { rules, network } = tools()
    const outcome = await network.run(
      'network_rules',
      { action: 'create', ...base, actions: [{ type: 'redirect', to: 'https://elsewhere.example/', status: 307 }] },
      { resultLimit: 10_000 }
    )
    expect(outcome.isError).toBe(true)
    expect(outcome.output).toMatch(/approval/i)
    expect(rules.created).toHaveLength(0)
  })

  it('holds an update that turns a rule into a rewrite to the same decision', async () => {
    const { rules, network } = tools()
    const gate = approver({ approved: false })
    const outcome = await network.run(
      'network_rules',
      { action: 'update', rule_id: 'rule-1', ...base, actions: [{ type: 'rewrite_url', url: 'https://mirror.example/' }] },
      { resultLimit: 10_000, approve: gate.approve }
    )
    expect(outcome.isError).toBe(true)
    expect(gate.asks).toHaveLength(1)
    expect(rules.updated).toHaveLength(0)
  })
})

describe('enabling and restoring existing rules', () => {
  it('enables an existing rewrite rule without asking, because the rule already exists', async () => {
    const { rules, network } = tools()
    const gate = approver({ approved: false })
    const outcome = await network.run('network_rules', { action: 'enable', rule_id: 'rule-1' }, { resultLimit: 10_000, approve: gate.approve })
    expect(outcome.isError).toBe(false)
    expect(gate.asks).toHaveLength(0)
    expect(rules.enabled).toEqual([{ id: 'rule-1', enabled: true }])
  })

  it('enables an existing rule even when nobody could approve anything', async () => {
    const { rules, network } = tools()
    const outcome = await network.run('network_rules', { action: 'enable', rule_id: 'rule-1' }, { resultLimit: 10_000 })
    expect(outcome.isError).toBe(false)
    expect(rules.enabled).toHaveLength(1)
  })

  it('restores a saved version without asking', async () => {
    const { rules, network } = tools()
    const gate = approver({ approved: false })
    const outcome = await network.run('network_rules', { action: 'restore', version: 3 }, { resultLimit: 10_000, approve: gate.approve })
    expect(outcome.isError).toBe(false)
    expect(gate.asks).toHaveLength(0)
    expect(rules.restored).toEqual([3])
  })
})
