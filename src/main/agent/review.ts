import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { ChangeDiff, UndoAction } from '@shared/ipc'
import type { ReviewFile } from '@shared/schemas'
import type { Logger } from '../logger'
import { privateDir } from './output'
import { isInside, pathKey } from './verify/paths'

export type { ChangeDiff, UndoAction }

/** A change one file tool made, as reported by the tool itself. */
export interface ToolChange {
  path: string
  /** Copy of the previous content under the reply's output folder (absent for a new file). */
  backupPath?: string
  created: boolean
}

/** Files larger than this are not loaded for a diff. */
const MAX_DIFF_BYTES = 2 * 1024 * 1024
/** Replies whose changes are remembered for review controls; older ones are dropped. */
const MAX_REPLIES = 50
/** The most files one reply's review lists; the conversation schema stores no more. */
const MAX_REVIEW_FILES = 500

interface ReplyChanges {
  files: Map<string, ReviewFile>
  outputDir: string
}

/**
 * The file changes of the replies still open for review: what each tool wrote,
 * with the copy of the previous content saved beside the reply's outputs. It
 * is the authority for the review controls — a diff or an undo is only allowed
 * on a path this journal recorded for that reply, so a renderer message cannot
 * turn into an arbitrary file operation.
 *
 * The record lives in memory for the session. The backups themselves stay on
 * disk, so a past reply's saved copies remain inspectable; only its controls
 * retire with the app, which the review panel states when it cannot act.
 */
export class ReviewJournal {
  private readonly replies = new Map<string, ReplyChanges>()

  constructor(private readonly log: Logger) {}

  /** Records a change; the first change to a path in a reply keeps its original backup. */
  record(replyId: string, outputDir: string, change: ToolChange): void {
    let reply = this.replies.get(replyId)
    if (!reply) {
      reply = { files: new Map(), outputDir }
      this.replies.set(replyId, reply)
      // Entries are inserted in order; the oldest is the first key.
      const oldest = this.replies.keys().next().value
      if (this.replies.size > MAX_REPLIES && oldest !== undefined) this.replies.delete(oldest)
    }
    const key = pathKey(change.path)
    const existing = reply.files.get(key)
    if (existing) {
      // A later write of the same path does not replace the original record: the
      // first change says whether the file existed before the reply, and its
      // backup is the content from before the reply. Keeping the later one would
      // turn "created then edited" into a modification with no copy to restore.
      return
    }
    reply.files.set(key, { path: change.path, created: change.created, ...(change.backupPath ? { backupPath: change.backupPath } : {}) })
  }

  /** The reply's changed files, in the order they were first written. */
  list(replyId: string): ReviewFile[] {
    return [...(this.replies.get(replyId)?.files.values() ?? [])]
  }

  /** The reply's changes as presented to the user, or undefined when it changed nothing. */
  review(replyId: string): { id: string; files: ReviewFile[] } | undefined {
    // The conversation schema stores at most this many files, so a reply that
    // touched more would fail to save (and then to load) unless capped here.
    const files = this.list(replyId).slice(0, MAX_REVIEW_FILES)
    return files.length > 0 ? { id: replyId, files } : undefined
  }

  private entry(replyId: string, path: string): { reply: ReplyChanges; file: ReviewFile } {
    const reply = this.replies.get(replyId)
    if (!reply) throw new Error('This reply is no longer open for review. Its saved copies remain in the agent output folder.')
    const file = reply.files.get(pathKey(path))
    if (!file) throw new Error('That file is not one of this reply\'s recorded changes.')
    return { reply, file }
  }

  /** The content before and after the reply's change to one file. */
  async diff(replyId: string, path: string): Promise<ChangeDiff> {
    const { file } = this.entry(replyId, path)
    let tooLarge = false
    const read = async (target: string | undefined): Promise<string | null> => {
      if (!target) return null
      try {
        const info = await stat(target)
        if (!info.isFile()) return null
        if (info.size > MAX_DIFF_BYTES) {
          tooLarge = true
          return null
        }
        return await readFile(target, 'utf8')
      } catch {
        return null
      }
    }
    const [before, after] = await Promise.all([read(file.backupPath), read(file.path)])
    // A modified file whose saved copy cannot be read has no known "before":
    // showing it as empty would offer an undo that empties the file.
    const beforeMissing = !file.created && before === null && !tooLarge
    return { path: file.path, before: file.created ? null : before, after, tooLarge, beforeMissing }
  }

