import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, chmod, constants, mkdir, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { Logger } from '../../logger'

/**
 * The per-account network engine: the same `roar-prowl` binary the helper
 * installs, started by the app as an ordinary child process under the
 * signed-in account. It serves proxy mode — the explicit proxy listener, the
 * TLS/HTTP stack, rules, breakpoints and `network_send` — whenever the
 * machine-wide helper is not installed or cannot serve, so Roar has exactly
 * one data plane (the daemon's) whatever is installed. It never opens a
 * tunnel: transparent interception needs the privilege only the helper has.
 *
 * The engine cannot outlive the app. It runs with `--lifeline-stdin`, and the
 * app holds the other end of its standard input; when the app exits, cleanly
 * or by crashing, the operating system closes that pipe and the engine stops.
 */

/** A Unix socket path must fit `sun_path` (104 bytes on macOS, 108 on Linux). */
const MAX_SOCKET_PATH = 100
/** How long the engine has to open its endpoint after it was spawned. */
const READY_TIMEOUT_MS = 20_000
/** How long a stop waits for the engine to exit after its lifeline closed. */
const STOP_TIMEOUT_MS = 5_000
/** Enough of the engine's stderr to explain a failed start. */
const STDERR_TAIL = 8 * 1024

export type LocalEngineSpawn = (file: string, args: string[]) => ChildProcess

export interface LocalEngineOptions {
  /** The bundled `roar-prowl` executable. */
  binary: string
  /** The engine's private state directory (token, captures, journal). */
  stateDir: string
  log: Logger
  platform?: NodeJS.Platform
  /** Test seam: starts the process. */
  spawn?: LocalEngineSpawn
  /** Test seam: the account's Windows SID. */
  accountSid?: () => Promise<string>
  /** Test seam: how long the engine has to open its endpoint. */
  readyTimeoutMs?: number
}

/** What the service needs to connect to a running engine. */
export interface LocalEngineEndpoint {
  endpoint: string
  token: string
}

export class LocalEngineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalEngineError'
  }
}

/**
 * The GODEBUG setting the engine must start with: Go's HTTP/2 server reads it
 * once, before any code runs, and only with it advertises RFC 8441 WebSockets
 * over HTTP/2. The installed helper's service definition sets the same.
 */
export const ENGINE_GODEBUG = 'http2xconnect=1'

/** The environment for an engine process: this one, with GODEBUG carrying ENGINE_GODEBUG. */
export function engineEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const current = base['GODEBUG'] ?? ''
  const godebug = current.split(',').includes(ENGINE_GODEBUG) ? current : current ? `${current},${ENGINE_GODEBUG}` : ENGINE_GODEBUG
  return { ...base, GODEBUG: godebug }
}

/** A token of the shape `control.GenerateToken` produces: 32 random bytes, base64url. */
export function localEngineToken(): string {
  return randomBytes(32).toString('base64url')
}

/** The endpoint a new engine listens on: a private pipe name, or a socket in its state directory. */
export function localEngineEndpoint(stateDir: string, platform: NodeJS.Platform, uid: number | null): string {
  const tag = randomBytes(6).toString('hex')
  if (platform === 'win32') return `\\\\.\\pipe\\roar-prowl-user-${tag}`
  // A Unix socket path, joined the POSIX way whatever computes it.
  const inState = posix.join(stateDir, 'engine.sock')
  if (Buffer.byteLength(inState, 'utf8') <= MAX_SOCKET_PATH) return inState
  // A deep home directory: the system temp directory, with a name that is
  // still the account's own and unguessable.
  return posix.join(platform === process.platform ? tmpdir() : '/tmp', `roar-prowl-${uid ?? 'u'}-${tag}.sock`)
}

/** The `run` arguments for a per-account engine. */
export function localEngineArgs(input: {
  stateDir: string
  tokenPath: string
  endpoint: string
  platform: NodeJS.Platform
  sid: string | null
  uid: number | null
  gid: number | null
}): string[] {
  const args = ['run', '--state-dir', input.stateDir, '--token-file', input.tokenPath, '--endpoint', input.endpoint, '--log-level', 'warn', '--lifeline-stdin']
  if (input.platform === 'win32') {
    if (!input.sid) throw new LocalEngineError("The network engine needs this account's security identifier, which could not be read.")
    args.push('--peer-account', input.sid)
  } else {
    if (input.uid === null) throw new LocalEngineError("The network engine needs this account's user id, which could not be read.")
    args.push('--peer-uid', String(input.uid))
    if (input.gid !== null) args.push('--peer-gid', String(input.gid))
  }
  return args
}

/** Reads the signed-in account's SID with the system's own whoami. */
export function windowsAccountSid(): Promise<string> {
  // The system's whoami by full path: a shell such as Git Bash may put a POSIX
  // `whoami` first on PATH, and that one does not understand /user.
  const whoami = join(process.env['SystemRoot'] ?? String.raw`C:\Windows`, 'System32', 'whoami.exe')
  return new Promise((resolve, reject) => {
    execFile(whoami, ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) {
        reject(new LocalEngineError(`This account's security identifier could not be read: ${error.message}`))
        return
      }
      // `"DOMAIN\user","S-1-5-21-..."`: the SID is the last field.
      const sid = String(stdout).trim().split(',').at(-1)?.replace(/"/g, '').trim()
      if (!sid || !sid.startsWith('S-1-')) {
        reject(new LocalEngineError("This account's security identifier could not be read from whoami."))
        return
      }
      resolve(sid)
    })
  })
}

