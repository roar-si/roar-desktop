import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Language, Node as SyntaxNode, Parser } from '@vscode/tree-sitter-wasm'
import { DEFINITION_KINDS, DEFINITION_LINE, VALUE_DEFINITIONS, grammarFor, type Grammar, type SymbolKind } from './languages'

/**
 * Splits a file into chunks at syntax boundaries: each definition that fits
 * the budget is a chunk of its own (with the comments right above it), small
 * neighbours are merged, and a definition too large for one chunk is split
 * into its members, each carrying the name of what contains it. Files without
 * a grammar are split at headings (Markdown) or blank lines.
 */

/** Characters a chunk holds at most (about 500 tokens of code). */
export const MAX_CHUNK_CHARS = 2400
/** Definitions smaller than this are merged with their neighbours instead of standing alone. */
const MIN_CHUNK_CHARS = 400
/** Parsing one file longer than this is abandoned for line-based chunking. */
const PARSE_TIMEOUT_MS = 3000
/** Definitions deeper than this are not listed as symbols. */
const MAX_SYMBOL_DEPTH = 12

export interface SymbolDef {
  name: string
  kind: SymbolKind
  /** 1-based first and last line. */
  line: number
  endLine: number
  /** The definition this one is inside, if any. */
  container: string | null
  /** The definition's first line, trimmed. */
  signature: string
}

export interface Chunk {
  /** 1-based, inclusive. */
  startLine: number
  endLine: number
  kind: SymbolKind | 'section' | 'code' | 'text'
  /** The definitions that start in this chunk, outermost first. */
  symbol: string | null
  /** The definition this chunk is part of, when a large one was split. */
  container: string | null
  text: string
}

export interface ChunkedFile {
  chunks: Chunk[]
  symbols: SymbolDef[]
  parser: 'tree-sitter' | 'text'
}

/* ───────────── Parsers ───────────── */

interface TreeSitterModule {
  Parser: typeof Parser
  Language: typeof Language
}

/** Loads the tree-sitter runtime and each grammar once, on first use. */
class SyntaxParsers {
  private runtime: Promise<TreeSitterModule | null> | null = null
  private readonly languages = new Map<Grammar, Promise<Language | null>>()
  private failure: string | null = null

  /** Why parsing is unavailable, when it is. */
  get unavailable(): string | null {
    return this.failure
  }

  private load(): Promise<TreeSitterModule | null> {
    this.runtime ??= (async () => {
      try {
        const require = createRequire(import.meta.url)
        const entry = require.resolve('@vscode/tree-sitter-wasm')
        const module = require('@vscode/tree-sitter-wasm') as TreeSitterModule
        const wasm = await readFile(join(dirname(entry), 'tree-sitter.wasm'))
        // The runtime is handed its bytes rather than a path, so it loads the
        // same way from a folder or from inside the packaged app archive.
        await module.Parser.init({ wasmBinary: wasm, locateFile: (file: string) => join(dirname(entry), file) } as Parameters<typeof Parser.init>[0])
        return module
      } catch (error) {
        this.failure = error instanceof Error ? error.message : String(error)
        return null
      }
    })()
    return this.runtime
  }

  async language(grammar: Grammar): Promise<{ module: TreeSitterModule; language: Language } | null> {
    const module = await this.load()
    if (!module) return null
    let pending = this.languages.get(grammar)
    if (!pending) {
      pending = (async () => {
        try {
          const require = createRequire(import.meta.url)
          const dir = dirname(require.resolve('@vscode/tree-sitter-wasm'))
          return await module.Language.load(new Uint8Array(await readFile(join(dir, `tree-sitter-${grammar}.wasm`))))
        } catch {
          return null
        }
      })()
      this.languages.set(grammar, pending)
    }
    const language = await pending
    return language ? { module, language } : null
  }
}

const parsers = new SyntaxParsers()

/** Why syntax-aware chunking is unavailable (the runtime failed to load), or null. */
export function parserFailure(): string | null {
  return parsers.unavailable
}

/* ───────────── Chunking ───────────── */

/** Splits a file into chunks and lists its definitions. */
export async function chunkFile(path: string, text: string): Promise<ChunkedFile> {
  const lines = text.split(/\r?\n/)
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  if (lines.length === 0 || text.trim().length === 0) return { chunks: [], symbols: [], parser: 'text' }
  const grammar = grammarFor(path)
  if (grammar) {
    const loaded = await parsers.language(grammar)
    if (loaded) {
      const parser = new loaded.module.Parser()
      try {
        parser.setLanguage(loaded.language)
        const deadline = Date.now() + PARSE_TIMEOUT_MS
        const tree = parser.parse(text, null, { progressCallback: () => Date.now() > deadline })
        if (tree) {
          try {
            const symbols = collectSymbols(tree.rootNode, lines)
            const chunks = new TreeChunker(lines, symbols).chunk(tree.rootNode)
            return { chunks, symbols, parser: 'tree-sitter' }
          } finally {
            tree.delete()
          }
        }
      } finally {
        parser.delete()
      }
    }
  }
  return textChunks(path, lines)
}

