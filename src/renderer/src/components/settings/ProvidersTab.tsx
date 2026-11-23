import {
  ChevronDown,
  CircleCheck,
  CircleExclamationPoint,
  ExternalLink,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Search,
  Trash,
  X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TestResult } from '@shared/ipc'
import { PROTOCOL_LABELS, PROVIDER_PRESETS, type ProviderPreset } from '@shared/presets'
import {
  providerInputSchema,
  type ModelInfo,
  type ProviderConfig,
  type ProviderInput,
  type ProviderProtocol
} from '@shared/schemas'
import { api, cn, errorMessage, formatTokens, logError, uid } from '@/lib/utils'
import { useApp } from '@/store/app'
import { Button, Field, IconButton, TextArea, TextInput, Toggle } from '../ui'

interface HeaderRow {
  id: string
  key: string
  value: string
}

type Draft = Omit<ProviderInput, 'apiKey' | 'headers'>

function draftFrom(provider: ProviderConfig): Draft {
  const { hasApiKey: _hasKey, headers: _headers, ...rest } = provider
  return rest
}

function rowsFrom(headers: Record<string, string>): HeaderRow[] {
  return Object.entries(headers).map(([key, value]) => ({ id: uid(), key, value }))
}

function newProviderFrom(preset: ProviderPreset): ProviderConfig {
  return {
    id: uid(),
    name: preset.id.startsWith('custom-') ? 'Custom provider' : preset.name,
    protocol: preset.protocol,
    presetId: preset.id,
    baseUrl: preset.baseUrl,
    enabled: true,
    headers: {},
    extraBody: '',
    maxTokensParam: preset.maxTokensParam ?? 'max_tokens',
    includeUsage: preset.includeUsage ?? true,
    models: [],
    createdAt: Date.now(),
    hasApiKey: false
  }
}

const ENDPOINT_HINT: Record<ProviderProtocol, string> = {
  openai: 'Requests go to {base}/chat/completions and {base}/models. The base usually ends in /v1.',
  anthropic: 'Requests go to {base}/v1/messages and {base}/v1/models.',
  gemini: 'Requests go to {base}/models/{model}:streamGenerateContent.'
}

/* ───────────── Preset gallery ───────────── */