  /**
   * Undoes part of the reply's change to one file: the renderer sends the
   * file's content with the chosen hunks taken back, and the content it saw
   * when it built that text. The write happens only if the file still holds
   * exactly that content, so a later edit (by the user, a tool, or another
   * undo) is never overwritten by a stale view. The content replaced is saved
   * beside the reply's outputs first, so this undo is itself reversible. The
   * record stays: the rest of the change can still be reviewed or undone.
   */
  async revertPart(replyId: string, path: string, expected: string, next: string): Promise<void> {
    const { reply, file } = this.entry(replyId, path)
    const info = await stat(file.path).catch(() => null)
    if (!info?.isFile()) throw new Error(`${file.path} no longer exists, so there is nothing to undo.`)
    if (info.size > MAX_DIFF_BYTES) throw new Error(`${file.path} is too large to change from the review.`)
    // The hunks were built from text; a file that is not UTF-8 would be rewritten
    // with replacement characters everywhere, not only in the hunk taken back.
    const raw = await readFile(file.path)
    const current = raw.toString('utf8')
    if (!Buffer.from(current, 'utf8').equals(raw)) {
      throw new Error(`${file.path} is not UTF-8 text, so part of the change cannot be taken back. Undo the whole file instead.`)
    }
    if (!file.created) {
      const original = file.backupPath ? await readFile(file.backupPath).catch(() => null) : null
      if (!original) throw new Error(`The saved copy of ${file.path} is missing, so part of the change cannot be taken back.`)
      if (!Buffer.from(original.toString('utf8'), 'utf8').equals(original)) {
        throw new Error(`The previous version of ${file.path} is not UTF-8 text, so part of the change cannot be taken back. Undo the whole file instead.`)
      }
    }
    if (current !== expected) {
      throw new Error(`Conflict: ${file.path} changed after the diff was shown. Review the current diff and try again.`)
    }
    const saved = join(reply.outputDir, 'backups', `${new Date().toISOString().replace(/[:.]/g, '-')}-partial-undo-${basename(file.path)}`)
    await privateDir(dirname(saved))
    await copyFile(file.path, saved)
    await writeFile(file.path, next, 'utf8')
    this.log.info(`Undid part of the reply's change to ${file.path}; the content replaced was saved at ${saved}`)
  }

  /**
   * Returns the file to its content before the reply: a modified file gets its
   * saved copy back, and a file the reply created is moved into the reply's
   * output folder rather than deleted, so the undo itself is reversible.
   */
  async undo(replyId: string, path: string): Promise<UndoAction> {
    const { reply, file } = this.entry(replyId, path)
    const key = pathKey(file.path)
    if (file.created) {
      const undone = await privateDir(join(reply.outputDir, 'undone'))
      const target = join(undone, `${new Date().toISOString().replace(/[:.]/g, '-')}-${basename(file.path)}`)
      try {
        await stat(file.path)
      } catch {
        reply.files.delete(key)
        throw new Error(`${file.path} no longer exists, so there is nothing to undo.`)
      }
      try {
        await rename(file.path, target)
      } catch (error) {
        // `rename` fails across filesystems (EXDEV: the workspace and the app's
        // data folder on different drives). Copying away and then removing is
        // the same move, and only the original is removed after a full copy.
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        await copyFile(file.path, target)
        await rm(file.path, { force: true })
      }
      reply.files.delete(key)
      this.log.info(`Undid the creation of ${file.path}; it was moved to ${target}`)
      return 'removed'
    }
    if (!file.backupPath) throw new Error(`No saved copy of ${file.path} exists, so its previous content cannot be restored.`)
    if (!isInside(file.backupPath, reply.outputDir)) throw new Error('The saved copy is not inside the reply\'s output folder.')
    // Save the current content too, so the undo can itself be reverted by hand.
    const current = join(reply.outputDir, 'backups', `${new Date().toISOString().replace(/[:.]/g, '-')}-undo-${basename(file.path)}`)
    try {
      await privateDir(dirname(current))
      await copyFile(file.path, current)
    } catch {
      // The file may have been deleted since; restoring the saved copy is still the right undo.
    }
    await mkdir(dirname(file.path), { recursive: true })
    await copyFile(file.backupPath, file.path)
    reply.files.delete(key)
    this.log.info(`Undid the reply's change to ${file.path}; the content replaced by the undo was saved at ${current}`)
    return 'restored'
  }
}