/** Nodes that wrap a definition: `export …`, Python decorators, C++ templates. */
const WRAPPERS = new Set(['export_statement', 'decorated_definition', 'template_declaration', 'export_default_declaration'])

/** The definition inside a wrapper node, or the node itself. */
function unwrap(node: SyntaxNode): SyntaxNode {
  let current = node
  for (let depth = 0; depth < 4 && WRAPPERS.has(current.type); depth++) {
    const inner =
      current.childForFieldName('declaration') ??
      current.childForFieldName('definition') ??
      [...current.namedChildren].reverse().find((child) => child !== null && (DEFINITION_KINDS[child.type] !== undefined || child.type === 'lexical_declaration'))
    if (!inner) break
    current = inner
  }
  return current
}

/** The kind a node defines, or null when it is not a definition. */
function definitionKind(wrapped: SyntaxNode): SymbolKind | null {
  const node = unwrap(wrapped)
  const direct = DEFINITION_KINDS[node.type]
  if (direct) return direct
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarators = node.namedChildren.filter((child) => child?.type === 'variable_declarator')
    if (declarators.length !== 1) return null
    const value = declarators[0]!.childForFieldName('value')
    return value ? (VALUE_DEFINITIONS[value.type] ?? null) : null
  }
  return null
}

/** The declared name of a definition node. */
function definitionName(wrapped: SyntaxNode): string | null {
  const node = unwrap(wrapped)
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarator = node.namedChildren.find((child) => child?.type === 'variable_declarator')
    return declarator?.childForFieldName('name')?.text ?? null
  }
  if (node.type === 'impl_item') {
    const type = node.childForFieldName('type')?.text
    const trait = node.childForFieldName('trait')?.text
    return type ? (trait ? `impl ${trait} for ${type}` : `impl ${type}`) : null
  }
  const named = node.childForFieldName('name')
  if (named) return named.text
  // C and C++ functions name themselves through a chain of declarators.
  let declarator = node.childForFieldName('declarator')
  for (let depth = 0; declarator && depth < 8; depth++) {
    if (/identifier$|^qualified_identifier$|^destructor_name$|^operator_name$/.test(declarator.type)) return declarator.text
    declarator = declarator.childForFieldName('declarator') ?? declarator.namedChildren.find((child) => child !== null && /identifier$|declarator$/.test(child.type)) ?? null
  }
  // PowerShell names functions and classes with a dedicated child.
  const label = node.namedChildren.find((child) => child?.type === 'function_name' || child?.type === 'simple_name')
  return label?.text ?? null
}

const CONTAINER_KINDS = new Set<SymbolKind>(['class', 'interface', 'struct', 'trait', 'impl', 'enum'])

function collectSymbols(root: SyntaxNode, lines: string[]): SymbolDef[] {
  const symbols: SymbolDef[] = []
  const visit = (node: SyntaxNode, container: { name: string; kind: SymbolKind } | null, depth: number): void => {
    if (depth > MAX_SYMBOL_DEPTH) return
    for (const wrapper of node.namedChildren) {
      if (!wrapper) continue
      // An exported or decorated definition starts at its wrapper (`export`, a decorator).
      const child = unwrap(wrapper)
      let kind = definitionKind(child)
      const name = kind ? definitionName(child) : null
      if (kind && name) {
        if (kind === 'function' && container && CONTAINER_KINDS.has(container.kind)) kind = 'method'
        const line = wrapper.startPosition.row + 1
        const signatureLine = child.startPosition.row + 1
        symbols.push({
          name: name.length > 200 ? name.slice(0, 200) : name,
          kind,
          line,
          endLine: wrapper.endPosition.row + 1,
          container: container?.name ?? null,
          signature: (lines[signatureLine - 1] ?? '').trim().slice(0, 200)
        })
        visit(child, { name, kind }, depth + 1)
      } else {
        visit(wrapper, container, depth + 1)
      }
    }
  }
  visit(root, null, 0)
  return symbols
}

interface Pending {
  start: number
  end: number
  /** Rows of the comment nodes at the end of the range, which belong to whatever follows them. */
  trailingComments: number | null
}

class TreeChunker {
  private readonly chunks: Chunk[] = []
  /** Characters before each line, for measuring ranges. */
  private readonly offsets: number[]

  constructor(
    private readonly lines: string[],
    private readonly symbols: SymbolDef[]
  ) {
    this.offsets = new Array(lines.length + 1)
    let total = 0
    for (let index = 0; index < lines.length; index++) {
      this.offsets[index] = total
      total += lines[index]!.length + 1
    }
    this.offsets[lines.length] = total
  }

