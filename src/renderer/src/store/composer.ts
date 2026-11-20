import { create } from 'zustand'
import type { Attachment } from '@shared/schemas'

/** Key for the composer of a chat that has not been started yet. */
export const NEW_CHAT_KEY = '__new__'

/** The composer key of a session; the draft has its own. */
export function composerKey(session: string | null): string {
  return session ?? NEW_CHAT_KEY
}

/**
 * Unsent text and attachments, kept per chat so switching chats never loses
 * what was being typed.
 */
interface ComposerStore {
  texts: Record<string, string>
  attachments: Record<string, Attachment[]>
  /** Asks one session's composer to take keyboard focus; the tick makes a repeat request count. */
  focusRequest: { key: string; tick: number } | null
  setText(key: string, text: string): void
  setAttachments(key: string, attachments: Attachment[]): void
  clear(key: string): void
  focus(key: string): void
  /** Adds text after what is already typed, on a new paragraph. */
  append(key: string, text: string): void
}

export const useComposer = create<ComposerStore>((set) => ({
  texts: {},
  attachments: {},
  focusRequest: null,
  setText(key, text) {
    set((state) => ({ texts: { ...state.texts, [key]: text } }))
  },
  setAttachments(key, attachments) {
    set((state) => ({ attachments: { ...state.attachments, [key]: attachments } }))
  },
  clear(key) {
    set((state) => {
      const { [key]: _text, ...texts } = state.texts
      const { [key]: _files, ...attachments } = state.attachments
      return { texts, attachments }
    })
  },
  focus(key) {
    set((state) => ({ focusRequest: { key, tick: (state.focusRequest?.tick ?? 0) + 1 } }))
  },
  append(key, text) {
    set((state) => {
      const current = state.texts[key] ?? ''
      const joined = current.trim().length === 0 ? text : `${current.replace(/\s+$/, '')}\n\n${text}`
      return { texts: { ...state.texts, [key]: joined } }
    })
  }
}))
