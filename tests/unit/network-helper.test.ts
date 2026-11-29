import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  ElevatedCommandError,
  ElevationCancelledError,
  bundledHelper,
  compareVersions,
  describeHelperMismatch,
  elevationCancelled,
  elevationCommand,
  helperCompatibility,
  helperInstallArgs,
  quoteWindowsArg,
  runElevated,
  trustArgs,
  windowsElevationScript
} from '../../src/main/network/engine/helper'
import type { CommandRunner } from '../../src/main/network/certificates'

describe('helper versions', () => {
  it('orders semantic versions, pre-releases below their release', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('1.2.3', '1.10.0')).toBeLessThan(0)
    expect(compareVersions('2.0.0', '1.99.99')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0-beta.2', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBeGreaterThan(0)
    expect(compareVersions('v1.0.0+build.7', '1.0.0')).toBe(0)
    expect(compareVersions('dev', '1.0.0')).toBeNull()
  })

  it('classifies a helper against the version the app expects', () => {
    expect(helperCompatibility('1.4.0', '1.4.0').state).toBe('compatible')
    expect(helperCompatibility('1.4.0', '1.3.9').state).toBe('outdated')
    expect(helperCompatibility('1.4.0', '1.5.0').state).toBe('newer')
    expect(helperCompatibility('1.4.0', 'dev').state).toBe('unversioned')
    // No policy (a development build): whatever answers is accepted.
    expect(helperCompatibility(undefined, 'dev')).toEqual({ state: 'compatible', expected: null, actual: 'dev' })
    expect(describeHelperMismatch(helperCompatibility('1.4.0', '1.3.9'))).toMatch(/version 1\.3\.9 and Roar is 1\.4\.0.*Update the helper/)
  })
})

describe('helper install and trust arguments', () => {
  const helper = bundledHelper('/app/resources/prowl', '1.4.0', 'linux')

  it('admits every interactive account on Windows, from the install directory', () => {
    const windows = bundledHelper('C:\\Program Files\\Roar\\resources\\prowl', '1.4.0', 'win32')
    expect(windows.binary).toBe(join('C:\\Program Files\\Roar\\resources\\prowl', 'roar-prowl.exe'))
    expect(helperInstallArgs(windows, 'win32', null)).toEqual(['install', '--peer-account', 'S-1-5-4', '--policy-file', windows.policy])
  })

  it('copies the helper to the platform location and admits this account on macOS and Linux', () => {
    expect(helperInstallArgs(helper, 'linux', 1000)).toEqual(['install', '--copy-to', '/usr/lib/roar/roar-prowl', '--policy-file', helper.policy, '--peer-uid', '1000'])
    expect(helperInstallArgs(helper, 'darwin', 501)).toEqual([
      'install',
      '--copy-to',
      '/Library/PrivilegedHelperTools/app.roar.prowl',
      '--policy-file',
      helper.policy,
      '--peer-uid',
      '501'
    ])
    // Root is never named as a peer: the helper admits root by itself.
    expect(helperInstallArgs(helper, 'linux', 0)).not.toContain('--peer-uid')
    expect(() => helperInstallArgs(helper, 'freebsd', 1000)).toThrow(/not available on freebsd/)
  })

  it('asks for JSON from the trust command', () => {
    expect(trustArgs('install', '/ca.pem')).toEqual(['trust', 'install', '--certificate', '/ca.pem', '--json'])
  })
})

