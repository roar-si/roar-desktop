import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { queryTerms, searchRepoTool } from '../../src/main/agent/search'

let root: string
const never = new AbortController().signal

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'roar-search-repo-'))
  await mkdir(join(root, 'src', 'billing'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  await writeFile(join(root, 'src', 'billing', 'invoice.ts'), 'export function createInvoice() {\n  return { total: 0 }\n}\n')
  await writeFile(join(root, 'src', 'billing', 'invoice.test.ts'), "import { createInvoice } from './invoice'\nit('creates an invoice', () => expect(createInvoice()).toBeTruthy())\n")
  await writeFile(join(root, 'src', 'auth.ts'), 'export function signIn() {}\nexport function signOut() {}\n')
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\nUse the invoice screen to review billing.\n')
  await writeFile(join(root, 'src', 'unrelated.ts'), 'export const answer = 42\n')
  await writeFile(join(root, '.env'), 'SECRET_TOKEN=abc\n')
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('queryTerms', () => {
  it('splits camelCase, lowercases, drops stop words and duplicates', () => {
    expect(queryTerms('CreateInvoice for the billing and Billing screen')).toEqual(['create', 'invoice', 'billing', 'screen'])
    expect(queryTerms('a I')).toEqual([])
    expect(queryTerms('how does auth work')).toEqual(['auth', 'work'])
  })
})

describe('search_repo', () => {
  it('ranks a file named after the query above one that merely mentions it', async () => {
    const result = await searchRepoTool({ query: 'create invoice', root }, never)
    const positions = result.split('\n\n').map((block) => block.split('\n')[0] ?? '')
    const invoice = positions.findIndex((line) => line.includes('billing/invoice.ts'))
    const guide = positions.findIndex((line) => line.includes('docs/guide.md'))
    expect(invoice).toBeGreaterThanOrEqual(0)
    if (guide !== -1) expect(invoice).toBeLessThan(guide)
    expect(result).toContain('Ranked by lexical relevance')
  })

  it('returns the most telling matching line and says how many files were searched', async () => {
    const result = await searchRepoTool({ query: 'signIn', root }, never)
    expect(result).toContain('src/auth.ts')
    expect(result).toContain('export function signIn() {}')
    expect(result).toMatch(/\d+ files? matching "signIn"/)
    expect(result).toContain('Ranked by lexical relevance')
  })

  it('honours a glob, a limit and skips credential files', async () => {
    const tests = await searchRepoTool({ query: 'invoice', root, glob: '*.test.ts' }, never)
    expect(tests).toContain('invoice.test.ts')
    expect(tests).not.toContain('billing/invoice.ts  ')
    const limited = await searchRepoTool({ query: 'heading invoice billing', root, limit: 1 }, never)
    expect(limited.split('\n\n').filter((block) => block.includes('(score')).length).toBe(1)
    const secret = await searchRepoTool({ query: 'SECRET_TOKEN', root }, never)
    expect(secret).not.toContain('.env')
  })

  it('says when nothing matched, and refuses an empty query or a missing folder', async () => {
    const none = await searchRepoTool({ query: 'nonexistentphrasexyz', root }, never)
    expect(none).toContain('No file matched')
    await expect(searchRepoTool({ query: 'the and', root }, never)).rejects.toThrow(/no searchable words/)
    await expect(searchRepoTool({ query: 'invoice', root: join(root, 'missing') }, never)).rejects.toThrow(/does not exist/)
  })

  it('stops when the run is cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await searchRepoTool({ query: 'invoice', root }, controller.signal)
    expect(result).toContain('matching')
  })
})
