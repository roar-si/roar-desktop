import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NetworkSystemProxyState } from '@shared/network'
import type { Logger } from '../logger'
import { systemRunner, type CommandRunner, type CommandResult } from './certificates'

/**
 * The operating system's proxy, pointed at Roar while it runs. Every change is
 * preceded by a snapshot of the previous settings, written to disk before the
 * first command runs; stopping restores that snapshot, and a launch after a
 * crash restores it before anything else. Only the settings Roar changes are
 * touched: the Windows proxy server and enable flag, the macOS web and secure
 * web proxies of each active network service, and GNOME's HTTP/HTTPS proxy.
 *
 * Windows keeps its settings in the current user's registry, macOS in the
 * system configuration through networksetup, and Linux desktops differ: GNOME's
 * gsettings is supported, and every other desktop is reported as unsupported
 * rather than guessed at.
 */

const SNAPSHOT_FILE = 'system-proxy.json'
const DETECT_TTL_MS = 60_000
const COMMAND_TIMEOUT_MS = 15_000
const WINDOWS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

const WINDOWS_REFRESH = `$code = @'
using System;
using System.Runtime.InteropServices;
public static class RoarWinInet {
  [DllImport("wininet.dll", SetLastError = true)]
  public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
}
'@
Add-Type -TypeDefinition $code
[RoarWinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
[RoarWinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null`

export interface RegistryValue {
  type: string
  value: string
}

export interface MacProxySetting {
  enabled: boolean
  server: string | null
  port: number | null
}

export interface MacServiceProxy {
  name: string
  web: MacProxySetting
  secure: MacProxySetting
}

export type SystemProxyPrevious =
  | { kind: 'windows'; enable: RegistryValue | null; server: RegistryValue | null }
  | { kind: 'macos'; services: MacServiceProxy[] }
  | { kind: 'gnome'; mode: string; httpHost: string; httpPort: string; httpsHost: string; httpsPort: string }

export interface StoredSystemProxy {
  version: 1
  platform: NodeJS.Platform
  appliedAt: number
  host: string
  port: number
  previous: SystemProxyPrevious
}

export interface SystemProxyOptions {
  dir: string
  log: Logger
  runner?: CommandRunner
  platform?: NodeJS.Platform
  now?: () => number
}

/** Reads the values `reg query` prints under a key. */
export function parseRegistryValues(text: string): Map<string, RegistryValue> {
  const values = new Map<string, RegistryValue>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s{2,}(\S+)\s{2,}(REG_[A-Z_0-9]+)(?:\s{2,}(.*))?$/.exec(line)
    if (!match?.[1] || !match[2]) continue
    values.set(match[1], { type: match[2], value: match[3] ?? '' })
  }
  return values
}

/** The `Enabled`, `Server` and `Port` fields of `networksetup -getwebproxy`. */
export function parseMacProxy(text: string): MacProxySetting {
  let enabled = false
  let server: string | null = null
  let port: number | null = null
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const name = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (name === 'enabled') enabled = value.toLowerCase() === 'yes'
    else if (name === 'server') server = value || null
    else if (name === 'port') {
      const parsed = Number(value)
      port = Number.isInteger(parsed) && parsed >= 0 && parsed <= 65_535 ? parsed : null
    }
  }
  return { enabled, server, port }
}

/** The active services `networksetup -listallnetworkservices` names. */
export function parseMacServices(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('*') && !/^an asterisk/i.test(line))
}

/** A string as a GVariant literal for gsettings. */
export function gvariantString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failure(result: CommandResult): string {
  const detail = result.stderr.trim() || result.stdout.trim()
  return detail || `The command exited with code ${result.code}.`
}

export class SystemProxyController {
  private readonly log: Logger
  private readonly runner: CommandRunner
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly file: string
  private readonly dir: string

  private supported: boolean | null = null
  private detectedAt = 0
  private macServices: string[] = []
  private applied = false
  private previous: SystemProxyPrevious | null = null
  private error: string | null = null
  private detail: string | null = null

  constructor(options: SystemProxyOptions) {
    this.log = options.log
    this.runner = options.runner ?? systemRunner
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? Date.now
    this.dir = options.dir
    this.file = join(options.dir, SNAPSHOT_FILE)
  }

  /** What the system proxy looks like now, without changing anything. */
  state(): NetworkSystemProxyState {
    return {
      enabled: this.applied,
      supported: this.supported === true,
      detail: this.detail,
      error: this.error
    }
  }

