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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { Button, IconButton, SelectMenu, TextArea, TextInput, Toggle, Tooltip } from '../ui'
import { SettingsField, SettingsGroup, SettingsPage, SettingsRow } from './layout'
import { setSettingsNavigationGuard } from './unsaved'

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
      <SettingsGroup
        label="Add a provider"
        action={
          onCancel ? (
            <Button size="sm" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          ) : undefined
        }
      >
        <div className="p-3">
          <p className="mb-3 text-secondary leading-[1.5] text-subtle">Pick a preset, or connect any endpoint that speaks one of the three supported APIs.</p>
          <div className="grid grid-cols-2 gap-2">
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => onPick(preset)}
                data-testid={`preset-${preset.id}`}
                className={cn(
                  'rounded-control border px-3 py-2.5 text-left transition-colors duration-150 ease-ui hover:border-line-strong hover:bg-hover',
                  preset.id.startsWith('custom-') ? 'border-dashed border-line-strong' : 'border-line'
                )}
              >
                <span className="block text-ui text-fg">{preset.name}</span>
                <span className="mt-0.5 line-clamp-2 block text-secondary leading-snug text-subtle">{preset.description}</span>
              </button>
            ))}
          </div>
        </div>
      </SettingsGroup>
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
    <SettingsGroup
      label={`Models · ${models.length}`}
      setting="Models"
      action={
        <Button size="sm" icon={<RefreshCw className={cn('size-3', fetching && 'animate-spin')} />} onClick={onFetch} disabled={fetching}>
          Fetch from provider
        </Button>
      }
    >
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
              <Tooltip label={model.id}>
                <span className="selectable min-w-0 flex-1 truncate font-mono text-secondary">{model.id}</span>
              </Tooltip>
              {model.custom ? <span className="rounded-control bg-hover px-1.5 py-0.5 text-meta text-subtle">manual</span> : null}
              {model.vision ? <Eye className="size-3.5 text-subtle" aria-label="Accepts images" /> : null}
              {model.contextWindow ? <span className="font-mono text-meta text-subtle">{formatTokens(model.contextWindow)}</span> : null}
              <button
                type="button"
                aria-label={`Remove ${model.id}`}
                onClick={() => onChange(models.filter((item) => item.id !== model.id))}
                className="flex size-6 items-center justify-center rounded-control text-subtle opacity-0 transition-colors duration-150 ease-ui group-hover/model:opacity-100 hover:bg-hover hover:text-fg focus-visible:opacity-100"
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
    </SettingsGroup>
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
    <div className="flex animate-fade-in flex-col gap-7" data-testid="provider-editor">
      <SettingsGroup label="Provider">
        <div data-setting-title="Enabled" tabIndex={-1} className="flex items-center justify-between gap-3 border-b border-line px-3 py-3">
          <div className="min-w-0">
            <p className="truncate text-ui text-fg">{draft.name || 'Provider'}</p>
            <p className="text-secondary text-subtle">{PROTOCOL_LABELS[draft.protocol]} protocol</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="text-secondary text-muted">Enabled</span>
            <Toggle label="Enabled" checked={draft.enabled} onChange={(next) => set('enabled', next)} />
          </div>
        </div>

        <SettingsField title="Name" htmlFor="provider-name-field">
          <TextInput
            id="provider-name-field"
            value={draft.name}
            onChange={(event) => set('name', event.target.value)}
            className="h-8"
            data-testid="provider-name"
          />
        </SettingsField>

        <SettingsField title="API protocol" htmlFor="provider-protocol">
          <SelectMenu
            id="provider-protocol"
            value={draft.protocol}
            onChange={(protocol) => set('protocol', protocol as ProviderProtocol)}
            options={(Object.keys(PROTOCOL_LABELS) as ProviderProtocol[]).map((protocol) => ({ value: protocol, label: PROTOCOL_LABELS[protocol] }))}
            label="API protocol"
            className="h-8 w-full"
          />
        </SettingsField>

        <SettingsField title="Base URL" description={ENDPOINT_HINT[draft.protocol]} htmlFor="provider-base-url-field">
          <TextInput
            id="provider-base-url-field"
            value={draft.baseUrl}
            onChange={(event) => set('baseUrl', event.target.value)}
            className="h-8 font-mono text-ui"
            data-testid="provider-base-url"
          />
        </SettingsField>

        <SettingsField
          title={preset?.keyOptional ? 'API key (optional)' : 'API key'}
          setting="API key"
          description={
            <>
              Encrypted with your operating system&apos;s secure storage and only ever sent to this provider.
              {preset?.keyUrl ? (
                <>
                  {' '}
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 text-accent hover:underline"
                    onClick={() => void api.app.openExternal(preset.keyUrl!)}
                  >
                    Get a key <ExternalLink className="size-3" />
                  </button>
                </>
              ) : null}
            </>
          }
          htmlFor="provider-api-key-field"
        >
          <div className="flex gap-2">
            <div className="relative flex-1">
              <TextInput
                id="provider-api-key-field"
                type={showKey ? 'text' : 'password'}
                value={keyInput}
                autoComplete="off"
                data-testid="provider-api-key"
                placeholder={saved.hasApiKey && !keyTouched ? 'Saved — type to replace' : 'Paste your API key'}
                onChange={(event) => {
                  setKeyInput(event.target.value)
                  setKeyTouched(true)
                }}
                className="h-8 pr-9 font-mono text-ui"
              />
              <button
                type="button"
                aria-label={showKey ? 'Hide key' : 'Show key'}
                onClick={() => setShowKey((value) => !value)}
                className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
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
        </SettingsField>
      </SettingsGroup>

      <ModelsSection models={draft.models} onChange={(models) => set('models', models)} onFetch={() => void runFetch()} fetching={busy === 'fetch'} />

      <section data-setting-title="Advanced" tabIndex={-1}>
        <button
          type="button"
          onClick={() => setAdvanced((value) => !value)}
          aria-expanded={advanced}
          className="mb-2 flex min-h-5 items-center gap-1 text-secondary text-muted transition-colors duration-150 ease-ui hover:text-fg"
        >
          Advanced
          <ChevronDown className={cn('size-3.5 transition-transform duration-150', advanced && 'rotate-180')} />
        </button>
        {advanced ? (
          <div className="overflow-hidden rounded-settings border border-line bg-control">
            <div data-setting-title="Custom headers" className="border-b border-line px-3 py-3">
              <p className="text-ui text-fg">Custom headers</p>
              <div className="mt-2 space-y-2">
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
              <p className="mt-1.5 text-secondary leading-[1.5] text-subtle">
                Sent with every request and stored encrypted. Use for gateways, organisation ids, or non-Bearer auth such as Azure&apos;s
                <code className="mx-1 font-mono">api-key</code>.
              </p>
            </div>

            <SettingsField
              title="Extra request body (JSON)"
              description="Merged into every request body — for provider-specific options such as routing or safety settings."
              htmlFor="provider-extra-body"
            >
              <TextArea
                id="provider-extra-body"
                rows={3}
                value={draft.extraBody}
                placeholder={'{ "provider": { "sort": "throughput" } }'}
                onChange={(event) => set('extraBody', event.target.value)}
                className="font-mono text-secondary"
                spellCheck={false}
              />
            </SettingsField>

            {draft.protocol === 'openai' ? (
              <>
                <SettingsField title="Output limit field" description="Newer OpenAI models require max_completion_tokens." htmlFor="provider-max-tokens-param">
                  <SelectMenu
                    id="provider-max-tokens-param"
                    value={draft.maxTokensParam}
                    onChange={(maxTokensParam) => set('maxTokensParam', maxTokensParam as Draft['maxTokensParam'])}
                    options={[
                      { value: 'max_tokens', label: 'max_tokens' },
                      { value: 'max_completion_tokens', label: 'max_completion_tokens' }
                    ]}
                    label="Output limit field"
                    className="h-8 w-full font-mono text-secondary"
                  />
                </SettingsField>
                <SettingsRow title="Request token usage" description="Turn off if the server rejects stream_options.">
                  <Toggle label="Request token usage" checked={draft.includeUsage} onChange={(next) => set('includeUsage', next)} />
                </SettingsRow>
              </>
            ) : null}
          </div>
        ) : null}
      </section>

      {error ? (
        <div role="alert" className="flex items-start gap-2 rounded-settings border border-danger/20 bg-danger-soft px-3.5 py-3 text-ui text-danger">
          <CircleExclamationPoint className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      ) : null}
      {test ? (
        <div
          data-testid="provider-test-result"
          role={test.ok ? 'status' : 'alert'}
          className={cn(
            'selectable flex items-start gap-2 rounded-settings border px-3.5 py-3 text-ui leading-relaxed',
            test.ok ? 'border-ok/20 bg-ok/10 text-ok' : 'border-danger/20 bg-danger-soft text-danger'
          )}
        >
          {test.ok ? <CircleCheck className="mt-0.5 size-3.5 shrink-0" /> : <CircleExclamationPoint className="mt-0.5 size-3.5 shrink-0" />}
          <span className="min-w-0 break-words">
            {test.message}
            {test.latencyMs > 0 ? <span className="opacity-70"> ({test.latencyMs} ms)</span> : null}
          </span>
        </div>
      ) : null}

      <div className="sticky bottom-4 z-[1] flex items-center gap-2 rounded-settings border border-line bg-elevated px-3 py-2.5 shadow-float">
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
  const guard = useCallback(
    (action: () => void): void => {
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
    },
    [ask]
  )

  // Every route out of this section (sidebar, Back, Ctrl+,, palette, menu)
  // uses this guard, so a draft is never discarded silently.
  useEffect(() => {
    setSettingsNavigationGuard(guard)
    return () => setSettingsNavigationGuard(null)
  }, [guard])

  const current = pending ?? providers.find((provider) => provider.id === selected) ?? null

  return (
    <SettingsPage title="Providers & models" description="Connect the endpoints Roar can talk to, and choose which models each one offers.">
      <SettingsGroup label="Providers">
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
              'flex min-h-[61px] w-full items-center gap-3 border-b border-line px-3 py-3 text-left transition-colors duration-150 ease-ui hover:bg-hover',
              !pending && !choosing && provider.id === selected && 'bg-hover'
            )}
          >
            <span className={cn('size-2 shrink-0 rounded-full', provider.enabled ? (provider.models.length > 0 ? 'bg-ok' : 'bg-subtle') : 'bg-subtle/50')} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui text-fg">{provider.name}</span>
              <span className="block text-secondary text-subtle">
                {provider.enabled ? `${provider.models.length} model${provider.models.length === 1 ? '' : 's'}` : 'Disabled'}
              </span>
            </span>
          </button>
        ))}
        {pending ? (
          <div className="flex min-h-[61px] items-center gap-3 border-b border-line bg-hover px-3 py-3">
            <span className="size-2 shrink-0 rounded-full bg-subtle" />
            <span className="truncate text-ui text-fg">{pending.name} (new)</span>
          </div>
        ) : null}
        <button
          type="button"
          onClick={() =>
            guard(() => {
              setPending(null)
              setChoosing(true)
            })
          }
          data-testid="add-provider"
          className="flex h-10 w-full items-center gap-2 border-t border-line px-3 text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
        >
          <Plus className="size-3.5" />
          Add provider
        </button>
      </SettingsGroup>

      {choosing && !pending ? (
        <PresetGallery onPick={(preset) => setPending(newProviderFrom(preset))} onCancel={providers.length > 0 ? () => setChoosing(false) : undefined} />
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
    </SettingsPage>
  )
}
