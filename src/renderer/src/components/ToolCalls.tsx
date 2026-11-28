import { AppWindow, BookMarked, BookOpenCheck, Braces, Brain, Camera, ChevronDown, CircleCheck, CircleX, FilePen, FilePlus, FileText, FolderOpen, Globe, LibraryBig, ListTree, LoaderCircle, MousePointerClick, Network, NotebookPen, Radio, RefreshCw, Scan, ScanSearch, Search, SearchCode, ShieldCheck, SquareTerminal, Terminal, TerminalSquare, Trash2, Wrench } from 'lucide-react'
import { memo, useState, type ReactNode } from 'react'
import type { ToolCall } from '@shared/schemas'
import { cn } from '@/lib/utils'
import { Tooltip } from './ui'
import { RunDetails } from './Verification'
import { Screenshot } from './browser/Screenshot'

export const ICONS: Record<string, typeof Terminal> = {
  run_command: Terminal,
  command_output: SquareTerminal,
  stop_command: SquareTerminal,
  read_file: FileText,
  write_file: FilePlus,
  edit_file: FilePen,
  list_directory: FolderOpen,
  glob: Search,
  grep: Search,
  search_repo: SearchCode,
  find_symbol: Braces,
  load_instructions: BookOpenCheck,
  web_search: Search,
  web_fetch: Globe,
  web_scrape: Scan,
  web_crawl: Network,
  verify: ShieldCheck,
  memory_status: Brain,
  memory_read: BookMarked,
  memory_write: NotebookPen,
  memory_edit: FilePen,
  memory_list: LibraryBig,
  memory_search: Search,
  memory_move: FolderOpen,
  memory_delete: Trash2,
  memory_index: RefreshCw,
  browser_navigate: AppWindow,
  browser_snapshot: ListTree,
  browser_act: MousePointerClick,
  browser_screenshot: Camera,
  browser_console: TerminalSquare,
  browser_network: Radio,
  browser_eval: Braces,
  browser_inspect: ScanSearch
}

