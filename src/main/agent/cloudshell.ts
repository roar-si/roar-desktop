import { randomBytes } from 'node:crypto'
import type { Logger } from '../logger'

/**
 * Azure Cloud Shell, driven the way Windows Terminal and VS Code drive it:
 * provision the user's console through Azure Resource Manager, open a
 * terminal on it, and talk to that terminal over a WebSocket. One session is
 * kept open and reused, so state (cwd, variables, `az` context) persists
 * between commands, as in an interactive Cloud Shell.
 */

const ARM = 'https://management.azure.com'
const CONSOLE_API = '2023-02-01-preview'
const TERMINAL_API = '2019-01-01'
const COLUMNS = 400
const ROWS = 60
/** Cloud Shell can take a while to start a container. */
const CONNECT_TIMEOUT_MS = 180_000

export interface CloudShellOutcome {
  output: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
}

/** Supplies an ARM access token (from the Azure CLI or Azure PowerShell). */
export type TokenSource = () => Promise<{ token: string; expiresAt: number }>

/** The subset of the WebSocket API the session uses (the global WebSocket satisfies it). */
export interface SocketLike {
  binaryType: string
  readyState: number
  send(data: string): void
  close(): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void): void
}
export type SocketFactory = (url: string) => SocketLike

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u0007/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '')
}

/**
 * The line typed into the remote bash. The command travels base64-encoded on
 * one line, so neither quoting nor multi-line input can confuse the terminal,
 * and the markers are printed with format strings so the terminal's echo of
 * this very line never contains the expanded marker text.
 */
export function cloudShellLine(command: string, id: string): string {
  const encoded = Buffer.from(command, 'utf8').toString('base64')
  return ` printf '\\n__ROAR_B_%s__\\n' ${id}; eval "$(printf %s '${encoded}' | base64 -d)"; printf '\\n__ROAR_E_%s_%s__\\n' ${id} "$?"\r`
}

/** Extracts a finished command's output and status from the terminal transcript. */
export function parseCloudShellOutput(transcript: string, id: string): { output: string; exitCode: number } | null {
  const clean = stripAnsi(transcript).replace(/\r\n?/g, '\n')
  const begin = clean.indexOf(`__ROAR_B_${id}__\n`)
  if (begin === -1) return null
  const end = new RegExp(`\\n?__ROAR_E_${id}_(\\d+)__`).exec(clean.slice(begin))
  if (!end) return null
  const output = clean.slice(begin + `__ROAR_B_${id}__\n`.length, begin + end.index)
  return { output, exitCode: Number(end[1]) }
}

export function partialCloudShellOutput(transcript: string, id: string): string {
  const clean = stripAnsi(transcript).replace(/\r\n?/g, '\n')
  const begin = clean.indexOf(`__ROAR_B_${id}__\n`)
  return begin === -1 ? '' : clean.slice(begin + `__ROAR_B_${id}__\n`.length)
}

class CloudShellSession {
  private transcript = ''
  private readonly listeners = new Set<() => void>()
  private closed = false

  constructor(private readonly socket: SocketLike) {
    const decoder = new TextDecoder()
    socket.addEventListener('message', (event) => {
      const data = event.data
      if (typeof data === 'string') this.transcript += data
      else if (data instanceof ArrayBuffer) this.transcript += decoder.decode(data, { stream: true })
      else if (ArrayBuffer.isView(data)) this.transcript += decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), { stream: true })
      // Bound memory: only the current command's output matters.
      if (this.transcript.length > 16 * 1024 * 1024) this.transcript = this.transcript.slice(-8 * 1024 * 1024)
      for (const listener of this.listeners) listener()
    })
    const onClose = (): void => {
      this.closed = true
      for (const listener of this.listeners) listener()
    }
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onClose)
  }

  get alive(): boolean {
    return !this.closed && this.socket.readyState === 1
  }

  run(command: string, timeoutMs: number, signal: AbortSignal): Promise<CloudShellOutcome> {
    const id = randomBytes(6).toString('hex')
    this.transcript = ''
    return new Promise((resolve) => {
      let settled = false
      const finish = (outcome: CloudShellOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.listeners.delete(check)
        signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const interrupt = (reason: 'timedOut' | 'aborted'): void => {
        // Ctrl+C ends the remote command; the session stays usable.
        if (this.alive) this.socket.send('\u0003')
        finish({ output: partialCloudShellOutput(this.transcript, id), exitCode: null, timedOut: reason === 'timedOut', aborted: reason === 'aborted' })
      }
      const check = (): void => {
        const parsed = parseCloudShellOutput(this.transcript, id)
        if (parsed) finish({ output: parsed.output, exitCode: parsed.exitCode, timedOut: false, aborted: false })
        else if (this.closed) {
          const partial = partialCloudShellOutput(this.transcript, id)
          finish({ output: `${partial}${partial ? '\n' : ''}The Cloud Shell connection closed.`, exitCode: null, timedOut: false, aborted: false })
        }
      }
      const onAbort = (): void => interrupt('aborted')
      const timer = setTimeout(() => interrupt('timedOut'), Math.min(timeoutMs, 2_147_483_647))
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.listeners.add(check)
      this.socket.send(cloudShellLine(command, id))
    })
  }

  close(): void {
    this.closed = true
    this.socket.close()
  }
}

