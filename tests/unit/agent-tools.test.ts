import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentRuntime, type ToolOutcome } from '../../src/main/agent'
import { resolvePath } from '../../src/main/agent/files'
import type { ShellId, ShellInfo } from '../../src/main/agent/shells'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const isWindows = process.platform === 'win32'

let runtime: AgentRuntime
let work: string
let shells: ShellInfo[]
const never = new AbortController().signal

beforeAll(async () => {
  runtime = new AgentRuntime(silent, globalThis.fetch)
  work = await mkdtemp(join(tmpdir(), 'roar tools ü-'))
  shells = await runtime.shells.shells()
})
afterAll(async () => {
  runtime.dispose()
  await rm(work, { recursive: true, force: true })
})

let counter = 0
function call(name: string, input: Record<string, unknown>, signal = never): Promise<ToolOutcome> {
  return runtime.execute({ id: `t${++counter}`, name, input }, { cwd: work, signal })
}

describe('paths', () => {
  it('resolves relative, home and absolute paths', () => {
    expect(resolvePath('a/b.txt', work)).toBe(join(work, 'a', 'b.txt'))
    expect(resolvePath('~', work)).toBe(homedir())
    expect(resolvePath('~/x', work)).toBe(join(homedir(), 'x'))
    expect(resolvePath(`"${join(work, 'q.txt')}"`, work)).toBe(join(work, 'q.txt'))
  })

  it.runIf(isWindows)('maps Git Bash and WSL drive paths on Windows', () => {
    expect(resolvePath('/c/Users/someone/file.txt', work)).toBe('C:\\Users\\someone\\file.txt')
    expect(resolvePath('/mnt/d/data', work)).toBe('D:\\data')
    expect(resolvePath('/c', work)).toBe('C:\\')
    expect(resolvePath('C:/Windows/System32', work)).toBe('C:\\Windows\\System32')
  })
})

