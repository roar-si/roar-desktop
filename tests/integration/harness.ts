import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { engineEnvironment } from '../../src/main/network/engine/local'

/**
 * Builds and runs the *real* prowl daemon (`native/prowl/cmd/roar-prowl`) so the
 * integration suite talks to the same binary a service starts, over a real named
 * pipe or Unix socket, instead of the wire-accurate fake the unit tests drive.
 *
 * What this proves that the fake cannot: the daemon's own listener creates the
 * endpoint with the ACL it means to, reads a token written the way the installer
 * writes it, and answers handshake/status/doctor/start with the real method
 * table. The engine client's framing and schema validation are the production
 * ones; only the process boundary was missing.
 */

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const moduleDir = join(root, 'native', 'prowl')
const binary = join(root, 'resources', 'prowl', 'bin', process.platform === 'win32' ? 'roar-prowl.exe' : 'roar-prowl')

/** Whether a Go toolchain is available to build the daemon. */
export function haveGo(): boolean {
  const result = spawnSync('go', ['version'], { encoding: 'utf8' })
  return result.status === 0
}

/**
 * Builds the daemon if it is not already newer than its sources, and returns its
 * path. The build is a plain `go build`, so it is safe to call from several test
 * files: the second call is a no-op recompile.
 */
export function buildDaemon(): string {
  if (!haveGo()) throw new Error('Go is not on PATH, so the prowl daemon cannot be built for the integration tests.')
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? 'dev'
  const build = spawnSync('go', ['build', '-trimpath', '-ldflags', `-X main.version=${version}`, '-o', binary, './cmd/roar-prowl'], {
    cwd: moduleDir,
    encoding: 'utf8'
  })
  if (build.status !== 0) {
    throw new Error(`The prowl daemon did not build:\n${build.stderr || build.stdout}`)
  }
  return binary
}

/**
 * Builds the daemon stamped with another version, to a separate path, for the
 * helper-version policy tests: an older or newer helper the app must refuse
 * for transparent interception.
 */
export function buildDaemonAt(version: string): string {
  if (!haveGo()) throw new Error('Go is not on PATH, so the prowl daemon cannot be built for the integration tests.')
  const out = join(tmpdir(), `roar-prowl-${version.replace(/[^0-9A-Za-z.-]/g, '_')}${process.platform === 'win32' ? '.exe' : ''}`)
  const build = spawnSync('go', ['build', '-trimpath', '-ldflags', `-X main.version=${version}`, '-o', out, './cmd/roar-prowl'], {
    cwd: moduleDir,
    encoding: 'utf8'
  })
  if (build.status !== 0) throw new Error(`The prowl daemon did not build at ${version}:\n${build.stderr || build.stdout}`)
  return out
}

/**
 * A copy of the daemon beside the runtime it loads (wintun.dll, and the
 * WinDivert device-capture runtime when it is staged), for the suites that
 * open a real tunnel or a real packet capture.
 */
export function daemonBesideItsRuntime(): string {
  const built = buildDaemon()
  if (process.platform !== 'win32') return built
  const staged = join(root, 'resources', 'prowl', 'win')
  const wintun = join(staged, 'wintun.dll')
  if (!existsSync(wintun)) throw new Error(`${wintun} is missing; run \`npm run prowl:deps\` to stage the pinned Wintun runtime.`)
  const dir = mkdtempSync(join(tmpdir(), 'roar-prowl-priv-'))
  const binary = join(dir, 'roar-prowl.exe')
  copyFileSync(built, binary)
  copyFileSync(wintun, join(dir, 'wintun.dll'))
  // The device capture's runtime is optional: staged or not, the daemon's
  // answer to a device capture is a real open or a typed refusal.
  for (const name of ['WinDivert.dll', 'WinDivert64.sys']) {
    const file = join(staged, name)
    if (existsSync(file)) copyFileSync(file, join(dir, name))
  }
  return binary
}

/** Whether this process runs with the privilege a tunnel needs. */
export function elevated(): boolean {
  if (process.platform === 'win32') return spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0
  return typeof process.getuid === 'function' && process.getuid() === 0
}

/** The platform's control endpoint, unique to this test run. */
export function endpointFor(tag: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\roar-prowl-it-${process.pid}-${tag}`
  }
  // A Unix socket path is capped near 104 bytes; keep it under the system temp
  // directory with a short name rather than under a deep t.TempDir-like path.
  return join(tmpdir(), `rp-${process.pid}-${tag}.sock`)
}

/** A token of the shape and entropy `control.GenerateToken` produces (32 random bytes, base64url). */
export function freshToken(): string {
  return randomBytes(32).toString('base64url')
}

/** The SID of the current Windows account, which the pipe's ACL must grant. */
function windowsAccountSid(): string {
  // The system's whoami by full path: a shell such as Git Bash puts its own
  // POSIX `whoami` first on PATH, and that one does not understand /user.
  const whoami = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe')
  const result = spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  const fields = (result.stdout ?? '').trim().split(',')
  // whoami's CSV is `"DOMAIN\user","S-1-5-21-..."`. The SID is the last field.
  const sid = fields.at(-1)?.replace(/"/g, '').trim()
  if (!sid || !sid.startsWith('S-1-')) throw new Error(`could not read this account's SID from whoami: ${result.stdout}`)
  return sid
}

