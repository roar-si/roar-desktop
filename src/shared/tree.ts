import type { Conversation, Message } from './schemas'

/**
 * Conversations are stored as a tree: editing a prompt or regenerating a reply
 * adds a sibling instead of overwriting, and `leafId` selects the visible path.
 */

export type ChildIndex = Map<string | null, Message[]>

/** Children of every node (key `null` = roots), oldest first. */
export function buildChildIndex(conversation: Conversation): ChildIndex {
  const index: ChildIndex = new Map()
  for (const message of Object.values(conversation.messages)) {
    const key = message.parentId !== null && conversation.messages[message.parentId] ? message.parentId : null
    const list = index.get(key)
    if (list) list.push(message)
    else index.set(key, [message])
  }
  for (const list of index.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
  }
  return index
}

/** Messages from the root down to `leafId` (inclusive). Cycle-safe. */
export function pathTo(conversation: Conversation, leafId: string | null): Message[] {
  const path: Message[] = []
  const seen = new Set<string>()
  let cursor = leafId
  while (cursor !== null) {
    const message = conversation.messages[cursor]
    if (!message || seen.has(cursor)) break
    seen.add(cursor)
    path.push(message)
    cursor = message.parentId
  }
  return path.reverse()
}

/** The currently visible thread. */
export function getThread(conversation: Conversation): Message[] {
  return pathTo(conversation, conversation.leafId)
}

/** Follows the newest child at every level down to a leaf. */
export function deepestLeaf(index: ChildIndex, messageId: string): string {
  let cursor = messageId
  const seen = new Set<string>()
  while (!seen.has(cursor)) {
    seen.add(cursor)
    const children = index.get(cursor)
    if (!children || children.length === 0) break
    cursor = children[children.length - 1]!.id
  }
  return cursor
}

export interface SiblingInfo {
  ids: string[]
  position: number
}

export function siblingsOf(conversation: Conversation, index: ChildIndex, messageId: string): SiblingInfo {
  const message = conversation.messages[messageId]
  if (!message) return { ids: [messageId], position: 0 }
  const key = message.parentId !== null && conversation.messages[message.parentId] ? message.parentId : null
  const ids = (index.get(key) ?? [message]).map((item) => item.id)
  return { ids, position: Math.max(0, ids.indexOf(messageId)) }
}

/** Removes a message and everything below it. Returns the removed ids. */
export function collectSubtree(index: ChildIndex, messageId: string): string[] {
  const removed: string[] = []
  const stack = [messageId]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    removed.push(current)
    for (const child of index.get(current) ?? []) stack.push(child.id)
  }
  return removed
}