describe('file tools', () => {
  it('writes, reads with line numbers, and pages through long files', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')
    expect((await call('write_file', { path: 'deep/new/dir/file.txt', content: lines })).output).toMatch(/^Created .*file\.txt \(30 lines/)
    const page = await call('read_file', { path: 'deep/new/dir/file.txt', offset: 10, limit: 3 })
    expect(page.output).toBe('    10\tline 10\n    11\tline 11\n    12\tline 12\n\n(More lines follow. Read again with offset=13 to continue.)')
    expect((await call('write_file', { path: 'deep/new/dir/file.txt', content: 'x' })).output).toMatch(/^Overwrote/)
  })

  it('reads files anywhere by absolute path, and reports directories, binaries and missing files', async () => {
    const absolute = join(work, 'abs.txt')
    await writeFile(absolute, '\uFEFFhello\r\nworld\r\n')
    expect((await call('read_file', { path: absolute })).output).toBe('     1\thello\n     2\tworld')
    await writeFile(join(work, 'bin.dat'), Buffer.from([1, 2, 0, 3]))
    expect((await call('read_file', { path: 'bin.dat' })).output).toContain('binary file')
    expect(await call('read_file', { path: '.' })).toMatchObject({ isError: true })
    expect(await call('read_file', { path: 'nope.txt' })).toMatchObject({ isError: true, output: expect.stringContaining('does not exist') })
  })

  it('edits exactly, keeps $ patterns literal, and handles CRLF files', async () => {
    await writeFile(join(work, 'edit.txt'), 'one\r\ntwo\r\nthree\r\ntwo\r\n')
    expect(await call('edit_file', { path: 'edit.txt', old_string: 'two', new_string: 'TWO' })).toMatchObject({
      isError: true,
      output: expect.stringContaining('occurs 2 times')
    })
    expect(await call('edit_file', { path: 'edit.txt', old_string: 'absent', new_string: 'x' })).toMatchObject({ isError: true })
    const multiLine = await call('edit_file', { path: 'edit.txt', old_string: 'one\ntwo', new_string: 'uno $& $1\ndos' })
    expect(multiLine.isError).toBe(false)
    expect(await readFile(join(work, 'edit.txt'), 'utf8')).toBe('uno $& $1\r\ndos\r\nthree\r\ntwo\r\n')
    await call('edit_file', { path: 'edit.txt', old_string: 'o', new_string: '0', replace_all: true })
    expect(await readFile(join(work, 'edit.txt'), 'utf8')).toBe('un0 $& $1\r\nd0s\r\nthree\r\ntw0\r\n')
    expect((await call('edit_file', { path: 'created/by-edit.txt', old_string: '', new_string: 'fresh' })).isError).toBe(false)
    expect(await readFile(join(work, 'created', 'by-edit.txt'), 'utf8')).toBe('fresh')
  })

  it('lists directories, globs by modification time, and greps', async () => {
    const root = join(work, 'tree')
    await mkdir(join(root, 'src', 'nested'), { recursive: true })
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(root, 'src', 'a.ts'), 'export const value = 1\n// TODO: first\n')
    await writeFile(join(root, 'src', 'nested', 'b.ts'), 'const todo = "todo"\nexport {}\n')
    await writeFile(join(root, 'src', 'c.md'), 'TODO in markdown\n')
    await writeFile(join(root, 'node_modules', 'pkg', 'index.ts'), 'TODO hidden\n')
    await utimes(join(root, 'src', 'a.ts'), new Date(2020, 0, 1), new Date(2020, 0, 1))

    const listing = await call('list_directory', { path: root })
    expect(listing.output.split('\n').slice(1)).toEqual(['node_modules/', 'src/'])

    const globbed = await call('glob', { pattern: '**/*.ts', path: root })
    expect(globbed.output.split('\n')).toEqual([join(root, 'src', 'nested', 'b.ts'), join(root, 'src', 'a.ts')])
    const absolute = await call('glob', { pattern: `${root.replace(/\\/g, '/')}/src/*.md` })
    expect(absolute.output).toBe(join(root, 'src', 'c.md'))
    expect((await call('glob', { pattern: 'node_modules/**/*.ts', path: root })).output).toBe(join(root, 'node_modules', 'pkg', 'index.ts'))

    const files = await call('grep', { pattern: 'TODO', path: root })
    expect(files.output.split('\n')).toEqual(['2 files', join(root, 'src', 'a.ts'), join(root, 'src', 'c.md')])
    const content = await call('grep', { pattern: 'todo', path: root, case_insensitive: true, output_mode: 'content', glob: '*.ts' })
    expect(content.output.split('\n').sort()).toEqual([`${join(root, 'src', 'a.ts')}:2:// TODO: first`, `${join(root, 'src', 'nested', 'b.ts')}:1:const todo = "todo"`].sort())
    const counted = await call('grep', { pattern: 'o', path: join(root, 'src', 'nested', 'b.ts'), output_mode: 'count' })
    expect(counted.output).toBe(`1 file\n${join(root, 'src', 'nested', 'b.ts')}:2`)
    const context = await call('grep', { pattern: 'first', path: join(root, 'src', 'a.ts'), output_mode: 'content', context: 1 })
    expect(context.output).toBe(`${join(root, 'src', 'a.ts')}-1-export const value = 1\n${join(root, 'src', 'a.ts')}:2:// TODO: first`)
    expect(await call('grep', { pattern: '(unclosed', path: root })).toMatchObject({ isError: true })
  })

  it('reports bad arguments and unknown tools to the model', async () => {
    expect(await call('read_file', {})).toMatchObject({ isError: true, output: expect.stringContaining('path') })
    expect(await call('no_such_tool', {})).toMatchObject({ isError: true })
    const invalid = await runtime.execute({ id: 'x', name: 'read_file', input: {}, invalidArguments: '{"path":' }, { cwd: work, signal: never })
    expect(invalid).toMatchObject({ isError: true, output: expect.stringContaining('not a valid JSON object') })
  })
})

