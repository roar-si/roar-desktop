import { Pencil, Plus, RotateCcw, Trash } from 'lucide-react'
import { useState } from 'react'
import type { NetworkRule, NetworkRuleDraft, NetworkRuleRevision, NetworkRuleValidation } from '@shared/network'
import { api, errorMessage, logError, relativeTime } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button, IconButton, Modal, Spinner, TextArea, Toggle } from '../ui'
import { EXAMPLE_RULE, ruleDraftOf, ruleSummary } from './format'

/** The ordered rules, their version history, and a JSON editor that validates before saving. */
export function RulesPanel() {
  const state = useNetwork((store) => store.rules)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<NetworkRule | null>(null)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [validation, setValidation] = useState<NetworkRuleValidation | null>(null)
  const [busy, setBusy] = useState<'validate' | 'save' | null>(null)

  const toast = (kind: 'success' | 'error', message: string): void => useApp.getState().toast(kind, message)
  const refresh = (): Promise<void> => useNetwork.getState().refreshRules()

  const openCreate = (): void => {
    setEditing(null)
    setDraft(JSON.stringify(EXAMPLE_RULE, null, 2))
    setProblem(null)
    setValidation(null)
    setEditorOpen(true)
  }

  const openEdit = (rule: NetworkRule): void => {
    setEditing(rule)
    setDraft(JSON.stringify(ruleDraftOf(rule), null, 2))
    setProblem(null)
    setValidation(null)
    setEditorOpen(true)
  }

  const parse = (): NetworkRuleDraft | null => {
    try {
      return JSON.parse(draft) as NetworkRuleDraft
    } catch (error) {
      setProblem(`The draft is not valid JSON: ${errorMessage(error)}`)
      return null
    }
  }

  const validate = async (): Promise<NetworkRuleValidation | null> => {
    const parsed = parse()
    if (!parsed) return null
    setBusy('validate')
    setProblem(null)
    try {
      const result = await api.network.validateRule(parsed)
      setValidation(result)
      if (!result.valid) setProblem(result.error ?? 'The rule is not valid.')
      return result
    } catch (error) {
      logError('network.validateRule', error)
      setProblem(errorMessage(error))
      return null
    } finally {
      setBusy(null)
    }
  }

  const save = async (): Promise<void> => {
    const result = await validate()
    if (!result || !result.valid || !result.rule) return
    setBusy('save')
    setProblem(null)
    try {
      if (editing) await api.network.updateRule(editing.id, result.rule)
      else await api.network.createRule(result.rule)
      await refresh()
      setEditorOpen(false)
      toast('success', editing ? `Updated "${result.rule.name}".` : `Created "${result.rule.name}".`)
    } catch (error) {
      logError('network.saveRule', error)
      setProblem(errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  const setEnabled = async (rule: NetworkRule, enabled: boolean): Promise<void> => {
    try {
      await api.network.setRuleEnabled(rule.id, enabled)
      await refresh()
    } catch (error) {
      logError('network.setRuleEnabled', error)
      toast('error', errorMessage(error))
    }
  }

  const remove = (rule: NetworkRule): void => {
    useApp.getState().ask({
      title: 'Remove this rule?',
      message: `"${rule.name}" stops being applied. The previous rule set can be restored from the history below.`,
      confirmLabel: 'Remove rule',
      danger: true,
      onConfirm: async () => {
        try {
          await api.network.removeRule(rule.id)
          await refresh()
          toast('success', `Removed "${rule.name}".`)
        } catch (error) {
          logError('network.removeRule', error)
          toast('error', errorMessage(error))
        }
      }
    })
  }

  const restore = (revision: NetworkRuleRevision): void => {
    useApp.getState().ask({
      title: `Restore version ${revision.version}?`,
      message: `The rule set from ${new Date(revision.at).toLocaleString()} (${revision.rules.length} rules) replaces the current one. The current set stays in the history.`,
      confirmLabel: 'Restore',
      onConfirm: async () => {
        try {
          await api.network.restoreRules(revision.version)
          await refresh()
          toast('success', `Restored version ${revision.version}.`)
        } catch (error) {
          logError('network.restoreRules', error)
          toast('error', errorMessage(error))
        }
      }
    })
  }

  if (!state) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-2 py-1.5">
        <span className="text-secondary text-muted">
          {state.rules.length === 0 ? 'No rules' : `${state.rules.length} ${state.rules.length === 1 ? 'rule' : 'rules'}`}
        </span>
        <span className="font-mono text-meta text-subtle">v{state.version}</span>
        <div className="ml-auto">
          <Button size="sm" variant="primary" icon={<Plus className="size-3.5" />} onClick={openCreate}>
            New rule
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {state.rules.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-6 text-center">
            <p className="text-ui text-fg">No rules yet</p>
            <p className="max-w-[280px] text-secondary leading-relaxed text-muted">
              A rule matches requests or responses and changes them: set a header, rewrite an address, mock an answer, add a delay, or pause at a
              breakpoint. Rules run in order, and every exchange shows the trace of what matched.
            </p>
            <Button size="sm" onClick={openCreate}>
              Write the first rule
            </Button>
          </div>
        ) : (
          state.rules.map((rule) => (
            <div key={rule.id} className="border-b border-line px-2.5 py-2">
              <div className="flex items-center gap-2">
                <Toggle checked={rule.enabled} onChange={(next) => void setEnabled(rule, next)} label={`Enable ${rule.name}`} />
                <span className="min-w-0 flex-1 truncate text-ui text-fg">{rule.name}</span>
                <span className="shrink-0 font-mono text-meta text-subtle">#{rule.order}</span>
                <IconButton label={`Edit ${rule.name}`} onClick={() => openEdit(rule)}>
                  <Pencil className="size-3.5" />
                </IconButton>
                <IconButton label={`Remove ${rule.name}`} onClick={() => remove(rule)}>
                  <Trash className="size-3.5" />
                </IconButton>
              </div>
              <p className="mt-0.5 pl-10 text-meta leading-relaxed break-words text-subtle">{ruleSummary(rule)}</p>
            </div>
          ))
        )}
      </div>

      <div className="flex max-h-44 shrink-0 flex-col border-t border-line">
        <div className="flex h-7 shrink-0 items-center gap-2 px-2.5">
          <h3 className="text-meta font-medium tracking-wide text-subtle uppercase">History</h3>
          <span className="ml-auto text-meta text-subtle">Newest first</span>
        </div>
        <div className="min-h-0 overflow-y-auto">
          {state.history.length === 0 ? (
            <p className="px-2.5 pb-2 text-meta text-subtle">Saving a rule records a version here.</p>
          ) : (
            [...state.history].reverse().map((revision) => (
              <div key={revision.version} className="flex items-center gap-2 border-t border-line px-2.5 py-1.5">
                <span className="shrink-0 font-mono text-meta text-subtle">v{revision.version}</span>
                <span className="min-w-0 flex-1 truncate text-meta text-muted">{revision.note || `${revision.rules.length} rules`}</span>
                <span className="shrink-0 text-meta text-subtle">{relativeTime(revision.at)}</span>
                <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3" />} onClick={() => restore(revision)}>
                  Restore
                </Button>
              </div>
            ))
          )}
        </div>
      </div>

      {editorOpen ? (
        <Modal onClose={() => setEditorOpen(false)} className="w-full max-w-xl" labelledBy="network-rule-title">
          <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
            <h2 id="network-rule-title" className="text-ui font-medium">
              {editing ? `Edit "${editing.name}"` : 'New rule'}
            </h2>
            <div className="ml-auto">
              <Button size="sm" variant="ghost" onClick={() => setEditorOpen(false)}>
                Close
              </Button>
            </div>
          </div>
          <div className="p-4">
            <p className="text-meta leading-relaxed text-subtle">
              JSON with <span className="font-mono">name</span>, <span className="font-mono">stage</span> (request or response),{' '}
              <span className="font-mono">match</span>, <span className="font-mono">actions</span> and <span className="font-mono">stop</span>. Lower{' '}
              <span className="font-mono">order</span> runs first.
            </p>
            <p className="mt-1 text-meta leading-relaxed text-subtle">
              Setting <span className="font-mono">match.protocols</span> to <span className="font-mono">tcp</span>, <span className="font-mono">udp</span>,{' '}
              <span className="font-mono">quic</span> or <span className="font-mono">dns</span> makes a connection rule: it matches hosts and addresses
              such as <span className="font-mono">udp://*:9999/</span> or <span className="font-mono">dns://*/TXT</span>, and can{' '}
              <span className="font-mono">passthrough</span>, <span className="font-mono">block</span>, <span className="font-mono">redirect</span> to an
              IP and port, or (for DNS) <span className="font-mono">mock</span> with the answer addresses in <span className="font-mono">body</span>.
            </p>
            <TextArea
              rows={16}
              value={draft}
              spellCheck={false}
              aria-label="Rule draft"
              onChange={(event) => {
                setDraft(event.target.value)
                setValidation(null)
                setProblem(null)
              }}
              className="mt-2 font-mono text-secondary"
            />
            {problem ? <p className="mt-2 text-secondary text-danger">{problem}</p> : null}
            {validation?.valid ? <p className="mt-2 text-secondary text-ok">The rule is valid.</p> : null}
            <div className="mt-3 flex items-center gap-2">
              <Button size="sm" loading={busy === 'validate'} disabled={busy === 'save'} onClick={() => void validate()}>
                Validate
              </Button>
              <div className="ml-auto flex items-center gap-1.5">
                <Button size="sm" variant="ghost" onClick={() => setEditorOpen(false)}>
                  Cancel
                </Button>
                <Button size="sm" variant="primary" loading={busy === 'save'} disabled={busy === 'validate'} onClick={() => void save()}>
                  {editing ? 'Save rule' : 'Create rule'}
                </Button>
              </div>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
