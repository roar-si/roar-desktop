import { create } from 'zustand'
import type { Attachment } from '@shared/schemas'

/** Key for the composer of a chat that has not been started yet. */
export const NEW_CHAT_KEY = '__new__'

/**
 * Unsent text and attachments, kept per chat so switching chats never loses
 * what was being typed.
 */
interface ComposerStore {
  texts: Record<string, string>
  attachments: Record<string, Attachment[]>
  /** Incremented to ask the composer to take keyboard focus. */
  focusTick: number
  setText(key: string, text: string): void
  setAttachments(key: string, attachments: Attachment[]): void
  clear(key: string): void
  focus(): void
}

export const useComposer = create<ComposerStore>((set) => ({
  texts: {},
  attachments: {},
  focusTick: 0,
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
  focus() {
    set((state) => ({ focusTick: state.focusTick + 1 }))
  }
}))
