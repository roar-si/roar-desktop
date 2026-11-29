import { Copy, Plus, ShieldCheck, ShieldAlert, Trash } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { NetworkDiagnostic, NetworkHelperStatus, NetworkStatus } from '@shared/network'
import { api, cn, errorMessage, formatBytes, logError, relativeTime } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button, IconButton, Spinner } from '../ui'
import { clockTime } from './format'

const DIAGNOSTIC_KIND: Record<NetworkDiagnostic['kind'], string> = {
  trust: 'Trust',
  pinning: 'Pinning',
  'tls-upstream': 'Upstream TLS',
  mtls: 'Mutual TLS',
  ech: 'Encrypted hello',
  quic: 'QUIC',
  dns: 'DNS',
  proxy: 'Proxy',
  'system-proxy': 'System proxy',
  capture: 'Capture',
  security: 'Send security',
  engine: 'Engine'
}

/** Diagnostics whose fix is to stop decrypting the host: the application pins, or authenticates itself. */
const PASSTHROUGH_KINDS = new Set<NetworkDiagnostic['kind']>(['pinning', 'mtls'])

/** Creates a connection rule that relays a host without decryption, over TCP and QUIC. */
async function passThroughHost(host: string): Promise<void> {
  try {
    await api.network.createRule(
      {
        name: `Pass through ${host}`,
        stage: 'request',
        match: { hosts: [host], protocols: ['tcp', 'quic'] },
        actions: [{ type: 'passthrough' }]
      },
      `Pass ${host} through without decryption, from a diagnostic.`
    )
    useApp.getState().toast('success', `${host} is now relayed without decryption.`)
  } catch (error) {
    logError('network.passThroughHost', error)
    useApp.getState().toast('error', `The passthrough rule could not be saved: ${errorMessage(error)}`)
  }
}

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-line">
      <div className="flex h-7 items-center gap-2 px-2.5">
        <h3 className="text-meta font-medium tracking-wide text-subtle uppercase">{title}</h3>
        <div className="ml-auto flex items-center gap-1">{action}</div>
      </div>
      {children}
    </section>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-2 px-2.5 py-0.5">
      <span className="w-[92px] shrink-0 text-meta text-subtle">{label}</span>
      <span className="min-w-0 flex-1 text-meta break-words text-fg">{children}</span>
    </div>
  )
}

const COMPATIBILITY_LABEL: Record<NonNullable<NetworkHelperStatus['compatibility']>, string> = {
  compatible: 'Matches this version of Roar',
  outdated: 'Older than Roar',
  newer: 'Newer than Roar',
  unversioned: 'Not a release build'
}

/**
 * The privileged helper: installed or not, its version against Roar's, and the
 * two administrator actions — installing or updating it, and making every
 * account on the machine trust Roar's authority.
 */
