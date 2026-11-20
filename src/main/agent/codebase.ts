import type { CodebaseSearchResponse } from '@shared/schemas'
import type { SymbolResult } from '../codebase/workspaceIndex'

/**
 * How codebase search results read to the model: each result names its file
 * and line range (so the model can read exactly that part), the symbol it
 * holds, and which signals found it; the header says what kind of search ran
 * and anything that limits it.
 */

const SIGNAL_LABELS = { semantic: 'meaning', keyword: 'words', symbol: 'symbol name', path: 'file path' } as const

export function formatSearchResponse(response: CodebaseSearchResponse, scope: string): string {
  const kind = response.mode === 'hybrid' ? 'Hybrid search (meaning, exact words, symbol names and file paths)' : 'Lexical search (exact words, symbol names and file paths; no semantic signal)'
  const header = [`${kind} of ${scope} for "${response.query.trim()}": ${response.hits.length} result${response.hits.length === 1 ? '' : 's'}.`]
  if (response.note) header.push(response.note)
  if (response.refreshed > 0) header.push(`${response.refreshed} file${response.refreshed === 1 ? ' that had' : 's that had'} changed since indexing ${response.refreshed === 1 ? 'was' : 'were'} re-read before answering.`)
  if (response.hits.length === 0) return `${header.join(' ')}\nNothing matched. Try other words, or grep for an exact pattern.`
  const blocks = response.hits.map((hit, index) => {
    const signals = (Object.entries(hit.signals) as Array<[keyof typeof SIGNAL_LABELS, number]>).map(([signal, rank]) => `${SIGNAL_LABELS[signal]} #${rank}`).join(', ')
    const similarity = hit.similarity !== undefined ? `, similarity ${hit.similarity.toFixed(2)}` : ''
    const label = hit.symbol ? `  ${hit.symbol}${hit.kind && hit.kind !== 'code' && hit.kind !== 'text' ? ` (${hit.kind})` : ''}` : ''
    const lines = hit.snippet.split('\n').map((line, offset) => `${String(hit.snippetLine + offset).padStart(6)}  ${line}`)
    return `${index + 1}. ${hit.path}:${hit.startLine}-${hit.endLine}${label}  [${signals}${similarity}]\n${lines.join('\n')}`
  })
  return `${header.join(' ')}\n\n${blocks.join('\n\n')}\n\nRead a result's full range with read_file (offset = its first line).`
}

export function formatSymbolResult(name: string, result: SymbolResult, options: { references: boolean; offset: number; limit: number }, scope: string): string {
  const lines: string[] = []
  if (result.definitions.length > 0) {
    lines.push(`Definitions of ${name} in ${scope}:`)
    for (const symbol of result.definitions) lines.push(`  ${symbol.path}:${symbol.line}-${symbol.endLine}  ${symbol.kind} ${symbol.container ? `${symbol.container}.` : ''}${symbol.name}  — ${symbol.signature ?? ''}`)
  } else if (result.similar.length > 0) {
    lines.push(`No definition is named exactly ${name} in ${scope}. Names that start with it:`)
    for (const symbol of result.similar) lines.push(`  ${symbol.path}:${symbol.line}  ${symbol.kind} ${symbol.container ? `${symbol.container}.` : ''}${symbol.name}  — ${symbol.signature ?? ''}`)
  } else {
    lines.push(`No definition named ${name} was found in ${scope}.`)
  }
  if (options.references) {
    lines.push('')
    if (result.references.length === 0) lines.push(options.offset > 0 ? `No more references after ${options.offset}.` : `No other line mentions ${name}.`)
    else {
      lines.push(`Lines that mention ${name} (identifier occurrences, not type-aware references) ${options.offset + 1}–${options.offset + result.references.length}:`)
      for (const reference of result.references) lines.push(`  ${reference.path}:${reference.line}  ${reference.text}`)
      if (result.moreReferences) lines.push(`More follow. Continue with offset=${options.offset + options.limit}, or narrow with path or glob.`)
    }
  }
  if (result.refreshed > 0) lines.push('', `${result.refreshed} changed file${result.refreshed === 1 ? ' was' : 's were'} re-read before answering.`)
  return lines.join('\n')
}
