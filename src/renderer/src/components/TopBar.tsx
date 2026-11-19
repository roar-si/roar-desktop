import { PanelLeft, PanelRight, ScanSearch, SlidersHorizontal, SquarePen } from 'lucide-react'
import { useState } from 'react'
import { DEFAULT_PARAMS, type ChatParams } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { findModel, useApp } from '@/store/app'
import { useActiveConfig, useChat } from '@/store/chat'
import { useWorkspace } from '@/store/workspace'
import { ModelPicker } from './ModelPicker'
import { ConversationMenu } from './Sidebar'
import { IconButton, MenuItem, Popover, TextArea, TextInput, Toggle } from './ui'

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
        <span className="text-xs font-medium text-muted">{label}</span>
        <span className="flex items-center gap-2">
          <span className="w-9 text-right font-mono text-[11.5px] text-fg tabular-nums">{enabled ? value.toFixed(2) : 'auto'}</span>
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
        className="w-full accent-[var(--accent)] disabled:opacity-35"
        aria-label={label}
      />
      <p className="mt-0.5 text-[11px] leading-snug text-subtle">{hint}</p>
    </div>
  )
}

function ChatSettingsPanel() {
  const config = useActiveConfig()
  const personas = useApp((state) => state.personas)
  const providers = useApp((state) => state.providers)
  const updateConfig = useChat((state) => state.updateConfig)
  const [maxTokensText, setMaxTokensText] = useState(config.params.maxTokens === null ? '' : String(config.params.maxTokens))
  const protocol = findModel(providers, config.model)?.provider.protocol
  const setParams = (patch: Partial<ChatParams>): void => updateConfig({ params: { ...config.params, ...patch } })
  const customized =
    config.params.temperature !== null || config.params.topP !== null || config.params.maxTokens !== null

  return (
    <div className="w-[380px] p-4">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-[14px] font-semibold">Chat settings</h2>
        {customized ? (
          <button
            type="button"
            onClick={() => {
              setMaxTokensText('')
              setParams({ temperature: null, topP: null, maxTokens: null })
            }}
            className="text-[12px] text-muted hover:text-fg"
          >
            Reset parameters
          </button>
        ) : null}
      </div>

      <label className="mb-1.5 block text-xs font-medium text-muted" htmlFor="persona-select">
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
              : { personaId: null, systemPrompt: useApp.getState().settings.defaultSystemPrompt }
          )
        }}
        className="mb-4 h-9 w-full rounded-lg border border-line bg-bg px-2.5 text-[13px]"
      >
        <option value="">None</option>
        {personas.map((persona) => (
          <option key={persona.id} value={persona.id}>
            {persona.name}
          </option>
        ))}
      </select>

      <label className="mb-1.5 block text-xs font-medium text-muted" htmlFor="system-prompt">
        System prompt
      </label>
      <TextArea
        id="system-prompt"
        rows={5}
        value={config.systemPrompt}
        placeholder="Instructions the model follows for this whole chat…"
        onChange={(event) => updateConfig({ systemPrompt: event.target.value, personaId: null })}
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
          <label className="mb-1.5 block text-xs font-medium text-muted" htmlFor="max-tokens">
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

