import { Database, FolderOpen, Globe, Info, Palette, Plug, Plus, RefreshCw, Search, SearchCode, Trash, Upload, UserRound, X, Download } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { SearchServiceStatus } from '@shared/ipc'
import type { Accent, Persona } from '@shared/schemas'
import { personaSchema } from '@shared/schemas'
import { api, cn, errorMessage, logError, uid } from '@/lib/utils'
import { useApp, type SettingsTab } from '@/store/app'
import { useChat } from '@/store/chat'
import { Button, Field, IconButton, Kbd, Logo, Modal, Segmented, TextArea, TextInput, Toggle } from '../ui'
import { BrowserTab } from './BrowserTab'
import { CodebaseTab } from './CodebaseTab'
import { ProvidersTab } from './ProvidersTab'

const TABS: Array<{ id: SettingsTab; label: string; icon: ReactNode }> = [
  { id: 'general', label: 'General', icon: <Palette className="size-4" /> },
  { id: 'codebase', label: 'Codebase', icon: <SearchCode className="size-4" /> },
  { id: 'browser', label: 'Browser', icon: <Globe className="size-4" /> },
  { id: 'providers', label: 'Providers & models', icon: <Plug className="size-4" /> },
  { id: 'personas', label: 'Personas', icon: <UserRound className="size-4" /> },
  { id: 'data', label: 'Data', icon: <Database className="size-4" /> },
  { id: 'about', label: 'About', icon: <Info className="size-4" /> }
]

const ACCENTS: Array<{ id: Accent; color: string }> = [
  { id: 'amber', color: '#f2a33a' },
  { id: 'coral', color: '#ff7d5c' },
  { id: 'violet', color: '#a78bfa' },
  { id: 'blue', color: '#5ea6fb' },
  { id: 'green', color: '#4ad98a' }
]