function PresetGallery({ onPick, onCancel }: { onPick: (preset: ProviderPreset) => void; onCancel?: () => void }) {
  return (
    <div className="animate-fade-in">
      <div className="mb-4 flex items-start justify-between gap-4">
        <div>
          <h3 className="text-title font-semibold">Add a provider</h3>
          <p className="mt-1 text-ui text-muted">Pick a preset, or connect any endpoint that speaks one of the three supported APIs.</p>
        </div>
        {onCancel ? (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-3">
        {PROVIDER_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={() => onPick(preset)}
            data-testid={`preset-${preset.id}`}
            className={cn(
              'rounded-card border p-3 text-left transition-colors hover:border-line-strong hover:bg-hover',
              preset.id.startsWith('custom-') ? 'border-dashed border-line-strong' : 'border-line'
            )}
          >
            <span className="block text-ui font-normal">{preset.name}</span>
            <span className="mt-0.5 line-clamp-2 block text-secondary leading-snug text-subtle">{preset.description}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/* ───────────── Models ───────────── */

function ModelsSection({
  models,
  onChange,
  onFetch,
  fetching
}: {
  models: ModelInfo[]
  onChange: (models: ModelInfo[]) => void
  onFetch: () => void
  fetching: boolean
}) {
  const [filter, setFilter] = useState('')
  const [manual, setManual] = useState('')
  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return needle ? models.filter((model) => `${model.id} ${model.name ?? ''}`.toLowerCase().includes(needle)) : models
  }, [models, filter])

  const addManual = (): void => {
    const id = manual.trim()
    if (id.length === 0 || models.some((model) => model.id === id)) {
      setManual('')
      return
    }
    onChange([...models, { id, custom: true }])
    setManual('')
  }

  return (
    <section>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-ui font-semibold">
          Models <span className="font-normal text-subtle">· {models.length}</span>
        </h4>
        <Button size="sm" icon={<RefreshCw className={cn('size-3', fetching && 'animate-spin')} />} onClick={onFetch} disabled={fetching}>
          Fetch from provider
        </Button>
      </div>
      <div className="overflow-hidden rounded-card border border-line">
        {models.length > 8 ? (
          <div className="flex items-center gap-2 border-b border-line px-3">
            <Search className="size-3.5 text-subtle" />
            <input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter models"
              aria-label="Filter models"
              spellCheck={false}
              className="h-9 flex-1 bg-transparent text-ui placeholder:text-subtle"
            />
          </div>
        ) : null}
        <div className="max-h-56 overflow-y-auto">
          {visible.length === 0 ? (
            <p className="px-3 py-5 text-center text-ui leading-relaxed text-subtle">
              {models.length === 0 ? 'No models yet. Fetch them from the provider, or add a model name below.' : 'No models match.'}
            </p>
          ) : (
            visible.map((model) => (
              <div key={model.id} className="group/model flex h-9 items-center gap-2 border-b border-line px-3 last:border-0">
                <span className="selectable min-w-0 flex-1 truncate font-mono text-secondary" title={model.id}>
                  {model.id}
                </span>
                {model.custom ? <span className="rounded-control bg-hover px-1.5 py-0.5 text-meta text-subtle">manual</span> : null}
                {model.vision ? <Eye className="size-3.5 text-subtle" aria-label="Accepts images" /> : null}
                {model.contextWindow ? <span className="font-mono text-meta text-subtle">{formatTokens(model.contextWindow)}</span> : null}
                <button
                  type="button"
                  aria-label={`Remove ${model.id}`}
                  onClick={() => onChange(models.filter((item) => item.id !== model.id))}
                  className="flex size-6 items-center justify-center rounded-control text-subtle opacity-0 group-hover/model:opacity-100 hover:bg-hover hover:text-fg focus-visible:opacity-100"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ))
          )}
        </div>
        <div className="flex gap-2 border-t border-line bg-hover/40 p-2">
          <TextInput
            value={manual}
            onChange={(event) => setManual(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addManual()
              }
            }}
            placeholder="Add a model by name, e.g. my-finetune-v2"
            aria-label="Model name to add"
            className="h-8 font-mono text-secondary"
          />
          <Button size="sm" icon={<Plus className="size-3" />} onClick={addManual} disabled={manual.trim().length === 0}>
            Add
          </Button>
        </div>
      </div>
    </section>
  )
}

/* ───────────── Editor ───────────── */

function ProviderEditor({
  initial,
  isNew,
  onSaved,
  onDeleted,
  onDirtyChange
}: {
  initial: ProviderConfig
  isNew: boolean
  onSaved: (provider: ProviderConfig) => void
  onDeleted: () => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const saveProvider = useApp((state) => state.saveProvider)
  const removeProvider = useApp((state) => state.removeProvider)
  const fetchModels = useApp((state) => state.fetchModels)
  const ask = useApp((state) => state.ask)

  const [saved, setSaved] = useState(initial)
  const [draft, setDraft] = useState<Draft>(() => draftFrom(initial))
  const [rows, setRows] = useState<HeaderRow[]>(() => rowsFrom(initial.headers))
  const [keyInput, setKeyInput] = useState('')
  const [keyTouched, setKeyTouched] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [advanced, setAdvanced] = useState(Object.keys(initial.headers).length > 0 || initial.extraBody.trim().length > 0)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'save' | 'test' | 'fetch' | null>(null)
  const [test, setTest] = useState<TestResult | null>(null)
  const persisted = useRef(!isNew)

  const preset = PROVIDER_PRESETS.find((item) => item.id === draft.presetId)
  const headers = useMemo(() => {
    const result: Record<string, string> = {}
    for (const row of rows) if (row.key.trim()) result[row.key.trim()] = row.value
    return result
  }, [rows])
  const dirty =
    !persisted.current ||
    keyTouched ||
    JSON.stringify(draft) !== JSON.stringify(draftFrom(saved)) ||
    JSON.stringify(headers) !== JSON.stringify(saved.headers)

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  const set = <K extends keyof Draft>(field: K, value: Draft[K]): void => {
    setDraft((current) => ({ ...current, [field]: value }))
    setError(null)
  }

  /** Persists the form; returns the saved provider, or null when validation fails. */
  const persist = async (): Promise<ProviderConfig | null> => {
    const input: ProviderInput = { ...draft, headers, apiKey: keyTouched ? keyInput : undefined }
    const parsed = providerInputSchema.safeParse(input)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue?.path.join('.') ?? ''
      setError(issue ? `${field ? `${field}: ` : ''}${issue.message}` : 'Some fields are invalid.')
      // Send focus to the field that needs fixing; the alert names it as well.
      const first = issue?.path[0]
      const target = first === 'name' ? 'provider-name' : first === 'baseUrl' ? 'provider-base-url' : first === 'apiKey' ? 'provider-api-key' : null
      if (target) document.querySelector<HTMLElement>(`[data-testid="${target}"]`)?.focus()
      return null
    }
    const result = await saveProvider(parsed.data)
    persisted.current = true
    setSaved(result)
    setDraft(draftFrom(result))
    setKeyTouched(false)
    setKeyInput('')
    onSaved(result)
    return result
  }

  const adoptModels = (provider: ProviderConfig): void => {
    setSaved(provider)
    setDraft((current) => ({ ...current, models: provider.models }))
  }

  const runTest = async (): Promise<void> => {
    setBusy('test')
    setTest(null)
    try {
      const stored = dirty ? await persist() : saved
      if (!stored) return
      const result = await api.providers.test(stored.id)
      setTest(result)
      if (result.provider) {
        adoptModels(result.provider)
        useApp.setState((state) => ({
          providers: state.providers.map((provider) => (provider.id === result.provider?.id ? result.provider : provider))
        }))
      }
    } catch (failure) {
      logError('providers.test', failure)
      setTest({ ok: false, message: errorMessage(failure), latencyMs: 0 })
    } finally {
      setBusy(null)
    }
  }

  const runFetch = async (): Promise<void> => {
    setBusy('fetch')
    try {
      const stored = dirty ? await persist() : saved
      if (!stored) return
      const started = Date.now()
      const updated = await fetchModels(stored.id)
      adoptModels(updated)
      setTest({
        ok: true,
        message: `${updated.models.length} model${updated.models.length === 1 ? '' : 's'} available.`,
        latencyMs: Date.now() - started
      })
    } catch (failure) {
      logError('providers.fetchModels', failure)
      setTest({ ok: false, message: `Could not fetch models: ${errorMessage(failure)}`, latencyMs: 0 })
    } finally {
      setBusy(null)
    }
  }

  const runSave = async (): Promise<void> => {
    setBusy('save')
    try {
      const wasNew = !persisted.current
      const stored = await persist()
      if (!stored) return
      setTest(null)
      if (wasNew) {
        setBusy(null)
        await runTest()
      }
    } catch (failure) {
      logError('providers.save', failure)
      setError(errorMessage(failure))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="animate-fade-in" data-testid="provider-editor">
      <div className="mb-5 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-title font-semibold">{draft.name || 'Provider'}</h3>
          <p className="text-secondary text-subtle">{PROTOCOL_LABELS[draft.protocol]} protocol</p>
        </div>
        <span className="text-secondary text-muted">Enabled</span>
        <Toggle label="Enabled" checked={draft.enabled} onChange={(next) => set('enabled', next)} />
      </div>

      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Name">
            <TextInput value={draft.name} onChange={(event) => set('name', event.target.value)} data-testid="provider-name" />
          </Field>
          <Field label="API protocol">
            <select
              value={draft.protocol}
              onChange={(event) => set('protocol', event.target.value as ProviderProtocol)}
              className="h-9 w-full rounded-control border border-line bg-control px-2.5 text-ui"
            >
              {(Object.keys(PROTOCOL_LABELS) as ProviderProtocol[]).map((protocol) => (
                <option key={protocol} value={protocol}>
                  {PROTOCOL_LABELS[protocol]}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <Field label="Base URL" hint={ENDPOINT_HINT[draft.protocol]}>
          <TextInput
            value={draft.baseUrl}
            onChange={(event) => set('baseUrl', event.target.value)}
            className="font-mono text-ui"
            data-testid="provider-base-url"
          />
        </Field>

        <Field
          label={preset?.keyOptional ? 'API key (optional)' : 'API key'}
          hint={
            <>
              Encrypted with your operating system's secure storage and only ever sent to this provider.
              {preset?.keyUrl ? (
                <>
                  {' '}
                  <button type="button" className="inline-flex items-center gap-0.5 text-accent hover:underline" onClick={() => void api.app.openExternal(preset.keyUrl!)}>
                    Get a key <ExternalLink className="size-3" />
                  </button>
                </>
              ) : null}
            </>
          }
        >
          <div className="flex gap-2">
            <div className="relative flex-1">
              <TextInput
                type={showKey ? 'text' : 'password'}
                value={keyInput}
                autoComplete="off"
                data-testid="provider-api-key"
                placeholder={saved.hasApiKey && !keyTouched ? 'Saved — type to replace' : 'Paste your API key'}
                onChange={(event) => {
                  setKeyInput(event.target.value)
                  setKeyTouched(true)
                }}
                className="pr-9 font-mono text-ui"
              />
              <button
                type="button"
                aria-label={showKey ? 'Hide key' : 'Show key'}
                onClick={() => setShowKey((value) => !value)}
                className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded-control text-subtle hover:text-fg"
              >
                {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            </div>
            {saved.hasApiKey && !(keyTouched && keyInput === '') ? (
              <Button
                variant="ghost"
                onClick={() => {
                  setKeyInput('')
                  setKeyTouched(true)
                }}
              >
                Remove key
              </Button>
            ) : null}
          </div>
        </Field>

        <ModelsSection models={draft.models} onChange={(models) => set('models', models)} onFetch={() => void runFetch()} fetching={busy === 'fetch'} />

        <section className="rounded-card border border-line">
          <button
            type="button"
            onClick={() => setAdvanced((value) => !value)}
            aria-expanded={advanced}
            className="flex w-full items-center justify-between px-3.5 py-2.5 text-ui font-normal"
          >
            Advanced
            <ChevronDown className={cn('size-4 text-subtle transition-transform duration-150', advanced && 'rotate-180')} />
          </button>
          {advanced ? (
            <div className="space-y-4 border-t border-line p-3.5">
              <div>
                <span className="mb-1.5 block text-secondary font-normal text-muted">Custom headers</span>
                <div className="space-y-2">
                  {rows.map((row) => (
                    <div key={row.id} className="flex gap-2">
                      <TextInput
                        value={row.key}
                        placeholder="Header"
                        aria-label="Header name"
                        className="h-8 w-2/5 font-mono text-secondary"
                        onChange={(event) => setRows((current) => current.map((item) => (item.id === row.id ? { ...item, key: event.target.value } : item)))}
                      />
                      <TextInput
                        value={row.value}
                        placeholder="Value"
                        aria-label="Header value"
                        className="h-8 flex-1 font-mono text-secondary"
                        onChange={(event) => setRows((current) => current.map((item) => (item.id === row.id ? { ...item, value: event.target.value } : item)))}
                      />
                      <IconButton label="Remove header" onClick={() => setRows((current) => current.filter((item) => item.id !== row.id))}>
                        <X className="size-3.5" />
                      </IconButton>
                    </div>
                  ))}
                  <Button size="sm" variant="ghost" icon={<Plus className="size-3" />} onClick={() => setRows((current) => [...current, { id: uid(), key: '', value: '' }])}>
                    Add header
                  </Button>
                </div>
                <p className="mt-1.5 text-secondary leading-relaxed text-subtle">
                  Sent with every request and stored encrypted. Use for gateways, organisation ids, or non-Bearer auth such as Azure's
                  <code className="mx-1 font-mono">api-key</code>.
                </p>
              </div>
              <Field label="Extra request body (JSON)" hint="Merged into every request body — for provider-specific options such as routing or safety settings.">
                <TextArea
                  rows={3}
                  value={draft.extraBody}
                  placeholder={'{ "provider": { "sort": "throughput" } }'}
                  onChange={(event) => set('extraBody', event.target.value)}
                  className="font-mono text-secondary"
                  spellCheck={false}
                />
              </Field>
              {draft.protocol === 'openai' ? (
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Output limit field" hint="Newer OpenAI models require max_completion_tokens.">
                    <select
                      value={draft.maxTokensParam}
                      onChange={(event) => set('maxTokensParam', event.target.value as Draft['maxTokensParam'])}
                      className="h-9 w-full rounded-control border border-line bg-control px-2.5 font-mono text-secondary"
                    >
                      <option value="max_tokens">max_tokens</option>
                      <option value="max_completion_tokens">max_completion_tokens</option>
                    </select>
                  </Field>
                  <div>
                    <span className="mb-1.5 block text-secondary font-normal text-muted">Request token usage</span>
                    <div className="flex h-9 items-center">
                      <Toggle label="Request token usage" checked={draft.includeUsage} onChange={(next) => set('includeUsage', next)} />
                    </div>
                    <span className="mt-1.5 block text-secondary leading-relaxed text-subtle">Turn off if the server rejects stream_options.</span>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>

      {error ? (
        <p role="alert" className="mt-4 flex items-start gap-2 rounded-control bg-danger-soft px-3 py-2 text-ui text-danger">
          <CircleExclamationPoint className="mt-0.5 size-3.5 shrink-0" />
          {error}
        </p>
      ) : null}
      {test ? (
        <p
          data-testid="provider-test-result"
          role={test.ok ? 'status' : 'alert'}
          className={cn(
            'selectable mt-4 flex items-start gap-2 rounded-control px-3 py-2 text-ui leading-relaxed',
            test.ok ? 'bg-ok/10 text-ok' : 'bg-danger-soft text-danger'
          )}
        >
          {test.ok ? <CircleCheck className="mt-0.5 size-3.5 shrink-0" /> : <CircleExclamationPoint className="mt-0.5 size-3.5 shrink-0" />}
          <span className="min-w-0 break-words">
            {test.message}
            {test.latencyMs > 0 ? <span className="opacity-70"> ({test.latencyMs} ms)</span> : null}
          </span>
        </p>
      ) : null}

      {/* Sticky offsets are measured inside the scroller's padding, hence -bottom-6. */}
      <div className="sticky -bottom-6 z-[1] -mx-6 mt-5 -mb-6 flex items-center gap-2 border-t border-line bg-elevated px-6 py-4">
        {persisted.current ? (
          <Button
            variant="ghost"
            className="text-danger hover:bg-danger-soft hover:text-danger"
            icon={<Trash className="size-3.5" />}
            onClick={() =>
              ask({
                title: `Remove ${saved.name}?`,
                message: 'Its API key and model list are deleted. Your chats are kept.',
                confirmLabel: 'Remove',
                danger: true,
                onConfirm: async () => {
                  await removeProvider(saved.id)
                  onDeleted()
                }
              })
            }
          >
            Remove
          </Button>
        ) : null}
        <div className="flex-1" />
        <Button onClick={() => void runTest()} loading={busy === 'test'} disabled={busy !== null} data-testid="provider-test">
          Test connection
        </Button>
        <Button variant="primary" onClick={() => void runSave()} loading={busy === 'save'} disabled={busy !== null || !dirty} data-testid="provider-save">
          {persisted.current ? 'Save' : 'Save & connect'}
        </Button>
      </div>
    </div>
  )
}

/* ───────────── Tab ───────────── */

export function ProvidersTab() {
  const providers = useApp((state) => state.providers)
  const focus = useApp((state) => state.settingsFocusProvider)
  const ask = useApp((state) => state.ask)
  const [selected, setSelected] = useState<string | null>(() => focus ?? providers[0]?.id ?? null)
  const [pending, setPending] = useState<ProviderConfig | null>(null)
  const [choosing, setChoosing] = useState(providers.length === 0)
  const dirtyRef = useRef(false)

  /** Asks before throwing away unsaved edits. */
  const guard = (action: () => void): void => {
    if (!dirtyRef.current) {
      action()
      return
    }
    ask({
      title: 'Discard changes?',
      message: 'This provider has unsaved changes.',
      confirmLabel: 'Discard',
      danger: true,
      onConfirm: () => {
        dirtyRef.current = false
        action()
      }
    })
  }

  const current = pending ?? providers.find((provider) => provider.id === selected) ?? null

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-56 shrink-0 flex-col border-r border-line">
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2.5">
          {providers.map((provider) => (
            <button
              key={provider.id}
              type="button"
              onClick={() =>
                guard(() => {
                  setPending(null)
                  setChoosing(false)
                  setSelected(provider.id)
                })
              }
              className={cn(
                'flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left transition-colors',
                !pending && !choosing && provider.id === selected ? 'bg-active' : 'hover:bg-hover'
              )}
            >
              <span className={cn('size-2 shrink-0 rounded-full', provider.enabled ? (provider.models.length > 0 ? 'bg-ok' : 'bg-subtle') : 'bg-subtle/50')} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui">{provider.name}</span>
                <span className="block text-meta text-subtle">
                  {provider.enabled ? `${provider.models.length} model${provider.models.length === 1 ? '' : 's'}` : 'Disabled'}
                </span>
              </span>
            </button>
          ))}
          {pending ? (
            <div className="flex items-center gap-2.5 rounded-control bg-active px-2.5 py-2">
              <span className="size-2 rounded-full bg-subtle" />
              <span className="truncate text-ui">{pending.name} (new)</span>
            </div>
          ) : null}
        </div>
        <div className="border-t border-line p-2.5">
          <Button
            className="w-full"
            icon={<Plus className="size-3.5" />}
            onClick={() =>
              guard(() => {
                setPending(null)
                setChoosing(true)
              })
            }
            data-testid="add-provider"
          >
            Add provider
          </Button>
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto p-6">
        {choosing && !pending ? (
          <PresetGallery
            onPick={(preset) => setPending(newProviderFrom(preset))}
            onCancel={providers.length > 0 ? () => setChoosing(false) : undefined}
          />
        ) : current ? (
          <ProviderEditor
            key={current.id}
            initial={current}
            isNew={pending !== null}
            onDirtyChange={(dirty) => {
              dirtyRef.current = dirty
            }}
            onSaved={(provider) => {
              if (pending) {
                setPending(null)
                setChoosing(false)
                setSelected(provider.id)
              }
            }}
            onDeleted={() => {
              dirtyRef.current = false
              const next = useApp.getState().providers[0]
              setSelected(next?.id ?? null)
              setChoosing(!next)
            }}
          />
        ) : (
          <PresetGallery onPick={(preset) => setPending(newProviderFrom(preset))} />
        )}
      </div>
    </div>
  )
}
