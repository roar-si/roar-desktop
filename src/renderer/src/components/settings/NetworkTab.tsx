import { useEffect, useState } from 'react'
import type { NetworkSettings } from '@shared/schemas'
import { api, errorMessage } from '@/lib/utils'
import { useApp } from '@/store/app'
import { useNetwork } from '@/store/network'
import { Button, SelectMenu, TextInput, Toggle } from '../ui'
import { SettingsBanner, SettingsField, SettingsGroup, SettingsNote, SettingsPage, SettingsRow } from './layout'

const MIB = 1024 * 1024

export function NetworkTab() {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const toast = useApp((state) => state.toast)
  const ask = useApp((state) => state.ask)
  const status = useNetwork((state) => state.status)
  const net = settings.network

  const [port, setPort] = useState(String(net.port))
  const [bodyMb, setBodyMb] = useState(String(Math.round(net.bodyLimit / MIB)))
  const [historyFlows, setHistoryFlows] = useState(String(net.historyFlows))
  const [historyMb, setHistoryMb] = useState(String(net.historyMb))
  const [keepSessions, setKeepSessions] = useState(String(net.keepSessions))
  const [captureRotateMb, setCaptureRotateMb] = useState(String(net.captureRotateMb))
  const [captureRetentionMb, setCaptureRetentionMb] = useState(String(net.captureRetentionMb))
  const [captureRetentionMinutes, setCaptureRetentionMinutes] = useState(String(net.captureRetentionMinutes))
  const [headers, setHeaders] = useState(net.redactHeaders)
  const [allowlist, setAllowlist] = useState(net.sendPolicy.allowlist.join(', '))
  const [approvalSeconds, setApprovalSeconds] = useState(String(net.sendPolicy.approvalTimeoutSeconds))
  const [certBusy, setCertBusy] = useState<'install' | 'uninstall' | 'reset' | null>(null)

  useEffect(() => {
    useNetwork.getState().start()
  }, [])

  useEffect(() => {
    setPort(String(net.port))
    setBodyMb(String(Math.round(net.bodyLimit / MIB)))
    setHistoryFlows(String(net.historyFlows))
    setHistoryMb(String(net.historyMb))
    setKeepSessions(String(net.keepSessions))
    setCaptureRotateMb(String(net.captureRotateMb))
    setCaptureRetentionMb(String(net.captureRetentionMb))
    setCaptureRetentionMinutes(String(net.captureRetentionMinutes))
    setHeaders(net.redactHeaders)
    setAllowlist(net.sendPolicy.allowlist.join(', '))
    setApprovalSeconds(String(net.sendPolicy.approvalTimeoutSeconds))
  }, [net.port, net.bodyLimit, net.historyFlows, net.historyMb, net.keepSessions, net.captureRotateMb, net.captureRetentionMb, net.captureRetentionMinutes, net.redactHeaders, net.sendPolicy])

  const save = async (patch: Partial<NetworkSettings>): Promise<void> => {
    try {
      await update({ network: { ...net, ...patch } })
    } catch (error) {
      toast('error', errorMessage(error))
    }
  }

  const commitNumber = (
    raw: string,
    min: number,
    max: number,
    current: number,
    reset: (value: number) => void,
    apply: (value: number) => void
  ): void => {
    const value = Number(raw)
    if (!Number.isInteger(value) || value < min || value > max) {
      reset(current)
      toast('error', `Enter a whole number between ${min} and ${max}.`)
      return
    }
    reset(value)
    if (value !== current) apply(value)
  }

  const installTrust = async (): Promise<void> => {
    setCertBusy('install')
    try {
      await api.network.installCertificateTrust()
      await useNetwork.getState().refreshStatus()
      toast('success', 'The certificate authority is trusted.')
    } catch (error) {
      toast('error', errorMessage(error))
    } finally {
      setCertBusy(null)
    }
  }

  const uninstallTrust = (): void => {
    ask({
      title: 'Remove the certificate trust?',
      message: 'Apps that trusted Roar will reject the certificates it issues until it is installed again. HTTPS inspection stops working in those apps.',
      confirmLabel: 'Remove trust',
      danger: true,
      onConfirm: async () => {
        setCertBusy('uninstall')
        try {
          await api.network.uninstallCertificateTrust()
          await useNetwork.getState().refreshStatus()
          toast('success', 'The certificate trust was removed.')
        } catch (error) {
          toast('error', errorMessage(error))
        } finally {
          setCertBusy(null)
        }
      }
    })
  }

  const saveCertificate = async (): Promise<void> => {
    try {
      const path = await api.network.saveCertificate()
      if (path) toast('success', `Wrote the certificate to ${path}.`)
    } catch (error) {
      toast('error', errorMessage(error))
    }
  }

  const resetAuthority = (): void => {
    ask({
      title: 'Replace the certificate authority?',
      message: 'Every certificate it signed becomes invalid, so its trust has to be installed again wherever it was. Apps using the proxy may fail their TLS handshakes until then.',
      confirmLabel: 'Replace authority',
      danger: true,
      onConfirm: async () => {
        setCertBusy('reset')
        try {
          await api.network.resetCertificateAuthority()
          await useNetwork.getState().refreshStatus()
          toast('success', 'A new certificate authority was created.')
        } catch (error) {
          toast('error', errorMessage(error))
        } finally {
          setCertBusy(null)
        }
      }
    })
  }

  const ca = status?.ca ?? null
  const unsupportedSystemProxy = status !== null && !status.systemProxy.supported
  const deviceCaptureAvailable = status?.engine?.capabilities?.includes('device') ?? false

  return (
    <SettingsPage
      title="Network"
      description="Roar's network engine records, inspects and changes this computer's traffic for you and the agent. Everything stays on this computer, and captured values that look like credentials are hidden."
      testId="settings-network"
    >
      {status?.state === 'failed' ? (
        <SettingsBanner tone="danger" title="Capture is not running">
          {status.error ?? 'The proxy could not start. Check the proxy port and try again.'}
        </SettingsBanner>
      ) : null}
      {ca && net.captureHttps && !ca.trusted ? (
        <SettingsBanner
          tone="warning"
          title="HTTPS inspection needs the certificate trusted"
          action={
            <Button size="sm" variant="primary" loading={certBusy === 'install'} onClick={() => void installTrust()}>
              Install trust
            </Button>
          }
        >
          Apps reject the certificates Roar issues until its authority is trusted. Roar&rsquo;s own browser trusts it without this step.
        </SettingsBanner>
      ) : null}

      <SettingsGroup label="Capture">
        <SettingsRow title="Capture network traffic" description="Run the network engine and record the traffic it intercepts.">
          <Toggle checked={net.enabled} onChange={(next) => void save({ enabled: next })} label="Capture network traffic" />
        </SettingsRow>
        <SettingsRow
          title="Capture mode"
          description="Auto intercepts every application through the network helper when it is installed, and otherwise captures through a proxy. Transparent requires the helper and never falls back. Proxy captures only applications that use the proxy. Changing it restarts capture."
        >
          <SelectMenu
            label="Capture mode"
            testId="network-engine-mode"
            value={net.engineMode}
            onChange={(value) => void save({ engineMode: value as NetworkSettings['engineMode'] })}
            options={[
              { value: 'auto', label: 'Auto' },
              { value: 'transparent', label: status?.helper.installed ? 'Transparent' : 'Transparent (needs the helper)' },
              { value: 'proxy', label: 'Proxy' }
            ]}
          />
        </SettingsRow>
        <SettingsRow title="Proxy port" description="The loopback port apps and the system proxy use. Changing it restarts the proxy.">
          <TextInput
            value={port}
            inputMode="numeric"
            aria-label="Proxy port"
            className="h-7 w-24 text-right font-mono"
            onChange={(event) => setPort(event.target.value)}
            onBlur={() => commitNumber(port, 1024, 65535, net.port, (value) => setPort(String(value)), (value) => void save({ port: value }))}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
        <SettingsRow
          title="Decrypt HTTPS"
          description="Inspect TLS by issuing certificates from Roar's local authority. Without it, HTTPS connections are forwarded as opaque tunnels."
        >
          <Toggle checked={net.captureHttps} onChange={(next) => void save({ captureHttps: next })} label="Decrypt HTTPS" />
        </SettingsRow>
        <SettingsRow
          title="HTTPS decryption scope"
          description="Every application decrypts what accepts Roar's certificate. Trusted applications only decrypts the app's own processes and the browsers it starts with Roar's pin; every other application is recorded with its metadata."
        >
          <SelectMenu
            label="HTTPS decryption scope"
            testId="network-decrypt-scope"
            value={net.decryptScope}
            onChange={(value) => void save({ decryptScope: value as NetworkSettings['decryptScope'] })}
            options={[
              { value: 'all', label: 'Every application' },
              { value: 'trusted', label: 'Trusted applications only' }
            ]}
          />
        </SettingsRow>
        <SettingsRow
          title="Decrypt HTTP/3"
          description="With transparent capture, decrypt QUIC for Roar's browser and the Chrome Roar starts, which trust Roar's certificate. Other applications' QUIC is recorded as metadata only and is never blocked."
        >
          <Toggle checked={net.quicIntercept} onChange={(next) => void save({ quicIntercept: next })} label="Decrypt HTTP/3" />
        </SettingsRow>
        <SettingsRow title="Capture DNS" description="With transparent capture, record every DNS query and its answer, and apply DNS rules (block, answer, redirect).">
          <Toggle checked={net.dnsIntercept} onChange={(next) => void save({ dnsIntercept: next })} label="Capture DNS" />
        </SettingsRow>
        <SettingsRow
          title="HTTP/3 to servers"
          description="Automatic uses HTTP/3 upstream for requests that arrived over HTTP/3. Always also uses it for HTTP/1.1 and HTTP/2 requests to servers that advertise it. Never uses HTTP/2 or HTTP/1.1."
        >
          <SelectMenu
            label="HTTP/3 to servers"
            testId="network-upstream-http3"
            value={net.upstreamHttp3}
            onChange={(value) => void save({ upstreamHttp3: value as NetworkSettings['upstreamHttp3'] })}
            options={[
              { value: 'auto', label: 'Automatic' },
              { value: 'always', label: 'Always when advertised' },
              { value: 'never', label: 'Never' }
            ]}
          />
        </SettingsRow>
        <SettingsRow title="Proxy Roar's browser" description="Send the embedded browser's traffic through the proxy, so its requests are captured and can be replayed.">
          <Toggle checked={net.browserProxy} onChange={(next) => void save({ browserProxy: next })} label="Proxy Roar's browser" />
        </SettingsRow>
        <SettingsRow
          title="Set the system proxy"
          description={
            unsupportedSystemProxy
              ? 'Roar cannot change the system proxy on this platform. Point applications at the proxy address instead.'
              : "Send the operating system's traffic through the proxy while capture runs, and restore the previous setting when it stops."
          }
        >
          <Toggle
            checked={net.systemProxy}
            disabled={unsupportedSystemProxy}
            onChange={(next) => void save({ systemProxy: next })}
            label="Set the system proxy"
          />
        </SettingsRow>
        <SettingsRow title="Let the agent use network tools" description="Allow agent sessions to inspect flows, send requests, manage rules and read packet captures.">
          <Toggle checked={net.agent} onChange={(next) => void save({ agent: next })} label="Let the agent use network tools" />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="Live packet capture">
        <SettingsRow
          title="Record every tunnel packet"
          description="While the network helper intercepts transparently, write every packet in both directions to pcapng, correlated with the flows it carried. Proxy mode has no tunnel to record; use the device source, or import a capture."
        >
          <Toggle checked={net.liveCapture} onChange={(next) => void save({ liveCapture: next })} label="Record every tunnel packet" />
        </SettingsRow>
        <SettingsRow
          title="Packet source"
          description="Tunnel reads the helper's own interception. Device reads the physical interface, VPN adapters and loopback through WinDivert, BPF or AF_PACKET, and works while interception is off; where the platform's driver is missing the helper refuses it by name rather than capturing nothing."
        >
          <SelectMenu
            label="Packet source"
            testId="network-capture-mode"
            value={net.captureMode}
            onChange={(value) => void save({ captureMode: value as NetworkSettings['captureMode'] })}
            options={[
              { value: 'tun', label: 'Tunnel' },
              { value: 'device', label: deviceCaptureAvailable ? 'Network device' : 'Network device (needs the helper)' }
            ]}
          />
        </SettingsRow>
        <SettingsRow title="LAN traffic" description="Unicast records on-link LAN unicast and LAN DNS resolvers; internet-only leaves them direct.">
          <SelectMenu
            label="LAN traffic"
            testId="network-capture-lan"
            value={net.captureLan}
            onChange={(value) => void save({ captureLan: value as NetworkSettings['captureLan'] })}
            options={[
              { value: 'unicast', label: 'LAN unicast and DNS' },
              { value: 'internet-only', label: 'Internet only' }
            ]}
          />
        </SettingsRow>
        <SettingsRow title="Rotate at" description="Start a new capture file at this size in megabytes. 0 disables size rotation.">
          <TextInput
            value={captureRotateMb}
            inputMode="numeric"
            aria-label="Capture rotation size in megabytes"
            className="h-7 w-24 text-right font-mono"
            onChange={(event) => setCaptureRotateMb(event.target.value)}
            onBlur={() =>
              commitNumber(captureRotateMb, 0, 1_048_576, net.captureRotateMb, (value) => setCaptureRotateMb(String(value)), (value) => void save({ captureRotateMb: value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
        <SettingsRow title="Keep at most" description="Delete the oldest finished capture files beyond this many megabytes. A capture being written is never deleted.">
          <TextInput
            value={captureRetentionMb}
            inputMode="numeric"
            aria-label="Capture retention size in megabytes"
            className="h-7 w-24 text-right font-mono"
            onChange={(event) => setCaptureRetentionMb(event.target.value)}
            onBlur={() =>
              commitNumber(captureRetentionMb, 16, 8192, net.captureRetentionMb, (value) => setCaptureRetentionMb(String(value)), (value) => void save({ captureRetentionMb: value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
        <SettingsRow title="Keep for" description="Delete captures older than this many minutes. 0 keeps them until the size limit.">
          <TextInput
            value={captureRetentionMinutes}
            inputMode="numeric"
            aria-label="Capture retention in minutes"
            className="h-7 w-24 text-right font-mono"
            onChange={(event) => setCaptureRetentionMinutes(event.target.value)}
            onBlur={() =>
              commitNumber(captureRetentionMinutes, 0, 10_080, net.captureRetentionMinutes, (value) => setCaptureRetentionMinutes(String(value)), (value) => void save({ captureRetentionMinutes: value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="Certificate authority">
        {ca ? (
          <>
            <SettingsRow
              title="Trusted"
              description={
                ca.trusted
                  ? `Trusted in ${
                      ca.trustStore === 'user'
                        ? "this account's current-user store"
                        : ca.trustStore === 'machine'
                          ? "the machine's local store (every account)"
                          : ca.trustStore === 'nss'
                            ? 'the user NSS store'
                            : 'the login keychain'
                    }. ${ca.installHint}`
                  : ca.installHint
              }
            >
              {ca.trusted ? (
                <Button size="sm" loading={certBusy === 'uninstall'} onClick={uninstallTrust}>
                  Remove trust
                </Button>
              ) : (
                <Button size="sm" variant="primary" loading={certBusy === 'install'} onClick={() => void installTrust()}>
                  Install trust
                </Button>
              )}
            </SettingsRow>
            <SettingsRow title="Subject" description="The authority certificate that signs each inspected host.">
              <span className="selectable font-mono text-secondary">{ca.subject}</span>
            </SettingsRow>
            <SettingsRow title="Valid until" description={`Created certificates expire with the authority. Serial ${ca.serial}.`}>
              {new Date(ca.notBefore).toLocaleDateString()} – {new Date(ca.notAfter).toLocaleDateString()}
            </SettingsRow>
            <SettingsField
              title="Fingerprint"
              description="SHA-256 of the certificate, for a store Roar cannot change itself. Firefox on Windows and macOS keeps its own store: save the certificate and import it there."
            >
              <p className="selectable font-mono text-secondary break-all">{ca.fingerprint}</p>
              <div className="mt-2 flex items-center gap-2">
                <Button size="sm" onClick={() => void saveCertificate()}>
                  Save certificate…
                </Button>
                <Button size="sm" variant="danger" loading={certBusy === 'reset'} onClick={resetAuthority}>
                  Replace authority
                </Button>
              </div>
            </SettingsField>
          </>
        ) : (
          <SettingsNote title="No authority yet">
            Roar creates its certificate authority the first time capture starts. Until then there is nothing to trust.
          </SettingsNote>
        )}
      </SettingsGroup>

      <SettingsGroup label="Storage">
        <SettingsRow title="Body limit" description="Bytes kept of each request and response body. Larger bodies are recorded as truncated.">
          <TextInput
            value={bodyMb}
            inputMode="numeric"
            aria-label="Body limit in megabytes"
            className="h-7 w-20 text-right font-mono"
            onChange={(event) => setBodyMb(event.target.value)}
            onBlur={() =>
              commitNumber(bodyMb, 1, 16, Math.round(net.bodyLimit / MIB), (value) => setBodyMb(String(value)), (value) => void save({ bodyLimit: value * MIB }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
        <SettingsRow title="Flows kept" description="The oldest flows are removed first when the history reaches this many.">
          <TextInput
            value={historyFlows}
            inputMode="numeric"
            aria-label="Flows kept"
            className="h-7 w-24 text-right font-mono"
            onChange={(event) => setHistoryFlows(event.target.value)}
            onBlur={() =>
              commitNumber(historyFlows, 100, 100_000, net.historyFlows, (value) => setHistoryFlows(String(value)), (value) => void save({ historyFlows: value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
        <SettingsRow title="Body storage" description="Megabytes of captured bodies kept on disk. Older bodies are removed first.">
          <TextInput
            value={historyMb}
            inputMode="numeric"
            aria-label="Body storage in megabytes"
            className="h-7 w-20 text-right font-mono"
            onChange={(event) => setHistoryMb(event.target.value)}
            onBlur={() =>
              commitNumber(historyMb, 16, 4096, net.historyMb, (value) => setHistoryMb(String(value)), (value) => void save({ historyMb: value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
        <SettingsRow title="Sessions kept" description="Older sessions and their flows are removed when this many are stored.">
          <TextInput
            value={keepSessions}
            inputMode="numeric"
            aria-label="Sessions kept"
            className="h-7 w-20 text-right font-mono"
            onChange={(event) => setKeepSessions(event.target.value)}
            onBlur={() =>
              commitNumber(keepSessions, 1, 100, net.keepSessions, (value) => setKeepSessions(String(value)), (value) => void save({ keepSessions: value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label="Privacy">
        <SettingsField
          title="Hidden headers"
          description="Comma-separated header names whose values are replaced before a flow reaches the window, the agent or an export."
        >
          <TextInput
            value={headers}
            aria-label="Hidden headers"
            onChange={(event) => setHeaders(event.target.value)}
            onBlur={() => {
              const next = headers.trim()
              if (next !== net.redactHeaders) void save({ redactHeaders: next })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
            className="font-mono text-secondary"
          />
        </SettingsField>
        <SettingsRow
          title="Hide credential values in bodies"
          description="Replace values that look like tokens, passwords and keys in captured bodies, including WebSocket and SSE messages."
        >
          <Toggle checked={net.redactBodies} onChange={(next) => void save({ redactBodies: next })} label="Hide credential values in bodies" />
        </SettingsRow>
        <SettingsNote>
          Masking happens in the main process, before anything reaches the window or the agent. Rule traces, breakpoints and HAR exports use the same
          masked values. The proxy itself still forwards the original request.
        </SettingsNote>
      </SettingsGroup>

      <SettingsGroup label="Sending requests">
        <SettingsNote title="What the agent may send without asking">
          A replayed request keeps its captured credentials only for the origin they came from. Anywhere else, and every address that is not on the public
          internet, waits for your approval in a dialog. These settings decide which destinations need no approval and how long that dialog waits.
        </SettingsNote>
        <SettingsRow
          title="Allow private addresses"
          description="Let the agent reach 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.1 and similar local addresses without asking. A local server you run for testing needs this."
        >
          <Toggle
            checked={net.sendPolicy.allowPrivate}
            onChange={(next) => void save({ sendPolicy: { ...net.sendPolicy, allowPrivate: next } })}
            label="Allow private addresses"
          />
        </SettingsRow>
        <SettingsRow
          title="Allow link-local addresses"
          description="Let the agent reach 169.254.0.0/16 and fe80::/10, which devices on the same segment and some cloud metadata services use. This is high-risk."
        >
          <Toggle
            checked={net.sendPolicy.allowLinkLocal}
            onChange={(next) => void save({ sendPolicy: { ...net.sendPolicy, allowLinkLocal: next } })}
            label="Allow link-local addresses"
          />
        </SettingsRow>
        <SettingsRow
          title="Allow cloud metadata endpoints"
          description="Let the agent reach 169.254.169.254 and its peers, which expose instance identity and credentials on a cloud host. This is high-risk."
        >
          <Toggle
            checked={net.sendPolicy.allowMetadata}
            onChange={(next) => void save({ sendPolicy: { ...net.sendPolicy, allowMetadata: next } })}
            label="Allow cloud metadata endpoints"
          />
        </SettingsRow>
        <SettingsField
          title="Always allowed hosts"
          description="Host names or IP addresses, separated by commas or new lines, that the agent may reach without an approval. An exact name matches that host and its subdomains. A name that resolves to a link-local or cloud metadata address still asks, because those destinations need the acknowledgement."
        >
          <TextInput
            value={allowlist}
            aria-label="Always allowed hosts"
            onChange={(event) => setAllowlist(event.target.value)}
            onBlur={() => {
              const next = [
                ...new Set(
                  allowlist
                    .split(/[\n,]+/)
                    .map((entry) => entry.trim().toLowerCase())
                    .filter((entry) => entry.length > 0)
                )
              ].slice(0, 200)
              setAllowlist(next.join(', '))
              if (next.join(', ') !== net.sendPolicy.allowlist.join(', ')) void save({ sendPolicy: { ...net.sendPolicy, allowlist: next } })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
            className="font-mono text-secondary"
          />
        </SettingsField>
        <SettingsRow title="Approval wait" description="Seconds an unanswered send waits before it is refused. Thirty seconds to ten minutes.">
          <TextInput
            value={approvalSeconds}
            inputMode="numeric"
            aria-label="Approval wait in seconds"
            className="h-7 w-20 text-right font-mono"
            onChange={(event) => setApprovalSeconds(event.target.value)}
            onBlur={() =>
              commitNumber(
                approvalSeconds,
                10,
                600,
                net.sendPolicy.approvalTimeoutSeconds,
                (value) => setApprovalSeconds(String(value)),
                (value) => void save({ sendPolicy: { ...net.sendPolicy, approvalTimeoutSeconds: value } })
              )
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  )
}