export function TopBar() {
  const activeId = useChat((state) => state.activeId)
  const meta = useChat((state) => (state.activeId ? state.conversations[state.activeId] : undefined))
  const newChat = useChat((state) => state.newChat)
  const rename = useChat((state) => state.rename)
  const updateConfig = useChat((state) => state.updateConfig)
  const config = useActiveConfig()
  const sidebarOpen = useApp((state) => state.settings.sidebarOpen)
  const platform = useApp((state) => state.info?.platform)
  const updateSettings = useApp((state) => state.updateSettings)
  // A right-hand panel sits under the window controls when it is open.
  const previewOpen = useApp((state) => state.preview !== null)
  const filesOpen = useWorkspace((state) => state.panelOpen)
  const toggleFilesPanel = useWorkspace((state) => (state.panelOpen ? state.closePanel : state.openPanel))
  const pickAndAnalyze = useWorkspace((state) => state.pickAndAnalyze)
  const pickFolderAndAnalyze = useWorkspace((state) => state.pickFolderAndAnalyze)
  const analyzeRoot = useWorkspace((state) => state.analyzeRoot)
  const activeRootId = useWorkspace((state) => state.activeRootId)
  const [renaming, setRenaming] = useState(false)
  const customized =
    config.systemPrompt.trim().length > 0 ||
    config.params.temperature !== null ||
    config.params.topP !== null ||
    config.params.maxTokens !== null ||
    config.params.reasoningEffort !== DEFAULT_PARAMS.reasoningEffort

  return (
    <header
      className={cn(
        'drag flex h-12 shrink-0 items-center gap-1 pl-3',
        platform === 'darwin' || previewOpen || filesOpen ? 'pr-3' : 'pr-[148px]',
        !sidebarOpen && platform === 'darwin' && 'pl-20'
      )}
    >
      {!sidebarOpen ? (
        <>
          <IconButton label="Show sidebar (Ctrl+B)" onClick={() => void updateSettings({ sidebarOpen: true })}>
            <PanelLeft className="size-4" />
          </IconButton>
          <IconButton label="New chat (Ctrl+N)" onClick={newChat}>
            <SquarePen className="size-4" />
          </IconButton>
        </>
      ) : null}

      <div className="no-drag min-w-0">
        <ModelPicker value={config.model} onChange={(model) => updateConfig({ model })} />
      </div>

      <div className="flex min-w-0 flex-1 justify-center px-3">
        {meta ? (
          renaming ? (
            <input
              autoFocus
              defaultValue={meta.title}
              dir="auto"
              onBlur={(event) => {
                setRenaming(false)
                rename(meta.id, event.target.value)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
                else if (event.key === 'Escape') setRenaming(false)
              }}
              className="no-drag selectable h-7 w-full max-w-sm rounded-md border border-accent/60 bg-bg px-2 text-center text-[13px]"
            />
          ) : (
            <button
              type="button"
              onDoubleClick={() => setRenaming(true)}
              title="Double-click to rename"
              className="no-drag max-w-md truncate rounded-md px-2 py-1 text-[13px] text-muted hover:text-fg"
              dir="auto"
            >
              {meta.title || 'Untitled chat'}
            </button>
          )
        ) : null}
      </div>

      <Popover
        align="end"
        trigger={(props, open) => (
          <IconButton label="Analyze a program or project" {...props} active={open}>
            <ScanSearch className="size-4" />
          </IconButton>
        )}
      >
        {(close) => (
          <div className="w-60 p-1.5">
            <p className="px-2.5 pt-1.5 pb-2 text-[11.5px] leading-snug text-subtle">
              Static analysis — reads structure only, never runs the file.
            </p>
            <MenuItem
              icon={<ScanSearch className="size-3.5" />}
              onClick={() => {
                close()
                void pickAndAnalyze()
              }}
            >
              Analyze a file…
            </MenuItem>
            <MenuItem
              icon={<ScanSearch className="size-3.5" />}
              onClick={() => {
                close()
                if (activeRootId) void analyzeRoot(activeRootId)
                else void pickFolderAndAnalyze()
              }}
            >
              {activeRootId ? 'Analyze open project' : 'Analyze a folder…'}
            </MenuItem>
          </div>
        )}
      </Popover>

      <IconButton label={filesOpen ? 'Hide files panel' : 'Show files panel'} active={filesOpen} onClick={toggleFilesPanel}>
        <PanelRight className="size-4" />
      </IconButton>

      <Popover
        align="end"
        trigger={(props, open) => (
          <IconButton label="Chat settings" {...props} active={open}>
            <span className="relative">
              <SlidersHorizontal className="size-4" />
              {customized ? <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-accent" /> : null}
            </span>
          </IconButton>
        )}
      >
        {() => <ChatSettingsPanel key={activeId ?? 'new'} />}
      </Popover>
      {meta ? <ConversationMenu meta={meta} onRename={() => setRenaming(true)} trigger="button" /> : null}
    </header>
  )
}