describe('elevation', () => {
  const awkward = ['plain', 'with space', 'quote"inside', 'trailing\\', 'C:\\Program Files\\Roar\\x.json', '', 'tab\there', '\\\\server\\share\\"x"']

  it('quotes arguments the way Windows splits them back', () => {
    // Windows' own parser: node on Windows builds argv with the MSVCRT rules
    // that CommandLineToArgvW implements.
    if (process.platform !== 'win32') return
    const line = awkward.map(quoteWindowsArg).join(' ')
    // windowsVerbatimArguments: node joins these with spaces and adds no quoting
    // of its own, so the child sees exactly the line quoteWindowsArg built.
    // The executable's own path is quoted through argv0, which verbatim mode
    // would otherwise leave split at its space.
    const result = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', line], {
      argv0: `"${process.execPath}"`,
      windowsVerbatimArguments: true,
      encoding: 'utf8'
    })
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(awkward)
  })

  it('hands PowerShell the file and command line base64-encoded, decoding to exactly what was given', () => {
    const file = "C:\\Users\\o'brien $env:x\\roar-prowl.exe"
    const script = windowsElevationScript(file, ['install', '--policy-file', 'C:\\a b\\p.json'])
    // Nothing from the path appears in the script as code.
    expect(script).not.toContain("o'brien")
    expect(script).not.toContain('$env:x')
    expect(script).toContain('-Verb RunAs')
    if (process.platform !== 'win32') return
    const probe = script.replace(/try \{[\s\S]*$/, 'Write-Output $f; Write-Output $a')
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    const [decodedFile, decodedArgs] = result.stdout.trim().split(/\r?\n/)
    expect(decodedFile).toBe(file)
    expect(decodedArgs).toBe('install --policy-file "C:\\a b\\p.json"')
  })

  it('passes each argument to the macOS shell through quoted form', () => {
    const command = elevationCommand('darwin', '/Applications/Roar.app/Contents/Resources/prowl/roar-prowl', ['install', "it's"])
    expect(command.file).toBe('/usr/bin/osascript')
    expect(command.args.filter((arg) => arg === '-e').length).toBeGreaterThan(0)
    expect(command.args).toContain('set cmd to cmd & quoted form of (a as text) & " "')
    expect(command.args).toContain('do shell script cmd with administrator privileges')
    expect(command.args.slice(-3)).toEqual(['/Applications/Roar.app/Contents/Resources/prowl/roar-prowl', 'install', "it's"])
    expect(elevationCommand('linux', '/tmp/x/roar-prowl', ['install'])).toEqual({ file: 'pkexec', args: ['/tmp/x/roar-prowl', 'install'] })
  })

  it('recognises a dismissed prompt on each platform', () => {
    expect(elevationCancelled('win32', 1223, '')).toBe(true)
    expect(elevationCancelled('win32', 1, '')).toBe(false)
    expect(elevationCancelled('darwin', 1, 'execution error: User canceled. (-128)')).toBe(true)
    expect(elevationCancelled('darwin', 1, 'execution error: failed (1)')).toBe(false)
    expect(elevationCancelled('linux', 126, '')).toBe(true)
    expect(elevationCancelled('linux', 127, '')).toBe(true)
    expect(elevationCancelled('linux', 1, '')).toBe(false)
  })

  /** A runner that plays the elevated helper: it writes the result file the arguments name. */
  function fakeElevation(code: number, output: string | null, stderr = ''): CommandRunner & { calls: Array<{ file: string; args: string[] }> } {
    const calls: Array<{ file: string; args: string[] }> = []
    return {
      calls,
      async run(file, args) {
        calls.push({ file, args })
        const index = args.indexOf('--result-file')
        if (output !== null && index >= 0) await writeFile(args[index + 1]!, output)
        return { code, stdout: '', stderr }
      }
    }
  }

  it('returns what the elevated helper printed', async () => {
    const runner = fakeElevation(0, 'Installed RoarProwl.\nexit 0\n')
    const output = await runElevated({ platform: 'linux', runner, binary: '/usr/bin/true', args: ['install'] })
    expect(output).toContain('Installed RoarProwl.')
    expect(runner.calls[0]!.file).toBe('pkexec')
    expect(runner.calls[0]!.args.slice(1, 3)).toEqual(['--result-file', expect.stringContaining('result-')])
  })

  it('reports the helper’s own failure, not the elevation wrapper’s', async () => {
    const runner = fakeElevation(1, 'roar-prowl install: the binary to install is not readable\nexit 1\n')
    const failure = await runElevated({ platform: 'linux', runner, binary: '/usr/bin/true', args: ['install'] }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ElevatedCommandError)
    expect((failure as ElevatedCommandError).code).toBe(1)
    expect((failure as Error).message).toBe('roar-prowl install: the binary to install is not readable')
  })

  it('distinguishes a dismissed prompt, which ran nothing', async () => {
    const runner = fakeElevation(126, null)
    await expect(runElevated({ platform: 'linux', runner, binary: '/usr/bin/true', args: ['install'] })).rejects.toBeInstanceOf(ElevationCancelledError)
  })

  it('stages a private copy of the binary when asked (an AppImage)', async () => {
    const runner = fakeElevation(0, 'exit 0\n')
    await runElevated({ platform: 'linux', runner, binary: process.execPath, args: ['version'], stageBinary: true })
    const staged = runner.calls[0]!.args[0]!
    expect(staged).not.toBe(process.execPath)
    expect(staged).toMatch(/roar-elevated-.*roar-prowl$/)
  })
})
