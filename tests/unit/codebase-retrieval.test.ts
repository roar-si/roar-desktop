import { describe, expect, it } from 'vitest'
import { normalize } from '../../src/main/codebase/embeddings'
import { merkleTree, sha256 } from '../../src/main/codebase/merkle'
import { diversify, fuseRankings, pathMatches, queryStyle, termCoverage } from '../../src/main/codebase/ranking'
import { ftsQuery, identifierParts, indexTerms, queryTerms, singular } from '../../src/main/codebase/text'
import { VectorIndex, quantize } from '../../src/main/codebase/vectors'

describe('search terms', () => {
  it('splits identifiers the way code is written', () => {
    expect(identifierParts('createInvoice')).toEqual(['create', 'invoice'])
    expect(identifierParts('HTTPServerError')).toEqual(['http', 'server', 'error'])
    expect(identifierParts('parse_args_v2')).toEqual(['parse', 'args', 'v', '2'])
    expect(identifierParts('sha256')).toEqual(['sha', '256'])
  })

  it('indexes identifiers whole and in parts', () => {
    expect(indexTerms('const total = createInvoice(customer_id)').split(' ')).toEqual(['const', 'total', 'createinvoice', 'create', 'invoice', 'customer_id', 'customer', 'id'])
  })

  it('turns a query into terms, word groups and identifiers', () => {
    const terms = queryTerms('where do users get createInvoice entries')
    expect(terms.terms).toEqual(['users', 'user', 'createinvoice', 'create', 'invoice', 'entries', 'entry'])
    expect(terms.groups).toEqual([['users', 'user'], ['createinvoice', 'create', 'invoice'], ['entries', 'entry']])
    expect(terms.identifiers).toEqual(['createInvoice'])
    expect(terms.plain).toEqual(['users', 'entries'])
    expect(queryTerms('find Session store_id utf8 plain').identifiers).toEqual(['Session', 'store_id', 'utf8'])
    // A sentence's first word is capitalized because it starts the sentence, not because it is a name.
    expect(queryTerms('Parse server events').identifiers).toEqual([])
    expect(singular('classes')).toBe('class')
    expect(singular('status')).toBeNull()
    expect(singular('access')).toBeNull()
  })

  it('builds an FTS expression that cannot be broken by the query', () => {
    expect(ftsQuery(['invoice', 'total'])).toBe('"invoice" OR "total"')
    expect(ftsQuery(['a"b', 'ok'])).toBe('"ok"')
    expect(ftsQuery([])).toBeNull()
  })
})

describe('ranking', () => {
  it('tells sentences from code', () => {
    expect(queryStyle('where do users log in')).toBe('natural')
    expect(queryStyle('createInvoice')).toBe('code')
    expect(queryStyle('parse_args')).toBe('code')
    expect(queryStyle('session.close()')).toBe('code')
    expect(queryStyle('invoice total')).toBe('mixed')
  })

  it('fuses rankings so agreement between signals wins, weighted by the query style', () => {
    const fused = fuseRankings({ keyword: [1, 2, 3], semantic: [3, 4, 1], symbol: [3] }, 'mixed')
    // 2 and 4 each have one rank-2 hit: equal scores keep a fixed order (by chunk id).
    expect(fused.map((item) => item.chunkId)).toEqual([3, 1, 2, 4])
    expect(fused[0]!.ranks).toEqual({ keyword: 3, semantic: 1, symbol: 1 })
    // In a sentence, meaning outweighs a keyword match of the same rank.
    expect(fuseRankings({ keyword: [7], semantic: [8] }, 'natural')[0]!.chunkId).toBe(8)
    expect(fuseRankings({ keyword: [7], semantic: [8] }, 'code')[0]!.chunkId).toBe(7)
    // A keyword match on part of the query counts for less.
    expect(fuseRankings({ keyword: [7, 8] }, 'mixed', { keyword: new Map([[7, 0.3], [8, 1]]) })[0]!.chunkId).toBe(8)
  })

  it('keeps results diverse and measures coverage', () => {
    const items = ['a', 'a', 'a', 'a', 'b'].map((path, index) => ({ path, index }))
    expect(diversify(items, 10).map((item) => item.index)).toEqual([0, 1, 2, 4])
    expect(pathMatches('src/billing/InvoiceService.ts', ['invoice', 'billing', 'user'])).toBe(2)
    expect(termCoverage('Users can sign in', [['users', 'user'], ['log'], ['in']])).toBe(2 / 3)
  })
})

describe('Merkle snapshot', () => {
  it('names the exact content, independent of order, and changes with any edit, addition or removal', () => {
    const files = new Map([
      ['src/a.ts', sha256('a')],
      ['src/lib/b.ts', sha256('b')],
      ['README.md', sha256('r')]
    ])
    const tree = merkleTree(files)
    expect(merkleTree(new Map([...files].reverse())).root).toBe(tree.root)
    expect([...tree.dirs.keys()].sort()).toEqual(['', 'src', 'src/lib'])
    const edited = merkleTree(new Map([...files, ['src/lib/b.ts', sha256('b2')]]))
    expect(edited.root).not.toBe(tree.root)
    expect(edited.dirs.get('src/lib')).not.toBe(tree.dirs.get('src/lib'))
    expect(edited.dirs.get('')).not.toBe(tree.dirs.get(''))
    const removed = new Map(files)
    removed.delete('README.md')
    expect(merkleTree(removed).root).not.toBe(tree.root)
    expect(merkleTree(removed).dirs.get('src')).toBe(tree.dirs.get('src'))
    // A file and a folder of the same name are different entries.
    expect(merkleTree(new Map([['x', sha256('a')]])).root).not.toBe(merkleTree(new Map([['x/y', sha256('a')]])).root)
  })
})

describe('vector index', () => {
  const random = (seed: number, dims = 64): Float32Array => {
    let state = seed
    return normalize(Float32Array.from({ length: dims }, () => ((state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) - 0.5))
  }

  it('ranks like exact cosine similarity after quantization, and reuses freed slots', () => {
    const index = new VectorIndex()
    const vectors = Array.from({ length: 500 }, (_, id) => random(id + 1))
    vectors.forEach((vector, id) => {
      const { vector: bytes, scale } = quantize(vector)
      index.add(id, bytes, scale)
    })
    const query = random(9999)
    const exact = vectors.map((vector, id) => ({ id, score: vector.reduce((sum, value, i) => sum + value * query[i]!, 0) })).sort((a, b) => b.score - a.score)
    const found = index.search(query, 10)
    expect(found.map((item) => item.chunkId).slice(0, 5)).toEqual(exact.slice(0, 5).map((item) => item.id))
    for (const item of found) expect(Math.abs(item.similarity - exact.find((entry) => entry.id === item.chunkId)!.score)).toBeLessThan(0.02)

    index.remove(exact[0]!.id)
    expect(index.search(query, 1)[0]!.chunkId).toBe(exact[1]!.id)
    index.add(1000, quantize(query).vector, quantize(query).scale)
    expect(index.size).toBe(500)
    expect(index.search(query, 1)[0]).toMatchObject({ chunkId: 1000 })
    expect(index.search(query, 3, (id) => id % 2 === 0).every((item) => item.chunkId % 2 === 0)).toBe(true)
  })
})
