import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  conversationSchema,
  idSchema,
  type Conversation,
  type ConversationMeta,
  type RecoveryReason,
  type SearchHit
} from '@shared/schemas'
import type { DamagedSession, RecoveredSession, SessionEvent } from '@shared/ipc'
import { lastReply, pendingReviewCount } from '@shared/review'
import { getThread } from '@shared/tree'
import type { Logger } from '../logger'
import type { ConversationBackups } from './conversation-backups'
import { newId, readJson, writeJsonAtomic } from './atomic'
import type { AttachmentStore } from './attachments'

function toMeta(conversation: Conversation): ConversationMeta {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    pinned: conversation.pinned,
    messageCount: getThread(conversation).length,
    projectId: conversation.projectId,
    agent: conversation.agent,
    pendingReview: pendingReviewCount(conversation),
    failed: lastReply(conversation)?.status === 'error'
  }
}

function attachmentIds(conversation: Conversation): string[] {
  const ids: string[] = []
  for (const message of Object.values(conversation.messages)) {
    for (const attachment of message.attachments ?? []) ids.push(attachment.id)
  }
  return ids
}

/** What the model is told about a tool call that never reported a result. */
const INTERRUPTED_CALL = 'The app closed before this call finished, so it has no result.'

/**
 * A reply that was mid-stream when the app closed must not stay "streaming"
 * forever. Whatever it had produced — text, reasoning, tool calls and their
 * results — is kept and marked `interrupted`, so the next turn has the context
 * of what the agent already did and the reader can see where it stopped. Only a
 * reply with nothing at all is turned into an error.
 */
function settleInterrupted(conversation: Conversation): Conversation {
  for (const message of Object.values(conversation.messages)) {
    if (message.status !== 'streaming') continue
    const kept = message.content.trim().length > 0 || (message.reasoning ?? '').trim().length > 0 || (message.rounds ?? []).length > 0
    if (kept) {
      message.status = 'complete'
      message.finishReason = 'interrupted'
      // A tool call that never reported a result did not finish; say so rather
      // than leaving it looking like it is still running.
      for (const round of message.rounds ?? []) {
        for (const call of round.calls) {
          if (call.output !== undefined) continue
          call.output = INTERRUPTED_CALL
          call.isError = true
        }
      }
    } else {
      message.status = 'error'
      message.error = 'The app closed before this response arrived.'
    }
  }
  return conversation
}

/**
 * Review controls act through a journal that lives only for the app run that
 * made the changes. A change still undecided when a conversation is read from
 * disk was made in an earlier run: it stayed as written, and it can no longer
 * be undone from the review, so it is not counted as waiting for review.
 */
function settleReviews(conversation: Conversation): Conversation {
  for (const message of Object.values(conversation.messages)) {
    const review = message.verification?.review
    if (!review) continue
    for (const file of review.files) if (file.decision === undefined) file.decision = 'expired'
  }
  return conversation
}

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 50)
  const end = Math.min(text.length, index + length + 90)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

/** Names what is wrong with a file that could not be read. */
function damageReason(error: unknown): RecoveryReason {
  if (error instanceof SyntaxError) {
    // A file cut off partway through reports itself as an unterminated value.
    return /end of JSON input|unterminated|unexpected end/i.test(error.message) ? 'truncated' : 'malformed'
  }
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('zero bytes')) return 'zero-filled'
  return 'unreadable'
}

/** One JSON file per conversation, mirrored in memory for listing and search. */
export class ConversationStore {
  private readonly cache = new Map<string, Conversation>()
  private readonly recovered: RecoveredSession[] = []
  private readonly damaged: DamagedSession[] = []

  constructor(
    private readonly dir: string,
    private readonly attachments: AttachmentStore,
    private readonly log: Logger,
    /** The automatic backups this store records to and recovers from. */
    private readonly backups?: ConversationBackups,
    /** Removes data kept elsewhere for a conversation (the agent's saved results and file versions). */
    private readonly onRemove?: (id: string) => Promise<void>
  ) {}

