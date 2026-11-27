import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  conversationSchema,
  idSchema,
  type Conversation,
  type ConversationMeta,
  type SearchHit
} from '@shared/schemas'
import { lastReply, pendingReviewCount } from '@shared/review'
import { getThread } from '@shared/tree'
import type { Logger } from '../logger'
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

/** One JSON file per conversation, mirrored in memory for listing and search. */
export class ConversationStore {
  private readonly cache = new Map<string, Conversation>()

  constructor(
    private readonly dir: string,
    private readonly attachments: AttachmentStore,
    private readonly log: Logger,
    /** Removes data kept elsewhere for a conversation (the agent's saved results and file versions). */
    private readonly onRemove?: (id: string) => Promise<void>
  ) {}

  private file(id: string): string {
    return join(this.dir, `${idSchema.parse(id)}.json`)
  }

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const names = (await readdir(this.dir)).filter((name) => name.endsWith('.json'))
    for (const name of names) {
      const path = join(this.dir, name)
      let raw: unknown
      try {
        raw = await readJson(path)
      } catch (error) {
        // Move it aside rather than leaving a file that will fail on every launch.
        const backup = `${path}.corrupt-${Date.now()}`
        this.log.error(`Could not read conversation file ${name}; moving it to ${backup}`, error)
        await rename(path, backup).catch((renameError) => this.log.error('Quarantine failed', renameError))
        continue
      }
      const parsed = conversationSchema.safeParse(raw)
      if (!parsed.success) {
        this.log.warn(`Skipped unreadable conversation file ${name}`, parsed.error.message)
        continue
      }
      this.cache.set(parsed.data.id, settleReviews(settleInterrupted(parsed.data)))
    }
    this.log.info(`Loaded ${this.cache.size} conversations`)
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
  }

  /** Detaches every conversation from a project without deleting the conversations. */
  async detachProject(projectId: string): Promise<void> {
    for (const conversation of this.cache.values()) {
      if (conversation.projectId !== projectId) continue
      const updated = { ...conversation, projectId: null, updatedAt: conversation.updatedAt }
      this.cache.set(conversation.id, updated)
      await writeJsonAtomic(this.file(conversation.id), updated)
    }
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