async function armJson(fetchImpl: typeof fetch, url: string, token: string, init: { method: string; body?: unknown; headers?: Record<string, string> }): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    method: init.method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
      ...init.headers
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body)
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    // Reported with the status below.
  }
  if (!response.ok) {
    const error = json['error'] as Record<string, unknown> | undefined
    const message = typeof error?.['message'] === 'string' ? error['message'] : text.slice(0, 500)
    const failure = new Error(`Azure returned HTTP ${response.status} for ${new URL(url).pathname}: ${message}`)
    ;(failure as Error & { status?: number }).status = response.status
    throw failure
  }
  return json
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export class CloudShell {
  private session: CloudShellSession | null = null
  private connecting: Promise<CloudShellSession> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private cachedToken: { token: string; expiresAt: number } | null = null

  constructor(
    private readonly tokens: TokenSource,
    private readonly fetchImpl: typeof fetch,
    private readonly socketFactory: SocketFactory,
    private readonly log: Logger
  ) {}

  private async token(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt - Date.now() > 5 * 60_000) return this.cachedToken.token
    this.cachedToken = await this.tokens()
    return this.cachedToken.token
  }

  private async connect(): Promise<CloudShellSession> {
    const token = await this.token()
    let preferredLocation: string | undefined
    try {
      const settings = await armJson(this.fetchImpl, `${ARM}/providers/Microsoft.Portal/userSettings/cloudconsole?api-version=${CONSOLE_API}`, token, {
        method: 'GET'
      })
      const properties = settings['properties'] as Record<string, unknown> | undefined
      if (typeof properties?.['preferredLocation'] === 'string') preferredLocation = properties['preferredLocation']
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        throw new Error('Cloud Shell has not been set up for this Azure account yet. Open https://shell.azure.com once to choose its settings, then try again.')
      }
      throw error
    }

    const consoleResponse = await armJson(this.fetchImpl, `${ARM}/providers/Microsoft.Portal/consoles/default?api-version=${CONSOLE_API}`, token, {
      method: 'PUT',
      body: { properties: { osType: 'linux' } },
      headers: preferredLocation ? { 'x-ms-console-preferred-location': preferredLocation } : {}
    })
    const consoleProperties = consoleResponse['properties'] as Record<string, unknown> | undefined
    const consoleUri = consoleProperties?.['uri']
    if (typeof consoleUri !== 'string') throw new Error('Azure did not return a Cloud Shell console address.')
    if (consoleProperties?.['provisioningState'] !== undefined && consoleProperties['provisioningState'] !== 'Succeeded') {
      throw new Error(`Cloud Shell could not be provisioned (state: ${String(consoleProperties['provisioningState'])}).`)
    }

    // The console can answer 503/504 while its container starts; retry with backoff.
    let terminal: Record<string, unknown> | null = null
    for (let attempt = 0; attempt < 10 && !terminal; attempt++) {
      try {
        terminal = await armJson(
          this.fetchImpl,
          `${consoleUri.replace(/\/+$/, '')}/terminals?cols=${COLUMNS}&rows=${ROWS}&version=${TERMINAL_API}&shell=bash`,
          token,
          { method: 'POST', body: { tokens: [] } }
        )
      } catch (error) {
        const status = (error as { status?: number }).status
        if ((status !== 503 && status !== 504) || attempt === 9) throw error
        await sleep(1000 * (attempt + 1))
      }
    }
    const socketUri = terminal?.['socketUri']
    if (typeof socketUri !== 'string') throw new Error('Azure did not return a Cloud Shell terminal address.')

    const socket = this.socketFactory(socketUri)
    socket.binaryType = 'arraybuffer'
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to Cloud Shell.')), CONNECT_TIMEOUT_MS)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Could not open the Cloud Shell terminal connection.'))
      })
    })
    const session = new CloudShellSession(socket)
    this.log.info('Azure Cloud Shell session connected')
    return session
  }

  private async ensureSession(): Promise<CloudShellSession> {
    if (this.session?.alive) return this.session
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null
    })
    this.session = await this.connecting
    return this.session
  }

  /** Commands run one at a time in the shared session. */
  run(command: string, timeoutMs: number, signal: AbortSignal): Promise<CloudShellOutcome> {
    const task = this.queue.then(async () => {
      const session = await this.ensureSession()
      return session.run(command, timeoutMs, signal)
    })
    this.queue = task.catch(() => undefined)
    return task
  }

  close(): void {
    this.session?.close()
    this.session = null
  }
}
