import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, copyFile, chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CommandRunner } from '../certificates'

/**
 * The network helper as something the app installs, updates and checks.
 *
 * The helper ships inside the app (`resources/prowl`) at the app's own
 * version. Installers put it in place per machine — the Windows service, the
 * macOS LaunchDaemon, the Linux systemd unit — and the app's Setup can do the
 * same through the platform's elevation prompt when an installer could not
 * (a macOS app dragged out of the dmg, an AppImage, an app update that did not
 * carry a helper update, or a second account on the machine).
 *
 * The version policy is exact: transparent interception runs only with a
 * helper of the app's version. The control protocol already refuses an
 * incompatible wire format; the version check closes the remaining gap — a
 * helper that speaks the protocol but predates a fix or a behaviour the app
 * relies on. A mismatch is reported with the remedy, never silently tolerated.
 */

/** Where the macOS and Linux setups place the root-owned helper. */
export const HELPER_INSTALL_PATH: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/Library/PrivilegedHelperTools/app.roar.prowl',
  linux: '/usr/lib/roar/roar-prowl'
}

/** Windows: every account signed in at the machine (INTERACTIVE). */
export const WINDOWS_INTERACTIVE_SID = 'S-1-5-4'

/** How long an elevation prompt may wait for the person. */
const ELEVATION_TIMEOUT_MS = 5 * 60_000

export type HelperVersionState = 'compatible' | 'outdated' | 'newer' | 'unversioned'

export interface HelperCompatibility {
  state: HelperVersionState
  /** The version the app expects: its own. Null when no policy applies. */
  expected: string | null
  actual: string
}

interface ParsedVersion {
  core: [number, number, number]
  pre: string[]
}

function parseVersion(value: string): ParsedVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (!match) return null
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : [] }
}

/** Semantic-version order: negative when a < b, zero when equal, positive when a > b. Null when either is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i]! - right.core[i]!
  }
  // A release outranks its pre-releases.
  if (left.pre.length === 0 || right.pre.length === 0) return right.pre.length - left.pre.length
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i]
    const y = right.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y)
    } else if (xn !== yn) {
      return xn ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/** Whether a helper of `actual` may run transparent interception for an app expecting `expected`. */
export function helperCompatibility(expected: string | null | undefined, actual: string): HelperCompatibility {
  if (!expected) return { state: 'compatible', expected: null, actual }
  const order = compareVersions(actual, expected)
  if (order === null) return { state: 'unversioned', expected, actual }
  if (order === 0) return { state: 'compatible', expected, actual }
  return { state: order < 0 ? 'outdated' : 'newer', expected, actual }
}

/** The sentence the UI and the diagnostic show for a mismatch. */
export function describeHelperMismatch(compatibility: HelperCompatibility): string {
  switch (compatibility.state) {
    case 'outdated':
      return `The network helper is version ${compatibility.actual} and Roar is ${compatibility.expected}. Update the helper from Network > Setup to use transparent interception.`
    case 'newer':
      return `The network helper is version ${compatibility.actual}, newer than Roar ${compatibility.expected}. Update Roar, or reinstall this version's helper from Network > Setup.`
    case 'unversioned':
      return `The network helper reports version "${compatibility.actual}", which is not a release of Roar ${compatibility.expected}. Reinstall it from Network > Setup.`
    default:
      return 'The network helper matches this version of Roar.'
  }
}

/** The helper inside this app, and its packaging-time signing policy. */
export interface BundledHelper {
  binary: string
  policy: string
  version: string
}

/**
 * Where the app carries its `roar-prowl` binary: the packaged resources, or the
 * development build that `npm run prowl:build` writes.
 */
export function prowlBinariesDir(app: { isPackaged: boolean; getAppPath(): string }, resourcesPath: string = process.resourcesPath): string {
  return app.isPackaged ? join(resourcesPath, 'prowl') : join(app.getAppPath(), 'resources', 'prowl', 'bin')
}

/** The helper carried in `resourcesDir` (the app's resources/prowl directory). */
export function bundledHelper(resourcesDir: string, version: string, platform: NodeJS.Platform = process.platform): BundledHelper {
  return {
    binary: join(resourcesDir, platform === 'win32' ? 'roar-prowl.exe' : 'roar-prowl'),
    policy: join(resourcesDir, 'install-policy.json'),
    version
  }
}

