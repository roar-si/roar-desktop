import {
  ArrowLeft,
  ChevronRight,
  Database,
  Download,
  FolderOpen,
  Globe,
  Info,
  Network,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  Search,
  SearchCode,
  Trash,
  Upload,
  UserRound,
  X
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AppUpdateState, BackupStatus, SearchServiceStatus } from '@shared/ipc'
import type { Accent, Persona } from '@shared/schemas'
import { personaSchema } from '@shared/schemas'
import { api, cn, errorMessage, formatBytes, logError, uid } from '@/lib/utils'
import { settingsReturnFocus, useApp, type SettingsTab } from '@/store/app'
import { useChat } from '@/store/chat'
import { BrandSymbol, BrandWordmark, Button, Kbd, Range, Segmented, TextArea, TextInput, Toggle } from '../ui'
import { BrowserTab } from './BrowserTab'
import { CodebaseTab } from './CodebaseTab'
import { NetworkTab } from './NetworkTab'
import { ProvidersTab } from './ProvidersTab'
import { SettingsBanner, SettingsEmpty, SettingsField, SettingsGroup, SettingsPage, SettingsRow } from './layout'
import { filterSettingsSearch, SETTINGS_SECTION_LABELS, type SettingsSearchEntry } from './search'
import { navigateSettings, runSettingsNavigation } from './unsaved'

const TABS: Array<{ id: SettingsTab; label: string; icon: ReactNode }> = [
  { id: 'general', label: SETTINGS_SECTION_LABELS.general, icon: <Palette className="size-4" /> },
  { id: 'codebase', label: SETTINGS_SECTION_LABELS.codebase, icon: <SearchCode className="size-4" /> },
  { id: 'browser', label: SETTINGS_SECTION_LABELS.browser, icon: <Globe className="size-4" /> },
  { id: 'network', label: SETTINGS_SECTION_LABELS.network, icon: <Network className="size-4" /> },
  { id: 'providers', label: SETTINGS_SECTION_LABELS.providers, icon: <Plug className="size-4" /> },
  { id: 'personas', label: SETTINGS_SECTION_LABELS.personas, icon: <UserRound className="size-4" /> },
  { id: 'data', label: SETTINGS_SECTION_LABELS.data, icon: <Database className="size-4" /> },
  { id: 'about', label: SETTINGS_SECTION_LABELS.about, icon: <Info className="size-4" /> }
]