  /** Checks whether this platform can be controlled, caching the answer briefly. */
  async detect(): Promise<NetworkSystemProxyState> {
    const now = this.now()
    if (this.supported === null || now - this.detectedAt >= DETECT_TTL_MS) {
      this.detectedAt = now
      try {
        this.supported = await this.probe()
        if (this.supported) this.detail = this.describeTarget()
        else if (!this.error) this.error = this.unsupportedReason()
      } catch (error) {
        this.supported = false
        this.error = `The system proxy cannot be read on this platform: ${errorMessage(error)}`
        this.log.debug('System proxy detection failed', error)
      }
    }
    return this.state()
  }

  /** Points the system proxy at Roar, saving what was there before. */
  async enable(host: string, port: number): Promise<NetworkSystemProxyState> {
    await this.detect()
    if (this.supported !== true) {
      this.error = this.error ?? 'Roar cannot control the system proxy on this platform.'
      return this.state()
    }
    if (this.applied) return this.state()
    let previous: SystemProxyPrevious
    try {
      previous = await this.readPrevious()
    } catch (error) {
      this.error = `The previous proxy settings could not be read, so they were left alone: ${errorMessage(error)}`
      return this.state()
    }
    const stored: StoredSystemProxy = { version: 1, platform: this.platform, appliedAt: this.now(), host, port, previous }
    try {
      await this.writeSnapshot(stored)
    } catch (error) {
      this.error = `The previous proxy settings could not be saved, so they were left alone: ${errorMessage(error)}`
      return this.state()
    }
    this.error = null
    try {
      await this.apply(host, port)
      this.previous = previous
      this.applied = true
      this.log.info(`The system proxy now points at ${host}:${port}.`)
    } catch (error) {
      this.error = `The system proxy could not be changed: ${errorMessage(error)}`
      this.log.warn('Applying the system proxy failed; restoring the previous settings', error)
      try {
        await this.restore(previous)
        await this.removeSnapshot()
      } catch (restoreError) {
        this.error += ` Restoring the previous settings also failed: ${errorMessage(restoreError)}`
      }
    }
    return this.state()
  }

  /** Puts the previous settings back. */
  async disable(): Promise<NetworkSystemProxyState> {
    let previous = this.previous
    if (!previous) {
      // A snapshot left by a crash in this session is still authoritative.
      const stored = await this.readSnapshot().catch(() => null)
      previous = stored?.previous ?? null
    }
    if (!previous) {
      this.applied = false
      return this.state()
    }
    try {
      await this.restore(previous)
      await this.removeSnapshot()
      this.previous = null
      this.applied = false
      this.error = null
      this.log.info('The system proxy was restored to its previous settings.')
    } catch (error) {
      this.error = `The previous proxy settings could not be restored: ${errorMessage(error)}`
      this.log.error('Restoring the system proxy failed', error)
    }
    return this.state()
  }

  /**
   * Restores settings a previous run saved but never put back, which is what a
   * crash leaves behind. Called once at startup, before the proxy starts.
   */
  async restoreStale(): Promise<void> {
    const stored = await this.readSnapshot()
    if (!stored) return
    if (stored.platform !== this.platform) {
      this.log.warn(`A system proxy snapshot from ${stored.platform} was left in this folder and cannot be restored here.`)
      return
    }
    try {
      await this.restore(stored.previous)
      await this.removeSnapshot()
      this.applied = false
      this.previous = null
      this.log.info('Proxy settings left by a previous run were restored.')
    } catch (error) {
      this.error = `Proxy settings left by a previous run could not be restored: ${errorMessage(error)}`
      this.log.error('Restoring stale system proxy settings failed', error)
    }
  }

  private describeTarget(): string {
    if (this.platform === 'win32') return 'Windows proxy settings for the current user'
    if (this.platform === 'darwin') return this.macServices.length > 0 ? this.macServices.join(', ') : 'macOS network services'
    if (this.platform === 'linux') return 'GNOME proxy settings'
    return 'System proxy settings'
  }

  private unsupportedReason(): string {
    if (this.platform === 'darwin') return 'No active network service was found, so the system proxy cannot be set.'
    if (this.platform === 'linux') return 'Roar controls the system proxy through GNOME settings, which this desktop does not provide.'
    return 'Roar cannot control the system proxy on this platform.'
  }

  private async probe(): Promise<boolean> {
    if (this.platform === 'win32') return true
    if (this.platform === 'darwin') {
      const result = await this.run('networksetup', ['-listallnetworkservices'])
      if (result.code !== 0) return false
      this.macServices = parseMacServices(result.stdout)
      return this.macServices.length > 0
    }
    if (this.platform === 'linux') {
      const result = await this.run('gsettings', ['get', 'org.gnome.system.proxy', 'mode'])
      return result.code === 0 && result.stdout.trim().length > 0
    }
    return false
  }

