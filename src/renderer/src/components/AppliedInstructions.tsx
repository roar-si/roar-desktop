import { BookOpenCheck, ChevronDown } from 'lucide-react'
import { useState } from 'react'
import type { AppliedInstruction } from '@shared/schemas'
import { cn } from '@/lib/utils'

const ACTIVATION: Record<AppliedInstruction['activation'], string> = {
  always: 'always',
  directory: 'folder',
  glob: 'matching files',
  requested: 'requested',
  manual: 'manual'
}

/** The project instruction files that applied to a reply, in precedence order, each with why it applied. */
export function AppliedInstructions({ applied }: { applied: AppliedInstruction[] }) {
  const [open, setOpen] = useState(false)
  if (applied.length === 0) return null
  return (
    <div className="mt-2.5 rounded-card border border-line text-secondary" data-testid="applied-instructions">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors duration-150 hover:bg-hover/60">
        <BookOpenCheck className="size-3.5 shrink-0 text-muted" />
        <span className="font-normal text-muted">Project instructions</span>
        <span className="min-w-0 flex-1 truncate font-mono text-secondary text-subtle">{applied.map((item) => item.path).join(' · ')}</span>
        <ChevronDown className={cn('size-3.5 shrink-0 text-subtle transition-transform duration-150', open && 'rotate-180')} />
      </button>
      {open ? (
        <ol className="animate-fade-in space-y-1 border-t border-line px-3 py-2">
          {applied.map((item, index) => (
            <li key={item.path} className="flex gap-2 leading-relaxed">
              <span className="w-4 shrink-0 text-right font-mono text-meta text-subtle tabular-nums">{index + 1}</span>
              <span className="min-w-0">
                <span className="font-mono text-secondary">{item.path}</span>
                <span className="text-subtle"> · {ACTIVATION[item.activation]} · {item.reason}</span>
                {item.truncated ? <span className="text-subtle"> · only part was given to the model</span> : null}
              </span>
            </li>
          ))}
          <li className="pt-1 text-meta text-subtle">Later files win where instructions conflict. Their text was read from disk for this reply and is not stored with the chat.</li>
        </ol>
      ) : null}
    </div>
  )
}
