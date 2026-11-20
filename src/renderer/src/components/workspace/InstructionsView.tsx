import { FilePlus2, FileText, RefreshCw, Search, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { InstructionCreateRequest } from '@shared/ipc'
import type { InstructionActivation, InstructionSourceInfo } from '@shared/schemas'
import { cn, formatBytes } from '@/lib/utils'
import { useWorkspace } from '@/store/workspace'
import { Button, Field, IconButton, Segmented, Spinner, TextInput } from '../ui'

const ACTIVATION_LABELS: Record<InstructionActivation, string> = {
  always: 'Always',
  directory: 'Folder',
  glob: 'Matching files',
  requested: 'On request',
  manual: 'Manual'
}

function Badge({ children, tone = 'muted' }: { children: string; tone?: 'muted' | 'accent' | 'danger' }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded px-1.5 py-px text-[10.5px] font-medium',
        tone === 'accent' ? 'bg-accent-soft text-accent' : tone === 'danger' ? 'bg-danger-soft text-danger' : 'bg-hover text-muted'
      )}
    >
      {children}
    </span>
  )
}

function SourceRow({ source, onOpen }: { source: InstructionSourceInfo; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className="block w-full border-b border-line px-3 py-2.5 text-left last:border-0 hover:bg-hover" data-testid="instruction-source">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="w-5 shrink-0 text-right font-mono text-[11px] text-subtle tabular-nums" title="Precedence: later files win when instructions conflict">
          {source.order}
        </span>
        <FileText className="size-3.5 shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={source.path}>
          {source.path}
        </span>
        <Badge tone={source.error ? 'danger' : source.activation === 'always' ? 'accent' : 'muted'}>{source.error ? 'Not used' : ACTIVATION_LABELS[source.activation]}</Badge>
      </div>
      <p className={cn('mt-1 pl-[26px] text-[11.5px] leading-relaxed', source.error ? 'text-danger' : 'text-muted')}>{source.when}</p>
      <p className="mt-0.5 pl-[26px] text-[11px] text-subtle">
        {source.kind === 'agents' ? 'AGENTS.md' : 'Roar rule'} · {formatBytes(source.bytes)} · changed {new Date(source.modifiedAt).toLocaleString()}
        {source.truncated ? ' · longer than the model is given' : ''}
      </p>
    </button>
  )
}

