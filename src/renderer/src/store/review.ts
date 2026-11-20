import { create } from 'zustand'
import type { ReviewFile } from '@shared/schemas'
import { isPending, type TurnReview } from '@shared/review'
import { revertHunks } from '@/lib/hunks'
import { api, errorMessage, logError, uid } from '@/lib/utils'
import { useApp } from './app'
import { useChat } from './chat'
import { useWorkspace } from './workspace'

export type DiffState =
  | { state: 'loading' }
  | { state: 'ready'; before: string; after: string | null; tooLarge: boolean; beforeMissing: boolean }
  | { state: 'error'; message: string }

/** A note the reader attached to one line of a change, to send to the agent. */
export interface ReviewComment {
  id: string
  session: string
  path: string
  /** Line in the new text (or the old text, for a removed line). */
  line: number
  side: 'new' | 'old'
  /** The line the note is about, quoted for the agent. */
  excerpt: string
  text: string
}

/** Identifies one file of one reply's review. */
export interface ReviewTarget {
  session: string
  messageId: string
  reviewId: string
  file: ReviewFile
}

function diffKey(reviewId: string, path: string): string {
  return `${reviewId}::${path}`
}

/** Paths compared the way the filesystem does on this platform. */
function normalize(path: string, platform: string | undefined): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return platform === 'win32' || platform === 'darwin' ? slashed.toLowerCase() : slashed
}

interface ReviewStore {
  diffs: Record<string, DiffState>
  /** Files with an action in flight, so their controls can show it and not repeat it. */
  busy: Record<string, boolean>
  comments: ReviewComment[]

  diff(reviewId: string, path: string): DiffState | undefined
  loadDiff(reviewId: string, path: string, force?: boolean): Promise<void>
  keep(target: ReviewTarget): void
  undo(target: ReviewTarget): Promise<void>
  /** Takes back one hunk of the change, leaving the rest. */
  undoHunk(target: ReviewTarget, hunk: number): Promise<void>
  keepAll(session: string, turn: TurnReview): void
  undoAll(session: string, turn: TurnReview): Promise<void>
  addComment(comment: Omit<ReviewComment, 'id'>): void
  removeComment(id: string): void
  /** Sends the session's comments to its agent as one message. */
  sendComments(session: string): Promise<void>
  /** Opens a changed file in the editor at a line. */
  openInEditor(session: string, path: string, line?: number): Promise<void>
}