describe('shell discovery', () => {
  it('finds the platform shells and offers only those in the tool schema', async () => {
    const ids = shells.map((shell) => shell.id)
    if (isWindows) expect(ids).toEqual(expect.arrayContaining(['powershell', 'cmd']))
    else expect(ids).toEqual(expect.arrayContaining(['bash', 'sh']))
    expect(ids).toContain('azure-cloud-shell')
    const runCommand = (await runtime.definitions()).find((tool) => tool.name === 'run_command')!
    const shellProperty = (runCommand.parameters['properties'] as Record<string, { enum: string[] }>)['shell']!
    expect(shellProperty.enum).toEqual(ids)
    const prompt = await runtime.systemPrompt(work)
    expect(prompt).toContain(`Working directory: ${work}`)
    for (const id of ids) expect(prompt).toContain(`- ${id}`)
  })

  it('rejects a shell that is not installed', async () => {
    const missing = (['zsh', 'cmd'] as ShellId[]).find((id) => !shells.some((shell) => shell.id === id)) ?? 'fish'
    expect(await call('run_command', { command: 'echo hi', shell: missing })).toMatchObject({ isError: true, output: expect.stringContaining('not available') })
  })
})

interface ShellCase {
  unicode: string
  exit: string
  multiLine: string
  stderr: string
  cwd: string
}

const CASES: Partial<Record<ShellId, ShellCase>> = {
  powershell: {
    unicode: "Write-Output 'héllo ✓ 日本'",
    // An explicit extension on Windows: PowerShell prefers PATH scripts over
    // applications, so a bare `cmd` can resolve to a shim (such as an nvm one)
    // before System32's cmd.exe. cmd.exe tests the native exit code, which the
    // wrapper propagates through LASTEXITCODE. On Linux and macOS the same
    // shell id resolves to pwsh, where cmd.exe does not exist, so the exit is
    // taken from PowerShell's own `exit`.
    exit: isWindows ? 'cmd.exe /c exit 7' : 'exit 7',
    multiLine: "$items = 1..3\nforeach ($item in $items) {\n  Write-Output \"item $item\"\n}",
    stderr: '[Console]::Error.WriteLine("to stderr")',
    cwd: '(Get-Location).Path'
  },
  pwsh: {
    unicode: "Write-Output 'héllo ✓ 日本'",
    exit: 'exit 7',
    multiLine: "$items = 1..3\nforeach ($item in $items) {\n  Write-Output \"item $item\"\n}",
    stderr: '[Console]::Error.WriteLine("to stderr")',
    cwd: '(Get-Location).Path'
  },
  cmd: {
    // Console-less cmd prints built-ins in the OEM code page; these characters exist in 437 and 850.
    unicode: 'echo héllo wörld',
    exit: 'exit /b 7',
    multiLine: 'for %%i in (1 2 3) do (\n  echo item %%i\n)',
    stderr: 'echo to stderr 1>&2',
    cwd: 'cd'
  },
  bash: {
    unicode: "echo 'héllo ✓ 日本'",
    exit: 'exit 7',
    multiLine: 'for i in 1 2 3; do\n  echo "item $i"\ndone',
    stderr: 'echo "to stderr" >&2',
    cwd: 'pwd -W 2>/dev/null || pwd'
  },
  zsh: { unicode: "echo 'héllo ✓ 日本'", exit: 'exit 7', multiLine: 'for i in 1 2 3; do\n  echo "item $i"\ndone', stderr: 'echo "to stderr" >&2', cwd: 'pwd' },
  sh: { unicode: "echo 'héllo ✓ 日本'", exit: 'exit 7', multiLine: 'for i in 1 2 3; do\n  echo "item $i"\ndone', stderr: 'echo "to stderr" >&2', cwd: 'pwd' }
}
CASES['vs-dev-cmd'] = CASES.cmd
CASES['vs-dev-powershell'] = CASES.powershell

