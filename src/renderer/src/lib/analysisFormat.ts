import type { AnalysisReport, BinaryReport, ProjectDigest } from '@shared/schemas'
import { formatBytes } from './utils'

/** The instruction paired with a report when asking the model to explain it. */
const BINARY_SYSTEM =
  'You are a reverse-engineering and malware-analysis assistant helping with static analysis. You are given a static structural summary of a binary (headers, sections, imported libraries, and extracted strings) — never the executed program. Explain what the binary most likely is and does, what its imports and strings suggest about its behaviour, and call out anything that warrants a closer look (packing, suspicious API combinations, network or filesystem activity). Be precise about what the evidence does and does not show, and do not fabricate capabilities the data does not support.'

const SOURCE_SYSTEM =
  'You are a senior software architect. You are given a digest of a source project (its file tree, language breakdown, and excerpts of central files). Explain the project\'s architecture: its purpose, the main components and how they fit together, the entry points and data flow, and notable patterns or risks. Ground every claim in the digest and say when something is unclear from it.'

export function analysisSystemPrompt(report: AnalysisReport): string {
  return report.kind === 'binary' ? BINARY_SYSTEM : SOURCE_SYSTEM
}

function binaryToMarkdown(report: BinaryReport): string {
  const lines: string[] = []
  lines.push(`# Static analysis: ${report.name}`, '')
  lines.push('## File', '')
  lines.push(`- **Format:** ${report.summary}`)
  lines.push(`- **Size:** ${formatBytes(report.size)} (${report.size.toLocaleString()} bytes)`)
  if (report.arch) lines.push(`- **Architecture:** ${report.arch}`)
  if (report.subsystem) lines.push(`- **Subsystem:** ${report.subsystem}`)
  if (report.endianness) lines.push(`- **Endianness:** ${report.endianness}`)
  lines.push(`- **Entropy:** ${report.entropy.toFixed(2)} / 8`)
  lines.push(`- **SHA-256:** \`${report.sha256}\``, '')

  if (report.sections.length > 0) {
    lines.push('## Sections', '', '| Name | Size | Flags |', '| --- | --- | --- |')
    for (const section of report.sections.slice(0, 60)) {
      lines.push(`| \`${section.name}\` | ${formatBytes(section.size)} | ${section.flags ?? ''} |`)
    }
    lines.push('')
  }

  if (report.imports.length > 0) {
    lines.push('## Imports', '')
    for (const entry of report.imports.slice(0, 60)) {
      const symbols = entry.symbols.slice(0, 40).join(', ')
      lines.push(`- **${entry.library}**${symbols ? `: ${symbols}${entry.symbols.length > 40 ? ', …' : ''}` : ''}`)
    }
    lines.push('')
  }

  if (report.strings.length > 0) {
    lines.push('## Strings (sample)', '', '```')
    for (const string of report.strings.slice(0, 200)) lines.push(string.value)
    lines.push('```', '')
  }

  if (report.notes.length > 0) {
    lines.push('## Notes', '')
    for (const note of report.notes) lines.push(`- ${note}`)
    lines.push('')
  }
  return lines.join('\n')
}

function sourceToMarkdown(digest: ProjectDigest): string {
  const lines: string[] = []
  lines.push(`# Project digest: ${digest.name}`, '')
  lines.push(`- **Files:** ${digest.fileCount.toLocaleString()}`)
  lines.push(`- **Total size:** ${formatBytes(digest.totalBytes)}`)
  if (digest.languages.length > 0) {
    lines.push(`- **Languages:** ${digest.languages.map((l) => `${l.ext} (${l.count})`).join(', ')}`)
  }
  lines.push('', '## File tree', '', '```', digest.tree, '```', '')

  const excerpts = digest.files.filter((file) => file.excerpt)
  if (excerpts.length > 0) {
    lines.push('## Key files', '')
    for (const file of excerpts) {
      lines.push(`### ${file.path}`, '', '```', file.excerpt!.trimEnd(), '```', '')
    }
  }
  if (digest.notes.length > 0) {
    lines.push('## Notes', '')
    for (const note of digest.notes) lines.push(`- ${note}`)
  }
  return lines.join('\n')
}

export function analysisToMarkdown(report: AnalysisReport): string {
  return report.kind === 'binary' ? binaryToMarkdown(report) : sourceToMarkdown(report)
}

/** The user-side message that carries a report into a chat for explanation. */
export function analysisChatMessage(report: AnalysisReport): string {
  const ask =
    report.kind === 'binary'
      ? 'Explain what this binary is and what it most likely does, based only on this static analysis. Highlight anything notable or worth a closer look.'
      : 'Explain the architecture of this project: its purpose, main components, how they fit together, and any notable patterns or risks.'
  return `${ask}\n\n${analysisToMarkdown(report)}`
}