  chunk(root: SyntaxNode): Chunk[] {
    this.children(root.namedChildren.filter((node): node is SyntaxNode => node !== null), null, null, null)
    // Text outside every named node (a file of only comments, for example) still gets a chunk.
    if (this.chunks.length === 0) this.emit(0, this.lines.length - 1, null)
    return this.chunks
  }

  /** Characters in rows start..end, inclusive. */
  private size(start: number, end: number): number {
    return this.offsets[Math.min(end + 1, this.lines.length)]! - this.offsets[start]!
  }

  private emit(start: number, end: number, container: string | null): void {
    if (end < start) return
    // Blank lines at either end carry nothing.
    while (start < end && this.lines[start]!.trim() === '') start++
    while (end > start && this.lines[end]!.trim() === '') end--
    if (this.lines.slice(start, end + 1).every((line) => line.trim() === '')) return
    const defs = this.symbols.filter((symbol) => symbol.line - 1 >= start && symbol.line - 1 <= end)
    const outer = defs.filter((symbol) => !defs.some((other) => other !== symbol && other.line <= symbol.line && other.endLine >= symbol.endLine && (other.line < symbol.line || other.endLine > symbol.endLine)))
    const named = (outer.length > 0 ? outer : defs).slice(0, 3)
    this.chunks.push({
      startLine: start + 1,
      endLine: end + 1,
      kind: named[0]?.kind ?? 'code',
      symbol: named.length > 0 ? named.map((symbol) => symbol.name).join(', ') : null,
      container,
      text: this.lines.slice(start, end + 1).join('\n')
    })
  }

  /** Splits rows that hold no further structure into windows of the budget. */
  private windows(start: number, end: number, container: string | null): void {
    let from = start
    while (from <= end) {
      let to = from
      while (to < end && this.size(from, to + 1) <= MAX_CHUNK_CHARS) to++
      this.emit(from, to, container)
      from = to + 1
    }
  }

  /**
   * Chunks a list of sibling nodes. `lead` is a range (a header) that starts
   * the first chunk; `tail` is the last row of the enclosing node, closed into
   * the final chunk.
   */
  private children(nodes: SyntaxNode[], container: string | null, lead: { start: number; end: number } | null, tail: number | null): void {
    let pending: Pending | null = lead ? { start: lead.start, end: lead.end, trailingComments: null } : null
    const flush = (): void => {
      if (pending) this.emit(pending.start, pending.end, container)
      pending = null
    }
    for (const node of nodes) {
      const start = node.startPosition.row
      const end = node.endPosition.row
      if (pending && end <= pending.end) continue // Fully inside what is pending already (several nodes on one line).
      const kind = definitionKind(node)
      const isComment = node.type.includes('comment')
      const from = pending && start <= pending.end ? pending.end + 1 : start

      if (this.size(from, end) > MAX_CHUNK_CHARS) {
        // Comments directly above a large definition start its first chunk.
        const header = pending?.trailingComments !== null && pending?.trailingComments !== undefined ? pending.trailingComments : from
        if (pending && header > pending.start) {
          pending.end = header - 1
          flush()
        } else if (pending && header === pending.start) {
          pending = null
        } else flush()
        this.split(node, kind ? (definitionName(node) ?? container) : container, header, end, container)
        continue
      }

      if (kind && this.size(from, end) >= MIN_CHUNK_CHARS) {
        // A definition of its own: the comments right above it move with it.
        let begin = from
        if (pending?.trailingComments !== null && pending?.trailingComments !== undefined) {
          begin = pending.trailingComments
          if (begin > pending.start) {
            pending.end = begin - 1
            flush()
          } else pending = null
        } else flush()
        this.emit(begin, end, container)
        continue
      }

      if (pending && this.size(pending.start, end) > MAX_CHUNK_CHARS) {
        // Keep a run of comments with the node that follows them.
        const comments = pending.trailingComments
        if (comments !== null && comments > pending.start) {
          pending.end = comments - 1
          flush()
          pending = { start: comments, end, trailingComments: isComment ? comments : null }
          continue
        }
        flush()
      }
      if (!pending) pending = { start: from, end, trailingComments: isComment ? from : null }
      else {
        pending.end = end
        pending.trailingComments = isComment ? (pending.trailingComments ?? start) : null
      }
    }
    if (tail !== null) {
      if (pending) pending.end = Math.max(pending.end, tail)
      else if (this.chunks.length > 0) {
        const last = this.chunks.at(-1)!
        if (last.endLine - 1 < tail && this.size(last.startLine - 1, tail) <= MAX_CHUNK_CHARS + 200) {
          last.endLine = tail + 1
          last.text = this.lines.slice(last.startLine - 1, tail + 1).join('\n')
        }
      }
    }
    flush()
  }

