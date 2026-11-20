import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_CHUNK_CHARS, chunkFile, parserFailure, type Chunk } from '../../src/main/codebase/chunker'

const repo = join(import.meta.dirname, '..', '..')

/** Every non-blank line belongs to exactly one chunk, chunks are in order, and none overlap. */
function expectCoverage(text: string, chunks: Chunk[]): void {
  const lines = text.split(/\r?\n/)
  const owner = new Array<number>(lines.length + 1).fill(0)
  let previousEnd = 0
  for (const chunk of chunks) {
    expect(chunk.startLine).toBeGreaterThan(previousEnd)
    expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine)
    expect(chunk.text).toBe(lines.slice(chunk.startLine - 1, chunk.endLine).join('\n'))
    for (let line = chunk.startLine; line <= chunk.endLine; line++) owner[line]!++
    previousEnd = chunk.endLine
  }
  lines.forEach((line, index) => {
    if (line.trim() !== '') expect(owner[index + 1], `line ${index + 1} (${line.slice(0, 60)}) is covered once`).toBe(1)
  })
}

describe('chunkFile with tree-sitter', () => {
  it('loads the parser runtime', async () => {
    await chunkFile('a.ts', 'export const a = 1\n')
    expect(parserFailure()).toBeNull()
  })

  it('keeps each definition whole, with the comment above it, and merges small neighbours', async () => {
    const body = (name: string): string => `  // ${name} does real work here\n${Array.from({ length: 14 }, (_, i) => `  const ${name}${i} = compute(${i}, '${'x'.repeat(10)}')`).join('\n')}\n`
    const text = [
      "import { compute } from './compute'",
      "import { other } from './other'",
      '',
      '/** Creates an invoice for a customer. */',
      `export function createInvoice(customer: string) {\n${body('invoice')}  return other(customer)\n}`,
      '',
      'const small = 1',
      '',
      '// Signs the user in.',
      `export async function signIn(user: string) {\n${body('session')}  return user\n}`,
      ''
    ].join('\n')
    const result = await chunkFile('src/billing.ts', text)
    expect(result.parser).toBe('tree-sitter')
    expectCoverage(text, result.chunks)
    const invoice = result.chunks.find((chunk) => chunk.symbol?.includes('createInvoice'))
    expect(invoice?.text.startsWith('/** Creates an invoice')).toBe(true)
    expect(invoice?.text.trimEnd().endsWith('}')).toBe(true)
    const signIn = result.chunks.find((chunk) => chunk.symbol === 'signIn')
    expect(signIn?.text.startsWith('// Signs the user in.')).toBe(true)
    expect(result.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`)).toEqual(expect.arrayContaining(['function:createInvoice', 'function:signIn']))
  })

  it('splits a class too large for one chunk into its methods, labelled with the class', async () => {
    const methods = Array.from({ length: 12 }, (_, i) => `  method${i}(value: number): number {\n${Array.from({ length: 8 }, (_, j) => `    value = value * ${j} + ${i} // step ${j} of method ${i}`).join('\n')}\n    return value\n  }`).join('\n\n')
    const text = `export class Calculator {\n  private total = 0\n\n${methods}\n}\n`
    const result = await chunkFile('calc.ts', text)
    expectCoverage(text, result.chunks)
    expect(result.chunks.length).toBeGreaterThan(2)
    for (const chunk of result.chunks) expect(chunk.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS + 200)
    expect(result.chunks.slice(1).every((chunk) => chunk.container === 'Calculator')).toBe(true)
    expect(result.chunks[0]!.text.startsWith('export class Calculator {')).toBe(true)
    expect(result.chunks.at(-1)!.text.trimEnd().endsWith('}')).toBe(true)
    const method = result.symbols.find((symbol) => symbol.name === 'method5')
    expect(method).toMatchObject({ kind: 'method', container: 'Calculator' })
  })

  it('chunks real source files of this repository without gaps or overlaps', async () => {
    for (const file of ['src/main/agent/index.ts', 'src/main/agent/policy.ts', 'src/renderer/src/components/ToolCalls.tsx', 'scripts/prepare-search.mjs']) {
      const text = await readFile(join(repo, file), 'utf8')
      const result = await chunkFile(file, text)
      expect(result.parser).toBe('tree-sitter')
      expectCoverage(text, result.chunks)
      for (const chunk of result.chunks) expect(chunk.text.length, `${file}:${chunk.startLine}`).toBeLessThanOrEqual(MAX_CHUNK_CHARS * 1.25)
    }
  })

  it('finds definitions across languages', async () => {
    const python = await chunkFile('a.py', 'import os\n\n@cached\ndef load(path):\n    return path\n\nclass Store(Base):\n    def save(self):\n        pass\n')
    expect(python.symbols.map((symbol) => `${symbol.kind}:${symbol.name}:${symbol.container ?? ''}`)).toEqual(['function:load:', 'class:Store:', 'method:save:Store'])
    const go = await chunkFile('a.go', 'package main\n\nfunc (s *Server) Start() error { return nil }\n\ntype Server struct{}\n')
    expect(go.symbols.map((symbol) => symbol.name)).toEqual(['Start', 'Server'])
    const rust = await chunkFile('a.rs', 'struct S;\nimpl Display for S { fn fmt(&self) {} }\n')
    expect(rust.symbols.map((symbol) => symbol.name)).toEqual(['S', 'impl Display for S', 'fmt'])
    const cpp = await chunkFile('a.cpp', 'int add(int a, int b) { return a + b; }\nvoid Widget::draw() {}\n')
    expect(cpp.symbols.map((symbol) => symbol.name)).toEqual(['add', 'Widget::draw'])
  })
})

describe('chunkFile without a grammar', () => {
  it('splits Markdown at headings and names each section', async () => {
    const text = `# Guide\n\nIntro text.\n\n## Install\n\n${'Run the installer. '.repeat(80)}\n\n## Usage\n\n${'Open the app. '.repeat(120)}\n`
    const result = await chunkFile('docs/guide.md', text)
    expect(result.parser).toBe('text')
    expectCoverage(text, result.chunks)
    expect(result.chunks.map((chunk) => chunk.symbol)).toEqual(['Guide, Install', 'Usage'])
  })

  it('finds definitions by keyword in languages without a parser', async () => {
    const result = await chunkFile('Main.kt', 'package app\n\nfun main() {\n  println("hi")\n}\n\ndata class User(val name: String)\n')
    expect(result.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`)).toEqual(['function:main', 'class:User'])
    expectCoverage('package app\n\nfun main() {\n  println("hi")\n}\n\ndata class User(val name: String)\n', result.chunks)
  })

  it('returns nothing for an empty file', async () => {
    expect((await chunkFile('a.ts', '')).chunks).toEqual([])
    expect((await chunkFile('a.md', '\n\n')).chunks).toEqual([])
  })
})