const ACCENTS: Array<{ id: Accent; color: string }> = [
  { id: 'amber', color: 'var(--project-amber)' },
  { id: 'coral', color: 'var(--project-coral)' },
  { id: 'violet', color: 'var(--project-violet)' },
  { id: 'blue', color: 'var(--project-blue)' },
  { id: 'green', color: 'var(--project-green)' }
]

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
  const [dismissedError, setDismissedError] = useState<string | null>(null)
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

  // A new failure is shown again, even when an earlier one was dismissed.
  useEffect(() => {
    if (!status?.error) setDismissedError(null)
  }, [status?.error])

  /** Saves the address; false means it was invalid or could not be saved. */
  const saveSearxng = async (): Promise<boolean> => {
    const value = searxngUrl.trim()
    if (value === settings.searxngUrl) return true
    if (value !== '' && !/^https?:\/\/[^\s/]+/i.test(value)) {
      toast('error', 'Enter an http:// or https:// address for SearXNG, or leave it empty.')
      return false
    }
    try {
      await update({ searxngUrl: value })
      return true
    } catch (error) {
      toast('error', errorMessage(error))
      return false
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
      // The address is saved on blur; persist a fresh value before testing it,
      // and never test the stale saved address when the new one is rejected.
      if (settings.searchBackend === 'custom' && !(await saveSearxng())) return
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
    <>
      {status?.error && dismissedError !== status.error ? (
        <SettingsBanner
          tone="danger"
          title="The built-in search service stopped"
          className="mb-6"
          action={
            <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={busy === 'restart'} disabled={busy !== null} onClick={() => void restartSearch()}>
              Restart
            </Button>
          }
          onDismiss={() => setDismissedError(status.error ?? null)}
        >
          <span className="selectable">{status.error}</span>
        </SettingsBanner>
      ) : null}
      <SettingsPage title="General">
        <SettingsGroup label="Appearance">
          <SettingsRow title="Theme">
            <Segmented
              value={settings.theme}
              onChange={(theme) => void update({ theme })}
              options={[
                { value: 'system', label: 'System' },
                { value: 'light', label: 'Light' },
                { value: 'dark', label: 'Dark' }
              ]}
            />
          </SettingsRow>
          <SettingsRow title="Accent colour">
            <div className="flex gap-1.5">
              {ACCENTS.map((accent) => (
                <button
                  key={accent.id}
                  type="button"
                  aria-label={accent.id}
                  aria-pressed={settings.accent === accent.id}
                  onClick={() => void update({ accent: accent.id })}
                  className={cn(
                    'size-5 rounded-full transition-shadow duration-150 ease-ui',
                    settings.accent === accent.id && 'ring-2 ring-fg ring-offset-2 ring-offset-control'
                  )}
                  style={{ background: accent.color }}
                />
              ))}
            </div>
          </SettingsRow>
          <SettingsRow title="Message text size" description="Scales the text of chat messages.">
            <div className="flex items-center gap-2.5">
              <Range
                min={0.85}
                max={1.3}
                step={0.05}
                value={settings.fontScale}
                onChange={(fontScale) => void update({ fontScale })}
                label="Message text size"
                className="w-36"
              />
              <span className="w-10 text-right font-mono text-secondary text-muted">{Math.round(settings.fontScale * 100)}%</span>
            </div>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup label="Composer">
          <SettingsRow title="Send with Enter" description={settings.sendOnEnter ? 'Shift+Enter adds a new line.' : 'Ctrl+Enter sends; Enter adds a new line.'}>
            <Toggle label="Send with Enter" checked={settings.sendOnEnter} onChange={(sendOnEnter) => void update({ sendOnEnter })} />
          </SettingsRow>
          <SettingsRow
            title="Agent mode for new chats"
            description="The model can use its file tools and run commands in any installed shell, within the workspace set below. Switch it per chat from the composer."
          >
            <Toggle label="Agent mode for new chats" checked={settings.agentByDefault} onChange={(agentByDefault) => void update({ agentByDefault })} />
          </SettingsRow>
          <SettingsRow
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
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup label="Chats">
          <SettingsRow title="Name chats automatically" description="After the first reply, the same model writes a short title.">
            <Toggle label="Name chats automatically" checked={settings.autoTitle} onChange={(autoTitle) => void update({ autoTitle })} />
          </SettingsRow>
          <SettingsRow
            title="Compact long chats"
            description="At 512K tokens (or 80% of a smaller model window), earlier turns are folded into a summary the model reads instead. Every original message stays in the chat, and the agent can unfold or search them."
          >
            <Toggle label="Compact long chats" checked={settings.autoCompact} onChange={(autoCompact) => void update({ autoCompact })} />
          </SettingsRow>
          <SettingsRow title="Session recap" description="After each reply, a one-line recap of the session is shown above the message box.">
            <Toggle label="Session recap" checked={settings.autoRecap} onChange={(autoRecap) => void update({ autoRecap })} />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup label="Safety">
          <SettingsRow
            title="Confirm destructive commands"
            description="A shell command that could delete or overwrite data waits for your approval, and is declined if you do not answer within two minutes."
          >
            <Toggle label="Confirm destructive commands" checked={settings.confirmDestructive} onChange={(confirmDestructive) => void update({ confirmDestructive })} />
          </SettingsRow>
          <SettingsRow
            title="Verify agent changes"
            description="When an agent reply ends with changed code, Roar runs the project's type-check, lint, build and tests on the final state, and sends failures back to the model to fix. Every reply is marked verified, failed or unverified from the evidence either way."
          >
            <Toggle label="Verify agent changes" checked={settings.verifyChanges} onChange={(verifyChanges) => void update({ verifyChanges })} />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup label="Web search">
          <SettingsRow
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
          </SettingsRow>
          {builtin ? (
            <SettingsRow title="Built-in search service" description="Starts with the app and restarts itself if it stops.">
              <div className="flex flex-wrap items-center justify-end gap-2">
                <span data-testid="search-status" data-state={status?.state ?? 'unknown'} className={cn('text-secondary', state.tone)}>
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
            </SettingsRow>
          ) : (
            <SettingsField
              title="SearXNG address"
              description="Your own SearXNG instance with the json format enabled (search.formats in its settings.yml). Saved when you leave the field."
              htmlFor="searxng-url"
            >
              <div className="flex items-center gap-2">
                <TextInput
                  id="searxng-url"
                  value={searxngUrl}
                  onChange={(event) => setSearxngUrl(event.target.value)}
                  onBlur={() => void saveSearxng()}
                  placeholder="http://localhost:8888"
                  spellCheck={false}
                  className="h-8"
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
            </SettingsField>
          )}
        </SettingsGroup>

        <SettingsGroup label="Instructions">
          <SettingsField
            title="Default system prompt"
            description="Applied to new chats that don't use a persona. Saved when you leave the field."
            htmlFor="default-system-prompt"
          >
            <TextArea
              id="default-system-prompt"
              rows={5}
              value={systemPrompt}
              onChange={(event) => setSystemPrompt(event.target.value)}
              onBlur={() => {
                if (systemPrompt !== settings.defaultSystemPrompt) void update({ defaultSystemPrompt: systemPrompt })
              }}
              placeholder="e.g. Be concise. Prefer examples over theory."
            />
          </SettingsField>
        </SettingsGroup>
      </SettingsPage>
    </>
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
    <SettingsPage title="Personas" description="A persona is a reusable system prompt. Pick one from the chat settings, the composer, or the command palette (Ctrl+K).">
      <SettingsGroup label="Saved personas">
        {personas.map((persona) => (
          <button
            key={persona.id}
            type="button"
            onClick={() => select(persona)}
            className={cn(
              'flex min-h-[61px] w-full items-center gap-3 border-b border-line px-3 py-3 text-left transition-colors duration-150 ease-ui last:border-b-0 hover:bg-hover',
              persona.id === selected && 'bg-hover'
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui text-fg">{persona.name}</span>
              <span className="mt-0.5 block truncate text-secondary text-subtle">{persona.description || 'No description'}</span>
            </span>
            {persona.id === selected ? <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" /> : null}
          </button>
        ))}
        {isNew && draft ? (
          <div className="flex min-h-[61px] items-center border-b border-line px-3 py-3 text-ui text-muted">{draft.name || 'New persona'} (new)</div>
        ) : null}
        {personas.length === 0 && !isNew ? <SettingsEmpty>No personas yet.</SettingsEmpty> : null}
        <button
          type="button"
          onClick={() => {
            const persona: Persona = { id: uid(), name: 'New persona', description: '', systemPrompt: '' }
            setSelected(persona.id)
            setDraft(persona)
          }}
          className="flex h-10 w-full items-center gap-2 border-t border-line px-3 text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
        >
          <Plus className="size-3.5" />
          New persona
        </button>
      </SettingsGroup>

      {draft ? (
        <>
          <SettingsGroup label="Details">
            <SettingsField title="Name" htmlFor="persona-name">
              <TextInput id="persona-name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} className="h-8" />
            </SettingsField>
            <SettingsField title="Description" htmlFor="persona-description">
              <TextInput
                id="persona-description"
                value={draft.description}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                className="h-8"
              />
            </SettingsField>
            <SettingsField title="System prompt" htmlFor="persona-prompt">
              <TextArea
                id="persona-prompt"
                rows={10}
                value={draft.systemPrompt}
                onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })}
                className="min-h-44"
              />
            </SettingsField>
          </SettingsGroup>
          <div className="flex items-center gap-2">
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
        </>
      ) : null}
    </SettingsPage>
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
  const [backups, setBackups] = useState<BackupStatus | null>(null)

  useEffect(() => {
    void api.conversations
      .backupStatus()
      .then(setBackups)
      .catch((error: unknown) => logError('backupStatus', error))
  }, [])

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
    <SettingsPage title="Data">
      <SettingsGroup label="Chats">
        <SettingsRow title="Export all chats" description={`Saves all ${count} chats, including every branch, to one JSON file.`}>
          <Button icon={<Download className="size-3.5" />} loading={busy === 'export'} onClick={() => void exportAll()}>
            Export
          </Button>
        </SettingsRow>
        <SettingsRow title="Import chats" description="Restores chats from a Roar export. Attachments are not included in exports.">
          <Button icon={<Upload className="size-3.5" />} loading={busy === 'import'} onClick={() => void importChats()}>
            Import
          </Button>
        </SettingsRow>
        <SettingsRow
          title="Session backups"
          description={
            backups && backups.files > 0
              ? `Roar keeps automatic, integrity-checked copies of your chats for 30 days (up to 10 per chat). ${backups.files} ${
                  backups.files === 1 ? 'copy' : 'copies'
                } of ${backups.sessions} ${backups.sessions === 1 ? 'chat' : 'chats'} on disk (${formatBytes(backups.bytes)}), the newest from ${new Date(
                  backups.lastBackupAt ?? 0
                ).toLocaleString()}. A damaged session file is restored from them on the next launch.`
              : 'Roar keeps automatic, integrity-checked copies of your chats for 30 days (up to 10 per chat), and restores them if a session file is ever damaged. Nothing has been backed up yet.'
          }
        />
      </SettingsGroup>

      <SettingsGroup label="Diagnostics">
        <SettingsRow title="Logs" description="Diagnostic logs. They never contain API keys or message content.">
          <Button icon={<FolderOpen className="size-3.5" />} onClick={() => void api.app.openLogs()}>
            Open folder
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="Danger zone">
        <SettingsRow title="Delete all chats" description="Permanently removes every chat and attachment. Providers and settings are kept.">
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
        </SettingsRow>
      </SettingsGroup>

      {info ? (
        <SettingsGroup label="Storage">
          <SettingsRow
            title="Data folder"
            description={<span className="selectable font-mono break-all">{info.userDataPath}</span>}
          />
        </SettingsGroup>
      ) : null}
    </SettingsPage>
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

function updateDescription(update: AppUpdateState | null): string {
  if (!update) return 'Checking how updates are delivered…'
  switch (update.state) {
    case 'disabled':
      return update.error ?? 'Updates are off.'
    case 'checking':
      return 'Looking for a newer version…'
    case 'current':
      return `Version ${update.currentVersion} is the latest.`
    case 'downloading':
      return `Downloading version ${update.version ?? ''}${update.progress !== null ? ` · ${update.progress}%` : ''}`
    case 'ready':
      return `Version ${update.version ?? ''} is ready. It installs when Roar quits, or now.`
    case 'error':
      return `The last check failed: ${update.error ?? 'unknown error'}`
    default:
      return 'Roar looks for updates automatically.'
  }
}

/** Application updates: what is installed, what is coming, and installing it. */
function UpdatesGroup() {
  const [update, setUpdate] = useState<AppUpdateState | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    void api.updates
      .status()
      .then((state) => {
        if (live) setUpdate(state)
      })
      .catch((error: unknown) => logError('updates.status', error))
    const off = api.updates.onEvent((state) => setUpdate(state))
    return () => {
      live = false
      off()
    }
  }, [])

  const check = async (): Promise<void> => {
    setBusy(true)
    try {
      setUpdate(await api.updates.check())
    } catch (error) {
      logError('updates.check', error)
      useApp.getState().toast('error', errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const install = async (): Promise<void> => {
    try {
      await api.updates.install()
    } catch (error) {
      logError('updates.install', error)
      useApp.getState().toast('error', errorMessage(error))
    }
  }

  return (
    <SettingsGroup label="Updates">
      <SettingsRow title="Roar updates" description={updateDescription(update)}>
        {update?.state === 'ready' ? (
          <Button size="sm" variant="primary" onClick={() => void install()}>
            Restart and update
          </Button>
        ) : update && update.state !== 'disabled' ? (
          <Button size="sm" loading={busy || update.state === 'checking'} disabled={update.state === 'downloading'} onClick={() => void check()}>
            Check now
          </Button>
        ) : null}
      </SettingsRow>
    </SettingsGroup>
  )
}

function AboutTab() {
  const info = useApp((state) => state.info)
  return (
    <SettingsPage title="About">
      <SettingsGroup label="Application">
        <div className="flex items-center gap-4 border-b border-line px-3 py-4">
          <BrandSymbol className="size-12 text-fg" />
          <div>
            <div className="mb-1.5 flex">
              <BrandWordmark className="h-5 text-fg" label="Roar" />
            </div>
            <p className="text-secondary text-muted">
              Version {info?.version ?? '—'} · Electron {info?.electron ?? '—'} · {info?.platform ?? ''}
            </p>
          </div>
        </div>
        <SettingsRow
          title="Credential storage"
          description={
            info?.secureStorage
              ? 'API keys are encrypted with your operating system’s secure storage.'
              : 'Secure storage is unavailable on this system; API keys are stored unencrypted in the data folder.'
          }
        >
          <span className={cn('rounded-full px-2.5 py-1 text-secondary font-normal', info?.secureStorage ? 'bg-ok/10 text-ok' : 'bg-danger-soft text-danger')}>
            {info?.secureStorage ? 'Encrypted' : 'Unencrypted'}
          </span>
        </SettingsRow>
      </SettingsGroup>

      <UpdatesGroup />

      <SettingsGroup label="Keyboard shortcuts">
        {SHORTCUTS.map(([label, keys]) => (
          <SettingsRow key={label} title={label} titleClassName="text-muted" className="min-h-10 py-2">
            <Kbd>{keys}</Kbd>
          </SettingsRow>
        ))}
      </SettingsGroup>
    </SettingsPage>
  )
}

export function SettingsView() {
  const tab = useApp((state) => state.settingsTab)
  const openSettings = useApp((state) => state.openSettings)
  const close = useApp((state) => state.closeSettings)
  const settings = useApp((state) => state.settings)
  const providers = useApp((state) => state.providers)
  const personas = useApp((state) => state.personas)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<{ tab: SettingsTab; target: string } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const lastTab = useRef<SettingsTab | null>(tab)
  const open = tab !== null

  // Opening settings moves focus inside; closing returns it to the control that
  // opened it, captured before the shell turned inert.
  useEffect(() => {
    if (!open) return
    const previous = settingsReturnFocus()
    rootRef.current?.focus()
    return () => {
      if (previous?.isConnected) previous.focus()
    }
  }, [open])

  // Closing clears the search, so the next opening shows the section itself.
  useEffect(() => {
    if (open) return
    setQuery('')
    setPending(null)
  }, [open])

  // A new section starts at its top. Clearing a pending jump must not undo it.
  useEffect(() => {
    if (lastTab.current === tab) return
    lastTab.current = tab
    if (pending) return
    contentRef.current?.scrollTo({ top: 0 })
  }, [tab, pending])

  // A search result opens its section, then brings the row into view.
  useEffect(() => {
    if (!pending || pending.tab !== tab) return
    const frame = requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(`[data-setting-title="${CSS.escape(pending.target)}"]`)
      target?.scrollIntoView({ block: 'center' })
      target?.focus({ preventScroll: true })
      setPending(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [pending, tab])

  // Escape must work even when focus has fallen back to <body> (for example
  // after a Save button is disabled while a connection test runs). Popovers and
  // modals close first with their own capture listener.
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]') || document.querySelector('[data-overlay]')) return
      event.preventDefault()
      if (query) {
        setQuery('')
        searchRef.current?.focus()
      } else {
        runSettingsNavigation(close)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, query, close])

  if (!tab) return null

  const searching = query.trim().length > 0
  const results = filterSettingsSearch({ settings, providers, personas }, query)

  const goTo = (entry: SettingsSearchEntry): void => {
    navigateSettings(tab, entry.tab, () => {
      setPending({ tab: entry.tab, target: entry.target ?? entry.title })
      openSettings(entry.tab)
      setQuery('')
    })
  }

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label="Settings"
      tabIndex={-1}
      data-testid="settings-view"
      className="no-drag absolute inset-0 z-30 flex min-h-0 animate-fade-in bg-bg outline-none"
    >
      <h1 className="sr-only">Settings</h1>
      <aside className="flex w-[260px] shrink-0 flex-col border-r border-line bg-surface max-[980px]:w-[220px]">
        <div className="p-2">
          <button
            type="button"
            onClick={() => runSettingsNavigation(close)}
            className="flex h-[30px] items-center gap-1.5 rounded-control px-1.5 text-ui text-muted transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
          >
            <ArrowLeft className="size-3.5" />
            Back
          </button>
          <div className="relative mt-2">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' || results.length === 0) return
                event.preventDefault()
                document.querySelector<HTMLElement>('[data-settings-result]')?.focus()
              }}
              placeholder="Search Settings"
              aria-label="Search settings"
              data-testid="settings-search"
              spellCheck={false}
              className="h-7 w-full rounded-card border border-line-strong bg-hover pr-7 pl-8 text-secondary text-fg transition-colors duration-150 ease-ui placeholder:text-subtle focus:border-fg/25 focus-visible:outline-none"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('')
                  searchRef.current?.focus()
                }}
                className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded-control text-subtle transition-colors duration-150 ease-ui hover:bg-hover hover:text-fg"
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>
        </div>
        <nav aria-label="Settings sections" className="min-h-0 flex-1 overflow-y-auto p-2 pt-0">
          <div className="flex flex-col gap-0.5">
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() =>
                  navigateSettings(tab, item.id, () => {
                    setQuery('')
                    setPending(null)
                    openSettings(item.id)
                  })
                }
                aria-current={tab === item.id ? 'page' : undefined}
                data-testid={`settings-tab-${item.id}`}
                className={cn(
                  'flex h-[30px] items-center gap-2 rounded-control px-2 text-ui transition-colors duration-150 ease-ui',
                  tab === item.id ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
                )}
              >
                {item.icon}
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>
        </nav>
      </aside>

      <main ref={contentRef} className="min-w-0 flex-1 overflow-y-auto">
        <div className="px-8 pt-10 pb-20 max-[980px]:px-6">
          <div className="mx-auto w-full max-w-[680px]">
            {searching ? (
              <div>
                <header className="mb-7">
                  <h2 className="text-title font-semibold tracking-[-0.01em]">Search results</h2>
                  <p className="mt-1 text-ui text-muted" role="status">
                    {results.length === 0 ? `No settings match “${query.trim()}”.` : `${results.length} setting${results.length === 1 ? '' : 's'} found.`}
                  </p>
                </header>
                {results.length > 0 ? (
                  <div className="flex flex-col gap-6">
                    {TABS.map((section) => {
                      const rows = results.filter((entry) => entry.tab === section.id)
                      if (rows.length === 0) return null
                      return (
                        <SettingsGroup key={section.id} label={section.label}>
                          {rows.map((entry) => (
                            <button
                              key={`${entry.tab}:${entry.title}`}
                              type="button"
                              data-settings-result=""
                              onClick={() => goTo(entry)}
                              className="flex min-h-[61px] w-full items-center gap-3 border-b border-line px-3 py-3 text-left transition-colors duration-150 ease-ui last:border-b-0 hover:bg-hover"
                            >
                              <span className="shrink-0 text-icon">{section.icon}</span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-ui text-fg">{entry.title}</span>
                                <span className="mt-0.5 block text-secondary text-subtle">{entry.description}</span>
                              </span>
                              <ChevronRight className="size-3.5 shrink-0 text-subtle" />
                            </button>
                          ))}
                        </SettingsGroup>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
            {/* Kept mounted while results show, so an unsaved draft survives a search. */}
            <div key={tab} className={searching ? 'hidden' : undefined}>
              {tab === 'general' ? <GeneralTab /> : null}
              {tab === 'codebase' ? <CodebaseTab /> : null}
              {tab === 'browser' ? <BrowserTab /> : null}
              {tab === 'network' ? <NetworkTab /> : null}
              {tab === 'providers' ? <ProvidersTab /> : null}
              {tab === 'personas' ? <PersonasTab /> : null}
              {tab === 'data' ? <DataTab /> : null}
              {tab === 'about' ? <AboutTab /> : null}
            </div>
          </div>
        </div>
      </main>
    </div>
  )
}