  private file(id: string): string {
    return join(this.dir, `${idSchema.parse(id)}.json`)
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const names = (await readdir(this.dir)).filter((name) => name.endsWith('.json'))
    const present = new Set<string>()
    for (const name of names) {
      const path = join(this.dir, name)
      const id = name.slice(0, -'.json'.length)
      present.add(id)
      let raw: unknown
      try {
        raw = await readJson(path)
      } catch (error) {
        await this.recover(id, path, damageReason(error), error)
        continue
      }
      const parsed = conversationSchema.safeParse(raw)
      if (!parsed.success) {
        await this.recover(id, path, 'malformed', new Error(parsed.error.message))
        continue
      }
      this.cache.set(parsed.data.id, settleReviews(settleInterrupted(parsed.data)))
    }
    // Deleting a session removes its backups first, so a backup folder without a
    // live file means the file was lost — a crash, a failing disk, a sync client
    // — rather than deleted, and is restored from its newest backup.
    if (this.backups) {
      for (const id of await this.backups.sessionIds()) {
        if (present.has(id) || this.cache.has(id)) continue
        await this.recover(id, this.file(id), 'missing')
      }
    }
    this.log.info(`Loaded ${this.cache.size} conversations`)
  }

  /**
   * A session file that cannot be read is preserved exactly as it lies — never
   * deleted, never overwritten — and the newest backup that passes its integrity
   * check takes its place. What happened is recorded for the startup notice;
   * with no usable backup, the damaged original is all that remains, still kept.
   */
  private async recover(id: string, path: string, reason: RecoveryReason, error?: unknown): Promise<void> {
    let quarantined: string | undefined
    if (reason !== 'missing') {
      quarantined = `${path}.corrupt-${Date.now()}`
      try {
        await rename(path, quarantined)
        this.log.error(`Conversation file ${basename(path)} was ${reason}; the original was kept at ${quarantined}`, error)
      } catch (renameError) {
        this.log.error(`Conversation file ${basename(path)} was ${reason}, and moving it aside failed; it is left untouched`, renameError)
        this.damaged.push({ id, reason, damagedFile: path })
        return
      }
    } else {
      this.log.error(`Conversation file ${basename(path)} is missing, but a backup of it exists; it was lost rather than deleted`)
    }
    const restored = this.backups ? await this.backups.restore(id) : null
    if (restored && restored.conversation.id === id) {
      const recovered: Conversation = {
        ...restored.conversation,
        recovery: {
          restoredAt: Date.now(),
          backupAt: restored.backupAt,
          reason,
          ...(quarantined ? { damagedFile: quarantined } : {})
        }
      }
      await writeJsonAtomic(this.file(id), recovered)
      this.cache.set(id, settleReviews(settleInterrupted(recovered)))
      this.log.warn(
        `Conversation ${id} was restored from the backup made ${new Date(restored.backupAt).toISOString()}; everything after that moment is missing`
      )
      this.recovered.push({ id, title: recovered.title, backupAt: restored.backupAt, reason, ...(quarantined ? { damagedFile: quarantined } : {}) })
      return
    }
    if (restored) {
      this.log.warn(`The backup of conversation file ${basename(path)} holds conversation ${restored.conversation.id}, not ${id}; it was not restored`)
    } else if (this.backups) {
      this.log.error(`Conversation file ${basename(path)} was ${reason} and no backup could restore it; the original is kept at ${quarantined ?? path}`)
    }
    this.damaged.push({ id, reason, ...(quarantined ? { damagedFile: quarantined } : { damagedFile: path }) })
  }

  /** The startup recovery report: what was restored, what was damaged. Returned once. */
  drainEvents(): SessionEvent[] {
    const events: SessionEvent[] = []
    if (this.recovered.length > 0) events.push({ type: 'recovered', items: this.recovered.splice(0) })
    if (this.damaged.length > 0) events.push({ type: 'damaged', items: this.damaged.splice(0) })
    return events
  }