  private run(file: string, args: string[]): Promise<CommandResult> {
    return this.runner.run(file, args, { timeoutMs: COMMAND_TIMEOUT_MS })
  }

  private async readPrevious(): Promise<SystemProxyPrevious> {
    if (this.platform === 'win32') {
      const result = await this.run('reg.exe', ['query', WINDOWS_KEY])
      if (result.code !== 0) throw new Error(failure(result))
      const values = parseRegistryValues(result.stdout)
      return { kind: 'windows', enable: values.get('ProxyEnable') ?? null, server: values.get('ProxyServer') ?? null }
    }
    if (this.platform === 'darwin') {
      if (this.macServices.length === 0) {
        const listed = await this.run('networksetup', ['-listallnetworkservices'])
        if (listed.code !== 0) throw new Error(failure(listed))
        this.macServices = parseMacServices(listed.stdout)
      }
      const services: MacServiceProxy[] = []
      for (const name of this.macServices) {
        const web = await this.run('networksetup', ['-getwebproxy', name])
        if (web.code !== 0) continue
        const secure = await this.run('networksetup', ['-getsecurewebproxy', name])
        if (secure.code !== 0) continue
        services.push({ name, web: parseMacProxy(web.stdout), secure: parseMacProxy(secure.stdout) })
      }
      if (services.length === 0) throw new Error('No active network service could be read.')
      return { kind: 'macos', services }
    }
    const mode = await this.gnomeGet('org.gnome.system.proxy', 'mode')
    const httpHost = await this.gnomeGet('org.gnome.system.proxy.http', 'host')
    const httpPort = await this.gnomeGet('org.gnome.system.proxy.http', 'port')
    const httpsHost = await this.gnomeGet('org.gnome.system.proxy.https', 'host')
    const httpsPort = await this.gnomeGet('org.gnome.system.proxy.https', 'port')
    return { kind: 'gnome', mode, httpHost, httpPort, httpsHost, httpsPort }
  }

  private async apply(host: string, port: number): Promise<void> {
    if (this.platform === 'win32') {
      await this.registryAdd('ProxyServer', 'REG_SZ', `${host}:${port}`)
      await this.registryAdd('ProxyEnable', 'REG_DWORD', '1')
      await this.refreshWindows()
      return
    }
    if (this.platform === 'darwin') {
      const failures: string[] = []
      let applied = 0
      for (const name of this.macServices) {
        const web = await this.run('networksetup', ['-setwebproxy', name, host, String(port)])
        const secure = await this.run('networksetup', ['-setsecurewebproxy', name, host, String(port)])
        const webState = await this.run('networksetup', ['-setwebproxystate', name, 'on'])
        const secureState = await this.run('networksetup', ['-setsecurewebproxystate', name, 'on'])
        const failed = [web, secure, webState, secureState].find((result) => result.code !== 0)
        if (failed) failures.push(`${name}: ${failure(failed)}`)
        else applied += 1
      }
      if (applied === 0) throw new Error(failures.join('; ') || 'No network service accepted the proxy.')
      if (failures.length > 0) this.error = `Some network services were not changed: ${failures.join('; ')}`
      return
    }
    await this.gnomeSet('org.gnome.system.proxy.http', 'host', gvariantString(host))
    await this.gnomeSet('org.gnome.system.proxy.http', 'port', String(port))
    await this.gnomeSet('org.gnome.system.proxy.https', 'host', gvariantString(host))
    await this.gnomeSet('org.gnome.system.proxy.https', 'port', String(port))
    await this.gnomeSet('org.gnome.system.proxy', 'mode', gvariantString('manual'))
  }

  private async restore(previous: SystemProxyPrevious): Promise<void> {
    if (previous.kind === 'windows') {
      if (previous.server) await this.registryAdd('ProxyServer', previous.server.type, previous.server.value)
      else await this.registryDelete('ProxyServer')
      if (previous.enable) await this.registryAdd('ProxyEnable', previous.enable.type, previous.enable.value)
      else await this.registryAdd('ProxyEnable', 'REG_DWORD', '0')
      await this.refreshWindows()
      return
    }
    if (previous.kind === 'macos') {
      const failures: string[] = []
      for (const service of previous.services) {
        failures.push(...(await this.restoreMacService(service)))
      }
      if (failures.length > 0) throw new Error(failures.join('; '))
      return
    }
    // Hosts and ports first, then the mode, so traffic is never sent to a
    // half-restored address.
    await this.gnomeSet('org.gnome.system.proxy.http', 'host', previous.httpHost)
    await this.gnomeSet('org.gnome.system.proxy.http', 'port', previous.httpPort)
    await this.gnomeSet('org.gnome.system.proxy.https', 'host', previous.httpsHost)
    await this.gnomeSet('org.gnome.system.proxy.https', 'port', previous.httpsPort)
    await this.gnomeSet('org.gnome.system.proxy', 'mode', previous.mode)
  }