export interface DaemonHandle {
  endpoint: string
  token: string
  stateDir: string
  tokenPath: string
  /** The executable the daemon was started from. */
  binary: string
  /** The child's recent stderr, for a failure message. */
  log: () => string
  /** Stops the daemon and waits for it to exit. */
  stop: () => Promise<void>
  /**
   * Kills the daemon the way a crash does — no teardown runs — and waits for it
   * to exit. The state directory, and the route journal in it, are kept.
   */
  kill: () => Promise<void>
}

export interface DaemonOptions {
  requirePeerSignature?: boolean
  /** Run this executable instead of the freshly built one (a copy beside its runtime DLLs). */
  binary?: string
  /** The daemon's log level; the default keeps the test output quiet. */
  logLevel?: 'debug' | 'info' | 'warn' | 'error'
}

/**
 * Starts the daemon with a token and a peer policy that admits this test
 * process, waits until its endpoint accepts a connection, and returns a handle.
 *
 * The daemon is started unprivileged on purpose: this is an integration test of
 * the control channel and the method table, not of interception. A start request
 * therefore fails with a typed privilege/tunnel refusal, which is itself asserted
 * — the honest answer of a helper running without the privilege it needs.
 */
export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const executable = options.binary ?? buildDaemon()
  const stateDir = await mkdtemp(join(tmpdir(), 'roar-prowl-it-'))
  const token = freshToken()
  const tokenPath = join(stateDir, 'token')
  await writeFile(tokenPath, `${token}\n`, { mode: 0o600 })
  // On a POSIX filesystem the mode matters; on Windows the ACL of the temp
  // directory already excludes the broad principals the daemon refuses.
  if (process.platform !== 'win32') await chmod(tokenPath, 0o600)

  const endpoint = endpointFor('main')
  const args = ['run', '--state-dir', stateDir, '--token-file', tokenPath, '--endpoint', endpoint, '--log-level', options.logLevel ?? 'error']
  if (process.platform === 'win32') {
    args.push('--peer-account', windowsAccountSid())
  } else {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const gid = typeof process.getgid === 'function' ? process.getgid() : 0
    args.push('--peer-uid', String(uid), '--peer-gid', String(gid))
  }
  if (options.requirePeerSignature) {
    args.push('--require-peer-signature', '--peer-signer-thumbprint', '0000000000000000000000000000000000000000')
  }

  // Started the way every launcher starts the engine: GODEBUG enables RFC 8441
  // WebSockets in its HTTP/2 server, which nothing later in the process can.
  const child: ChildProcess = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'], env: engineEnvironment() })
  let output = ''
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))

  let exited = false
  child.on('exit', () => (exited = true))

  const stop = async (): Promise<void> => {
    if (!exited) {
      child.kill()
      // Wait briefly for a clean exit; a daemon that ignores SIGTERM is killed
      // after the grace window rather than leaking a process into the next test.
      for (let attempt = 0; attempt < 50 && !exited; attempt++) await new Promise((r) => setTimeout(r, 20))
      if (!exited) child.kill('SIGKILL')
    }
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined)
    if (process.platform !== 'win32') await rm(endpoint, { force: true }).catch(() => undefined)
  }

  const kill = async (): Promise<void> => {
    if (exited) return
    child.kill('SIGKILL')
    for (let attempt = 0; attempt < 250 && !exited; attempt++) await new Promise((r) => setTimeout(r, 20))
    if (!exited) throw new Error('the daemon did not exit after SIGKILL')
  }

  // Wait for the endpoint to accept a connection. The daemon binds it during
  // serve, which follows reading the token and the peer policy; a slow start is
  // a slow bind, not a hung one, so this polls for a bounded time and reports
  // the child's stderr if it never came up.
  // One answered probe is the readiness signal. A second probe would race the
  // daemon's handling of the first — under a signature policy the probe is an
  // unsigned peer the daemon refuses — and a busy endpoint is not a closed one.
  const deadline = Date.now() + 20_000
  let ready = false
  while (Date.now() < deadline) {
    if (exited) break
    if (await endpointAnswers(endpoint)) {
      ready = true
      break
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  if (exited) {
    await stop()
    throw new Error(`the daemon exited before its endpoint was ready:\n${output}`)
  }
  if (!ready) {
    await stop()
    throw new Error(`the daemon did not open ${endpoint} in time:\n${output}`)
  }

  return { endpoint, token, stateDir, tokenPath, binary: executable, log: () => output, stop, kill }
}

/** Opens one connection to the endpoint and closes it; true when something answered. */
async function endpointAnswers(endpoint: string): Promise<boolean> {
  const { connect } = await import('node:net')
  return new Promise<boolean>((resolve) => {
    const socket = connect({ path: endpoint })
    const done = (value: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    setTimeout(() => done(false), 500).unref?.()
  })
}

/** Reads a token file, as the installer writes it. */
export async function readToken(stateDir: string): Promise<string> {
  return (await readFile(join(stateDir, 'token'), 'utf8')).trim()
}

/** Makes a directory that the packed-app test uses as a relocated app data folder. */
export async function scratchDir(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `roar-${tag}-`))
  await mkdir(dir, { recursive: true })
  return dir
}

export function binaryExists(): boolean {
  return existsSync(binary)
}