export const LABELS: Record<string, string> = {
  run_command: 'Run',
  command_output: 'Output of',
  stop_command: 'Stop',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  list_directory: 'List',
  glob: 'Find',
  grep: 'Search',
  search_repo: 'Search code',
  find_symbol: 'Find symbol',
  load_instructions: 'Load instructions',
  web_search: 'Web search',
  web_fetch: 'Fetch',
  web_scrape: 'Scrape',
  web_crawl: 'Crawl',
  verify: 'Verify',
  memory_status: 'Memory',
  memory_read: 'Remember',
  memory_write: 'Remember',
  memory_edit: 'Update memory',
  memory_list: 'Memory files',
  memory_search: 'Search memory',
  memory_move: 'Move memory',
  memory_delete: 'Archive memory',
  memory_index: 'Memory index',
  browser_navigate: 'Browser',
  browser_snapshot: 'Read page',
  browser_act: 'Page',
  browser_screenshot: 'Screenshot',
  browser_console: 'Console',
  browser_network: 'Network',
  browser_eval: 'Run in page',
  browser_inspect: 'Inspect'
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** One line that says what the call does. */
export function summary(call: ToolCall): string {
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
    case 'search_repo':
      return `${str(input['query'])}${input['path'] ? `  in ${str(input['path'])}` : ''}${input['glob'] ? `  (${str(input['glob'])})` : ''}`
    case 'find_symbol':
      return `${str(input['name'])}${input['references'] === true ? '  + references' : ''}${input['path'] ? `  in ${str(input['path'])}` : ''}`
    case 'load_instructions':
      return Array.isArray(input['paths']) ? input['paths'].map(String).join(', ') : ''
    case 'command_output':
    case 'stop_command':
      return str(input['id'])
    case 'web_search': {
      const source = str(input['source'])
      return `${str(input['query'])}${source && source !== 'web' ? `  (${source})` : ''}`
    }
    case 'web_fetch':
      return `${str(input['method']) && str(input['method']).toUpperCase() !== 'GET' ? `${str(input['method']).toUpperCase()} ` : ''}${str(input['url'])}${input['save_to'] ? `  → ${str(input['save_to'])}` : ''}`
    case 'web_scrape':
      return `${str(input['url'])}${input['selector'] ? `  ${str(input['selector'])}` : ''}`
    case 'web_crawl':
      return `${str(input['url'])}${typeof input['max_pages'] === 'number' ? `  (≤ ${input['max_pages']} pages)` : ''}`
    case 'memory_status':
      return 'what is remembered'
    case 'memory_read':
      return str(input['path']) || 'MEMORY.md'
    case 'memory_write':
      return `${str(input['path'])}${input['mode'] === 'append' ? '  (append)' : ''}`
    case 'memory_edit':
      return str(input['path'])
    case 'memory_list':
      return input['include_archive'] === true ? 'with the archive' : 'active files'
    case 'memory_search':
      return `/${str(input['pattern'])}/${input['path'] ? `  in ${str(input['path'])}` : ''}`
    case 'memory_move':
      return `${str(input['from'])}  →  ${str(input['to'])}`
    case 'memory_delete':
      return str(input['path'])
    case 'memory_index':
      return str(input['action']) || 'read'
    case 'verify': {
      const parts: string[] = [str(input['path']) || 'changed projects']
      if (Array.isArray(input['checks'])) parts.push(input['checks'].map(String).join(', '))
      if (Array.isArray(input['commands']) && input['commands'].length > 0) parts.push(`${input['commands'].length} command${input['commands'].length === 1 ? '' : 's'}`)
      if (Array.isArray(input['probes']) && input['probes'].length > 0) parts.push(`${input['probes'].length} probe${input['probes'].length === 1 ? '' : 's'}`)
      if (input['scope'] === 'related') parts.push('related tests')
      if (input['plan_only'] === true) parts.push('plan only')
      return parts.join('  ·  ')
    }
    case 'browser_navigate': {
      const action = str(input['action']) || (input['url'] ? 'goto' : 'list_tabs')
      return action === 'goto' ? str(input['url']) : `${action.replace('_', ' ')}${input['url'] ? ` ${str(input['url'])}` : ''}${input['tab'] ? ` ${str(input['tab'])}` : ''}`
    }
    case 'browser_snapshot':
      return `${str(input['format']) || 'aria'}${input['ref'] || input['selector'] ? `  ${str(input['ref']) || str(input['selector'])}` : ''}`
    case 'browser_act': {
      const target = str(input['ref']) || str(input['selector']) || (typeof input['x'] === 'number' ? `${String(input['x'])},${String(input['y'])}` : '')
      const extra = input['action'] === 'type' ? `  "${str(input['text']).slice(0, 40)}"` : input['action'] === 'press' ? `  ${str(input['key'])}` : input['action'] === 'wait' ? `  ${str(input['wait_text']) || str(input['wait_selector'])}` : ''
      return `${str(input['action']).replace('_', ' ')}${target ? ` ${target}` : ''}${extra}`
    }
    case 'browser_screenshot':
      return `${input['full_page'] === true ? 'full page' : str(input['ref']) || str(input['selector']) || 'visible page'}${input['save_to'] ? `  → ${str(input['save_to'])}` : ''}`
    case 'browser_console':
      return `${str(input['level']) || 'all'}${input['pattern'] ? `  /${str(input['pattern'])}/` : ''}${typeof input['since'] === 'number' ? `  since #${String(input['since'])}` : ''}`
    case 'browser_network':
      return input['id'] ? `request ${str(input['id'])}${input['body'] === true ? ' + body' : ''}` : `${str(input['status']) || 'all'}${input['filter'] ? `  ${str(input['filter'])}` : ''}${input['type'] ? `  ${str(input['type'])}` : ''}`
    case 'browser_eval':
      return str(input['expression']).split(/\r?\n/)[0] ?? ''
    case 'browser_inspect':
      return `${str(input['ref']) || str(input['selector'])}${input['css'] ? '  + CSS experiment' : ''}${input['reset_css'] === true ? '  reset CSS' : ''}`
    default:
      return JSON.stringify(input)
  }
}

