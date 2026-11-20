import type { ConversationMeta } from '@shared/schemas'

export const api = window.roar

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

/** URL-safe random id; matches the id pattern the main process validates. */
export function uid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  let text = ''
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0')
  return text
}

/** Electron prefixes rejected IPC calls with transport noise; keep the real message. */
export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']+': /, '').replace(/^(?:[A-Za-z]*Error: )+/, '')
}

export function logError(context: string, error: unknown): void {
  api.app.log('error', `${context}: ${errorMessage(error)}`)
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`
  return `${(count / 1_000_000).toFixed(1)}M`
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export interface MetaGroup {
  label: string
  items: ConversationMeta[]
}

/** Buckets conversations the way people look for them: pinned, then by recency. */
export function groupByRecency(metas: ConversationMeta[], now = Date.now()): MetaGroup[] {
  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const day = 86_400_000
  const today = startOfToday.getTime()
  const buckets: MetaGroup[] = [
    { label: 'Pinned', items: [] },
    { label: 'Today', items: [] },
    { label: 'Yesterday', items: [] },
    { label: 'Previous 7 days', items: [] },
    { label: 'Previous 30 days', items: [] },
    { label: 'Older', items: [] }
  ]
  for (const meta of metas) {
    let index = 5
    if (meta.pinned) index = 0
    else if (meta.updatedAt >= today) index = 1
    else if (meta.updatedAt >= today - day) index = 2
    else if (meta.updatedAt >= today - 7 * day) index = 3
    else if (meta.updatedAt >= today - 30 * day) index = 4
    buckets[index]!.items.push(meta)
  }
  return buckets.filter((bucket) => bucket.items.length > 0)
}

/** A compact age for list rows: "now", "5m", "3h", "2d", "4w", or a short date. */
export function relativeTime(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000))
  if (seconds < 60) return 'now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d`
  if (seconds < 60 * 86_400) return `${Math.floor(seconds / (7 * 86_400))}w`
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
