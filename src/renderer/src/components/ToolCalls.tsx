import { ChevronDown, CircleCheck, CircleX, FilePen, FilePlus, FileText, FolderOpen, LoaderCircle, Search, SquareTerminal, Terminal, Wrench } from 'lucide-react'
import { memo, useState, type ReactNode } from 'react'
import type { ToolCall } from '@shared/schemas'
import { cn } from '@/lib/utils'

const ICONS: Record<string, typeof Terminal> = {
  run_command: Terminal,
  command_output: SquareTerminal,
  stop_command: SquareTerminal,
  read_file: FileText,
  write_file: FilePlus,
  edit_file: FilePen,
  list_directory: FolderOpen,
  glob: Search,
  grep: Search
}

const LABELS: Record<string, string> = {
  run_command: 'Run',
  command_output: 'Output of',
  stop_command: 'Stop',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  list_directory: 'List',
  glob: 'Find',
  grep: 'Search'
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** One line that says what the call does. */
function summary(call: ToolCall): string {
  const input = call.input
  switch (call.name) {
    case 'run_command': {
      const first = str(input['command']).split(/\r?\n/)[0] ?? ''
      const multi = str(input['command']).includes('\n') ? ' …' : ''
      return `${first}${multi}`
    }
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      return str(input['path'])
    case 'list_directory':
      return str(input['path']) || '.'
    case 'glob':
      return `${str(input['pattern'])}${input['path'] ? `  in ${str(input['path'])}` : ''}`
    case 'grep':
      return `/${str(input['pattern'])}/${input['path'] ? `  in ${str(input['path'])}` : ''}${input['glob'] ? `  (${str(input['glob'])})` : ''}`
    case 'command_output':
    case 'stop_command':
      return str(input['id'])
    default:
      return JSON.stringify(input)
  }
}

function Block({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-[10.5px] font-medium tracking-wide text-subtle uppercase">{label}</p>
      <pre className="selectable max-h-80 overflow-auto rounded-lg bg-hover px-3 py-2 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap">
        {children}
      </pre>
    </div>
  )
}

/** The call's arguments, shown in the most readable form for each tool. */
function InputDetails({ call }: { call: ToolCall }) {
  const input = call.input
  if (call.name === 'run_command') {
    const extras = ['shell', 'cwd', 'timeout_ms', 'background']
      .filter((key) => input[key] !== undefined)
      .map((key) => `${key}: ${String(input[key])}`)
      .join('  ·  ')
    return (
      <>
        {extras ? <p className="font-mono text-[11.5px] text-subtle">{extras}</p> : null}
        <Block label="Command">{str(input['command'])}</Block>
      </>
    )
  }
  if (call.name === 'edit_file') {
    return (
      <>
        <Block label="Replace">{str(input['old_string']) || '(empty)'}</Block>
        <Block label="With">{str(input['new_string']) || '(empty)'}</Block>
      </>
    )
  }
  if (call.name === 'write_file') return <Block label="Content">{str(input['content']) || '(empty)'}</Block>
  return <Block label="Input">{JSON.stringify(input, null, 2)}</Block>
}

export const ToolCallCard = memo(function ToolCallCard({ call }: { call: ToolCall }) {
  const [open, setOpen] = useState(false)
  const running = call.output === undefined
  const Icon = ICONS[call.name] ?? Wrench
  const shell = call.name === 'run_command' && typeof call.input['shell'] === 'string' ? call.input['shell'] : null

  return (
    <div className={cn('rounded-xl border bg-elevated text-[13px]', call.isError ? 'border-danger/30' : 'border-line')} data-tool={call.name}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-hover/60"
      >
        <Icon className="size-3.5 shrink-0 text-muted" />
        <span className="shrink-0 font-medium text-muted">{LABELS[call.name] ?? call.name}</span>
        {shell ? <span className="shrink-0 rounded bg-hover px-1.5 py-px font-mono text-[10.5px] text-subtle">{shell}</span> : null}
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">{summary(call)}</span>
        {running ? (
          <LoaderCircle className="size-3.5 shrink-0 animate-spin text-accent" aria-label="Running" />
        ) : call.isError ? (
          <CircleX className="size-3.5 shrink-0 text-danger" aria-label="Failed" />
        ) : (
          <CircleCheck className="size-3.5 shrink-0 text-ok" aria-label="Done" />
        )}
        <ChevronDown className={cn('size-3.5 shrink-0 text-subtle transition-transform', open && 'rotate-180')} />
      </button>
      {open ? (
        <div className="flex animate-fade-in flex-col gap-2.5 border-t border-line px-3 py-2.5">
          <InputDetails call={call} />
          {running ? <p className="text-[12px] text-subtle italic">Running…</p> : <Block label={call.isError ? 'Error' : 'Result'}>{call.output}</Block>}
        </div>
      ) : null}
    </div>
  )
})

export function ToolCallList({ calls }: { calls: ToolCall[] }) {
  return (
    <div className="my-2.5 flex flex-col gap-1.5">
      {calls.map((call) => (
        <ToolCallCard key={call.id} call={call} />
      ))}
    </div>
  )
}
