import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { CloudShell, cloudShellLine, parseCloudShellOutput, stripAnsi, type SocketLike } from '../../src/main/agent/cloudshell'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const never = new AbortController().signal

/** A bash to stand in for the remote one: Git Bash on Windows, /bin/bash elsewhere. */
const BASH = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash'
const hasBash = existsSync(BASH)

describe('Cloud Shell framing', () => {
  it('strips terminal escape sequences', () => {
    expect(stripAnsi('\u001b[1;32muser@Azure\u001b[0m:\u001b[1;34m~\u001b[0m$ \u001b]0;title\u0007ok')).toBe('user@Azure:~$ ok')
  })

  it('finds the output between the markers and ignores the echoed command line', () => {
    const line = cloudShellLine('ls', 'abc123')
    const transcript = `${line}\n\r\n__ROAR_B_abc123__\r\nfile1\r\nfile2\r\n\r\n__ROAR_E_abc123_0__\r\n\u001b[1;32muser@Azure\u001b[0m:~$ `
    expect(parseCloudShellOutput(transcript, 'abc123')).toEqual({ output: 'file1\nfile2\n', exitCode: 0 })
    // The echo alone never looks like a finished command.
    expect(parseCloudShellOutput(line, 'abc123')).toBeNull()
  })
})

/**
 * Plays Cloud Shell's terminal: everything sent is echoed back with escape
 * codes (as readline would) and executed by a real bash.
 */
class BashSocket implements SocketLike {
  binaryType = 'blob'
  readyState = 0
  sent: string[] = []
  private readonly listeners: Record<string, Array<(event: { data?: unknown }) => void>> = {}
  private readonly bash: ChildProcess

  constructor(readonly url: string) {
    this.bash = spawn(BASH, ['--norc', '--noprofile'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const forward = (chunk: Buffer): void => {
      // Delivered as binary frames, split at arbitrary points.
      const bytes = new Uint8Array(chunk)
      const middle = Math.floor(bytes.length / 2)
      for (const part of [bytes.slice(0, middle), bytes.slice(middle)]) if (part.length > 0) this.emit('message', { data: part.buffer })
    }
    this.bash.stdout!.on('data', forward)
    this.bash.stderr!.on('data', forward)
    setTimeout(() => {
      this.readyState = 1
      this.emit('message', { data: 'Requesting a Cloud Shell.\u001b[32mSucceeded.\u001b[0m\r\nuser@Azure:~$ ' })
      this.emit('open', {})
    }, 20)
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    ;(this.listeners[type] ??= []).push(listener)
  }

  private emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners[type] ?? []) listener(event)
  }

  send(data: string): void {
    this.sent.push(data)
    if (data === '\u0003') {
      this.bash.kill()
      return
    }
    this.emit('message', { data: `\u001b[?2004h${data.replace(/\r$/, '')}\u001b[K\r\n` })
    this.bash.stdin!.write(`${data.replace(/\r$/, '')}\n`)
  }

  close(): void {
    this.readyState = 3
    this.bash.kill()
    this.emit('close', {})
  }
}

interface ArmCall {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
}

function fakeArm(options: { settings?: number; terminalFailures?: number } = {}): { fetch: typeof fetch; calls: ArmCall[] } {
  const calls: ArmCall[] = []
  let failures = options.terminalFailures ?? 0
  const respond = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]))
    calls.push({ method: init?.method ?? 'GET', url, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (url.includes('/userSettings/cloudconsole')) {
      if (options.settings === 404) return respond(404, { error: { message: 'not found' } })
      return respond(200, { properties: { preferredLocation: 'westeurope', preferredShellType: 'bash' } })
    }
    if (url.includes('/consoles/default')) return respond(200, { properties: { provisioningState: 'Succeeded', uri: 'https://ux.console.azure.com/providers/Microsoft.Portal/consoles/abc' } })
    if (url.includes('/terminals?')) {
      if (failures > 0) {
        failures--
        return respond(503, { error: { code: 'ServiceUnavailable', message: 'starting' } })
      }
      return respond(200, { id: 'term1', socketUri: 'wss://ux.console.azure.com/abc/terminals/term1' })
    }
    return respond(404, {})
  }) as typeof fetch
  return { fetch: fakeFetch, calls }
}

let shell: CloudShell | null = null
afterEach(() => {
  shell?.close()
  shell = null
})

describe.runIf(hasBash)('Cloud Shell session', () => {
  it('provisions a console, opens a terminal, and runs commands with exit codes', async () => {
    const arm = fakeArm({ terminalFailures: 1 })
    const sockets: BashSocket[] = []
    let tokenCalls = 0
    shell = new CloudShell(
      async () => {
        tokenCalls++
        return { token: 'arm-token', expiresAt: Date.now() + 3_600_000 }
      },
      arm.fetch,
      (url) => {
        const socket = new BashSocket(url)
        sockets.push(socket)
        return socket
      },
      silent
    )

    const tricky = `echo "it's \\"quoted\\" \\$HOME-literal"; printf '%s\\n' 'line two' 日本`
    const first = await shell.run(tricky, 20_000, never)
    expect(first).toEqual({ output: 'it\'s "quoted" $HOME-literal\nline two\n日本\n', exitCode: 0, timedOut: false, aborted: false })

    // State persists across commands in the one session.
    await shell.run('cd /tmp && export ROAR_X=42', 20_000, never)
    const second = await shell.run('echo "$ROAR_X in $(pwd)"; exit_code() { return 3; }; exit_code', 20_000, never)
    expect(second.output.trim()).toBe('42 in /tmp')
    expect(second.exitCode).toBe(3)

    const multiLine = await shell.run('for i in 1 2; do\n  echo "n$i"\ndone', 20_000, never)
    expect(multiLine.output).toBe('n1\nn2\n')

    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.url).toBe('wss://ux.console.azure.com/abc/terminals/term1')
    expect(tokenCalls).toBe(1)

    const put = arm.calls.find((call) => call.method === 'PUT')!
    expect(put.url).toBe('https://management.azure.com/providers/Microsoft.Portal/consoles/default?api-version=2023-02-01-preview')
    expect(put.body).toEqual({ properties: { osType: 'linux' } })
    expect(put.headers['authorization']).toBe('Bearer arm-token')
    expect(put.headers['x-ms-console-preferred-location']).toBe('westeurope')
    const terminalCalls = arm.calls.filter((call) => call.url.includes('/terminals?'))
    expect(terminalCalls).toHaveLength(2) // One 503 while the container started, then success.
    expect(terminalCalls[1]!.url).toMatch(/\/consoles\/abc\/terminals\?cols=\d+&rows=\d+&version=2019-01-01&shell=bash$/)
  }, 30_000)

  it('interrupts a command at its timeout', async () => {
    const arm = fakeArm()
    let socket: BashSocket | null = null
    shell = new CloudShell(async () => ({ token: 't', expiresAt: Date.now() + 3_600_000 }), arm.fetch, (url) => (socket = new BashSocket(url)), silent)
    const outcome = await shell.run('echo started; sleep 20', 1500, never)
    expect(outcome).toMatchObject({ timedOut: true, exitCode: null })
    expect(outcome.output).toContain('started')
    expect(socket!.sent.at(-1)).toBe('\u0003')
  }, 30_000)

  it('explains when Cloud Shell was never set up for the account', async () => {
    shell = new CloudShell(async () => ({ token: 't', expiresAt: Date.now() + 3_600_000 }), fakeArm({ settings: 404 }).fetch, (url) => new BashSocket(url), silent)
    await expect(shell.run('echo hi', 5000, never)).rejects.toThrow(/shell\.azure\.com/)
  })
})