export const useReview = create<ReviewStore>((set, get) => {
  const setBusy = (key: string, value: boolean): void => {
    set((state) => {
      if (value) return { busy: { ...state.busy, [key]: true } }
      const { [key]: _done, ...busy } = state.busy
      return { busy }
    })
  }

  return {
    diffs: {},
    busy: {},
    comments: [],

    diff(reviewId, path) {
      return get().diffs[diffKey(reviewId, path)]
    },

    async loadDiff(reviewId, path, force = false) {
      const key = diffKey(reviewId, path)
      const current = get().diffs[key]
      if (current && !force && current.state !== 'error') return
      set((state) => ({ diffs: { ...state.diffs, [key]: { state: 'loading' } } }))
      try {
        const result = await api.chat.changeDiff(reviewId, path)
        set((state) => ({
          diffs: { ...state.diffs, [key]: { state: 'ready', before: result.before ?? '', after: result.after, tooLarge: result.tooLarge, beforeMissing: result.beforeMissing } }
        }))
      } catch (error) {
        logError('chat.changeDiff', error)
        set((state) => ({ diffs: { ...state.diffs, [key]: { state: 'error', message: errorMessage(error) } } }))
      }
    },

    keep(target) {
      useChat.getState().setReviewDecision(target.session, target.messageId, target.file.path, 'kept')
    },

    async undo(target) {
      const key = diffKey(target.reviewId, target.file.path)
      if (get().busy[key]) return
      setBusy(key, true)
      try {
        const action = await api.chat.undoChange(target.reviewId, target.file.path)
        useChat.getState().setReviewDecision(target.session, target.messageId, target.file.path, action)
        set((state) => {
          const { [key]: _gone, ...diffs } = state.diffs
          return { diffs }
        })
        useApp
          .getState()
          .toast(
            'success',
            action === 'removed'
              ? `Undid the creation of ${target.file.path}. It was moved to the agent's output folder.`
              : `Restored ${target.file.path} to its content before this reply.`
          )
      } catch (error) {
        logError('chat.undoChange', error)
        useApp.getState().toast('error', `Could not undo ${target.file.path}: ${errorMessage(error)}`)
      } finally {
        setBusy(key, false)
      }
    },

    async undoHunk(target, hunk) {
      const key = diffKey(target.reviewId, target.file.path)
      const diff = get().diffs[key]
      // Without the previous content, "before" is unknown, not empty: nothing can be taken back by part.
      if (get().busy[key] || diff?.state !== 'ready' || diff.after === null || diff.beforeMissing || target.file.created) return
      setBusy(key, true)
      try {
        const next = revertHunks(diff.before, diff.after, new Set([hunk]))
        await api.chat.revertPart(target.reviewId, target.file.path, diff.after, next)
        await get().loadDiff(target.reviewId, target.file.path, true)
        // Every hunk taken back one by one is the same as undoing the file.
        const updated = get().diffs[key]
        if (updated?.state === 'ready' && updated.after === updated.before) {
          useChat.getState().setReviewDecision(target.session, target.messageId, target.file.path, 'restored')
        }
      } catch (error) {
        logError('chat.revertPart', error)
        useApp.getState().toast('error', `Could not undo that change in ${target.file.path}: ${errorMessage(error)}`)
        // A conflict means the diff on screen is stale: show the current one.
        void get().loadDiff(target.reviewId, target.file.path, true)
      } finally {
        setBusy(key, false)
      }
    },

    keepAll(session, turn) {
      for (const file of turn.files.filter(isPending)) get().keep({ session, messageId: turn.messageId, reviewId: turn.reviewId, file })
    },

    async undoAll(session, turn) {
      // One at a time: each undo writes a file and reports its own outcome.
      for (const file of turn.files.filter(isPending)) {
        await get().undo({ session, messageId: turn.messageId, reviewId: turn.reviewId, file })
      }
    },

    addComment(comment) {
      set((state) => ({ comments: [...state.comments, { ...comment, id: uid() }] }))
    },

    removeComment(id) {
      set((state) => ({ comments: state.comments.filter((comment) => comment.id !== id) }))
    },

    async sendComments(session) {
      const comments = get().comments.filter((comment) => comment.session === session)
      if (comments.length === 0) return
      const lines = comments.map((comment) => {
        const quoted = comment.excerpt.trim().length > 0 ? `\n  > ${comment.excerpt.trim()}` : ''
        return `- \`${comment.path}\` ${comment.side === 'old' ? 'removed line' : 'line'} ${comment.line}: ${comment.text.trim()}${quoted}`
      })
      const message = `Review comments on your changes. Address each one:\n\n${lines.join('\n')}`
      const sent = await useChat.getState().send(message, [], session)
      if (sent) set((state) => ({ comments: state.comments.filter((comment) => comment.session !== session) }))
      else useApp.getState().toast('error', 'The comments were not sent: the session is busy. Send them when the reply finishes.')
    },

    async openInEditor(session, path, line) {
      const platform = useApp.getState().info?.platform
      const workspace = useWorkspace.getState()
      const target = normalize(path, platform)
      const within = (rootPath: string): boolean => {
        const root = normalize(rootPath, platform)
        return target.startsWith(`${root}/`)
      }
      const slashed = path.replace(/\\/g, '/')
      const relativeTo = (rootPath: string): string => slashed.slice(rootPath.replace(/\\/g, '/').replace(/\/+$/, '').length + 1)
      const open = Object.values(workspace.roots).find((item) => within(item.path))
      if (open) {
        await workspace.openFilePath(open.id, relativeTo(open.path), line)
        return
      }
      // The session's project folder is the natural root; otherwise the file's own folder.
      const conversation = useChat.getState().conversations[session]
      const project = conversation?.projectId ? useApp.getState().projects.find((item) => item.id === conversation.projectId) : undefined
      if (project?.rootPath && within(project.rootPath)) {
        const root = await workspace.openFolder(project.rootPath)
        if (root) await useWorkspace.getState().openFilePath(root.id, relativeTo(project.rootPath), line)
        return
      }
      // Otherwise the file's own folder would become a workspace folder: browsable,
      // and indexed when indexing is on. That can be a broad folder (the home
      // folder, for a dotfile), so it is the reader's call, never implicit.
      const cut = slashed.lastIndexOf('/')
      const parent = slashed.slice(0, cut)
      // A file at a drive or filesystem root keeps the separator: "C:" alone means
      // the current folder on drive C, and "" is no folder at all.
      const folder = cut <= 0 ? '/' : /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent
      const name = slashed.slice(cut + 1)
      useApp.getState().ask({
        title: 'Open its folder?',
        message: `${name} is outside the folders open in the Explorer and outside this session's project. Opening it adds ${folder} as a workspace folder${useApp.getState().settings.codebaseIndexing ? ', which is also indexed for search' : ''}.`,
        confirmLabel: 'Open folder',
        onConfirm: async () => {
          const root = await useWorkspace.getState().openFolder(folder)
          if (root) await useWorkspace.getState().openFilePath(root.id, name, line)
        }
      })
    }
  }
})
