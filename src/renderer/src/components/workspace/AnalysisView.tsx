import { Check, Copy, Hash, Sparkles, TriangleExclamationPoint } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { BinaryReport, ExtractedString, ProjectDigest } from '@shared/schemas'
import { analysisToMarkdown } from '@/lib/analysisFormat'
import { cn, formatBytes } from '@/lib/utils'
import { useWorkspace } from '@/store/workspace'
import { useCopy } from '../Markdown'
import { Button, Spinner } from '../ui'

function Stat({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-lg border border-line bg-hover/40 px-3 py-2">
      <p className="text-[10.5px] tracking-wide text-subtle uppercase">{label}</p>
      <p className={cn('mt-0.5 truncate text-[13px]', mono && 'font-mono text-[12px]')} title={value}>
        {value}
      </p>
    </div>
  )
}

function EntropyBar({ entropy }: { entropy: number }) {
  const pct = Math.min(100, (entropy / 8) * 100)
  const high = entropy >= 7.2
  return (
    <div className="rounded-lg border border-line bg-hover/40 px-3 py-2">
      <div className="flex items-center justify-between">
        <p className="text-[10.5px] tracking-wide text-subtle uppercase">Entropy</p>
        <p className={cn('font-mono text-[12px]', high ? 'text-accent' : 'text-muted')}>{entropy.toFixed(2)} / 8</p>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-active">
        <div className={cn('h-full rounded-full', high ? 'bg-accent' : 'bg-ok')} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function Notes({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null
  return (
    <div className="space-y-1.5">
      {notes.map((note, index) => (
        <div key={index} className="flex items-start gap-2 rounded-lg border border-accent/25 bg-accent-soft px-3 py-2 text-[12.5px] leading-relaxed">
          <TriangleExclamationPoint className="mt-0.5 size-3.5 shrink-0 text-accent" />
          <span className="selectable">{note}</span>
        </div>
      ))}
    </div>
  )
}

function Section({ title, count, children, defaultOpen = true }: { title: string; count?: number; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="overflow-hidden rounded-xl border border-line">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between bg-hover/40 px-3.5 py-2 text-left text-[13px] font-semibold"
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
          className="h-7 w-full rounded-md border border-line bg-bg px-2 text-[12px] placeholder:text-subtle"
        />
      </div>
      <div className="max-h-72 overflow-auto p-1">
        {filtered.map((string, index) => (
          <div key={index} className="selectable flex gap-2 rounded px-2 py-0.5 font-mono text-[11.5px] hover:bg-hover">
            <span className={cn('shrink-0', string.encoding === 'utf16' ? 'text-accent/70' : 'text-subtle')}>
              {string.encoding === 'utf16' ? 'w' : 'a'}
            </span>
            <span className="break-all">{string.value}</span>
          </div>
        ))}
        {filtered.length === 0 ? <p className="px-2 py-3 text-[12px] text-subtle">No strings match.</p> : null}
      </div>
    </div>
  )
}

function Sha({ value }: { value: string }) {
  const [copied, copy] = useCopy()
  return (
    <button
      type="button"
      onClick={() => copy(value)}
      title="Copy SHA-256"
      className="flex w-full items-center gap-2 rounded-lg border border-line bg-hover/40 px-3 py-2 text-left hover:bg-hover"
    >
      <Hash className="size-3.5 shrink-0 text-subtle" />
      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{value}</span>
      {copied ? <Check className="size-3.5 shrink-0 text-ok" /> : <Copy className="size-3.5 shrink-0 text-subtle" />}
    </button>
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
            <table className="w-full text-[12px]">
              <thead className="sticky top-0 bg-elevated text-subtle">
                <tr>
                  <th className="px-3 py-1.5 text-left font-medium">Name</th>
                  <th className="px-3 py-1.5 text-right font-medium">Size</th>
                  <th className="px-3 py-1.5 text-left font-medium">Flags</th>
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
                <p className="font-mono text-[12px] font-semibold text-fg">{entry.library}</p>
                {entry.symbols.length > 0 ? (
                  <p className="mt-0.5 font-mono text-[11px] leading-relaxed text-muted">{entry.symbols.join(', ')}</p>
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
            <span key={lang.ext} className="rounded-full border border-line bg-hover/40 px-2 py-0.5 text-[11.5px]">
              <span className="font-mono">{lang.ext || '—'}</span> <span className="text-subtle">{lang.count}</span>
            </span>
          ))}
        </div>
      ) : null}
      <Notes notes={digest.notes} />
      <Section title="File tree">
        <pre className="selectable max-h-80 overflow-auto p-3 font-mono text-[11.5px] leading-[1.5]" dir="ltr">
          {digest.tree}
        </pre>
      </Section>
      {excerpts.length > 0 ? (
        <Section title="Key files" count={excerpts.length} defaultOpen={false}>
          <div className="max-h-96 space-y-3 overflow-auto p-3" dir="ltr">
            {excerpts.map((file) => (
              <div key={file.path}>
                <p className="mb-1 font-mono text-[12px] font-semibold">{file.path}</p>
                <pre className="selectable overflow-auto rounded-lg border border-line bg-[var(--code-bg)] p-2 font-mono text-[11px] leading-[1.5]">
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
        <p className="text-[13px]">Analyzing…</p>
      </div>
    )
  }
  if (!report) {
    return <p className="flex flex-1 items-center justify-center p-8 text-center text-[13px] text-muted">No analysis yet.</p>
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="analysis-view">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold">{report.name}</span>
          <span className="text-[11px] text-subtle">{report.kind === 'binary' ? 'Static binary analysis' : 'Project architecture digest'}</span>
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
