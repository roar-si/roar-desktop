import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { utf8Decoder, type ByteDecoder } from './encoding'

export interface SpawnSpec {
  file: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  /** Windows: pass arguments exactly as given (needed for `cmd.exe /s /c "…"`). */
  windowsVerbatimArguments?: boolean
  /** How the output bytes are turned into text (UTF-8 unless the shell needs otherwise). */
  decode?: ByteDecoder
}

export interface ProcessOutcome {
  output: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  /** Bytes dropped from the middle of very large output. */
  droppedBytes: number
  durationMs: number
}

/** Bytes kept from each end of a command's output; the middle of anything larger is dropped. */
const KEEP_BYTES = 1024 * 1024
/** After the process exits, how long to wait for grandchildren still holding stdout open. */
const DRAIN_MS = 300

/**
 * Captures interleaved stdout/stderr in arrival order while keeping memory
 * bounded: the first and last KEEP_BYTES survive, the middle is counted.
 */
class HeadTailBuffer {
  private head: Buffer[] = []
  private headBytes = 0
  private tail: Buffer[] = []
  private tailBytes = 0
  dropped = 0

  push(chunk: Buffer): void {
    if (this.headBytes < KEEP_BYTES) {
      const room = KEEP_BYTES - this.headBytes
      const part = chunk.subarray(0, room)
      this.head.push(part)
      this.headBytes += part.length
      chunk = chunk.subarray(part.length)
      if (chunk.length === 0) return
    }
    this.tail.push(chunk)
    this.tailBytes += chunk.length
    while (this.tailBytes > KEEP_BYTES && this.tail.length > 0) {
      const first = this.tail[0]!
      const excess = this.tailBytes - KEEP_BYTES
      if (first.length <= excess) {
        this.tail.shift()
        this.tailBytes -= first.length
        this.dropped += first.length
      } else {
        this.tail[0] = first.subarray(excess)
        this.tailBytes -= excess
        this.dropped += excess
      }
    }
  }

  text(decode: ByteDecoder): string {
    const head = decode(Buffer.concat(this.head))
    const tail = decode(Buffer.concat(this.tail))
    if (this.dropped === 0) return head + tail
    return `${head}\n\n… ${this.dropped} bytes of output omitted …\n\n${tail}`
  }
}

/** Ends a process and everything it started. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const taskkill = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => child.kill())
    return
  }
  // The child leads its own process group (spawned detached), so -pid reaches all of it.
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }, 2000).unref()
}

export function spawnShell(spec: SpawnSpec): ChildProcess {
  return spawn(spec.file, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    // Commands get EOF on stdin instead of hanging on a prompt nobody can answer.
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
    detached: process.platform !== 'win32'
  })
}

/** Runs a process to completion, stopping it on timeout or abort. */
export function runProcess(spec: SpawnSpec, options: { timeoutMs: number; signal: AbortSignal }): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const started = Date.now()
    const buffer = new HeadTailBuffer()
    let timedOut = false
    let aborted = false
    let settled = false
    let child: ChildProcess

    const finish = (exitCode: number | null, signal: string | null, error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      let output = buffer.text(spec.decode ?? utf8Decoder)
      if (error) output += `${output.length > 0 ? '\n' : ''}${error.message}`
      resolve({ output, exitCode, signal, timedOut, aborted, droppedBytes: buffer.dropped, durationMs: Date.now() - started })
    }
    const onAbort = (): void => {
      aborted = true
      killTree(child)
    }

    try {
      child = spawnShell(spec)
    } catch (error) {
      resolve({
        output: error instanceof Error ? error.message : String(error),
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        droppedBytes: 0,
        durationMs: 0
      })
      return
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, Math.min(options.timeoutMs, 2_147_483_647))
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => buffer.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => buffer.push(chunk))
    child.on('error', (error) => finish(null, null, error))
    child.on('close', (code, signal) => finish(code, signal))
    // A background grandchild can keep stdout open long after the command itself
    // ended; do not wait for it beyond a short drain.
    child.on('exit', (code, signal) => {
      setTimeout(() => finish(code, signal), DRAIN_MS).unref()
    })
  })
}

/* ───────────── Background processes ───────────── */

/** Unread output kept per background process; older unread output is dropped. */
const BACKGROUND_UNREAD_BYTES = 4 * 1024 * 1024

export interface BackgroundSnapshot {
  id: string
  command: string
  shell: string
  pid: number | undefined
  running: boolean
  exitCode: number | null
  signal: string | null
  output: string
  droppedBytes: number
  startedAt: number
}

class BackgroundProcess {
  private unread: Buffer[] = []
  private unreadBytes = 0
  private dropped = 0
  private readonly exitWaiters = new Set<() => void>()
  private readonly decode: ByteDecoder
  private readonly dataWaiters = new Set<() => void>()
  running = true
  exitCode: number | null = null
  signal: string | null = null
  readonly startedAt = Date.now()

  constructor(
    readonly id: string,
    readonly command: string,
    readonly shell: string,
    readonly child: ChildProcess,
    decode: ByteDecoder
  ) {
    this.decode = decode
    const onData = (chunk: Buffer): void => {
      this.unread.push(chunk)
      this.unreadBytes += chunk.length
      while (this.unreadBytes > BACKGROUND_UNREAD_BYTES && this.unread.length > 1) {
        const first = this.unread.shift()!
        this.unreadBytes -= first.length
        this.dropped += first.length
      }
      for (const wake of this.dataWaiters) wake()
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    const onEnd = (code: number | null, signal: string | null): void => {
      if (!this.running) return
      this.running = false
      this.exitCode = code
      this.signal = signal
      for (const wake of [...this.exitWaiters, ...this.dataWaiters]) wake()
    }
    child.on('exit', onEnd)
    child.on('error', (error) => {
      onData(Buffer.from(`${error.message}\n`))
      onEnd(null, null)
    })
  }

  /** Waits up to `ms` for new output or exit; resolves immediately if either is already there. */
  wait(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || !this.running || this.unreadBytes > 0) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.dataWaiters.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(ms, 2_147_483_647))
      this.dataWaiters.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  /** Waits up to `ms` for the process to exit. */
  waitForExit(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.exitWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.exitWaiters.add(done)
    })
  }

  read(): BackgroundSnapshot {
    const output = this.decode(Buffer.concat(this.unread))
    const droppedBytes = this.dropped
    this.unread = []
    this.unreadBytes = 0
    this.dropped = 0
    return {
      id: this.id,
      command: this.command,
      shell: this.shell,
      pid: this.child.pid,
      running: this.running,
      exitCode: this.exitCode,
      signal: this.signal,
      output,
      droppedBytes,
      startedAt: this.startedAt
    }
  }
}

export class BackgroundRegistry {
  private readonly processes = new Map<string, BackgroundProcess>()
  private counter = 0

  start(spec: SpawnSpec, command: string, shell: string): BackgroundProcess {
    const child = spawnShell(spec)
    const id = `bg${++this.counter}`
    const entry = new BackgroundProcess(id, command, shell, child, spec.decode ?? utf8Decoder)
    this.processes.set(id, entry)
    return entry
  }

  get(id: string): BackgroundProcess | undefined {
    return this.processes.get(id.trim())
  }

  list(): BackgroundProcess[] {
    return [...this.processes.values()]
  }

  stop(id: string): boolean {
    const entry = this.get(id)
    if (!entry) return false
    killTree(entry.child)
    return true
  }

  stopAll(): void {
    for (const entry of this.processes.values()) if (entry.running) killTree(entry.child)
  }
}
