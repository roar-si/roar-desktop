import type { Conversation } from '@shared/schemas'
import { getThread } from '@shared/tree'

export const EXPORT_FORMAT_SINGLE = 'roar.conversation'
export const EXPORT_FORMAT_BUNDLE = 'roar.export'

export function safeFileName(title: string): string {
  // Strip characters Windows forbids in file names, including control codes.
  const cleaned = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '')
  return cleaned.slice(0, 80) || 'conversation'
}

/** Renders the visible thread (not hidden branches) as Markdown. */
export function toMarkdown(conversation: Conversation): string {
  const lines: string[] = [`# ${conversation.title || 'Untitled chat'}`, '']
  lines.push(`_Exported from Roar · ${new Date(conversation.updatedAt).toISOString().slice(0, 10)}_`, '')
  if (conversation.systemPrompt.trim().length > 0) {
    lines.push('## System prompt', '', conversation.systemPrompt.trim(), '')
  }
  for (const message of getThread(conversation)) {
    if (message.role === 'user') {
      lines.push('## You', '')
      for (const attachment of message.attachments ?? []) lines.push(`_Attached: ${attachment.name}_`, '')
    } else {
      lines.push(`## Assistant${message.modelLabel ? ` (${message.modelLabel})` : ''}`, '')
      for (const round of message.rounds ?? []) {
        if (round.text.trim().length > 0) lines.push(round.text.trim(), '')
        if (round.gate) lines.push(`**Verification (check ${round.gate.cycle})**`, '', '````text', round.gate.message, '````', '')
        for (const call of round.calls) {
          const fence = '````'
          lines.push(`**Tool: ${call.name}**${call.isError ? ' (failed)' : ''}`, '', `${fence}json`, JSON.stringify(call.input, null, 2), fence, '')
          if (call.output !== undefined) lines.push(`${fence}text`, call.output, fence, '')
          if (call.outputPath) lines.push(`_Full result saved at ${call.outputPath}_`, '')
        }
      }
    }
    if (message.content.trim().length > 0) lines.push(message.content.trim(), '')
    if (message.error) lines.push(`> Error: ${message.error}`, '')
    if (message.verification) {
      const summary = message.verification
      lines.push(`> **Verification: ${summary.status.replace('_', ' ')}** — ${summary.headline}`)
      for (const check of summary.checks) {
        lines.push(`> - ${check.name}: ${check.status}${check.fresh ? '' : ' (before the final changes)'} — ${check.summary}${check.command ? ` (\`${check.command}\`)` : ''}`)
      }
      for (const note of summary.notes ?? []) lines.push(`> - ${note}`)
      lines.push('')
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}

export function toJsonExport(conversation: Conversation): string {
  return JSON.stringify({ format: EXPORT_FORMAT_SINGLE, version: 1, conversation }, null, 2)
}

export function toBundleExport(conversations: Conversation[]): string {
  return JSON.stringify(
    { format: EXPORT_FORMAT_BUNDLE, version: 1, exportedAt: new Date().toISOString(), conversations },
    null,
    2
  )
}

/** Accepts a single-conversation export, a bundle, or a bare conversation object/array. */
export function conversationsFromImport(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed
  if (typeof parsed !== 'object' || parsed === null) return []
  const record = parsed as Record<string, unknown>
  if (Array.isArray(record.conversations)) return record.conversations
  if (typeof record.conversation === 'object' && record.conversation !== null) return [record.conversation]
  if (typeof record.messages === 'object' && record.messages !== null) return [record]
  return []
}
