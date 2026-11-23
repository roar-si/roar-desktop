import { useState } from 'react'
import type { ChatParams } from '@shared/schemas'
import { findModel, useApp } from '@/store/app'
import { useChat, useSessionConfig } from '@/store/chat'
import { TextArea, TextInput, Toggle } from './ui'

function SliderRow({
  label,
  hint,
  value,
  min,
  max,
  step,
  fallback,
  onChange
}: {
  label: string
  hint: string
  value: number | null
  min: number
  max: number
  step: number
  fallback: number
  onChange: (next: number | null) => void
}) {
  const enabled = value !== null
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-secondary font-normal text-muted">{label}</span>
        <span className="flex items-center gap-2">
          <span className="w-9 text-right font-mono text-secondary text-fg tabular-nums">{enabled ? value.toFixed(2) : 'auto'}</span>
          <Toggle label={`Override ${label.toLowerCase()}`} checked={enabled} onChange={(next) => onChange(next ? fallback : null)} />
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={!enabled}
        value={value ?? fallback}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full disabled:opacity-35"
        aria-label={label}
      />
      <p className="mt-0.5 text-meta leading-snug text-subtle">{hint}</p>
    </div>
  )
}

/** A session's persona, system prompt and sampling parameters. */
export function SessionSettings({ session }: { session: string | null }) {
  const config = useSessionConfig(session)
  const personas = useApp((state) => state.personas)
  const providers = useApp((state) => state.providers)
  const updateConfig = useChat((state) => state.updateConfig)
  const [maxTokensText, setMaxTokensText] = useState(config.params.maxTokens === null ? '' : String(config.params.maxTokens))
  const protocol = findModel(providers, config.model)?.provider.protocol
  const setParams = (patch: Partial<ChatParams>): void => updateConfig({ params: { ...config.params, ...patch } }, session)
  const customized =
    config.params.temperature !== null || config.params.topP !== null || config.params.maxTokens !== null

  return (
    <div className="w-[380px] p-4">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-heading font-semibold">Session settings</h2>
        {customized ? (
          <button
            type="button"
            onClick={() => {
              setMaxTokensText('')
              setParams({ temperature: null, topP: null, maxTokens: null })
            }}
            className="text-secondary text-muted hover:text-fg"
          >
            Reset parameters
          </button>
        ) : null}
      </div>

      <label className="mb-1.5 block text-secondary font-normal text-muted" htmlFor="persona-select">
        Persona
      </label>
      <select
        id="persona-select"
        value={config.personaId ?? ''}
        onChange={(event) => {
          const persona = personas.find((item) => item.id === event.target.value)
          updateConfig(
            persona
              ? { personaId: persona.id, systemPrompt: persona.systemPrompt }
              : { personaId: null, systemPrompt: useApp.getState().settings.defaultSystemPrompt },
            session
          )
        }}
        className="mb-4 h-9 w-full rounded-control border border-line bg-control px-2.5 text-ui"
      >
        <option value="">None</option>
        {personas.map((persona) => (
          <option key={persona.id} value={persona.id}>
            {persona.name}
          </option>
        ))}
      </select>

      <label className="mb-1.5 block text-secondary font-normal text-muted" htmlFor="system-prompt">
        System prompt
      </label>
      <TextArea
        id="system-prompt"
        rows={5}
        value={config.systemPrompt}
        placeholder="Instructions the model follows for this whole session…"
        onChange={(event) => updateConfig({ systemPrompt: event.target.value, personaId: null }, session)}
        className="mb-4 max-h-60"
      />

      <div className="space-y-4">
        <SliderRow
          label="Temperature"
          hint={
            protocol === 'anthropic'
              ? 'Not sent to Anthropic-protocol providers: current Claude models reject it.'
              : 'Higher is more varied, lower is more focused.'
          }
          value={config.params.temperature}
          min={0}
          max={2}
          step={0.05}
          fallback={0.7}
          onChange={(temperature) => setParams({ temperature })}
        />
        <SliderRow
          label="Top P"
          hint={protocol === 'anthropic' ? 'Not sent to Anthropic-protocol providers.' : 'Nucleus sampling. Usually best left on auto.'}
          value={config.params.topP}
          min={0}
          max={1}
          step={0.01}
          fallback={1}
          onChange={(topP) => setParams({ topP })}
        />
        <div>
          <label className="mb-1.5 block text-secondary font-normal text-muted" htmlFor="max-tokens">
            Max output tokens
          </label>
          <TextInput
            id="max-tokens"
            inputMode="numeric"
            value={maxTokensText}
            placeholder="Auto"
            onChange={(event) => {
              const digits = event.target.value.replace(/[^0-9]/g, '')
              setMaxTokensText(digits)
              const parsed = digits === '' ? null : Math.min(Number(digits), 2_000_000)
              setParams({ maxTokens: parsed === 0 ? null : parsed })
            }}
          />
        </div>
      </div>
    </div>
  )
}