  list(): ConversationMeta[] {
    return [...this.cache.values()].map(toMeta).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): Conversation | null {
    return this.cache.get(id) ?? null
  }

  all(): Conversation[] {
    return [...this.cache.values()]
  }

  async save(conversation: Conversation): Promise<ConversationMeta> {
    const previous = this.cache.get(conversation.id)
    this.cache.set(conversation.id, conversation)
    await writeJsonAtomic(this.file(conversation.id), conversation)
    this.backups?.record(conversation)
    if (previous) {
      // Deleting messages can orphan attachment files; reclaim them.
      const still = new Set(attachmentIds(conversation))
      const orphaned = attachmentIds(previous).filter((id) => !still.has(id))
      if (orphaned.length > 0) await this.attachments.remove(orphaned)
    }
    return toMeta(conversation)
  }

  async remove(id: string): Promise<void> {
    const existing = this.cache.get(id)
    this.cache.delete(id)
    // The backups go first: one left behind after the file is gone would look
    // like a lost file and be restored on the next launch.
    if (this.backups) {
      await this.backups.purge(id).catch((error) => this.log.warn(`Could not remove the backups of conversation ${id}`, error))
    }
    await rm(this.file(id), { force: true })
    if (existing) await this.attachments.remove(attachmentIds(existing))
    if (this.onRemove) {
      try {
        await this.onRemove(id)
      } catch (error) {
        // The conversation itself is gone; leftover files are not worth failing the delete.
        this.log.warn(`Could not remove the agent files of conversation ${id}`, error)
      }
    }
  }

  async removeAll(): Promise<void> {
    for (const id of [...this.cache.keys()]) await this.remove(id)
    await this.backups?.purgeAll()
  }

  /** Detaches every conversation from a project without deleting the conversations. */
  async detachProject(projectId: string): Promise<void> {
    for (const conversation of this.cache.values()) {
      if (conversation.projectId !== projectId) continue
      const updated = { ...conversation, projectId: null, updatedAt: conversation.updatedAt }
      this.cache.set(conversation.id, updated)
      await writeJsonAtomic(this.file(conversation.id), updated)
      this.backups?.record(updated)
    }
  }

  /** Backs up everything changed this run now, whatever the throttle says (quit time). */
  async flushDirty(): Promise<void> {
    await this.backups?.flushDirty()
  }

  search(query: string): SearchHit[] {
    const needle = query.trim().toLowerCase()
    if (needle.length === 0) return []
    const hits: SearchHit[] = []
    for (const conversation of this.cache.values()) {
      const titleIndex = conversation.title.toLowerCase().indexOf(needle)
      let snippet: string | null = titleIndex >= 0 ? '' : null
      for (const message of Object.values(conversation.messages)) {
        const index = message.content.toLowerCase().indexOf(needle)
        if (index >= 0) {
          snippet = snippetAround(message.content, index, needle.length)
          break
        }
      }
      if (snippet !== null) {
        hits.push({ id: conversation.id, title: conversation.title, snippet, updatedAt: conversation.updatedAt })
      }
    }
    return hits.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60)
  }

  /**
   * Imports conversations from an export file. Attachment bytes are not part of
   * exports, so attachment references are dropped; ids are regenerated on clash.
   */
  async importMany(candidates: unknown[]): Promise<number> {
    let imported = 0
    for (const candidate of candidates) {
      const parsed = conversationSchema.safeParse(candidate)
      if (!parsed.success) {
        this.log.warn('Skipped an invalid conversation during import', parsed.error.message)
        continue
      }
      const conversation = settleInterrupted(parsed.data)
      if (this.cache.has(conversation.id)) conversation.id = newId()
      for (const message of Object.values(conversation.messages)) delete message.attachments
      await this.save(conversation)
      imported++
    }
    return imported
  }
}