  /** Splits one node too large for a chunk: into its members when it has a body, else into windows. */
  private split(wrapped: SyntaxNode, label: string | null, start: number, end: number, container: string | null): void {
    const node = unwrap(wrapped)
    const body = node.childForFieldName('body') ?? node.namedChildren.find((child) => child !== null && /body|block|declaration_list|field_declaration_list|class_body|statement_block|compound_statement|enum_body/.test(child.type)) ?? null
    const members = (body ?? node).namedChildren.filter((child): child is SyntaxNode => child !== null)
    if (members.length > 1 && members[0]!.startPosition.row > start - 1) {
      const headerEnd = Math.max(start, members[0]!.startPosition.row - 1)
      const lead = headerEnd >= start && this.size(start, headerEnd) <= MAX_CHUNK_CHARS / 2 ? { start, end: headerEnd } : null
      if (!lead) this.windows(start, headerEnd, container)
      this.children(members, label, lead, end)
      return
    }
    this.windows(start, end, label ?? container)
  }
}

/* ───────────── Text files ───────────── */

function textChunks(path: string, lines: string[]): ChunkedFile {
  const markdown = /\.(md|mdx|markdown)$/i.test(path)
  const symbols: SymbolDef[] = []
  // Paragraph or section starts: a heading in Markdown, a line after a blank line elsewhere.
  const starts: Array<{ row: number; heading: string | null }> = [{ row: 0, heading: null }]
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!
    if (markdown) {
      const heading = /^(#{1,6})\s+(.*\S)\s*$/.exec(line)
      if (heading) {
        if (row > 0) starts.push({ row, heading: heading[2]! })
        else starts[0] = { row: 0, heading: heading[2]! }
      }
    } else {
      const definition = DEFINITION_LINE.exec(line)
      if (definition) {
        symbols.push({ name: definition[2]!, kind: kindForKeyword(definition[1]!), line: row + 1, endLine: row + 1, container: null, signature: line.trim().slice(0, 200) })
      }
      if (row > 0 && line.trim() !== '' && lines[row - 1]!.trim() === '') starts.push({ row, heading: null })
    }
  }
  const chunks: Chunk[] = []
  let current: { start: number; end: number; headings: string[]; chars: number } | null = null
  const flush = (): void => {
    if (!current) return
    const text = lines.slice(current.start, current.end + 1).join('\n')
    if (text.trim().length > 0) {
      const defs = symbols.filter((symbol) => symbol.line - 1 >= current!.start && symbol.line - 1 <= current!.end).slice(0, 3)
      chunks.push({
        startLine: current.start + 1,
        endLine: current.end + 1,
        kind: markdown ? 'section' : defs[0]?.kind ?? 'text',
        symbol: markdown ? (current.headings.length > 0 ? current.headings.slice(0, 3).join(', ') : null) : defs.length > 0 ? defs.map((symbol) => symbol.name).join(', ') : null,
        container: null,
        text
      })
    }
    current = null
  }
  for (let index = 0; index < starts.length; index++) {
    const start = starts[index]!.row
    const end = (starts[index + 1]?.row ?? lines.length) - 1
    let chars = 0
    for (let row = start; row <= end; row++) chars += lines[row]!.length + 1
    if (current && current.chars + chars > MAX_CHUNK_CHARS) flush()
    if (chars > MAX_CHUNK_CHARS) {
      flush()
      // One long section or paragraph: windows of whole lines.
      let from = start
      let size = 0
      for (let row = start; row <= end; row++) {
        size += lines[row]!.length + 1
        if (size > MAX_CHUNK_CHARS && row > from) {
          current = { start: from, end: row - 1, headings: headingList(starts[index]!.heading), chars: size }
          flush()
          from = row
          size = lines[row]!.length + 1
        }
      }
      current = { start: from, end, headings: headingList(starts[index]!.heading), chars: size }
      continue
    }
    if (current) {
      current.end = end
      current.chars += chars
      current.headings.push(...headingList(starts[index]!.heading))
    } else current = { start, end, headings: headingList(starts[index]!.heading), chars }
  }
  flush()
  return { chunks, symbols, parser: 'text' }
}

function headingList(heading: string | null): string[] {
  return heading === null ? [] : [heading]
}

function kindForKeyword(keyword: string): SymbolKind {
  switch (keyword) {
    case 'class':
    case 'object':
    case 'record':
      return 'class'
    case 'struct':
      return 'struct'
    case 'enum':
      return 'enum'
    case 'trait':
    case 'protocol':
      return 'trait'
    case 'interface':
      return 'interface'
    case 'module':
    case 'defmodule':
    case 'extension':
      return 'module'
    case 'type':
      return 'type'
    default:
      return 'function'
  }
}
