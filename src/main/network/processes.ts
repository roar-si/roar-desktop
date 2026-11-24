import type { NetworkProcessInfo } from '@shared/network'
import type { Logger } from '../logger'
import { systemRunner, type CommandRunner } from './certificates'

/**
 * Which process opened a captured connection. The proxy sees only the client's
 * address and port, so attribution is a lookup in the operating system's table
 * of open sockets: netstat on Windows, lsof on macOS, ss on Linux. Each lookup
 * reads a whole snapshot of established TCP sockets at once and caches it, so a
 * burst of traffic costs one command, not one per flow. Attribution is a
 * convenience: when the table cannot be read, the flow is captured without it.
 */

const DEFAULT_TTL_MS = 2_000
const FAILURE_BACKOFF_MS = 30_000
const NAME_TTL_MS = 60_000
const MAX_NAMES = 4_096
const DEFAULT_TIMEOUT_MS = 10_000

interface Snapshot {
  at: number
  /** Keyed by `address:port`, with the address normalised. */
  byAddress: Map<string, NetworkProcessInfo>
  /** Fallback when the address spelling differs; a port is unique per host at a time. */
  byPort: Map<number, NetworkProcessInfo>
}

export interface ProcessResolverOptions {
  log: Logger
  runner?: CommandRunner
  platform?: NodeJS.Platform
  now?: () => number
  ttlMs?: number
}

/** IPv4-mapped IPv6 addresses name the same socket as their IPv4 spelling. */
export function normalizeAddress(address: string): string {
  const value = address.trim().toLowerCase()
  return value.startsWith('::ffff:') ? value.slice(7) : value
}

/** The port of `127.0.0.1:52345`, `[::1]:52345` or `*:52345`, or null. */
export function portOfEndpoint(endpoint: string): number | null {
  const match = /^(?:\[[^\]]*\]|[^:]*):(\d+)$/.exec(endpoint.trim())
  if (!match) return null
  const port = Number(match[1])
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null
}

/** The address of `127.0.0.1:52345` or `[::1]:52345`, normalised, or null. */
export function addressOfEndpoint(endpoint: string): string | null {
  const match = /^(?:\[([^\]]*)\]|([^:]*)):\d+$/.exec(endpoint.trim())
  if (!match) return null
  const address = match[1] ?? match[2] ?? ''
  return address ? normalizeAddress(address) : null
}

/** One CSV row as tasklist writes it, with doubled quotes and commas inside values. */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let value = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          value += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        value += char
      }
    } else if (char === '"') {
      quoted = true
    } else if (char === ',') {
      fields.push(value)
      value = ''
    } else {
      value += char
    }
  }
  fields.push(value)
  return fields
}

/** Parses `netstat -ano` and keeps established TCP rows with a process id. */
export function parseWindowsNetstat(text: string): Array<{ address: string; port: number; pid: number }> {
  const rows: Array<{ address: string; port: number; pid: number }> = []
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5) continue
    if (!/^TCP(v6)?$/i.test(parts[0] ?? '')) continue
    if ((parts[3] ?? '').toUpperCase() !== 'ESTABLISHED') continue
    const pid = Number(parts[4])
    if (!Number.isInteger(pid) || pid <= 0) continue
    const address = addressOfEndpoint(parts[1] ?? '')
    const port = portOfEndpoint(parts[1] ?? '')
    if (!address || port === null) continue
    rows.push({ address, port, pid })
  }
  return rows
}

/** Parses `tasklist /FO CSV /NH` into process names by id. */
export function parseWindowsTasklist(text: string): Map<number, string> {
  const names = new Map<number, string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('"')) continue
    const fields = parseCsvLine(trimmed)
    const name = fields[0]?.trim()
    const pid = Number(fields[1])
    if (!name || !Number.isInteger(pid) || pid <= 0) continue
    names.set(pid, name)
  }
  return names
}

interface LsofRow {
  pid: number
  name: string
  address: string
  port: number
}

