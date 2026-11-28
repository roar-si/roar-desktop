import { Check, Copy, Hash, Sparkles, TriangleExclamationPoint } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { BinaryReport, ExtractedString, ProjectDigest } from '@shared/schemas'
import { analysisToMarkdown } from '@/lib/analysisFormat'
import { cn, formatBytes } from '@/lib/utils'
import { useWorkspace } from '@/store/workspace'
import { useCopy } from '../Markdown'
import { Button, Spinner, Tooltip } from '../ui'

function Stat({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-card border border-line bg-control px-3 py-2">
      <p className="section-label">{label}</p>
      <Tooltip label={value}>
        <p className={cn('mt-0.5 truncate text-ui', mono && 'font-mono text-code')}>{value}</p>
      </Tooltip>
    </div>
  )
}

function EntropyBar({ entropy }: { entropy: number }) {
  const pct = Math.min(100, (entropy / 8) * 100)
  const high = entropy >= 7.2
  return (
    <div className="rounded-card border border-line bg-control px-3 py-2">
      <div className="flex items-center justify-between">
        <p className="section-label">Entropy</p>
        <p className={cn('font-mono text-code', high ? 'text-warning' : 'text-muted')}>{entropy.toFixed(2)} / 8</p>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-active">
        <div className={cn('h-full rounded-full', high ? 'bg-warning' : 'bg-ok')} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function Notes({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null
  return (
    <div className="space-y-1.5">
      {notes.map((note, index) => (
        <div key={index} className="flex items-start gap-2 rounded-card border border-warning/30 bg-warning-soft px-3 py-2 text-ui leading-relaxed">
          <TriangleExclamationPoint className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span className="selectable">{note}</span>
        </div>
      ))}
    </div>
  )
}

function Section({ title, count, children, defaultOpen = true }: { title: string; count?: number; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="overflow-hidden rounded-card border border-line">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between bg-hover px-3.5 py-2 text-left text-ui font-normal"
      >
        <span>
          {title}
          {count !== undefined ? <span className="ml-1.5 font-normal text-subtle">{count}</span> : null}
        </span>
        <span className="text-subtle">{open ? '−' : '+'}</span>
      </button>
      {open ? <div className="border-t border-line">{children}</div> : null}
    </section>
  )
}

function StringList({ strings }: { strings: ExtractedString[] }) {
  const [filter, setFilter] = useState('')
  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    return needle ? strings.filter((s) => s.value.toLowerCase().includes(needle)) : strings
  }, [strings, filter])
  return (
    <div dir="ltr">
      <div className="border-b border-line p-2">
        <input
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter strings…"
          aria-label="Filter strings"
          spellCheck={false}
          className="h-7 w-full rounded-control border border-line bg-control px-2 text-secondary placeholder:text-subtle transition-colors duration-150 ease-ui focus:border-fg/25 focus-visible:outline-none"
        />
      </div>
      <div className="max-h-72 overflow-auto p-1">
        {filtered.map((string, index) => (
          <div key={index} className="selectable flex gap-2 rounded-control px-2 py-0.5 font-mono text-code transition-colors duration-150 ease-ui hover:bg-hover">
            <span className={cn('shrink-0', string.encoding === 'utf16' ? 'text-muted' : 'text-subtle')}>
              {string.encoding === 'utf16' ? 'w' : 'a'}
            </span>
            <span className="break-all">{string.value}</span>
          </div>
        ))}
        {filtered.length === 0 ? <p className="px-2 py-3 text-secondary text-subtle">No strings match.</p> : null}
      </div>
    </div>
  )
}

function Sha({ value }: { value: string }) {
  const [copied, copy] = useCopy()
  return (
    <Tooltip label="Copy SHA-256">
      <button
        type="button"
        onClick={() => copy(value)}
        className="flex w-full items-center gap-2 rounded-card border border-line bg-control px-3 py-2 text-left transition-colors duration-150 ease-ui hover:bg-hover"
      >
      <Hash className="size-3.5 shrink-0 text-subtle" />
      <span className="min-w-0 flex-1 truncate font-mono text-code">{value}</span>
      {copied ? <Check className="size-3.5 shrink-0 text-ok" /> : <Copy className="size-3.5 shrink-0 text-subtle" />}
      </button>
    </Tooltip>
  )
}

function BinaryView({ report }: { report: BinaryReport }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Format" value={report.summary} />
        {report.arch ? <Stat label="Architecture" value={report.arch} /> : null}
        {report.subsystem ? <Stat label="Subsystem" value={report.subsystem} /> : null}
        <Stat label="Size" value={formatBytes(report.size)} />
        <EntropyBar entropy={report.entropy} />
      </div>
      <Sha value={report.sha256} />
      <Notes notes={report.notes} />

      {report.sections.length > 0 ? (
        <Section title="Sections" count={report.sections.length}>
          <div className="max-h-64 overflow-auto" dir="ltr">
            <table className="w-full text-secondary">
              <thead className="sticky top-0 bg-elevated text-subtle">
                <tr>
                  <th className="px-3 py-1.5 text-left font-normal">Name</th>
                  <th className="px-3 py-1.5 text-right font-normal">Size</th>
                  <th className="px-3 py-1.5 text-left font-normal">Flags</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {report.sections.map((section, index) => (
                  <tr key={index} className="border-t border-line/60">
                    <td className="px-3 py-1">{section.name}</td>
                    <td className="px-3 py-1 text-right text-muted">{formatBytes(section.size)}</td>
                    <td className="px-3 py-1 text-subtle">{section.flags}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}

      {report.imports.length > 0 ? (
        <Section title="Imports" count={report.imports.reduce((sum, i) => sum + Math.max(1, i.symbols.length), 0)}>
          <div className="max-h-72 space-y-2 overflow-auto p-3" dir="ltr">
            {report.imports.map((entry, index) => (
              <div key={index}>
                <p className="font-mono text-code font-normal text-fg">{entry.library}</p>
                {entry.symbols.length > 0 ? (
                  <p className="mt-0.5 font-mono text-meta leading-relaxed text-muted">{entry.symbols.join(', ')}</p>
                ) : null}
              </div>
            ))}
          </div>
        </Section>
      ) : null}

      {report.strings.length > 0 ? (
        <Section title="Strings" count={report.strings.length} defaultOpen={false}>
          <StringList strings={report.strings} />
        </Section>
      ) : null}
    </div>
  )
}

function SourceView({ digest }: { digest: ProjectDigest }) {
  const excerpts = digest.files.filter((file) => file.excerpt)
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Files" value={digest.fileCount.toLocaleString()} />
        <Stat label="Total size" value={formatBytes(digest.totalBytes)} />
      </div>
      {digest.languages.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {digest.languages.map((lang) => (
            <span key={lang.ext} className="rounded-full border border-line bg-hover px-2 py-0.5 text-secondary">
              <span className="font-mono">{lang.ext || '—'}</span> <span className="text-subtle">{lang.count}</span>
            </span>
          ))}
        </div>
      ) : null}
      <Notes notes={digest.notes} />
      <Section title="File tree">
        <pre className="selectable max-h-80 overflow-auto p-3 font-mono text-code leading-relaxed" dir="ltr">
          {digest.tree}
        </pre>
      </Section>
      {excerpts.length > 0 ? (
        <Section title="Key files" count={excerpts.length} defaultOpen={false}>
          <div className="max-h-96 space-y-3 overflow-auto p-3" dir="ltr">
            {excerpts.map((file) => (
              <div key={file.path}>
                <p className="mb-1 font-mono text-code font-normal">{file.path}</p>
                <pre className="selectable overflow-auto rounded-control border border-line bg-code-surface p-2 font-mono text-code leading-relaxed">
                  {file.excerpt}
                </pre>
              </div>
            ))}
          </div>
        </Section>
      ) : null}
    </div>
  )
}

export function AnalysisView() {
  const report = useWorkspace((state) => state.analysis)
  const loading = useWorkspace((state) => state.analysisLoading)
  const explain = useWorkspace((state) => state.explainAnalysis)
  const [copied, copy] = useCopy()

  if (loading && !report) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-muted">
        <Spinner className="size-6" />
        <p className="text-ui">Analyzing…</p>
      </div>
    )
  }
  if (!report) {
    return <p className="flex flex-1 items-center justify-center p-8 text-center text-ui text-muted">No analysis yet.</p>
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="analysis-view">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-heading font-semibold">{report.name}</span>
          <span className="text-meta text-subtle">{report.kind === 'binary' ? 'Static binary analysis' : 'Project architecture digest'}</span>
        </span>
        <Button size="sm" variant="ghost" icon={copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />} onClick={() => copy(analysisToMarkdown(report))}>
          Copy
        </Button>
        <Button size="sm" variant="primary" icon={<Sparkles className="size-3.5" />} onClick={explain}>
          Explain with AI
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {report.kind === 'binary' ? <BinaryView report={report} /> : <SourceView digest={report} />}
      </div>
    </div>
  )
}