/** Whether something accepts a connection at the endpoint. */
function endpointAnswers(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ path: endpoint })
    let settled = false
    const done = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => done(false), 500)
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export class LocalEngine {
  private readonly options: LocalEngineOptions
  private child: ChildProcess | null = null
  private current: LocalEngineEndpoint | null = null
  private starting: Promise<LocalEngineEndpoint> | null = null
  private stderr = ''
  private exitListener: ((reason: string) => void) | null = null

  constructor(options: LocalEngineOptions) {
    this.options = options
  }

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  /** Whether the engine process is running. */
  get running(): boolean {
    return this.child !== null && this.current !== null
  }

  /** The running engine's endpoint and token. */
  get endpoint(): LocalEngineEndpoint | null {
    return this.current
  }

  /** Called when the engine exits without being asked to. */
  onUnexpectedExit(listener: ((reason: string) => void) | null): void {
    this.exitListener = listener
  }

  /** Whether this build carries the engine binary. */
  async available(): Promise<boolean> {
    try {
      await access(this.options.binary, this.platform === 'win32' ? constants.F_OK : constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  /** Starts the engine, or returns the one already running. */
  start(): Promise<LocalEngineEndpoint> {
    if (this.current && this.child) return Promise.resolve(this.current)
    if (this.starting) return this.starting
    this.starting = this.launch().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async launch(): Promise<LocalEngineEndpoint> {
    const { binary, stateDir } = this.options
    if (!(await this.available())) {
      throw new LocalEngineError(
        `This build of Roar does not carry its network engine (${binary} is missing), so network capture cannot run. ` +
          'A development checkout builds it with `npm run prowl:build`.'
      )
    }
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    const platform = this.platform
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    const gid = typeof process.getgid === 'function' ? process.getgid() : null
    const sid = platform === 'win32' ? await (this.options.accountSid ?? windowsAccountSid)() : null

    // A fresh token and endpoint for every launch: nothing an earlier engine
    // published can be reused to reach this one.
    const token = localEngineToken()
    const tokenPath = join(stateDir, 'token')
    await rm(tokenPath, { force: true })
    await writeFile(tokenPath, `${token}\n`, { mode: 0o600 })
    if (platform !== 'win32') await chmod(tokenPath, 0o600)
    const endpoint = localEngineEndpoint(stateDir, platform, uid)
    if (platform !== 'win32') await rm(endpoint, { force: true })
    const args = localEngineArgs({ stateDir, tokenPath, endpoint, platform, sid, uid, gid })

    const spawnEngine: LocalEngineSpawn =
      this.options.spawn ?? ((file, argv) => spawn(file, argv, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, env: engineEnvironment() }))
    let child: ChildProcess
    try {
      child = spawnEngine(binary, args)
    } catch (error) {
      throw new LocalEngineError(`The network engine could not be started: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-STDERR_TAIL)
    })
    // The lifeline: the engine reads stdin to its end. An error on our side of
    // the pipe (the engine already gone) is not the app's failure.
    child.stdin?.on('error', () => undefined)

    let exited = false
    // Written by the child's event handlers, read after the wait below.
    const failure: { error: Error | null } = { error: null }
    child.once('error', (error) => {
      failure.error = error
      exited = true
    })
    child.once('exit', (code, signal) => {
      exited = true
      const wasCurrent = this.child === child
      if (wasCurrent) {
        this.child = null
        this.current = null
        const reason = `The network engine exited (${signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`}).${this.stderrTail()}`
        this.options.log.warn(reason)
        this.exitListener?.(reason)
      }
    })

    const deadline = Date.now() + (this.options.readyTimeoutMs ?? READY_TIMEOUT_MS)
    while (!exited && Date.now() < deadline) {
      if (await endpointAnswers(endpoint)) {
        this.child = child
        this.current = { endpoint, token }
        this.options.log.info(`The per-account network engine is listening (pid ${child.pid ?? 'unknown'}).`)
        return this.current
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (!exited) child.kill()
    const reason = failure.error ? `: ${failure.error.message}` : '.'
    throw new LocalEngineError(
      `${exited ? `The network engine exited before it was ready${reason}` : 'The network engine did not open its endpoint in time.'}${this.stderrTail()}`
    )
  }

  private stderrTail(): string {
    const tail = this.stderr.trim().split(/\r?\n/).slice(-6).join(' | ')
    return tail ? ` Engine output: ${tail}` : ''
  }

  /**
   * Stops the engine: its lifeline closes, so it tears down through its own
   * stop path; a process that has not exited by the deadline is killed.
   */
  async stop(): Promise<void> {
    if (this.starting) {
      try {
        await this.starting
      } catch {
        // A start that failed left nothing running.
      }
    }
    const child = this.child
    this.child = null
    this.current = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.stdin?.end()
    const timedOut = await Promise.race([exited.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), STOP_TIMEOUT_MS))])
    if (timedOut) {
      this.options.log.warn('The network engine did not stop after its lifeline closed, so it was killed.')
      child.kill('SIGKILL')
      await exited
    }
  }
}