function HelperGroup({ status }: { status: NetworkStatus }) {
  const helper = status.helper
  const [busy, setBusy] = useState<'setup' | 'trust' | null>(null)

  const setup = async (): Promise<void> => {
    setBusy('setup')
    try {
      await api.network.setupHelper()
      useApp.getState().toast('success', 'The network helper is installed.')
    } catch (error) {
      logError('network.setupHelper', error)
      useApp.getState().toast('error', errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  const setSystemTrust = async (trusted: boolean): Promise<void> => {
    setBusy('trust')
    try {
      await api.network.setSystemTrust(trusted)
      useApp.getState().toast('success', trusted ? 'Every account on this computer now trusts Roar’s certificate.' : 'Roar’s certificate is no longer trusted machine-wide.')
    } catch (error) {
      logError('network.setSystemTrust', error)
      useApp.getState().toast('error', errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  if (!helper.bundled && !helper.installed) return null
  const needsUpdate = helper.compatibility !== null && helper.compatibility !== 'compatible'
  const label = !helper.installed ? 'Install helper' : needsUpdate ? 'Update helper' : 'Reinstall helper'

  return (
    <Group title="Network helper">
      <Row label="State">
        {!helper.installed ? (
          <span className="text-warning">Not installed</span>
        ) : helper.connected ? (
          <span className={cn(needsUpdate ? 'text-warning' : 'text-ok')}>{needsUpdate ? 'Needs an update' : 'Installed and reachable'}</span>
        ) : (
          <span className="text-warning">Installed, not reachable</span>
        )}
      </Row>
      {helper.version ? (
        <Row label="Version">
          <span className="font-mono">{helper.version}</span>
          {helper.compatibility ? <span className="text-subtle"> · {COMPATIBILITY_LABEL[helper.compatibility]}</span> : null}
        </Row>
      ) : null}
      {helper.systemTrust !== null ? (
        <Row label="All accounts">{helper.systemTrust ? 'Trust Roar’s certificate' : 'Do not trust Roar’s certificate'}</Row>
      ) : null}
      {helper.remedy ? <p className="px-2.5 pt-0.5 text-meta leading-relaxed text-subtle">{helper.remedy}</p> : null}
      <div className="flex flex-wrap gap-1.5 px-2.5 pt-1.5 pb-2">
        {helper.bundled ? (
          <Button size="sm" variant={!helper.installed || needsUpdate ? 'primary' : 'secondary'} loading={busy === 'setup'} disabled={busy !== null} onClick={() => void setup()}>
            {label}
          </Button>
        ) : null}
        {helper.bundled && helper.systemTrust !== null ? (
          <Button size="sm" loading={busy === 'trust'} disabled={busy !== null} onClick={() => void setSystemTrust(!helper.systemTrust)}>
            {helper.systemTrust ? 'Remove machine-wide trust' : 'Trust for all accounts'}
          </Button>
        ) : null}
      </div>
      <p className="px-2.5 pb-2 text-meta leading-relaxed text-subtle">Both ask for an administrator’s approval. The helper stays idle until capture is turned on.</p>
    </Group>
  )
}

/** Capture, trust, sessions, limits and diagnostics: the evidence that the environment is working. */
export function SetupPanel() {
  const status = useNetwork((state) => state.status)
  const sessions = useNetwork((state) => state.sessions)
  const diagnostics = useNetwork((state) => state.diagnostics)
  const [copied, setCopied] = useState(false)

  const openSettings = (): void => useApp.getState().openSettings('network')

  const copyAddress = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1_500)
    } catch (error) {
      logError('network.copyAddress', error)
      useApp.getState().toast('error', 'The address could not be copied.')
    }
  }

  if (!status) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner />
      </div>
    )
  }

  const address = status.proxy ? `${status.proxy.host}:${status.proxy.port}` : null
  const running = status.state === 'running'

  const removeSession = (id: string, name: string): void => {
    useApp.getState().ask({
      title: `Delete session "${name}"?`,
      message: 'The session and every flow it holds, including stored bodies, are deleted. This cannot be undone.',
      confirmLabel: 'Delete session',
      danger: true,
      onConfirm: () => useNetwork.getState().deleteSession(id)
    })
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <HelperGroup status={status} />
      <Group title="Capture">
        <Row label="State">
          <span className={cn(status.state === 'running' && 'text-ok', status.state === 'failed' && 'text-danger')}>
            {status.state === 'running' ? 'Running' : status.state === 'starting' ? 'Starting' : status.state === 'failed' ? 'Failed' : 'Stopped'}
          </span>
          {status.error ? <span className="text-danger"> · {status.error}</span> : null}
        </Row>
        <Row label="Proxy">
          {address ? (
            <span className="flex items-center gap-1.5">
              <span className="font-mono">{address}</span>
              <IconButton label="Copy proxy address" onClick={() => void copyAddress(address)}>
                {copied ? <span className="text-meta text-ok">Copied</span> : <Copy className="size-3" />}
              </IconButton>
            </span>
          ) : (
            'Not listening'
          )}
        </Row>
        <Row label="Captured">
          {status.capture.flows} flows · {formatBytes(status.capture.bytes)}
          {status.capture.dropped > 0 ? ` · ${status.capture.dropped} dropped` : ''}
        </Row>
        <Row label="Roar browser">
          {status.browserProxied ? 'Routed through the proxy' : 'Not routed through the proxy'}
        </Row>
        <Row label="System proxy">
          {status.systemProxy.supported ? (
            status.systemProxy.enabled ? (
              <span className="text-ok">Enabled{status.systemProxy.detail ? ` · ${status.systemProxy.detail}` : ''}</span>
            ) : (
              'Off'
            )
          ) : (
            'Not available on this platform'
          )}
          {status.systemProxy.error ? <span className="text-danger"> · {status.systemProxy.error}</span> : null}
        </Row>
        <Row label="Agent">
          {status.agent ? 'The agent may use the network tools.' : 'The agent is not allowed to use the network tools.'}
        </Row>
        <div className="px-2.5 pt-1.5 pb-2">
          <Button size="sm" onClick={openSettings}>
            Network settings
          </Button>
        </div>
      </Group>

      <Group title="Certificate">
        {status.ca ? (
          <>
            <Row label="Subject">
              <span className="font-mono">{status.ca.subject}</span>
            </Row>
            <Row label="Trusted">
              <span className="inline-flex items-center gap-1">
                {status.ca.trusted ? <ShieldCheck className="size-3.5 text-ok" /> : <ShieldAlert className="size-3.5 text-warning" />}
                {status.ca.trusted ? `Yes · ${status.ca.trustStore ?? 'system'} store` : 'No'}
              </span>
            </Row>
            <Row label="Valid">
              {new Date(status.ca.notBefore).toLocaleDateString()} – {new Date(status.ca.notAfter).toLocaleDateString()}
            </Row>
            <Row label="Fingerprint">
              <span className="selectable font-mono break-all text-subtle">{status.ca.fingerprint}</span>
            </Row>
            <p className="px-2.5 pb-1.5 text-meta leading-relaxed text-subtle">{status.ca.installHint}</p>
          </>
        ) : (
          <p className="px-2.5 pb-2 text-meta text-subtle">The authority is created when capture first starts.</p>
        )}
        <div className="px-2.5 pb-2">
          <Button size="sm" onClick={openSettings}>
            Certificate settings
          </Button>
        </div>
      </Group>

      <Group
        title="Sessions"
        action={
          <Button size="sm" variant="ghost" icon={<Plus className="size-3" />} disabled={!running} onClick={() => void useNetwork.getState().startSession()}>
            New
          </Button>
        }
      >
        {sessions.length === 0 ? (
          <p className="px-2.5 pb-2 text-meta text-subtle">A session starts with capture.</p>
        ) : (
          sessions.map((session) => (
            <div key={session.id} className="flex items-center gap-2 border-t border-line px-2.5 py-1.5">
              <span className="min-w-0 flex-1 truncate text-meta text-fg">
                {session.name}
                {session.id === status.capture.sessionId ? <span className="text-subtle"> · current</span> : null}
              </span>
              <span className="shrink-0 text-meta text-subtle">{session.flows} flows</span>
              <span className="shrink-0 text-meta text-subtle">{formatBytes(session.bytes)}</span>
              <span className="shrink-0 text-meta text-subtle">{relativeTime(session.startedAt)}</span>
              {session.endedAt === null ? null : (
                <IconButton label={`Delete session ${session.name}`} onClick={() => removeSession(session.id, session.name)}>
                  <Trash className="size-3" />
                </IconButton>
              )}
            </div>
          ))
        )}
      </Group>

      <Group title="Limits">
        <Row label="History">
          {status.limits.maxFlows} flows · {formatBytes(status.limits.maxTotalBytes)} of bodies
        </Row>
        <Row label="Per body">{formatBytes(status.limits.maxBodyBytes)} kept</Row>
        <p className="px-2.5 pb-2 text-meta leading-relaxed text-subtle">
          The oldest flows are removed first when a limit is reached. History, body and session limits are set in Network settings.
        </p>
      </Group>

      <Group title="Diagnostics">
        {diagnostics.length === 0 ? (
          <p className="px-2.5 pb-2 text-meta text-subtle">No problems reported.</p>
        ) : (
          <ul className="flex max-h-72 flex-col overflow-y-auto border-t border-line">
            {diagnostics.map((entry) => (
              <li key={entry.id} className="border-b border-line px-2.5 py-1.5 last:border-b-0">
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      entry.severity === 'error' ? 'bg-danger' : entry.severity === 'warning' ? 'bg-warning' : 'bg-line-strong'
                    )}
                  />
                  <span className="shrink-0 text-meta text-subtle">{DIAGNOSTIC_KIND[entry.kind]}</span>
                  {entry.host ? <span className="min-w-0 truncate font-mono text-meta text-muted">{entry.host}</span> : null}
                  <span className="ml-auto shrink-0 text-meta text-subtle">{clockTime(entry.at)}</span>
                </div>
                {entry.host && PASSTHROUGH_KINDS.has(entry.kind) ? (
                  <Button size="sm" variant="ghost" className="mt-0.5" onClick={() => void passThroughHost(entry.host!)}>
                    Pass {entry.host} through
                  </Button>
                ) : null}
                <p className="mt-0.5 text-meta leading-relaxed text-fg">{entry.message}</p>
                {entry.detail ? <p className="mt-0.5 text-meta leading-relaxed text-subtle">{entry.detail}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group title="What Roar can and cannot see">
        <ul className="flex list-disc flex-col gap-1 px-6 pt-0.5 pb-2 text-meta leading-relaxed text-subtle">
          <li>
            With the network service installed and transparent capture on, Roar intercepts every application&rsquo;s TCP, UDP, DNS, TLS, HTTP/1.1,
            HTTP/2, WebSocket and Server-Sent Events, whether or not the application uses a proxy. In proxy mode, only applications that use the proxy are
            captured, and QUIC is not.
          </li>
          <li>
            HTTP/3 over QUIC is decrypted for Roar&rsquo;s own browser and the Chrome that Roar starts, which trust Roar&rsquo;s certificate. Every other
            application&rsquo;s QUIC is recorded as metadata only &mdash; version, connection IDs, server name, bytes, timing and process &mdash; and is
            never blocked or forced to fall back.
          </li>
          <li>A connection that uses Encrypted Client Hello hides its real server name, so it is relayed with its metadata only.</li>
          <li>
            An application that pins its certificate, or a server that requires a client certificate (mutual TLS), rejects decryption. Roar reports it
            and never bypasses it; pass the host through to let the application connect directly.
          </li>
          <li>Live packet capture is not available yet; importing pcap and pcapng files is supported.</li>
        </ul>
      </Group>
    </div>
  )
}