function Row({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-line py-4 last:border-0">
      <div className="min-w-0">
        <p className="text-[13px] font-medium">{title}</p>
        {description ? <p className="mt-0.5 text-[12px] leading-relaxed text-subtle">{description}</p> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

function searchStateLabel(status: SearchServiceStatus | null): { text: string; tone: string } {
  if (!status) return { text: 'Checking…', tone: 'text-subtle' }
  switch (status.state) {
    case 'running':
      return { text: `Running at ${status.url ?? 'a local port'}`, tone: 'text-ok' }
    case 'starting':
      return { text: 'Starting…', tone: 'text-muted' }
    case 'failed':
      return { text: 'Not running', tone: 'text-danger' }
    default:
      return { text: 'Stopped', tone: 'text-muted' }
  }
}

function GeneralTab() {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const [systemPrompt, setSystemPrompt] = useState(settings.defaultSystemPrompt)
  const [searxngUrl, setSearxngUrl] = useState(settings.searxngUrl)
  const [status, setStatus] = useState<SearchServiceStatus | null>(null)
  const [busy, setBusy] = useState<'restart' | 'test' | null>(null)
  const toast = useApp((state) => state.toast)

  useEffect(() => {
    let active = true
    void api.search
      .status()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch((error) => logError('search.status', error))
    const unsubscribe = api.search.onStatus((next) => setStatus(next))
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const saveSearxng = async (): Promise<void> => {
    const value = searxngUrl.trim()
    if (value === settings.searxngUrl) return
    if (value !== '' && !/^https?:\/\/[^\s/]+/i.test(value)) {
      toast('error', 'Enter an http:// or https:// address for SearXNG, or leave it empty.')
      return
    }
    try {
      await update({ searxngUrl: value })
    } catch (error) {
      toast('error', errorMessage(error))
    }
  }

  const restartSearch = async (): Promise<void> => {
    setBusy('restart')
    try {
      const next = await api.search.restart()
      setStatus(next)
      toast('success', 'The built-in search service restarted.')
    } catch (error) {
      toast('error', errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  const testSearch = async (): Promise<void> => {
    setBusy('test')
    try {
      // The address is saved on blur; persist a fresh value before testing it.
      if (settings.searchBackend === 'custom') await saveSearxng()
      const result = await api.search.test()
      toast(result.ok ? 'success' : 'error', result.message)
    } catch (error) {
      toast('error', errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  const builtin = settings.searchBackend === 'builtin'
  const state = searchStateLabel(status)
  const canTest = builtin ? status?.state === 'running' : searxngUrl.trim() !== ''

  return (
    <div className="p-6">
      <Row title="Theme">
        <Segmented
          value={settings.theme}
          onChange={(theme) => void update({ theme })}
          options={[
            { value: 'system', label: 'System' },
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' }
          ]}
        />
      </Row>
      <Row title="Accent colour">
        <div className="flex gap-2">
          {ACCENTS.map((accent) => (
            <button
              key={accent.id}
              type="button"
              aria-label={accent.id}
              aria-pressed={settings.accent === accent.id}
              onClick={() => void update({ accent: accent.id })}
              className={cn(
                'size-6 rounded-full transition-[transform,box-shadow] duration-150 hover:scale-110',
                settings.accent === accent.id && 'ring-2 ring-fg ring-offset-2 ring-offset-elevated'
              )}
              style={{ background: accent.color }}
            />
          ))}
        </div>
      </Row>
      <Row title="Message text size" description="Scales the text of chat messages.">
        <div className="flex items-center gap-3">
          <input
            type="range"
            min={0.85}
            max={1.3}
            step={0.05}
            value={settings.fontScale}
            onChange={(event) => void update({ fontScale: Number(event.target.value) })}
            className="w-36 accent-[var(--accent)]"
            aria-label="Message text size"
          />
          <span className="w-10 text-right font-mono text-[12px] text-muted">{Math.round(settings.fontScale * 100)}%</span>
        </div>
      </Row>
      <Row title="Send with Enter" description={settings.sendOnEnter ? 'Shift+Enter adds a new line.' : 'Ctrl+Enter sends; Enter adds a new line.'}>
        <Toggle label="Send with Enter" checked={settings.sendOnEnter} onChange={(sendOnEnter) => void update({ sendOnEnter })} />
      </Row>
      <Row title="Name chats automatically" description="After the first reply, the same model writes a short title.">
        <Toggle label="Name chats automatically" checked={settings.autoTitle} onChange={(autoTitle) => void update({ autoTitle })} />
      </Row>
      <Row
        title="Compact long chats"
        description="At 512K tokens (or 80% of a smaller model window), earlier turns are folded into a summary the model reads instead. Every original message stays in the chat, and the agent can unfold or search them."
      >
        <Toggle label="Compact long chats" checked={settings.autoCompact} onChange={(autoCompact) => void update({ autoCompact })} />
      </Row>
      <Row title="Session recap" description="After each reply, a one-line recap of the session is shown above the message box.">
        <Toggle label="Session recap" checked={settings.autoRecap} onChange={(autoRecap) => void update({ autoRecap })} />
      </Row>
      <Row title="Agent mode for new chats" description="The model can use its file tools and run commands in any installed shell, within the workspace set below. Switch it per chat from the composer.">
        <Toggle label="Agent mode for new chats" checked={settings.agentByDefault} onChange={(agentByDefault) => void update({ agentByDefault })} />
      </Row>
      <Row
        title="Agent workspace"
        description={
          settings.agentScope === 'workspace'
            ? 'The agent may only create and change files inside its working folder. Reads elsewhere stay available, except for credential files; shell commands can still reach any path.'
            : 'The agent may create and change files anywhere on this computer. Credential files stay off limits.'
        }
      >
        <Segmented
          value={settings.agentScope}
          onChange={(agentScope) => void update({ agentScope })}
          options={[
            { value: 'workspace', label: 'Project folder' },
            { value: 'unrestricted', label: 'Anywhere' }
          ]}
        />
      </Row>
      <Row
        title="Confirm destructive commands"
        description="A shell command that could delete or overwrite data waits for your approval, and is declined if you do not answer within two minutes."
      >
        <Toggle label="Confirm destructive commands" checked={settings.confirmDestructive} onChange={(confirmDestructive) => void update({ confirmDestructive })} />
      </Row>
      <Row
        title="Verify agent changes"
        description="When an agent reply ends with changed code, Roar runs the project's type-check, lint, build and tests on the final state, and sends failures back to the model to fix. Every reply is marked verified, failed or unverified from the evidence either way."
      >
        <Toggle label="Verify agent changes" checked={settings.verifyChanges} onChange={(verifyChanges) => void update({ verifyChanges })} />
      </Row>
      <Row
        title="Web search results"
        description="The built-in service runs SearXNG privately on this computer. Choose an external server if you already run one."
      >
        <Segmented
          value={settings.searchBackend}
          onChange={(searchBackend) => void update({ searchBackend })}
          options={[
            { value: 'builtin', label: 'Built-in' },
            { value: 'custom', label: 'External' }
          ]}
        />
      </Row>
      {builtin ? (
        <>
          <Row title="Built-in search service" description="Starts with the app and restarts itself if it stops.">
            <div className="flex items-center gap-3">
              <span data-testid="search-status" data-state={status?.state ?? 'unknown'} className={cn('text-[12.5px]', state.tone)}>
                {state.text}
              </span>
              <Button
                size="sm"
                data-testid="search-restart"
                icon={<RefreshCw className="size-3.5" />}
                loading={busy === 'restart'}
                disabled={busy !== null}
                onClick={() => void restartSearch()}
              >
                Restart
              </Button>
              <Button
                size="sm"
                data-testid="search-test"
                icon={<Search className="size-3.5" />}
                loading={busy === 'test'}
                disabled={busy !== null || !canTest}
                onClick={() => void testSearch()}
              >
                Test
              </Button>
            </div>
          </Row>
          {status?.error ? (
            <p className="selectable border-b border-line py-3 text-[12px] leading-relaxed text-danger">{status.error}</p>
          ) : null}
        </>
      ) : (
        <div className="border-b border-line py-4">
          <Field
            label="SearXNG address"
            hint="Your own SearXNG instance with the json format enabled (search.formats in its settings.yml). Saved when you leave the field."
          >
            <div className="flex items-center gap-2">
              <TextInput
                value={searxngUrl}
                onChange={(event) => setSearxngUrl(event.target.value)}
                onBlur={() => void saveSearxng()}
                placeholder="http://localhost:8888"
                spellCheck={false}
              />
              <Button
                size="sm"
                data-testid="search-test"
                icon={<Search className="size-3.5" />}
                loading={busy === 'test'}
                disabled={busy !== null || !canTest}
                onClick={() => void testSearch()}
              >
                Test
              </Button>
            </div>
          </Field>
        </div>
      )}
      <div className="pt-4">
        <Field label="Default system prompt" hint="Applied to new chats that don't use a persona. Saved when you leave the field.">
          <TextArea
            rows={5}
            value={systemPrompt}
            onChange={(event) => setSystemPrompt(event.target.value)}
            onBlur={() => {
              if (systemPrompt !== settings.defaultSystemPrompt) void update({ defaultSystemPrompt: systemPrompt })
            }}
            placeholder="e.g. Be concise. Prefer examples over theory."
          />
        </Field>
      </div>
    </div>
  )
}

function PersonasTab() {
  const personas = useApp((state) => state.personas)
  const savePersonas = useApp((state) => state.savePersonas)
  const toast = useApp((state) => state.toast)
  const ask = useApp((state) => state.ask)
  const [selected, setSelected] = useState<string | null>(personas[0]?.id ?? null)
  const [draft, setDraft] = useState<Persona | null>(personas[0] ?? null)
  const [saving, setSaving] = useState(false)

  const select = (persona: Persona): void => {
    setSelected(persona.id)
    setDraft({ ...persona })
  }

  const isNew = draft !== null && !personas.some((persona) => persona.id === draft.id)
  const original = personas.find((persona) => persona.id === selected)
  const dirty = draft !== null && (isNew || JSON.stringify(draft) !== JSON.stringify(original))

  const save = async (): Promise<void> => {
    if (!draft) return
    const parsed = personaSchema.safeParse(draft)
    if (!parsed.success) {
      toast('error', parsed.error.issues[0]?.message ?? 'The persona is invalid.')
      return
    }
    setSaving(true)
    try {
      const next = isNew ? [...personas, parsed.data] : personas.map((persona) => (persona.id === parsed.data.id ? parsed.data : persona))
      await savePersonas(next)
      toast('success', `Persona "${parsed.data.name}" saved.`)
    } catch (error) {
      logError('personas.save', error)
      toast('error', `Could not save: ${errorMessage(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!draft) return
    try {
      const next = personas.filter((persona) => persona.id !== draft.id)
      if (!isNew) await savePersonas(next)
      const first = next[0]
      setSelected(first?.id ?? null)
      setDraft(first ? { ...first } : null)
    } catch (error) {
      logError('personas.remove', error)
      toast('error', `Could not delete: ${errorMessage(error)}`)
    }
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-56 shrink-0 flex-col border-r border-line">
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2.5">
          {personas.map((persona) => (
            <button
              key={persona.id}
              type="button"
              onClick={() => select(persona)}
              className={cn('w-full rounded-lg px-2.5 py-2 text-left', persona.id === selected ? 'bg-active' : 'hover:bg-hover')}
            >
              <span className="block truncate text-[13px]">{persona.name}</span>
              <span className="block truncate text-[11px] text-subtle">{persona.description || 'No description'}</span>
            </button>
          ))}
          {isNew && draft ? (
            <div className="rounded-lg bg-active px-2.5 py-2 text-[13px]">{draft.name || 'New persona'} (new)</div>
          ) : null}
        </div>
        <div className="border-t border-line p-2.5">
          <Button
            className="w-full"
            icon={<Plus className="size-3.5" />}
            onClick={() => {
              const persona: Persona = { id: uid(), name: 'New persona', description: '', systemPrompt: '' }
              setSelected(persona.id)
              setDraft(persona)
            }}
          >
            New persona
          </Button>
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto p-6">
        {draft ? (
          <div className="space-y-4">
            <p className="text-[12.5px] leading-relaxed text-muted">
              A persona is a reusable system prompt. Pick one from the chat settings, the composer, or the command palette (Ctrl+K).
            </p>
            <Field label="Name">
              <TextInput value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </Field>
            <Field label="Description">
              <TextInput value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
            </Field>
            <Field label="System prompt">
              <TextArea rows={10} value={draft.systemPrompt} onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })} />
            </Field>
            <div className="flex items-center gap-2 border-t border-line pt-4">
              <Button
                variant="ghost"
                className="text-danger hover:bg-danger-soft hover:text-danger"
                icon={<Trash className="size-3.5" />}
                onClick={() => {
                  if (!draft) return
                  if (isNew) {
                    void remove()
                    return
                  }
                  ask({
                    title: `Delete "${draft.name}"?`,
                    message: 'The persona is removed from this computer. Sessions that use it keep their system prompt.',
                    confirmLabel: 'Delete persona',
                    danger: true,
                    onConfirm: remove
                  })
                }}
              >
                Delete
              </Button>
              <div className="flex-1" />
              <Button variant="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>
                Save persona
              </Button>
            </div>
          </div>
        ) : (
          <p className="pt-10 text-center text-[13px] text-muted">No personas yet.</p>
        )}
      </div>
    </div>
  )
}

function DataTab() {
  const info = useApp((state) => state.info)
  const ask = useApp((state) => state.ask)
  const toast = useApp((state) => state.toast)
  const removeAll = useChat((state) => state.removeAll)
  const refreshList = useChat((state) => state.refreshList)
  const count = useChat((state) => state.metas.length)
  const [busy, setBusy] = useState<'export' | 'import' | null>(null)

  const exportAll = async (): Promise<void> => {
    setBusy('export')
    try {
      if (await api.conversations.exportAll()) toast('success', 'All chats exported.')
    } catch (error) {
      logError('exportAll', error)
      toast('error', `Export failed: ${errorMessage(error)}`)
    } finally {
      setBusy(null)
    }
  }

  const importChats = async (): Promise<void> => {
    setBusy('import')
    try {
      const imported = await api.conversations.importFromFile()
      if (imported > 0) {
        await refreshList()
        toast('success', `Imported ${imported} chat${imported === 1 ? '' : 's'}.`)
      }
    } catch (error) {
      logError('import', error)
      toast('error', `Import failed: ${errorMessage(error)}`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="p-6">
      <Row title="Export all chats" description={`Saves all ${count} chats, including every branch, to one JSON file.`}>
        <Button icon={<Download className="size-3.5" />} loading={busy === 'export'} onClick={() => void exportAll()}>
          Export
        </Button>
      </Row>
      <Row title="Import chats" description="Restores chats from a Roar export. Attachments are not included in exports.">
        <Button icon={<Upload className="size-3.5" />} loading={busy === 'import'} onClick={() => void importChats()}>
          Import
        </Button>
      </Row>
      <Row title="Logs" description="Diagnostic logs. They never contain API keys or message content.">
        <Button icon={<FolderOpen className="size-3.5" />} onClick={() => void api.app.openLogs()}>
          Open folder
        </Button>
      </Row>
      <Row title="Delete all chats" description="Permanently removes every chat and attachment. Providers and settings are kept.">
        <Button
          variant="danger"
          icon={<Trash className="size-3.5" />}
          disabled={count === 0}
          onClick={() =>
            ask({
              title: 'Delete all chats?',
              message: `All ${count} chats and their attachments will be permanently deleted. This cannot be undone.`,
              confirmLabel: 'Delete everything',
              danger: true,
              onConfirm: async () => {
                try {
                  await removeAll()
                  toast('success', 'All chats deleted.')
                } catch (error) {
                  logError('removeAll', error)
                  toast('error', errorMessage(error))
                }
              }
            })
          }
        >
          Delete all
        </Button>
      </Row>
      {info ? (
        <p className="selectable mt-4 text-[12px] text-subtle">
          Data folder: <span className="font-mono">{info.userDataPath}</span>
        </p>
      ) : null}
    </div>
  )
}

const SHORTCUTS: Array<[string, string]> = [
  ['New chat', 'Ctrl N'],
  ['Command palette', 'Ctrl K'],
  ['Settings', 'Ctrl ,'],
  ['Toggle sidebar', 'Ctrl B'],
  ['Stop generating', 'Esc'],
  ['New line in message', 'Shift Enter'],
  ['Rename chat', 'F2 / double-click']
]

function AboutTab() {
  const info = useApp((state) => state.info)
  return (
    <div className="p-6">
      <div className="mb-6 flex items-center gap-4">
        <Logo className="size-12" />
        <div>
          <h3 className="text-[17px] font-semibold">Roar</h3>
          <p className="text-[12.5px] text-muted">
            Version {info?.version ?? '—'} · Electron {info?.electron ?? '—'} · {info?.platform ?? ''}
          </p>
        </div>
      </div>
      <Row
        title="Credential storage"
        description={
          info?.secureStorage
            ? 'API keys are encrypted with your operating system’s secure storage.'
            : 'Secure storage is unavailable on this system; API keys are stored unencrypted in the data folder.'
        }
      >
        <span className={cn('rounded-full px-2.5 py-1 text-[11.5px] font-medium', info?.secureStorage ? 'bg-ok/10 text-ok' : 'bg-danger-soft text-danger')}>
          {info?.secureStorage ? 'Encrypted' : 'Unencrypted'}
        </span>
      </Row>
      <h4 className="mt-6 mb-2 text-[13px] font-semibold">Keyboard shortcuts</h4>
      <div className="rounded-xl border border-line">
        {SHORTCUTS.map(([label, keys]) => (
          <div key={label} className="flex items-center justify-between border-b border-line px-3.5 py-2 text-[13px] last:border-0">
            <span className="text-muted">{label}</span>
            <Kbd>{keys}</Kbd>
          </div>
        ))}
      </div>
    </div>
  )
}

export function SettingsModal() {
  const tab = useApp((state) => state.settingsTab)
  const openSettings = useApp((state) => state.openSettings)
  const close = useApp((state) => state.closeSettings)
  if (!tab) return null
  return (
    <Modal onClose={close} className="flex h-[min(720px,88vh)] w-[min(980px,94vw)]" labelledBy="settings-title">
      <nav className="flex w-52 shrink-0 flex-col gap-0.5 border-r border-line bg-surface p-2.5">
        <h2 id="settings-title" className="px-2.5 pt-2 pb-3 text-[15px] font-semibold">
          Settings
        </h2>
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => openSettings(item.id)}
            data-testid={`settings-tab-${item.id}`}
            className={cn(
              'flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors',
              tab === item.id ? 'bg-active font-medium text-fg' : 'text-muted hover:bg-hover hover:text-fg'
            )}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </nav>
      <div className="relative flex min-w-0 flex-1 flex-col">
        <div className="absolute top-3 right-3 z-10">
          <IconButton label="Close settings" onClick={close}>
            <X className="size-4" />
          </IconButton>
        </div>
        <div key={tab} className={cn('min-h-0 flex-1 animate-fade-in', tab === 'providers' || tab === 'personas' ? 'flex flex-col pt-12' : 'overflow-y-auto pt-6')}>
          {tab === 'general' ? <GeneralTab /> : null}
          {tab === 'codebase' ? <CodebaseTab /> : null}
          {tab === 'browser' ? <BrowserTab /> : null}
          {tab === 'providers' ? <ProvidersTab /> : null}
          {tab === 'personas' ? <PersonasTab /> : null}
          {tab === 'data' ? <DataTab /> : null}
          {tab === 'about' ? <AboutTab /> : null}
        </div>
      </div>
    </Modal>
  )
}