/** Parses lsof's machine-readable `-Fpcn` output for established TCP sockets. */
export function parseLsof(text: string): LsofRow[] {
  const rows: LsofRow[] = []
  let pid: number | null = null
  let name = ''
  for (const line of text.split(/\r?\n/)) {
    const field = line[0]
    const value = line.slice(1)
    if (field === 'p') {
      const parsed = Number(value)
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null
      name = ''
    } else if (field === 'c') {
      name = value
    } else if (field === 'n' && pid !== null && name) {
      const local = value.split('->')[0] ?? value
      const address = addressOfEndpoint(local)
      const port = portOfEndpoint(local)
      if (address && port !== null) rows.push({ pid, name, address, port })
    }
  }
  return rows
}

interface SsRow {
  address: string
  port: number
  pid: number
  name: string
}

/** Parses `ss -tnp` rows, finding the local endpoint and process fields by shape. */
export function parseSs(text: string): SsRow[] {
  const rows: SsRow[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /Local Address/i.test(line)) continue
    const parts = line.trim().split(/\s+/)
    let local: string | null = null
    for (const part of parts) {
      if (portOfEndpoint(part) !== null) {
        local = part
        break
      }
    }
    if (!local) continue
    const address = addressOfEndpoint(local)
    const port = portOfEndpoint(local)
    if (!address || port === null) continue
    // The process field can contain spaces inside the program name, so it is
    // matched against the whole line rather than one whitespace-separated token.
    const nameMatch = /\(\("([^"]+)",pid=(\d+)/.exec(line)
    const pidMatch = /pid=(\d+)/.exec(line)
    const pid = Number(nameMatch?.[2] ?? pidMatch?.[1])
    const name = nameMatch?.[1] ?? ''
    if (!Number.isInteger(pid) || pid <= 0 || !name) continue
    rows.push({ address, port, pid, name })
  }
  return rows
}

export class ProcessResolver {
  private readonly log: Logger
  private readonly runner: CommandRunner
  private readonly platform: NodeJS.Platform
  private readonly now: () => number
  private readonly ttlMs: number
  private snapshot: Snapshot | null = null
  private pending: Promise<Snapshot> | null = null
  private failureUntil = 0
  private names = new Map<number, string>()
  private namesAt = 0
  /** Linux: which tool reads the socket table, or null when none was found. */
  private linuxTool: 'ss' | 'lsof' | null | undefined
  private warned = false

  constructor(options: ProcessResolverOptions) {
    this.log = options.log
    this.runner = options.runner ?? systemRunner
    this.platform = options.platform ?? process.platform
    this.now = options.now ?? Date.now
    this.ttlMs = Math.max(250, options.ttlMs ?? DEFAULT_TTL_MS)
  }

  /** The process listening on the client's address and port, or null when it cannot be known. */
  async lookup(address: string, port: number): Promise<NetworkProcessInfo | null> {
    if (!Number.isInteger(port) || port <= 0) return null
    const now = this.now()
    if (now < this.failureUntil) return null
    let snapshot = this.snapshot
    if (!snapshot || now - snapshot.at >= this.ttlMs) {
      if (!this.pending) {
        this.pending = this.refresh().finally(() => {
          this.pending = null
        })
      }
      snapshot = await this.pending
    }
    const normalized = normalizeAddress(address)
    return snapshot.byAddress.get(`${normalized}:${port}`) ?? snapshot.byPort.get(port) ?? null
  }

  /** Drops cached state, so the next lookup reads the table again. */
  clear(): void {
    this.snapshot = null
    this.failureUntil = 0
    this.names.clear()
    this.namesAt = 0
  }

  private async refresh(): Promise<Snapshot> {
    const at = this.now()
    try {
      const snapshot = await this.read()
      this.snapshot = { at, ...snapshot }
      this.failureUntil = 0
      return this.snapshot
    } catch (error) {
      this.log.debug('The process table could not be read; flows will be captured without process attribution', error)
      this.failureUntil = at + FAILURE_BACKOFF_MS
      this.snapshot = { at, byAddress: new Map(), byPort: new Map() }
      return this.snapshot
    }
  }

  private async read(): Promise<Omit<Snapshot, 'at'>> {
    if (this.platform === 'win32') return this.readWindows()
    if (this.platform === 'darwin') return this.readLsof()
    if (this.platform === 'linux') return this.readLinux()
    return { byAddress: new Map(), byPort: new Map() }
  }

