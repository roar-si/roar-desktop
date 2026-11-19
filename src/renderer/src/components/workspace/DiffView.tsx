import { useMemo } from 'react'
import { diffLines, diffStats } from '@/lib/diff'
import { cn } from '@/lib/utils'

/** A unified, read-only line diff with add/remove gutters, for reviewing an edit. */
export function DiffView({ before, after, className }: { before: string; after: string; className?: string }) {
  const lines = useMemo(() => diffLines(before, after), [before, after])
  const stats = useMemo(() => diffStats(lines), [lines])

  return (
    <div className={cn('overflow-hidden rounded-xl border border-line bg-[var(--code-bg)]', className)} dir="ltr">
      <div className="flex items-center gap-3 border-b border-line px-3 py-1.5 text-[11.5px]">
        <span className="font-mono text-ok">+{stats.added}</span>
        <span className="font-mono text-danger">−{stats.removed}</span>
        <span className="text-subtle">{lines.length} lines</span>
      </div>
      <div className="max-h-[52vh] overflow-auto font-mono text-[12px] leading-[1.6]">
        {lines.map((line, index) => (
          <div
            key={index}
            className={cn(
              'flex whitespace-pre',
              line.type === 'add' && 'bg-ok/10',
              line.type === 'del' && 'bg-danger/10'
            )}
          >
            <span className="w-10 shrink-0 select-none px-1 text-right text-subtle tabular-nums">{line.oldLine ?? ''}</span>
            <span className="w-10 shrink-0 select-none px-1 text-right text-subtle tabular-nums">{line.newLine ?? ''}</span>
            <span
              className={cn(
                'w-4 shrink-0 select-none text-center',
                line.type === 'add' && 'text-ok',
                line.type === 'del' && 'text-danger',
                line.type === 'same' && 'text-subtle'
              )}
            >
              {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ''}
            </span>
            <span className="selectable flex-1 pr-3">{line.text || ' '}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
