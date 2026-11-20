import { describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, conversationSchema, type Conversation, type Message } from '../../src/shared/schemas'
import { buildChildIndex, collectSubtree, deepestLeaf, getThread, pathTo, siblingsOf } from '../../src/shared/tree'

function message(id: string, parentId: string | null, createdAt: number, role: Message['role'] = 'user'): Message {
  return { id, parentId, role, content: id, createdAt, status: 'complete' }
}

/**
 *   u1 ─ a1 ─ u2 ─ a2
 *          └─ u2b ─ a2b ─ u3b
 *     └ a1b
 */
function sample(): Conversation {
  const messages = [
    message('u1', null, 1),
    message('a1', 'u1', 2, 'assistant'),
    message('a1b', 'u1', 9, 'assistant'),
    message('u2', 'a1', 3),
    message('a2', 'u2', 4, 'assistant'),
    message('u2b', 'a1', 5),
    message('a2b', 'u2b', 6, 'assistant'),
    message('u3b', 'a2b', 7)
  ]
  return {
    id: 'c1',
    title: 'Sample',
    createdAt: 1,
    updatedAt: 9,
    pinned: false,
    model: null,
    systemPrompt: '',
    personaId: null,
    projectId: null,
    agent: false,
    folds: [],
    params: { ...DEFAULT_PARAMS },
    messages: Object.fromEntries(messages.map((item) => [item.id, item])),
    leafId: 'a2'
  }
}

describe('conversation tree', () => {
  it('produces the visible thread from root to leaf', () => {
    expect(getThread(sample()).map((item) => item.id)).toEqual(['u1', 'a1', 'u2', 'a2'])
  })

  it('reports siblings in creation order', () => {
    const conversation = sample()
    const index = buildChildIndex(conversation)
    expect(siblingsOf(conversation, index, 'u2b')).toEqual({ ids: ['u2', 'u2b'], position: 1 })
    expect(siblingsOf(conversation, index, 'a1')).toEqual({ ids: ['a1', 'a1b'], position: 0 })
    expect(siblingsOf(conversation, index, 'u1')).toEqual({ ids: ['u1'], position: 0 })
  })

  it('follows the newest child down to a leaf', () => {
    const index = buildChildIndex(sample())
    expect(deepestLeaf(index, 'u2b')).toBe('u3b')
    expect(deepestLeaf(index, 'a1')).toBe('u3b')
    expect(deepestLeaf(index, 'a2')).toBe('a2')
  })

  it('collects a whole subtree', () => {
    const index = buildChildIndex(sample())
    expect(collectSubtree(index, 'a1').sort()).toEqual(['a1', 'a2', 'a2b', 'u2', 'u2b', 'u3b'])
  })

  it('survives a corrupted parent cycle', () => {
    const conversation = sample()
    conversation.messages.u1 = { ...conversation.messages.u1!, parentId: 'a2' }
    expect(pathTo(conversation, 'a2').length).toBe(4)
  })

  it('treats a message whose parent is missing as a root', () => {
    const conversation = sample()
    conversation.messages.orphan = message('orphan', 'gone', 20)
    const index = buildChildIndex(conversation)
    expect(index.get(null)?.map((item) => item.id)).toEqual(['u1', 'orphan'])
  })

  it('round-trips through the persisted schema', () => {
    expect(conversationSchema.parse(sample())).toEqual(sample())
  })
})