/** Whether this platform has a helper and this app actually carries it. */
export async function bundledHelperAvailable(helper: BundledHelper, platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== 'win32' && !HELPER_INSTALL_PATH[platform]) return false
  try {
    await access(helper.binary, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The arguments that install or update the helper for this account. */
export function helperInstallArgs(helper: BundledHelper, platform: NodeJS.Platform, uid: number | null): string[] {
  if (platform === 'win32') return ['install', '--peer-account', WINDOWS_INTERACTIVE_SID, '--policy-file', helper.policy]
  const target = HELPER_INSTALL_PATH[platform]
  if (!target) throw new Error(`The network helper is not available on ${platform}.`)
  const args = ['install', '--copy-to', target, '--policy-file', helper.policy]
  if (uid !== null && uid > 0) args.push('--peer-uid', String(uid))
  return args
}

/** The arguments that place or remove Roar's authority machine-wide. */
export function trustArgs(action: 'install' | 'uninstall', certificatePath: string): string[] {
  return ['trust', action, '--certificate', certificatePath, '--json']
}

/** The person dismissed the elevation prompt. */
export class ElevationCancelledError extends Error {
  constructor() {
    super('The administrator prompt was dismissed, so nothing was changed.')
    this.name = 'ElevationCancelledError'
  }
}

/** The elevated command ran and failed; `output` is what it printed. */
export class ElevatedCommandError extends Error {
  constructor(
    readonly code: number,
    readonly output: string
  ) {
    const lines = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/^exit \d+$/.test(line))
    super(lines.at(-1) ?? `The command failed with exit code ${code}.`)
    this.name = 'ElevatedCommandError'
  }
}

/**
 * Windows' CommandLineToArgvW quoting for one argument: what
 * Start-Process -ArgumentList hands to the elevated process verbatim.
 */
export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let backslashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++
      continue
    }
    if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"'
    } else {
      out += '\\'.repeat(backslashes) + ch
    }
    backslashes = 0
  }
  return out + '\\'.repeat(backslashes * 2) + '"'
}

/**
 * The PowerShell that starts `file` elevated and returns its exit code. The
 * file and the command line travel base64-encoded, so no character in a path
 * is ever interpreted by PowerShell. 1223 is ERROR_CANCELLED: the person
 * dismissed UAC.
 */
export function windowsElevationScript(file: string, args: string[]): string {
  const encode = (value: string): string => Buffer.from(value, 'utf8').toString('base64')
  const decode = (encoded: string): string => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`
  return [
    `$f = ${decode(encode(file))}`,
    `$a = ${decode(encode(args.map(quoteWindowsArg).join(' ')))}`,
    'try {',
    '  $p = Start-Process -FilePath $f -ArgumentList $a -Verb RunAs -Wait -PassThru -WindowStyle Hidden',
    '  exit $p.ExitCode',
    '} catch {',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 1223',
    '}'
  ].join('\n')
}

/** The AppleScript that runs argv[0..] as root after the administrator prompt, every argument quoted by the shell's own rules. */
export const MACOS_ELEVATION_SCRIPT = [
  'on run argv',
  'set cmd to ""',
  'repeat with a in argv',
  'set cmd to cmd & quoted form of (a as text) & " "',
  'end repeat',
  'do shell script cmd with administrator privileges',
  'end run'
]

/** The command that asks for elevation and runs `file args` on this platform. */
export function elevationCommand(platform: NodeJS.Platform, file: string, args: string[]): { file: string; args: string[] } {
  if (platform === 'win32') {
    const root = process.env['SystemRoot'] ?? 'C:\\Windows'
    return {
      file: join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsElevationScript(file, args)]
    }
  }
  if (platform === 'darwin') {
    return { file: '/usr/bin/osascript', args: [...MACOS_ELEVATION_SCRIPT.flatMap((line) => ['-e', line]), file, ...args] }
  }
  return { file: 'pkexec', args: [file, ...args] }
}

/** Whether a finished elevation was the person dismissing the prompt. */
export function elevationCancelled(platform: NodeJS.Platform, code: number, stderr: string): boolean {
  if (platform === 'win32') return code === 1223
  if (platform === 'darwin') return code !== 0 && /\(-128\)/.test(stderr)
  // pkexec: 126 when the dialog was dismissed, 127 when authorization failed.
  return code === 126 || code === 127
}

export interface ElevatedRun {
  platform: NodeJS.Platform
  runner: CommandRunner
  /** The helper to run elevated. */
  binary: string
  args: string[]
  /**
   * Run a copy of the binary from a private directory. Required for an
   * AppImage, whose FUSE mount root cannot read.
   */
  stageBinary?: boolean
  timeoutMs?: number
}

/**
 * Runs the helper elevated and returns what it printed. Its output reaches the
 * app through `--result-file` in a directory this account owns, because no
 * platform's elevation prompt hands the elevated process's output back
 * reliably (UAC never does).
 */
export async function runElevated(run: ElevatedRun): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'roar-elevated-'))
  try {
    const result = join(dir, `result-${randomBytes(6).toString('hex')}.txt`)
    let binary = run.binary
    if (run.stageBinary) {
      binary = join(dir, run.platform === 'win32' ? 'roar-prowl.exe' : 'roar-prowl')
      await copyFile(run.binary, binary)
      await chmod(binary, 0o755)
    }
    const command = elevationCommand(run.platform, binary, ['--result-file', result, ...run.args])
    const outcome = await run.runner.run(command.file, command.args, { timeoutMs: run.timeoutMs ?? ELEVATION_TIMEOUT_MS })
    const output = await readFile(result, 'utf8').catch(() => '')
    if (outcome.code === 0) return output
    if (output === '' && elevationCancelled(run.platform, outcome.code, outcome.stderr)) throw new ElevationCancelledError()
    const exit = /exit (\d+)\s*$/.exec(output)
    throw new ElevatedCommandError(exit ? Number(exit[1]) : outcome.code, output || outcome.stderr || outcome.stdout)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
