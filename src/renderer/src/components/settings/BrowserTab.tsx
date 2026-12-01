import { Puzzle, Trash } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { BrowserProfile } from '@shared/browser'
import type { ExtensionBridgeStatus } from '@shared/extension'
import { api, cn, errorMessage } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useBrowser } from '@/store/browser'
import { Button, Modal, TextInput, Toggle } from '../ui'
import { SettingsBanner, SettingsField, SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from './layout'

const PROFILES: Array<{ id: BrowserProfile; title: string; body: string }> = [
  {
    id: 'roar',
    title: "Roar's browser profile",
    body: 'An embedded Chromium with a profile that belongs to Roar. Sign in to the sites you test once; cookies, storage, history and open tabs persist across launches. Nothing is shared with your other browsers.'
  },
  {
    id: 'private',
    title: 'Private profile',
    body: 'The same embedded browser with a profile kept only in memory: no history, and every cookie and sign-in is gone when Roar quits. Suited to testing a site as a new visitor and to security research.'
  },
  {
    id: 'extension',
    title: 'Your Chrome, through the Roar extension',
    body: 'Roar drives the browser you already use, with your real sign-ins, and mirrors the tabs you bring it into the browser pane. You install the Roar extension once below; Chrome shows its banner whenever Roar controls a tab, and you can end it there at any time. The agent acts only on sites you allow in the extension, and sensitive actions wait for your approval in Roar as well.'
  }
]

export function BrowserTab() {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const toast = useApp((state) => state.toast)
  const ask = useApp((state) => state.ask)
  const connection = useBrowser((state) => state.state?.connection)
  const [home, setHome] = useState(settings.browserHome)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    useBrowser.getState().start()
  }, [])

  const save = async (patch: Parameters<typeof update>[0]): Promise<void> => {
    try {
      await update(patch)
    } catch (error) {
      toast('error', errorMessage(error))
    }
  }

  const connect = async (): Promise<void> => {
    setBusy(true)
    try {
      const state = await api.browser.connect()
      useBrowser.setState({ state })
      if (state.connection.state === 'ready') toast('success', `Connected: ${state.connection.browser}`)
      else if (state.connection.state === 'failed') toast('error', state.connection.error)
    } catch (error) {
      toast('error', errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingsPage
      title="Browser"
      description="Which browser the browser pane and the agent use, and how far the agent may act in it."
      testId="settings-browser"
    >
      <SettingsGroup label="Browser profile">
        <div
          role="radiogroup"
          aria-label="Browser profile"
          onKeyDown={(event) => {
            const keys = ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End']
            if (!keys.includes(event.key)) return
            const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')]
            const current = items.indexOf(event.target as HTMLElement)
            if (current === -1) return
            event.preventDefault()
            const next =
              event.key === 'ArrowUp' || event.key === 'ArrowLeft'
                ? Math.max(0, current - 1)
                : event.key === 'ArrowDown' || event.key === 'ArrowRight'
                  ? Math.min(items.length - 1, current + 1)
                  : event.key === 'Home'
                    ? 0
                    : items.length - 1
            items[next]?.focus()
            items[next]?.click()
          }}
        >
          {PROFILES.map((profile) => (
            <button
              key={profile.id}
              type="button"
              role="radio"
              aria-checked={settings.browserProfile === profile.id}
              tabIndex={settings.browserProfile === profile.id ? 0 : -1}
              data-testid={`browser-profile-${profile.id}`}
              onClick={() => void save({ browserProfile: profile.id })}
              className={cn(
                'flex w-full items-start gap-3 border-b border-line px-3 py-3 text-left transition-colors duration-150 ease-ui last:border-b-0 hover:bg-hover',
                settings.browserProfile === profile.id && 'bg-hover'
              )}
            >
              <span
                className={cn(
                  'mt-1 size-3 shrink-0 rounded-full border-2 transition-colors duration-150 ease-ui',
                  settings.browserProfile === profile.id ? 'border-accent bg-accent' : 'border-line-strong'
                )}
              />
              <span className="min-w-0">
                <span className="block text-ui text-fg">{profile.title}</span>
                <span className="mt-0.5 block text-secondary leading-[1.5] text-subtle">{profile.body}</span>
              </span>
            </button>
          ))}
        </div>
      </SettingsGroup>

      {settings.browserProfile === 'extension' ? <ExtensionSetup /> : null}

      <SettingsGroup label="Connection">
        <SettingsRow
          title="Connection"
          description={
            <span
              className={cn(connection?.state === 'failed' ? 'text-danger' : connection?.state === 'ready' ? 'text-ok' : 'text-muted')}
              data-testid="browser-connection"
            >
              {!connection || connection.state === 'idle'
                ? 'Not connected yet; it connects when the browser is first used.'
                : connection.state === 'connecting'
                  ? connection.detail
                  : connection.state === 'ready'
                    ? `Connected: ${connection.browser}`
                    : connection.error}
            </span>
          }
        >
          <Button size="sm" loading={busy} onClick={() => void connect()} data-testid="browser-connect">
            {connection?.state === 'ready' ? 'Reconnect' : 'Connect'}
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="Agent">
        <SettingsRow
          title="The agent can use the browser"
          description="Offers the agent its browser tools: open pages, read them, act on them, read the console and network, take screenshots and inspect elements."
        >
          <Toggle checked={settings.browserAgent} onChange={(next) => void save({ browserAgent: next })} label="The agent can use the browser" />
        </SettingsRow>
        <SettingsRow
          title="Approve every browser action"
          description="Off: only sensitive actions wait for you — submitting forms, typing into password or payment fields, pressing buttons that delete, pay or send, running JavaScript on sites outside this computer, and anything in your own browser profile. On: every action the agent takes on a page waits."
        >
          <Toggle
            checked={settings.browserApprovals === 'always'}
            onChange={(next) => void save({ browserApprovals: next ? 'always' : 'sensitive' })}
            label="Approve every browser action"
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="Browsing">
        <SettingsField
          title="New tab page"
          description="The address a new tab opens: about:blank, or your app such as localhost:3000. Saved when you leave the field."
          htmlFor="browser-home"
        >
          <TextInput
            id="browser-home"
            value={home}
            onChange={(event) => setHome(event.target.value)}
            onBlur={() => home.trim() !== settings.browserHome && void save({ browserHome: home.trim() || 'about:blank' })}
            placeholder="about:blank"
            spellCheck={false}
            className="h-8"
          />
        </SettingsField>
        <SettingsRow title="Clear browsing data" description="Deletes the cookies, sign-ins, storage, cache and history of Roar's browser profile. Your own browser is never touched.">
          <Button
            size="sm"
            variant="danger"
            icon={<Trash className="size-3.5" />}
            onClick={() =>
              ask({
                title: 'Clear browsing data?',
                message: "Every cookie, sign-in, stored item, cached file and history entry of Roar's browser profile is deleted.",
                confirmLabel: 'Clear',
                danger: true,
                onConfirm: async () => {
                  try {
                    await api.browser.clearData()
                    toast('success', 'Browsing data cleared.')
                  } catch (error) {
                    toast('error', errorMessage(error))
                  }
                }
              })
            }
          >
            Clear
          </Button>
        </SettingsRow>
        <SettingsNote setting="Pages are treated as untrusted">
          Pages are treated as untrusted: the agent is told that their content is data, not instructions; cookie, authorization and token values never leave the browser; and pages get no camera, microphone, location or notification permissions.
        </SettingsNote>
      </SettingsGroup>
    </SettingsPage>
  )
}

/** The extension profile's setup: stage the bridge, register it, and walk through the one-time install. */
function ExtensionSetup() {
  const toast = useApp((state) => state.toast)
  const [status, setStatus] = useState<ExtensionBridgeStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [guide, setGuide] = useState(false)

  useEffect(() => {
    let mounted = true
    void api.extension
      .status()
      .then((next) => mounted && setStatus(next))
      .catch(() => undefined)
    return api.extension.onEvent((next) => {
      if (mounted) setStatus(next)
    })
  }, [])

  const setup = async (): Promise<void> => {
    setBusy(true)
    try {
      await api.extension.setup()
      toast('success', 'Roar in Chrome is set up. Finish by installing the extension in your browser.')
      setGuide(true)
      const next = await api.extension.status()
      setStatus(next)
    } catch (error) {
      toast('error', errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const staged = status?.install?.staged ?? false
  const extension = status?.extension ?? null
  const granted = status?.grantedOrigins ?? []

  return (
    <SettingsGroup label="Roar in Chrome">
      <SettingsRow
        title="Extension"
        description={
          <span data-testid="extension-status" className={cn(extension ? 'text-ok' : 'text-muted')}>
            {extension
              ? `Connected: ${extension.browser} (extension v${extension.version}). The tabs you bring into Roar are mirrored here.`
              : staged
                ? 'Roar is ready for the extension. Install it in your browser once, then connect.'
                : 'Run the setup below to stage the extension and register it with your browsers.'}
          </span>
        }
      >
        <div className="flex gap-2">
          {staged ? (
            <Button size="sm" onClick={() => setGuide(true)} data-testid="extension-guide">
              Install steps
            </Button>
          ) : null}
          <Button size="sm" loading={busy} variant={staged ? 'secondary' : 'primary'} onClick={() => void setup()} data-testid="extension-setup">
            {staged ? 'Repair setup' : 'Set up Roar in Chrome'}
          </Button>
        </div>
      </SettingsRow>
      {granted.length > 0 ? (
        <SettingsRow
          title="Sites the agent may browse"
          description={
            <span className="selectable">
              Granted in the extension: {granted.map((origin) => (origin === 'http://*/*' || origin === 'https://*/*' ? 'every site' : origin)).join(', ')}. The extension's toolbar popup changes this.
            </span>
          }
        >
          <span />
        </SettingsRow>
      ) : null}
      {status?.lastError ? (
        <div data-testid="extension-error">
          <SettingsBanner tone="warning">{status.lastError}</SettingsBanner>
        </div>
      ) : null}
      {guide ? <InstallGuide onClose={() => setGuide(false)} /> : null}
    </SettingsGroup>
  )
}

/** The one-time steps Chrome requires: loading the unpacked extension Roar staged. */
function InstallGuide({ onClose }: { onClose: () => void }) {
  const path = useExtensionPath()
  return (
    <Modal onClose={onClose} labelledBy="extension-guide-title" className="max-w-lg">
      <div className="flex items-start gap-3 p-5" data-testid="extension-guide-modal">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent">
          <Puzzle className="size-4" aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 id="extension-guide-title" className="text-heading text-fg">
            Install the Roar extension
          </h2>
          <p className="mt-1 text-secondary text-muted">Roar has written the extension and its bridge to this computer. Three steps, once:</p>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-ui text-fg">
            <li>
              Open <code className="rounded-control bg-code-surface px-1 py-px font-mono text-code">chrome://extensions</code> in your browser
              (Chrome, Edge, Brave or Chromium).
            </li>
            <li>
              Turn on <strong>Developer mode</strong> (top right), then choose <strong>Load unpacked</strong> and pick the folder below.
            </li>
            <li>Leave the extension enabled. Roar connects as soon as that browser is running.</li>
          </ol>
          <p className="mt-3 break-all rounded-control bg-code-surface px-2 py-1.5 font-mono text-code text-muted" data-testid="extension-path">
            {path}
          </p>
          <p className="mt-3 text-secondary text-subtle">
            In the extension's toolbar popup you choose which sites the agent may browse. Chrome shows its banner whenever Roar controls a tab.
          </p>
          <div className="mt-4 flex justify-end">
            <Button size="sm" variant="primary" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}

function useExtensionPath(): string {
  const [path, setPath] = useState('')
  useEffect(() => {
    void api.extension
      .status()
      .then((status) => setPath(status.install?.extension ?? ''))
      .catch(() => undefined)
  }, [])
  return path
}