  private async restoreMacService(service: MacServiceProxy): Promise<string[]> {
    const failures: string[] = []
    const steps: Array<[string, string[]]> = []
    if (service.web.enabled) {
      if (!service.web.server || service.web.port === null) {
        failures.push(`${service.name}: the saved web proxy has no address.`)
      } else {
        steps.push(['-setwebproxy', [service.name, service.web.server, String(service.web.port)]])
        steps.push(['-setwebproxystate', [service.name, 'on']])
      }
    } else {
      steps.push(['-setwebproxystate', [service.name, 'off']])
    }
    if (service.secure.enabled) {
      if (!service.secure.server || service.secure.port === null) {
        failures.push(`${service.name}: the saved secure web proxy has no address.`)
      } else {
        steps.push(['-setsecurewebproxy', [service.name, service.secure.server, String(service.secure.port)]])
        steps.push(['-setsecurewebproxystate', [service.name, 'on']])
      }
    } else {
      steps.push(['-setsecurewebproxystate', [service.name, 'off']])
    }
    for (const [command, args] of steps) {
      const result = await this.run('networksetup', [command, ...args])
      if (result.code !== 0) failures.push(`${service.name}: ${failure(result)}`)
    }
    return failures
  }

  private async registryAdd(name: string, type: string, value: string): Promise<void> {
    const result = await this.run('reg.exe', ['add', WINDOWS_KEY, '/v', name, '/t', type, '/d', value, '/f'])
    if (result.code !== 0) throw new Error(`The registry value ${name} could not be set: ${failure(result)}`)
  }

  private async registryDelete(name: string): Promise<void> {
    const result = await this.run('reg.exe', ['delete', WINDOWS_KEY, '/v', name, '/f'])
    // Deleting a value that is already absent is the desired end state.
    if (result.code !== 0 && !/unable to find|not find|not exist/i.test(result.stderr)) {
      throw new Error(`The registry value ${name} could not be removed: ${failure(result)}`)
    }
  }

  private async refreshWindows(): Promise<void> {
    const result = await this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_REFRESH])
    if (result.code !== 0) {
      this.log.warn('The proxy was written to the registry, but running programs were not notified of the change.', result.stderr.trim())
    }
  }

  private async gnomeGet(schema: string, key: string): Promise<string> {
    const result = await this.run('gsettings', ['get', schema, key])
    if (result.code !== 0) throw new Error(`gsettings could not read ${schema} ${key}: ${failure(result)}`)
    const value = result.stdout.trim()
    if (!value) throw new Error(`gsettings returned no value for ${schema} ${key}.`)
    return value
  }

  private async gnomeSet(schema: string, key: string, value: string): Promise<void> {
    const result = await this.run('gsettings', ['set', schema, key, value])
    if (result.code !== 0) throw new Error(`gsettings could not set ${schema} ${key}: ${failure(result)}`)
  }

  private async writeSnapshot(stored: StoredSystemProxy): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const temporary = `${this.file}.tmp`
    await writeFile(temporary, JSON.stringify(stored, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, this.file)
  }

  private async readSnapshot(): Promise<StoredSystemProxy | null> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.log.warn('The saved system proxy snapshot is not readable JSON; it was left in place.')
      return null
    }
    if (!isStoredSystemProxy(parsed)) {
      this.log.warn('The saved system proxy snapshot has an unexpected shape; it was left in place.')
      return null
    }
    return parsed
  }

  private async removeSnapshot(): Promise<void> {
    await rm(this.file, { force: true })
  }
}

function isStoredSystemProxy(value: unknown): value is StoredSystemProxy {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (record['version'] !== 1 || typeof record['platform'] !== 'string') return false
  if (typeof record['appliedAt'] !== 'number' || typeof record['host'] !== 'string' || typeof record['port'] !== 'number') return false
  const previous = record['previous']
  if (!previous || typeof previous !== 'object') return false
  const kind = (previous as Record<string, unknown>)['kind']
  return kind === 'windows' || kind === 'macos' || kind === 'gnome'
}
