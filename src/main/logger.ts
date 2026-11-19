import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

export type Level = 'debug' | 'info' | 'warn' | 'error'

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const MAX_BYTES = 2 * 1024 * 1024

export interface Logger {
  debug(message: string, detail?: unknown): void
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

function describe(detail: unknown): string {
  if (detail === undefined) return ''
  if (detail instanceof Error) return ` | ${detail.stack ?? detail.message}`
  if (typeof detail === 'string') return ` | ${detail}`
  try {
    return ` | ${JSON.stringify(detail)}`
  } catch {
    return ` | ${String(detail)}`
  }
}

/**
 * Append-only file logger with single-file rotation. Writes are serialised on
 * a promise chain so lines never interleave, and failures to write are
 * swallowed: logging must never take the app down.
 */
class FileLogger implements Logger {
  private dir: string | null = null
  private queue: Promise<void> = Promise.resolve()
  private minLevel: Level = 'info'
  private mirror = false

  configure(dir: string, options: { minLevel: Level; mirrorToConsole: boolean }): void {
    this.dir = dir
    this.minLevel = options.minLevel
    this.mirror = options.mirrorToConsole
  }

  get directory(): string | null {
    return this.dir
  }

  private write(level: Level, message: string, detail?: unknown): void {
    if (ORDER[level] < ORDER[this.minLevel]) return
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}${describe(detail)}\n`
    if (this.mirror) (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line)
    const dir = this.dir
    if (!dir) return
    this.queue = this.queue
      .then(async () => {
        const file = join(dir, 'roar.log')
        await mkdir(dir, { recursive: true })
        const info = await stat(file).catch(() => null)
        if (info && info.size > MAX_BYTES) await rename(file, join(dir, 'roar.1.log')).catch(() => undefined)
        await appendFile(file, line, 'utf8')
      })
      .catch(() => undefined)
  }

  debug(message: string, detail?: unknown): void {
    this.write('debug', message, detail)
  }
  info(message: string, detail?: unknown): void {
    this.write('info', message, detail)
  }
  warn(message: string, detail?: unknown): void {
    this.write('warn', message, detail)
  }
  error(message: string, detail?: unknown): void {
    this.write('error', message, detail)
  }

  flush(): Promise<void> {
    return this.queue
  }
}

export const log = new FileLogger()