  private build(rows: Array<{ address: string; port: number; process: NetworkProcessInfo }>): Omit<Snapshot, 'at'> {
    const byAddress = new Map<string, NetworkProcessInfo>()
    const byPort = new Map<number, NetworkProcessInfo>()
    for (const row of rows) {
      byAddress.set(`${normalizeAddress(row.address)}:${row.port}`, row.process)
      if (!byPort.has(row.port)) byPort.set(row.port, row.process)
    }
    return { byAddress, byPort }
  }

  private async readWindows(): Promise<Omit<Snapshot, 'at'>> {
    const result = await this.runner.run('netstat.exe', ['-ano'], { timeoutMs: DEFAULT_TIMEOUT_MS })
    if (result.code !== 0 && !result.stdout.trim()) {
      throw new Error(result.stderr.trim() || `netstat exited with code ${result.code}.`)
    }
    const rows = parseWindowsNetstat(result.stdout)
    if (rows.length === 0) return { byAddress: new Map(), byPort: new Map() }
    const pids = new Set(rows.map((row) => row.pid))
    await this.refreshWindowsNames(pids)
    return this.build(
      rows.map((row) => ({
        address: row.address,
        port: row.port,
        process: { pid: row.pid, name: this.names.get(row.pid) ?? 'unknown' }
      }))
    )
  }

  private async refreshWindowsNames(pids: Set<number>): Promise<void> {
    const now = this.now()
    const missing = [...pids].some((pid) => !this.names.has(pid))
    if (!missing && now - this.namesAt < NAME_TTL_MS) return
    const result = await this.runner.run('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeoutMs: DEFAULT_TIMEOUT_MS })
    if (result.code !== 0 && !result.stdout.trim()) {
      this.log.debug('tasklist could not name the processes in the socket table', result.stderr.trim())
      return
    }
    const names = parseWindowsTasklist(result.stdout)
    if (names.size > 0) {
      this.names = names
      this.namesAt = now
      if (this.names.size > MAX_NAMES) {
        // Keep the cache bounded without dropping the processes just asked about.
        for (const pid of [...this.names.keys()]) {
          if (this.names.size <= MAX_NAMES) break
          if (!pids.has(pid)) this.names.delete(pid)
        }
      }
    }
  }

  private async readLsof(): Promise<Omit<Snapshot, 'at'>> {
    const result = await this.runner.run('lsof', ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-Fpcn'], { timeoutMs: DEFAULT_TIMEOUT_MS })
    if (result.code !== 0 && !result.stdout.trim()) {
      throw new Error(result.stderr.trim() || `lsof exited with code ${result.code}.`)
    }
    return this.build(
      parseLsof(result.stdout).map((row) => ({
        address: row.address,
        port: row.port,
        process: { pid: row.pid, name: row.name }
      }))
    )
  }

  private async readLinux(): Promise<Omit<Snapshot, 'at'>> {
    if (this.linuxTool === undefined) {
      const ss = await this.runner.run('ss', ['-tnp'], { timeoutMs: DEFAULT_TIMEOUT_MS })
      if (ss.code === 0 || ss.stdout.trim()) {
        this.linuxTool = 'ss'
      } else {
        const lsof = await this.runner.run('lsof', ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-Fpcn'], { timeoutMs: DEFAULT_TIMEOUT_MS })
        if (lsof.code === 0 || lsof.stdout.trim()) {
          this.linuxTool = 'lsof'
        } else {
          this.linuxTool = null
          if (!this.warned) {
            this.warned = true
            this.log.warn('Process attribution needs iproute2 (ss) or lsof on Linux; flows will be captured without it.')
          }
        }
      }
    }
    if (this.linuxTool === 'lsof') return this.readLsof()
    if (this.linuxTool !== 'ss') return { byAddress: new Map(), byPort: new Map() }
    const result = await this.runner.run('ss', ['-tnp'], { timeoutMs: DEFAULT_TIMEOUT_MS })
    if (result.code !== 0 && !result.stdout.trim()) {
      throw new Error(result.stderr.trim() || `ss exited with code ${result.code}.`)
    }
    return this.build(
      parseSs(result.stdout).map((row) => ({
        address: row.address,
        port: row.port,
        process: { pid: row.pid, name: row.name }
      }))
    )
  }
}
