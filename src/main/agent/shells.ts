import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import type { Logger } from '../logger'
import { codePageDecoder, mixedDecoder, utf8Decoder, type ByteDecoder } from './encoding'
import type { SpawnSpec } from './process'

export const SHELL_IDS = [
  'powershell',
  'pwsh',
  'cmd',
  'vs-dev-cmd',
  'vs-dev-powershell',
  'bash',
  'zsh',
  'sh',
  'azure-cloud-shell'
] as const
export type ShellId = (typeof SHELL_IDS)[number]

export interface ShellInfo {
  id: ShellId
  /** Human name, e.g. "Developer PowerShell for VS 2022". */
  label: string
  /** Executable (unused for Azure Cloud Shell). */
  path: string
  /** Extra facts worth telling the model (version, flavour). */
  detail?: string
}

/** The Windows limit on one environment variable's value; longer commands go through a file. */
const ENV_COMMAND_LIMIT = 30_000
/** cmd.exe rejects command lines longer than 8191 characters. */
const CMD_LINE_LIMIT = 8000

export const COMMAND_ENV = '__ROAR_COMMAND'
export const COMMAND_FILE_ENV = '__ROAR_COMMAND_FILE'

function execText(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs: number; verbatim?: boolean; decode?: ByteDecoder }
): Promise<string> {
  const decode = options.decode ?? utf8Decoder
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        env: options.env,
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        windowsVerbatimArguments: options.verbatim ?? false,
        encoding: 'buffer'
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}${stderr.length > 0 ? `\n${decode(stderr)}` : ''}`))
        else resolve(decode(stdout))
      }
    )
  })
}

/** The OEM code page, which console-less cmd.exe uses for its built-in commands. */
async function oemCodePage(log: Logger): Promise<number> {
  try {
    const reg = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'reg.exe')
    const output = await execText(reg, ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'], { timeoutMs: 10_000 })
    const value = Number(/OEMCP\s+REG_SZ\s+(\d+)/.exec(output)?.[1])
    if (Number.isInteger(value) && value > 0) return value
  } catch (error) {
    log.warn('Could not read the OEM code page; assuming 437', error)
  }
  return 437
}

/** First match for an executable on PATH (Windows tries PATHEXT). */
export function findOnPath(name: string, pathValue: string | undefined): string | null {
  const extensions = process.platform === 'win32' ? ['', ...(process.env['PATHEXT'] ?? '.EXE;.CMD;.BAT;.COM').split(';')] : ['']
  for (const dir of (pathValue ?? '').split(delimiter)) {
    if (!dir) continue
    for (const extension of extensions) {
      const candidate = join(dir.replace(/^"|"$/g, ''), name + extension.toLowerCase())
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/** Keys Electron sets for itself must not leak into the user's commands. */
function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key.startsWith('ELECTRON_') || key === 'ROAR_USER_DATA') continue
    result[key] = value
  }
  return result
}

function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
}

/**
 * A GUI app on macOS starts with a minimal PATH (no Homebrew, no version
 * managers). The user's login shell is asked for its real environment once,
 * so commands behave as they do in Terminal.
 */
async function loginShellEnv(base: NodeJS.ProcessEnv, log: Logger): Promise<NodeJS.ProcessEnv> {
  const shell = base['SHELL'] && existsSync(base['SHELL']) ? base['SHELL'] : process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  const marker = '__ROAR_ENV_7f3a__'
  try {
    const output = await execText(shell, ['-ilc', `printf '%s' '${marker}'; env -0`], { env: base, timeoutMs: 15_000 })
    const start = output.lastIndexOf(marker)
    if (start === -1) throw new Error('marker missing')
    const env: NodeJS.ProcessEnv = {}
    for (const entry of output.slice(start + marker.length).split('\0')) {
      const equals = entry.indexOf('=')
      if (equals > 0) env[entry.slice(0, equals)] = entry.slice(equals + 1)
    }
    if (!env['PATH']) throw new Error('no PATH')
    // The login shell's own bookkeeping variables are not part of the user's environment.
    for (const key of ['_', 'SHLVL', 'PWD', 'OLDPWD']) delete env[key]
    return { ...base, ...env }
  } catch (error) {
    log.warn(`Could not read the login shell environment from ${shell}; using a default PATH`, error)
    const extra = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin']
    const current = (base['PATH'] ?? '').split(':').filter(Boolean)
    return { ...base, PATH: [...extra.filter((dir) => !current.includes(dir)), ...current].join(':') }
  }
}

interface VisualStudio {
  path: string
  name: string
  version: string
  devCmd: string
}

/** Locates the newest Visual Studio 2022 (any edition, Build Tools included) through vswhere. */
async function findVisualStudio2022(log: Logger): Promise<VisualStudio | null> {
  const vswhere = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (!existsSync(vswhere)) return null
  try {
    const raw = await execText(vswhere, ['-version', '[17.0,18.0)', '-products', '*', '-prerelease', '-format', 'json', '-utf8'], { timeoutMs: 20_000 })
    const instances = JSON.parse(raw) as Array<Record<string, unknown>>
    const usable = instances
      .map((instance) => {
        const path = typeof instance['installationPath'] === 'string' ? instance['installationPath'] : ''
        return {
          path,
          name: typeof instance['displayName'] === 'string' ? instance['displayName'] : 'Visual Studio 2022',
          version: typeof instance['installationVersion'] === 'string' ? instance['installationVersion'] : '',
          devCmd: join(path, 'Common7', 'Tools', 'VsDevCmd.bat'),
          // Full IDE editions before Build Tools when both are installed.
          rank: String(instance['productId'] ?? '').includes('BuildTools') ? 0 : 1
        }
      })
      .filter((instance) => instance.path && existsSync(instance.devCmd))
      .sort((a, b) => b.rank - a.rank || b.version.localeCompare(a.version, undefined, { numeric: true }))
    const best = usable[0]
    return best ? { path: best.path, name: best.name, version: best.version, devCmd: best.devCmd } : null
  } catch (error) {
    log.warn('vswhere failed; Visual Studio developer shells are unavailable', error)
    return null
  }
}

function findGitBash(env: NodeJS.ProcessEnv): string | null {
  const override = env['ROAR_BASH_PATH']
  if (override && existsSync(override)) return override
  const git = findOnPath('git', env[pathKey(env)])
  if (git) {
    // <git>\cmd\git.exe or <git>\bin\git.exe or <git>\mingw64\bin\git.exe
    for (const up of [dirname(dirname(git)), dirname(dirname(dirname(git)))]) {
      const candidate = join(up, 'bin', 'bash.exe')
      if (existsSync(candidate)) return candidate
    }
  }
  const roots = [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)'], env['LOCALAPPDATA'] && join(env['LOCALAPPDATA'], 'Programs')]
  for (const root of roots) {
    if (!root) continue
    const candidate = join(root, 'Git', 'bin', 'bash.exe')
    if (existsSync(candidate)) return candidate
  }
  return null
}

const VS_ARCH: Partial<Record<NodeJS.Architecture, string>> = { x64: 'x64', arm64: 'arm64', ia32: 'x86' }

/**
 * Knows which shells exist on this machine, the environment each runs with,
 * and how to hand a command to it.
 */
export class ShellRegistry {
  private discovery: Promise<ShellInfo[]> | null = null
  private baseEnv: Promise<NodeJS.ProcessEnv> | null = null
  private devEnv: Promise<NodeJS.ProcessEnv> | null = null
  private visualStudio: VisualStudio | null = null
  private cmdDecoder: ByteDecoder = utf8Decoder

  constructor(private readonly log: Logger) {}

  /** The user's environment, with PATH resolved from the login shell on macOS and Linux. */
  environment(): Promise<NodeJS.ProcessEnv> {
    this.baseEnv ??= (async () => {
      const env = cleanEnv(process.env)
      return process.platform === 'win32' ? env : loginShellEnv(env, this.log)
    })()
    return this.baseEnv
  }

  shells(): Promise<ShellInfo[]> {
    this.discovery ??= this.discover().catch((error) => {
      this.discovery = null
      throw error
    })
    return this.discovery
  }

  async defaultShell(): Promise<ShellInfo> {
    const shells = await this.shells()
    const preferred: ShellId[] =
      process.platform === 'win32' ? ['powershell', 'pwsh', 'cmd'] : (await this.environment())['SHELL']?.endsWith('zsh') ? ['zsh', 'bash', 'sh'] : ['bash', 'zsh', 'sh']
    for (const id of preferred) {
      const shell = shells.find((candidate) => candidate.id === id)
      if (shell) return shell
    }
    const local = shells.find((shell) => shell.id !== 'azure-cloud-shell')
    if (!local) throw new Error('No local shell was found on this computer.')
    return local
  }

  private async discover(): Promise<ShellInfo[]> {
    const env = await this.environment()
    const path = env[pathKey(env)]
    const shells: ShellInfo[] = []
    if (process.platform === 'win32') {
      const system = join(env['SystemRoot'] ?? 'C:\\Windows', 'System32')
      const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      if (existsSync(powershell)) shells.push({ id: 'powershell', label: 'Windows PowerShell', path: powershell, detail: 'Windows PowerShell 5.1' })
      const pwsh =
        findOnPath('pwsh', path) ?? [join(env['ProgramFiles'] ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')].find((candidate) => existsSync(candidate))
      if (pwsh) shells.push({ id: 'pwsh', label: 'PowerShell 7', path: pwsh })
      const cmd = env['ComSpec'] && existsSync(env['ComSpec']) ? env['ComSpec'] : join(system, 'cmd.exe')
      const oem = await oemCodePage(this.log)
      this.cmdDecoder = mixedDecoder(codePageDecoder(oem))
      const cmdNote = `built-in commands such as echo and dir print in OEM code page ${oem}; characters it cannot represent show as "?" (use powershell for full Unicode)`
      if (existsSync(cmd)) shells.push({ id: 'cmd', label: 'Command Prompt', path: cmd, detail: cmdNote })

      this.visualStudio = await findVisualStudio2022(this.log)
      if (this.visualStudio && existsSync(cmd)) {
        const detail = `${this.visualStudio.name} ${this.visualStudio.version} at ${this.visualStudio.path}`
        shells.push({ id: 'vs-dev-cmd', label: 'Developer Command Prompt for VS 2022', path: cmd, detail: `${detail}; ${cmdNote}` })
        if (existsSync(powershell)) {
          shells.push({ id: 'vs-dev-powershell', label: 'Developer PowerShell for VS 2022', path: powershell, detail })
        }
      }

      const gitBash = findGitBash(env)
      const wslBash = join(system, 'bash.exe')
      if (gitBash) shells.push({ id: 'bash', label: 'Bash', path: gitBash, detail: `Git Bash (${gitBash})` })
      else if (existsSync(wslBash)) shells.push({ id: 'bash', label: 'Bash', path: wslBash, detail: 'WSL (Windows Subsystem for Linux)' })
    } else {
      for (const [id, label, candidates] of [
        ['zsh', 'Zsh', ['/bin/zsh', '/usr/bin/zsh']],
        ['bash', 'Bash', ['/bin/bash', '/usr/bin/bash']],
        ['sh', 'sh', ['/bin/sh']]
      ] as const) {
        const found = findOnPath(id, path) ?? candidates.find((candidate) => existsSync(candidate))
        if (found) shells.push({ id, label, path: found })
      }
      const pwsh = findOnPath('pwsh', path)
      if (pwsh) {
        shells.push({ id: 'pwsh', label: 'PowerShell 7', path: pwsh })
        // "powershell" means the platform's PowerShell; off Windows that is pwsh.
        shells.push({ id: 'powershell', label: 'PowerShell', path: pwsh, detail: 'PowerShell 7 (pwsh)' })
      }
    }
    shells.push({
      id: 'azure-cloud-shell',
      label: 'Azure Cloud Shell',
      path: '',
      detail: 'Bash in Azure, signed in with the Azure CLI (`az login`) or Azure PowerShell (`Connect-AzAccount`) on this computer'
    })
    this.log.info(`Agent shells: ${shells.map((shell) => shell.id).join(', ')}`)
    return shells
  }

  /**
   * The environment of a VS 2022 developer prompt, captured once by running
   * VsDevCmd.bat and reading `set`. Developer PowerShell (Enter-VsDevShell)
   * imports exactly this environment too.
   */
  private developerEnv(): Promise<NodeJS.ProcessEnv> {
    this.devEnv ??= (async () => {
      const vs = this.visualStudio
      if (!vs) throw new Error('Visual Studio 2022 was not found on this computer.')
      const base = await this.environment()
      const arch = VS_ARCH[process.arch] ?? 'x64'
      const cmd = base['ComSpec'] ?? join(base['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe')
      const line = `/d /s /c ""${vs.devCmd}" -no_logo -arch=${arch} -host_arch=${arch} && set"`
      const output = await execText(cmd, [line], { env: base, timeoutMs: 120_000, verbatim: true, decode: this.cmdDecoder })
      const env: NodeJS.ProcessEnv = {}
      for (const raw of output.split(/\r?\n/)) {
        const equals = raw.indexOf('=')
        // Lines such as "=C:=C:\…" are cmd's per-drive bookkeeping, not variables.
        if (equals > 0) env[raw.slice(0, equals)] = raw.slice(equals + 1)
      }
      if (!env['VSINSTALLDIR'] && !env['VCINSTALLDIR'] && !env['DevEnvDir']) {
        throw new Error(`VsDevCmd.bat did not set up a developer environment:\n${output.slice(-2000)}`)
      }
      return cleanEnv(env)
    })().catch((error) => {
      this.devEnv = null
      throw error
    })
    return this.devEnv
  }

  /**
   * Builds the process invocation that runs `command` in `shell`. `extra` adds
   * environment variables and folders put first on PATH (verification runs
   * checks in CI mode, inside a project's virtual environment).
   */
  async invocation(
    shell: ShellInfo,
    command: string,
    cwd: string,
    extra: { env?: Record<string, string>; pathPrefix?: string[] } = {}
  ): Promise<{ spec: SpawnSpec; cleanup: () => Promise<void> }> {
    let env = shell.id === 'vs-dev-cmd' || shell.id === 'vs-dev-powershell' ? await this.developerEnv() : await this.environment()
    env = { ...env, ...extra.env }
    if (extra.pathPrefix && extra.pathPrefix.length > 0) {
      const key = pathKey(env)
      env[key] = [...extra.pathPrefix, env[key] ?? ''].filter(Boolean).join(delimiter)
    }
    let tempDir: string | null = null
    const cleanup = async (): Promise<void> => {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
    const tempFile = async (name: string, content: string | Buffer): Promise<string> => {
      tempDir ??= await mkdtemp(join(tmpdir(), 'roar-cmd-'))
      const file = join(tempDir, name)
      await writeFile(file, content)
      return file
    }
    /** Hands the command over through the environment, so no shell quoting can mangle it. */
    const passCommand = async (fileName: string): Promise<void> => {
      if (command.length <= ENV_COMMAND_LIMIT) env[COMMAND_ENV] = command
      else env[COMMAND_FILE_ENV] = await tempFile(fileName, command)
    }

    switch (shell.id) {
      case 'powershell':
      case 'pwsh':
      case 'vs-dev-powershell': {
        await passCommand('command.ps1')
        const args = ['-NoLogo', '-NoProfile', '-NonInteractive']
        if (process.platform === 'win32') args.push('-ExecutionPolicy', 'Bypass')
        args.push('-Command', POWERSHELL_WRAPPER)
        return { spec: { file: shell.path, args, cwd, env }, cleanup }
      }
      case 'cmd':
      case 'vs-dev-cmd': {
        // A /c line runs only its first line; multi-line or very long input runs as a batch file.
        if (!/[\r\n]/.test(command) && command.length <= CMD_LINE_LIMIT) {
          return {
            spec: { file: shell.path, args: [`/d /s /c "${command}"`], cwd, env, windowsVerbatimArguments: true, decode: this.cmdDecoder },
            cleanup
          }
        }
        const script = `@echo off\r\n${command.replace(/\r?\n/g, '\r\n')}\r\n`
        const file = await tempFile('command.cmd', script)
        return {
          spec: { file: shell.path, args: [`/d /s /c ""${file}""`], cwd, env, windowsVerbatimArguments: true, decode: this.cmdDecoder },
          cleanup
        }
      }
      case 'bash':
      case 'zsh':
      case 'sh': {
        await passCommand('command.sh')
        if (process.platform === 'win32' && shell.path.toLowerCase().endsWith('\\system32\\bash.exe')) {
          // WSL only forwards variables listed in WSLENV; /p translates the file path.
          const forwarded = `${COMMAND_ENV}/u:${COMMAND_FILE_ENV}/pu`
          env['WSLENV'] = env['WSLENV'] ? `${env['WSLENV']}:${forwarded}` : forwarded
        }
        return { spec: { file: shell.path, args: ['-c', POSIX_WRAPPER], cwd, env }, cleanup }
      }
      case 'azure-cloud-shell':
        throw new Error('Azure Cloud Shell runs remotely and has no local invocation.')
    }
  }

  home(): string {
    return homedir()
  }
}

/**
 * Runs the command in the global scope (so it behaves like typing it at a
 * prompt) and turns the result of its last statement into the exit code:
 * a failing native program keeps its own code, a failing cmdlet gives 1.
 * Progress bars are silenced, since off a console they arrive as CLIXML noise.
 */
const POWERSHELL_WRAPPER = [
  "$ProgressPreference = 'SilentlyContinue'",
  'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding } catch { }',
  `$__roarCommand = if ($env:${COMMAND_FILE_ENV}) { [System.IO.File]::ReadAllText($env:${COMMAND_FILE_ENV}) } else { $env:${COMMAND_ENV} }`,
  `Remove-Item Env:${COMMAND_ENV}, Env:${COMMAND_FILE_ENV} -ErrorAction SilentlyContinue`,
  'try { $null = [scriptblock]::Create($__roarCommand) } catch { $__roarError = $_.Exception; if ($__roarError.InnerException) { $__roarError = $__roarError.InnerException }; [Console]::Error.WriteLine($__roarError.Message); exit 1 }',
  '$global:LASTEXITCODE = 0',
  '$global:__roarOk = $true',
  ". ([scriptblock]::Create($__roarCommand + [Environment]::NewLine + '$global:__roarOk = $?'))",
  'if ($global:__roarOk) { exit 0 }',
  'if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }',
  'exit 1'
].join('\n')

/** Evaluates the command in the shell itself, so its exit status is the command's own. */
const POSIX_WRAPPER = [
  `if [ -n "\${${COMMAND_FILE_ENV}:-}" ]; then __roar_command=$(cat -- "$${COMMAND_FILE_ENV}"); else __roar_command=$${COMMAND_ENV}; fi`,
  `unset ${COMMAND_ENV} ${COMMAND_FILE_ENV}`,
  'eval "$__roar_command"'
].join('\n')