function Block({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="section-label mb-1">{label}</p>
      <pre className="selectable max-h-80 overflow-auto rounded-control bg-code-surface px-3 py-2 font-mono text-secondary leading-relaxed break-words whitespace-pre-wrap">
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
        {extras ? <p className="font-mono text-secondary text-subtle">{extras}</p> : null}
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
  if (call.name === 'memory_write') {
    const extras = [str(input['description']) ? `description: ${str(input['description'])}` : '', Array.isArray(input['tags']) && input['tags'].length > 0 ? `tags: ${input['tags'].map(String).join(', ')}` : '']
      .filter((part) => part.length > 0)
      .join('  ·  ')
    return (
      <>
        {extras ? <p className="font-mono text-secondary text-subtle">{extras}</p> : null}
        <Block label={input['mode'] === 'append' ? 'Appended content' : 'Content'}>{str(input['content']) || '(empty)'}</Block>
      </>
    )
  }
  if (call.name === 'memory_edit') {
    return (
      <>
        <Block label="Replace">{str(input['old_string']) || '(empty)'}</Block>
        <Block label="With">{str(input['new_string']) || '(empty)'}</Block>
      </>
    )
  }
  return <Block label="Input">{JSON.stringify(input, null, 2)}</Block>
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

export const ToolCallCard = memo(function ToolCallCard({ call }: { call: ToolCall }) {
  const [open, setOpen] = useState(false)
  const running = call.output === undefined
  const Icon = ICONS[call.name] ?? Wrench
  const shell = call.name === 'run_command' && typeof call.input['shell'] === 'string' ? call.input['shell'] : null

  return (
    <div
      className={cn(
        'group/tool animate-message-in rounded-control text-ui transition-[background-color,box-shadow] duration-150 ease-ui data-[flash=true]:bg-hover data-[flash=true]:ring-1 data-[flash=true]:ring-focus'
      )}
      data-tool={call.name}
      data-call-id={call.id}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-control px-1.5 py-1 text-left transition-colors duration-150 ease-ui hover:bg-hover/60"
      >
        <Icon className={cn('size-3.5 shrink-0', call.isError ? 'text-danger' : 'text-subtle')} />
        <span className={cn('shrink-0 font-normal', call.isError ? 'text-danger' : 'text-muted')}>{LABELS[call.name] ?? call.name}</span>
        {shell ? <span className="shrink-0 font-mono text-meta text-subtle">{shell}</span> : null}
        <span className="min-w-0 flex-1 truncate font-mono text-secondary text-muted">{summary(call)}</span>
        {call.cleared ? (
          <Tooltip label="Cleared from the model's context to make room; the model sees a note pointing to the saved file.">
            <span className="shrink-0 text-meta text-subtle">cleared</span>
          </Tooltip>
        ) : null}
        {call.durationMs !== undefined && !running ? (
          <span className="shrink-0 font-mono text-meta text-subtle tabular-nums">{formatDuration(call.durationMs)}</span>
        ) : null}
        <span key={running ? 'running' : call.isError ? 'error' : 'done'} className="flex shrink-0 animate-status-in">
          {running ? (
            <LoaderCircle className="size-3.5 animate-spin text-subtle" aria-label="Running" />
          ) : call.isError ? (
            <CircleX className="size-3.5 text-danger" aria-label="Failed" />
          ) : (
            <CircleCheck className="size-3 text-subtle opacity-60" aria-label="Done" />
          )}
        </span>
        <ChevronDown className={cn('size-3 shrink-0 text-subtle opacity-0 transition-[transform,opacity] duration-150 group-hover/tool:opacity-100 group-focus-within/tool:opacity-100', open && 'rotate-180 opacity-100')} />
      </button>
      {!open && call.images && call.images.length > 0 ? (
        <div className="flex flex-wrap gap-2 pb-1.5 pl-7">
          {call.images.map((image) => (
            <Screenshot key={image.path} image={image} caption={summary(call)} />
          ))}
        </div>
      ) : null}
      {open ? (
        <div className="ml-3 flex animate-fade-in flex-col gap-2.5 border-l border-line py-2 pr-1 pl-3">
          <InputDetails call={call} />
          {call.verification ? <RunDetails run={call.verification} /> : null}
          {running ? <p className="text-secondary text-subtle italic">Running…</p> : <Block label={call.isError ? 'Error' : 'Result'}>{call.output}</Block>}
          {call.images && call.images.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {call.images.map((image) => (
                <Screenshot key={image.path} image={image} caption={summary(call)} />
              ))}
            </div>
          ) : null}
          {call.outputPath ? (
            <p className="selectable font-mono text-secondary break-all text-subtle">
              {call.cleared ? 'Cleared from context · full result: ' : 'Full result: '}
              {call.outputPath}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
})

export function ToolCallList({ calls }: { calls: ToolCall[] }) {
  // The plan is shown as its own checklist at the top of the reply, so its call cards would only repeat it.
  // A failed call is shown: it has no checklist entry, and the error is the only sign anything went wrong.
  const visible = calls.filter((call) => call.name !== 'update_plan' || call.isError)
  if (visible.length === 0) return null
  return (
    <div className="my-1.5 flex flex-col gap-0.5">
      {visible.map((call) => (
        <ToolCallCard key={call.id} call={call} />
      ))}
    </div>
  )
}
