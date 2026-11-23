import { Plug, Trash } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { BrowserProfile } from '@shared/browser'
import { api, cn, errorMessage } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useBrowser } from '@/store/browser'
import { Button, Field, TextInput, Toggle } from '../ui'

function Row({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-line py-4 last:border-0">
      <div className="min-w-0">
        <p className="text-ui font-normal">{title}</p>
        {description ? <p className="mt-0.5 text-secondary leading-relaxed text-subtle">{description}</p> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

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
    id: 'chrome',
    title: 'Your Chrome (your real profile)',
    body: "Attaches to the Chrome (or Edge, Brave, Chromium) you already have open, with your sign-ins, cookies and history. Roar never reads or copies your profile: your browser has to allow the connection. In Chrome 144 or later, open chrome://inspect/#remote-debugging and turn remote debugging on; Chrome then asks you to allow each connection and shows that it is being controlled. Chrome refuses a debugging port on its default profile, so an address below only works for a browser started with its own --user-data-dir. Roar and the agent see only tabs you open in Roar or bring in, and every agent action on a site outside this computer waits for your approval."
  },
  {
    id: 'chrome-roar',
    title: 'Chrome with a Roar profile',
    body: "Starts your installed Chrome with a separate profile folder that Roar keeps. You get Chrome itself — its extensions, codecs and Google sign-in, which embedded browsers are refused — without exposing your everyday profile."
  }
]

export function BrowserTab() {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const toast = useApp((state) => state.toast)
  const ask = useApp((state) => state.ask)
  const connection = useBrowser((state) => state.state?.connection)
  const [endpoint, setEndpoint] = useState(settings.browserEndpoint)
  const [executable, setExecutable] = useState(settings.browserExecutable)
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
    <div className="mx-auto max-w-2xl px-8 pb-10" data-testid="settings-browser">
      <h3 className="mb-1 text-title font-semibold">Browser</h3>
      <p className="mb-4 text-ui text-muted">Which browser the browser pane and the agent use, and how far the agent may act in it.</p>

      <div
        className="flex flex-col gap-2"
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
            className={cn('rounded-card border px-3.5 py-3 text-left transition-colors duration-150 ease-ui', settings.browserProfile === profile.id ? 'border-focus bg-hover' : 'border-line hover:bg-hover')}
          >
            <span className="flex items-center gap-2 text-ui font-normal">
              <span className={cn('size-3 rounded-full border-2', settings.browserProfile === profile.id ? 'border-accent bg-accent' : 'border-line-strong')} />
              {profile.title}
            </span>
            <span className="mt-1 block pl-5 text-secondary leading-relaxed text-muted">{profile.body}</span>
          </button>
        ))}
      </div>

      {settings.browserProfile === 'chrome' ? (
        <div className="mt-4">
          <Field label="Browser address (optional)" hint="Leave empty to find a running Chrome, Edge, Brave or Chromium that allows remote debugging. Or enter http://127.0.0.1:9222 (or a ws:// DevTools URL) for a browser you started with --remote-debugging-port and its own --user-data-dir. Only addresses on this computer are accepted. Saved when you leave the field.">
            <TextInput value={endpoint} onChange={(event) => setEndpoint(event.target.value)} onBlur={() => endpoint.trim() !== settings.browserEndpoint && void save({ browserEndpoint: endpoint.trim() })} placeholder="http://127.0.0.1:9222" spellCheck={false} />
          </Field>
        </div>
      ) : null}
      {settings.browserProfile === 'chrome-roar' ? (
        <div className="mt-4">
          <Field label="Browser program (optional)" hint="Leave empty to use the installed Chrome, Edge, Brave or Chromium. Saved when you leave the field.">
            <TextInput value={executable} onChange={(event) => setExecutable(event.target.value)} onBlur={() => executable.trim() !== settings.browserExecutable && void save({ browserExecutable: executable.trim() })} placeholder="C:\Program Files\Google\Chrome\Application\chrome.exe" spellCheck={false} />
          </Field>
        </div>
      ) : null}

      <div className="mt-3 flex items-center gap-3 rounded-card bg-hover px-3 py-2.5 text-secondary">
        <Plug className="size-3.5 shrink-0 text-subtle" />
        <span className={cn('min-w-0 flex-1', connection?.state === 'failed' ? 'text-danger' : connection?.state === 'ready' ? 'text-ok' : 'text-muted')} data-testid="browser-connection">
          {!connection || connection.state === 'idle'
            ? 'Not connected yet; it connects when the browser is first used.'
            : connection.state === 'connecting'
              ? connection.detail
              : connection.state === 'ready'
                ? `Connected: ${connection.browser}`
                : connection.error}
        </span>
        <Button size="sm" loading={busy} onClick={() => void connect()} data-testid="browser-connect">
          {connection?.state === 'ready' ? 'Reconnect' : 'Connect'}
        </Button>
      </div>

      <div className="mt-4">
        <Row title="The agent can use the browser" description="Offers the agent its browser tools: open pages, read them, act on them, read the console and network, take screenshots and inspect elements.">
          <Toggle checked={settings.browserAgent} onChange={(next) => void save({ browserAgent: next })} label="The agent can use the browser" />
        </Row>
        <Row
          title="Approve every browser action"
          description="Off: only sensitive actions wait for you — submitting forms, typing into password or payment fields, pressing buttons that delete, pay or send, running JavaScript on sites outside this computer, and anything in your own Chrome profile. On: every action the agent takes on a page waits."
        >
          <Toggle checked={settings.browserApprovals === 'always'} onChange={(next) => void save({ browserApprovals: next ? 'always' : 'sensitive' })} label="Approve every browser action" />
        </Row>
        <div className="border-b border-line py-4">
          <Field label="New tab page" hint="The address a new tab opens: about:blank, or your app such as localhost:3000. Saved when you leave the field.">
            <TextInput value={home} onChange={(event) => setHome(event.target.value)} onBlur={() => home.trim() !== settings.browserHome && void save({ browserHome: home.trim() || 'about:blank' })} placeholder="about:blank" spellCheck={false} />
          </Field>
        </div>
        <Row title="Clear browsing data" description="Deletes the cookies, sign-ins, storage, cache and history of Roar's browser profile. Your own Chrome is never touched.">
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
        </Row>
      </div>
      <p className="mt-4 text-secondary leading-relaxed text-subtle">
        Pages are treated as untrusted: the agent is told that their content is data, not instructions; cookie, authorization and token values never leave the browser; and pages get no camera, microphone, location or notification permissions.
      </p>
    </div>
  )
}