const body = (outcome: ToolOutcome): string => outcome.output.replace(/\n\n\[[^\]]+\]$/, '')

describe('run_command in every local shell', () => {
  const ids = Object.keys(CASES) as ShellId[]
  it.each(ids)('%s: unicode, exit codes, multi-line scripts, stderr and cwd', async (id) => {
    const shell = shells.find((candidate) => candidate.id === id)
    if (!shell) return // Not installed on this machine.
    const cases = CASES[id]!
    const run = (command: string, extra: Record<string, unknown> = {}): Promise<ToolOutcome> =>
      call('run_command', { command, shell: id, timeout_ms: 120_000, ...extra })

    const unicode = await run(cases.unicode)
    expect(body(unicode)).toBe(id === 'cmd' || id === 'vs-dev-cmd' ? 'héllo wörld' : 'héllo ✓ 日本')
    expect(unicode.output).toMatch(new RegExp(`\\[${id} · exit code 0 · `))

    const failed = await run(cases.exit)
    expect(failed.isError).toBe(true)
    expect(failed.output).toContain('exit code 7')

    expect(body(await run(cases.multiLine)).split('\n')).toEqual(['item 1', 'item 2', 'item 3'])
    expect(body(await run(cases.stderr))).toBe('to stderr')

    const sub = join(work, `cwd-${id}`)
    await mkdir(sub, { recursive: true })
    const where = body(await run(cases.cwd, { cwd: sub }))
    expect(where.replace(/\//g, '\\').toLowerCase()).toBe((isWindows && shell.detail?.startsWith('WSL') ? where : sub).replace(/\//g, '\\').toLowerCase())
  }, 240_000)

  it.runIf(isWindows)('powershell: failing cmdlets and syntax errors exit 1; quoting survives', async () => {
    const missing = await call('run_command', { command: "Get-Item 'C:/definitely/missing/path'", shell: 'powershell' })
    expect(missing.output).toContain('exit code 1')
    const syntax = await call('run_command', { command: 'if (', shell: 'powershell' })
    expect(syntax.output).toContain('exit code 1')
    const quoting = await call('run_command', { command: `Write-Output "a 'b' \`"c\`" \\d\\ $([char]36)env"`, shell: 'powershell' })
    expect(body(quoting)).toBe(`a 'b' "c" \\d\\ $env`)
  }, 120_000)

  it.runIf(isWindows)('cmd: variables expand in one-line commands', async () => {
    const out = await call('run_command', { command: 'echo %OS% & echo "quoted & safe"', shell: 'cmd' })
    expect(body(out)).toBe('Windows_NT \n"quoted & safe"')
  })

  it.runIf(isWindows)('cmd: decodes built-in (OEM) and program (UTF-8) output in the same run', async () => {
    const out = await call('run_command', {
      command: `echo café & "${process.execPath}" -e "process.stdout.write(String.fromCodePoint(26085, 26412, 32, 10003))"`,
      shell: 'cmd'
    })
    expect(body(out)).toBe('café \n日本 ✓')
  })

  it('passes commands longer than the environment limit through a file', async () => {
    const id: ShellId = isWindows ? 'powershell' : 'sh'
    const long = `${isWindows ? '$x = ' : 'x='}'${'a'.repeat(40_000)}'\n${isWindows ? 'Write-Output $x.Length' : 'echo ${#x}'}`
    expect(body(await call('run_command', { command: long, shell: id }))).toBe('40000')
  }, 60_000)

  it.runIf(isWindows)('developer shells have the VS 2022 toolchain on PATH', async () => {
    for (const id of ['vs-dev-cmd', 'vs-dev-powershell'] as const) {
      if (!shells.some((shell) => shell.id === id)) continue
      const command = id === 'vs-dev-cmd' ? 'where cl.exe && echo %VSINSTALLDIR%' : '(Get-Command cl.exe).Source; $env:VisualStudioVersion'
      const out = await call('run_command', { command, shell: id })
      expect(out.isError).toBe(false)
      expect(body(out)).toMatch(/cl\.exe/i)
      if (id === 'vs-dev-powershell') expect(body(out)).toContain('17.0')
    }
  }, 240_000)
})

describe('timeouts, stopping and background commands', () => {
  const sleep = (seconds: number): string => (isWindows ? `Start-Sleep -Seconds ${seconds}` : `sleep ${seconds}`)

  it('stops a command at its timeout, child processes included', async () => {
    const marker = join(work, 'survived.txt')
    const command = isWindows
      ? `Start-Process -NoNewWindow -FilePath powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep 4; Set-Content -Path ''${marker}'' -Value x'; Start-Sleep -Seconds 30`
      : `(sleep 4; echo x > '${marker}') & sleep 30`
    const started = Date.now()
    const outcome = await call('run_command', { command, timeout_ms: 1500 })
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(outcome).toMatchObject({ isError: true, output: expect.stringContaining('timed out after 1.5 s') })
    await new Promise((resolve) => setTimeout(resolve, 5000))
    await expect(readFile(marker, 'utf8')).rejects.toThrow()
  }, 30_000)

  it('stops when the run is aborted', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 700)
    const outcome = await call('run_command', { command: sleep(30) }, controller.signal)
    expect(outcome.output).toContain('stopped by the user')
  }, 20_000)

  it('runs background commands, streams their output, and stops them', async () => {
    const command = isWindows ? "1..1000 | ForEach-Object { Write-Output \"tick $_\"; Start-Sleep -Milliseconds 200 }" : 'i=0; while true; do i=$((i+1)); echo "tick $i"; sleep 0.2; done'
    const started = await call('run_command', { command, background: true })
    const id = /as (bg\d+)/.exec(started.output)?.[1]
    expect(id).toBeDefined()
    const first = await call('command_output', { id, wait_ms: 15_000 })
    expect(first.output).toMatch(/tick 1/)
    expect(first.output).toContain('running')
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const later = await call('command_output', { id })
    expect(later.output).not.toMatch(/tick 1\n/)
    expect(later.output).toMatch(/tick \d+/)
    const stopped = await call('stop_command', { id })
    expect(stopped.output).toContain(`Stopped ${id}`)
    expect((await call('command_output', { id })).output).not.toContain('running')
    expect(await call('command_output', { id: 'bg999' })).toMatchObject({ isError: true })
  }, 60_000)

  it('reports background exit codes', async () => {
    const started = await call('run_command', { command: isWindows ? 'Write-Output done; exit 3' : 'echo done; exit 3', background: true })
    const id = /as (bg\d+)/.exec(started.output)![1]
    const finished = await call('command_output', { id, wait_ms: 30_000 })
    let output = finished.output
    for (let attempt = 0; attempt < 20 && output.includes('running'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      output = (await call('command_output', { id })).output
    }
    expect(output).toContain('finished with exit code 3')
  }, 60_000)

  it('redacts credential-shaped values in a background command\'s output', async () => {
    const started = await call('run_command', { command: 'echo "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789"', background: true })
    const id = /as (bg\d+)/.exec(started.output)![1]
    const first = await call('command_output', { id, wait_ms: 30_000 })
    expect(first.output).toContain('[REDACTED GITHUB TOKEN]')
    expect(first.output).not.toContain('ghp_abcdefghijklmnop')
    // Wait for the process to exit: until it does, its working directory stays
    // open and the suite's temp folder cannot be removed on Windows.
    let seen = first
    for (let attempt = 0; attempt < 20 && seen.output.includes('running'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      seen = await call('command_output', { id })
    }
    expect(seen.output).not.toContain('running')
  }, 60_000)
})