/** Creates an AGENTS.md or a rule; the new file opens in the editor. */
function CreateForm({ rootId, onDone }: { rootId: string; onDone: () => void }) {
  const createInstruction = useWorkspace((state) => state.createInstruction)
  const [kind, setKind] = useState<'agents' | 'rule'>('agents')
  const [dir, setDir] = useState('')
  const [name, setName] = useState('')
  const [activation, setActivation] = useState<'always' | 'glob' | 'requested' | 'manual'>('always')
  const [globs, setGlobs] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (): Promise<void> => {
    const request: InstructionCreateRequest =
      kind === 'agents'
        ? { kind, dir }
        : { kind, dir, name, activation, ...(globs.trim() ? { globs } : {}), ...(description.trim() ? { description } : {}) }
    setBusy(true)
    const created = await createInstruction(rootId, request)
    setBusy(false)
    if (created) onDone()
  }

  return (
    <div className="space-y-3 border-b border-line bg-hover/30 p-3" data-testid="instruction-create">
      <Segmented
        value={kind}
        onChange={setKind}
        options={[
          { value: 'agents', label: 'AGENTS.md' },
          { value: 'rule', label: 'Rule' }
        ]}
      />
      <Field label="Folder" hint="Relative to the workspace; empty is the workspace itself. Instructions in a folder apply to work inside it.">
        <TextInput value={dir} onChange={(event) => setDir(event.target.value)} placeholder="e.g. src/api" spellCheck={false} />
      </Field>
      {kind === 'rule' ? (
        <>
          <Field label="Name">
            <TextInput value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. testing" spellCheck={false} data-testid="rule-name" />
          </Field>
          <Field label="Applies">
            <Segmented
              value={activation}
              onChange={setActivation}
              options={[
                { value: 'always', label: 'Always' },
                { value: 'glob', label: 'Files' },
                { value: 'requested', label: 'On request' },
                { value: 'manual', label: 'Manual' }
              ]}
            />
          </Field>
          {activation === 'glob' ? (
            <Field label="Globs" hint="Comma-separated, relative to the folder, such as **/*.test.ts, src/db/**.">
              <TextInput value={globs} onChange={(event) => setGlobs(event.target.value)} placeholder="**/*.test.ts" spellCheck={false} />
            </Field>
          ) : null}
          {activation === 'requested' || description ? (
            <Field label="Description" hint={activation === 'requested' ? 'The agent loads the rule when this matches its task.' : undefined}>
              <TextInput value={description} onChange={(event) => setDescription(event.target.value)} placeholder="e.g. How to write database migrations" />
            </Field>
          ) : null}
        </>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" loading={busy} onClick={() => void submit()} data-testid="instruction-create-submit">
          Create and edit
        </Button>
      </div>
    </div>
  )
}

/** The workspace's instruction files: what applies when, in which order, and why. */
export function InstructionsView() {
  const rootId = useWorkspace((state) => state.activeRootId)
  const entry = useWorkspace((state) => (rootId ? state.instructions[rootId] : undefined))
  const explanation = useWorkspace((state) => state.explanation)
  const loadInstructions = useWorkspace((state) => state.loadInstructions)
  const explainInstructions = useWorkspace((state) => state.explainInstructions)
  const openFilePath = useWorkspace((state) => state.openFilePath)
  const [creating, setCreating] = useState(false)
  const [probe, setProbe] = useState('')

  useEffect(() => {
    if (rootId) void loadInstructions(rootId)
  }, [rootId, loadInstructions])

  useEffect(() => {
    if (!rootId) return
    const timer = window.setTimeout(() => void explainInstructions(rootId, probe), 250)
    return () => window.clearTimeout(timer)
  }, [rootId, probe, explainInstructions])

  if (!rootId) return null
  const report = entry?.report

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="instructions-view">
      <div className="flex items-center gap-1 border-b border-line px-3 py-1.5">
        <p className="min-w-0 flex-1 text-[12px] text-muted">Project instructions for agents</p>
        {entry?.loading ? <Spinner className="size-3.5" /> : null}
        <IconButton label="Search for instruction files again" size="sm" onClick={() => void loadInstructions(rootId, true)}>
          <RefreshCw className="size-3.5" />
        </IconButton>
        <IconButton label="New instruction file" size="sm" active={creating} onClick={() => setCreating((value) => !value)}>
          <FilePlus2 className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {creating ? <CreateForm rootId={rootId} onDone={() => setCreating(false)} /> : null}
        {entry?.error ? (
          <p className="flex items-start gap-2 p-3 text-[12px] text-danger">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            {entry.error}
          </p>
        ) : null}
        {report && report.sources.length === 0 ? (
          <div className="p-4 text-[12.5px] leading-relaxed text-muted">
            <p className="font-medium text-fg">No instruction files yet</p>
            <p className="mt-1">
              An <span className="font-mono">AGENTS.md</span> at the root of the workspace applies to every agent reply here; one in a folder applies to work inside it. Rules in{' '}
              <span className="font-mono">.roar/rules</span> can apply always, to matching files, or when the agent asks for them.
            </p>
            <Button className="mt-3" size="sm" icon={<FilePlus2 className="size-3.5" />} onClick={() => setCreating(true)}>
              Create one
            </Button>
          </div>
        ) : null}
        {report && report.sources.length > 0 ? (
          <div>
            {report.sources.map((source) => (
              <SourceRow key={source.path} source={source} onOpen={() => void openFilePath(rootId, source.path)} />
            ))}
          </div>
        ) : null}
        {report ? (
          <div className="space-y-3 border-t border-line p-3">
            <p className="text-[11.5px] leading-relaxed text-subtle">{report.precedence} The text of these files is read from disk for every request and is not saved with chats; Roar project instructions and the default system prompt are separate and live in the chat's system prompt.</p>
            <Field label="Why does an instruction apply?" hint="Type a path in the workspace to see which files apply to work on it.">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
                <TextInput value={probe} onChange={(event) => setProbe(event.target.value)} placeholder="src/api/handler.ts" spellCheck={false} className="pl-8" data-testid="instruction-probe" />
              </div>
            </Field>
            {explanation && probe.trim() ? (
              <div className="space-y-1.5 text-[12px]" data-testid="instruction-explanation">
                {explanation.applies.length === 0 ? <p className="text-muted">No instruction file applies to {explanation.path}.</p> : null}
                {explanation.applies.map((item) => (
                  <p key={item.path} className="leading-relaxed">
                    <span className="font-mono text-ok">✓ {item.path}</span> <span className="text-muted">— {item.reason}</span>
                  </p>
                ))}
                {explanation.notApplied.map((item) => (
                  <p key={item.path} className="leading-relaxed text-subtle">
                    <span className="font-mono">✗ {item.path}</span> — {item.reason}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
