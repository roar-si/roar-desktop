import { existsSync, statSync } from 'node:fs'
import { arch, homedir, release, type as osType, version as osVersion } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { clipMiddle } from '@shared/context'
import type { AgentRequest, VerificationRun } from '@shared/schemas'
import type { Logger } from '../logger'
import type { ToolCallRequest, ToolDefinition } from '../providers/types'
import { CloudShell, type SocketFactory, type TokenSource } from './cloudshell'
import { ToolError, editFileTool, globTool, grepTool, listDirectoryTool, readFileTool, resolvePath, writeFileTool } from './files'
import { executeFoldTool, foldDefinitions, foldInputs, type FoldArchive, type FoldToolBudget } from './folds'
import { MAX_RESULT_CHARS, conversationDir, previewOutput, privateDir, saveToolOutput } from './output'
import { BackgroundRegistry, runProcess, type BackgroundSnapshot, type ProcessOutcome } from './process'
import { ShellRegistry, findOnPath, type ShellId, type ShellInfo } from './shells'
import { bool, int, object, str } from './toolSchema'
import type { PageInspector } from './verify/probes'
import { VerificationSession, type CommandRecord, type Progress } from './verify/session'
import { VerificationStore } from './verify/store'
import { verifyDefinition, verifyInputs } from './verify/tool'
import { WebTools, webDefinitions, webInputs, type WebOptions } from './web'

const DEFAULT_TIMEOUT_MS = 120_000
/** web_fetch's own largest default page. */
const WEB_PAGE_CHARS = 50_000

export interface ToolOutcome {
  /** What the model is shown. */
  output: string
  isError: boolean
  /** The complete result, when it was longer than the model is shown. */
  outputPath?: string
  /** Verification evidence the call produced (the verify tool, or a check recognized in a command). */
  verification?: VerificationRun
  /** What a foreground run_command did, for recognizing checks in it. */
  command?: CommandRecord
}

export interface ToolContext {
  cwd: string
  signal: AbortSignal
  /** Folded parts of this conversation, readable through the context tools. */
  folds?: FoldArchive[]
  /** Where complete results and previous file versions are kept. Without it, long results are clipped. */
  outputDir?: string
  /** Characters of one result the model is shown (default MAX_RESULT_CHARS). */
  resultLimit?: number
  /** The reply's verification: what changed, and the evidence recorded about it. */
  verification?: VerificationSession
  /** Reports what a long-running verification is doing. */
  progress?: Progress
}

/** Where the agent keeps files of its own: per-conversation outputs and per-project memory. */
export interface AgentPaths {
  outputs: string
  memory: string
  /** The last known check results of each project, kept across conversations as baselines. */
  verification?: string
}

/** The folders and settings one agent run works with. */
export interface AgentSession {
  cwd: string
  outputDir: string
  /** Absent when the runtime was created without `AgentPaths`. */
  memoryDir?: string
  /** Whether the memory folder is the project's own or shared by chats outside projects. */
  memoryScope: 'project' | 'general'
  startedAt?: number
}

/** What the system prompt states about the model's context. */
export interface ContextFacts {
  contextWindow?: number
  /** Request size at which old tool results are cleared, or undefined when that is off. */
  clearAt?: number
  resultLimit: number
  /** Roar runs the checks itself when a reply ends with unverified changes. */
  verifyGate?: boolean
}

/**
 * Tools that only read. Calls to them in one turn run concurrently; every other
 * call is a barrier that runs alone, in the order the model gave.
 */
const READ_ONLY_TOOLS = new Set(['read_file', 'list_directory', 'glob', 'grep', 'command_output', 'web_search', 'web_scrape', 'unfold_context', 'search_context'])

function localDate(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

/* ───────────── Tool input schemas ───────────── */

const pathField = z.string().min(1)
const inputs = {
  read_file: z.object({ path: pathField, offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).optional() }),
  write_file: z.object({ path: pathField, content: z.string() }),
  edit_file: z.object({ path: pathField, old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }),
  list_directory: z.object({ path: pathField.optional() }),
  glob: z.object({ pattern: z.string().min(1), path: pathField.optional(), offset: z.number().int().min(0).optional() }),
  grep: z.object({
    pattern: z.string().min(1),
    path: pathField.optional(),
    glob: z.string().min(1).optional(),
    case_insensitive: z.boolean().optional(),
    output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
    context: z.number().int().min(0).optional(),
    head_limit: z.number().int().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    multiline: z.boolean().optional()
  }),
  run_command: z.object({
    command: z.string().min(1),
    shell: z.string().optional(),
    cwd: pathField.optional(),
    timeout_ms: z.number().int().min(1).optional(),
    background: z.boolean().optional()
  }),
  command_output: z.object({ id: z.string().min(1), wait_ms: z.number().int().min(0).optional() }),
  stop_command: z.object({ id: z.string().min(1) }),
  ...webInputs,
  ...verifyInputs,
  ...foldInputs
} as const
type ToolName = keyof typeof inputs

function shellEnumDescription(shells: ShellInfo[], fallback: ShellInfo): string {
  const lines = shells.map((shell) => `"${shell.id}": ${shell.label}${shell.detail ? ` — ${shell.detail}` : ''}`)
  return `Shell to run the command in. Default: "${fallback.id}". Available on this computer:\n${lines.join('\n')}`
}

function definitions(shells: ShellInfo[], fallback: ShellInfo): ToolDefinition[] {
  const pathHelp = 'Absolute path anywhere on this computer, or relative to the working directory. "~" is the home folder.'
  return [
    {
      name: 'read_file',
      description:
        'Read a text file from anywhere on this computer. Returns lines prefixed with their line numbers (cat -n style). A page holds up to 2000 lines and stops early at a character budget; the result says where to continue. Use offset and limit to read any part of a long file.',
      parameters: object({ path: str(pathHelp), offset: int('1-based line to start from.'), limit: int('Number of lines to read.') }, ['path'])
    },
    {
      name: 'write_file',
      description:
        'Create or overwrite a file anywhere on this computer with the given content. Parent directories are created as needed. When a file is overwritten, its previous version is saved and the result names the copy.',
      parameters: object({ path: str(pathHelp), content: str('The complete new file content.') }, ['path', 'content'])
    },
    {
      name: 'edit_file',
      description:
        'Replace exact text in a file. old_string must match the current file content exactly (including whitespace) and be unique unless replace_all is true. Read the file first. An empty old_string on a missing file creates it. The previous version is saved and the result names the copy.',
      parameters: object(
        {
          path: str(pathHelp),
          old_string: str('The exact text to replace.'),
          new_string: str('The replacement text.'),
          replace_all: bool('Replace every occurrence instead of exactly one.')
        },
        ['path', 'old_string', 'new_string']
      )
    },
    {
      name: 'list_directory',
      description: 'List the entries of a directory (folders first, with file sizes). Defaults to the working directory.',
      parameters: object({ path: str(pathHelp) }, [])
    },
    {
      name: 'glob',
      description:
        'Find files by glob pattern, such as "**/*.ts" or "src/**/test_*.py". Absolute patterns work too. Returns absolute paths, most recently modified first. .git and node_modules are skipped unless the pattern names them.',
      parameters: object(
        { pattern: str('Glob pattern.'), path: str(`Directory to search from. ${pathHelp}`), offset: int('Matches to skip, to page through a long list (default 0).') },
        ['pattern']
      )
    },
    {
      name: 'grep',
      description:
        'Search file contents with a JavaScript regular expression, recursively from a directory (or within one file). .git and node_modules are skipped. output_mode "files_with_matches" (default) lists files, "content" shows matching lines as path:line:text, "count" gives matches per file.',
      parameters: object(
        {
          pattern: str('Regular expression (JavaScript syntax).'),
          path: str(`File or directory to search. Defaults to the working directory. ${pathHelp}`),
          glob: str('Only search files matching this glob, such as "*.ts" or "src/**/*.{js,jsx}".'),
          case_insensitive: bool('Ignore case.'),
          output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count'], description: 'What to return.' },
          context: int('Lines of context around each match (content mode).'),
          head_limit: int('Maximum results to return (default 500).'),
          offset: int('Results to skip, to page through a long result list (default 0).'),
          multiline: bool('Let the pattern span lines (. matches newlines).')
        },
        ['pattern']
      )
    },
    {
      name: 'run_command',
      description:
        'Run a command or script on this computer and return its combined stdout/stderr and exit code. Any command is allowed: builds, tests, git, package managers, installers, scripts, system administration. Multi-line scripts are fine. Each call starts a fresh shell process in the working directory (or cwd); use background for servers, watchers and other long-running processes. Commands get no interactive input, so pass flags that avoid prompts.',
      parameters: object(
        {
          command: str('The command or script, in the chosen shell\'s syntax.'),
          shell: { type: 'string', enum: shells.map((shell) => shell.id), description: shellEnumDescription(shells, fallback) },
          cwd: str(`Directory to run in. ${pathHelp}`),
          timeout_ms: int(`Stop the command after this many milliseconds. Default ${DEFAULT_TIMEOUT_MS}.`),
          background: bool('Start the command and return immediately with an id; read its output later with command_output and end it with stop_command.')
        },
        ['command']
      )
    },
    {
      name: 'command_output',
      description: 'Read new output from a background command started by run_command, and whether it is still running.',
      parameters: object(
        { id: str('The id run_command returned.'), wait_ms: int('Wait up to this long for new output or for the command to finish before returning.') },
        ['id']
      )
    },
    {
      name: 'stop_command',
      description: 'Stop a background command (and every process it started).',
      parameters: object({ id: str('The id run_command returned.') }, ['id'])
    },
    ...webDefinitions(),
    verifyDefinition()
  ]
}

/* ───────────── Azure credentials ───────────── */

/** Reads an ARM token from the Azure CLI, or failing that from Azure PowerShell. */
function azureTokens(shells: ShellRegistry): TokenSource {
  return async () => {
    const env = await shells.environment()
    const pathValue = env[Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH']
    const failures: string[] = []
    const never = new AbortController().signal
    const cwd = homedir()

    const az = findOnPath('az', pathValue)
    if (az) {
      const args = ['account', 'get-access-token', '--resource', 'https://management.azure.com/', '--output', 'json']
      // az on Windows is a batch file, which must run through cmd.exe.
      const spec =
        process.platform === 'win32' && /\.(cmd|bat)$/i.test(az)
          ? { file: env['ComSpec'] ?? 'cmd.exe', args: [`/d /s /c ""${az}" ${args.join(' ')}"`], cwd, env, windowsVerbatimArguments: true }
          : { file: az, args, cwd, env }
      const result = await runProcess(spec, { timeoutMs: 60_000, signal: never })
      if (result.exitCode === 0) {
        try {
          const json = JSON.parse(result.output.slice(result.output.indexOf('{'))) as Record<string, unknown>
          const token = json['accessToken']
          const expires = typeof json['expires_on'] === 'number' ? json['expires_on'] * 1000 : Date.parse(String(json['expiresOn'] ?? ''))
          if (typeof token === 'string') return { token, expiresAt: Number.isFinite(expires) ? expires : Date.now() + 30 * 60_000 }
        } catch {
          failures.push('The Azure CLI returned an unreadable token.')
        }
      } else {
        failures.push(`Azure CLI: ${result.output.trim().slice(0, 500) || `exit code ${result.exitCode}`}`)
      }
    } else {
      failures.push('The Azure CLI (az) is not installed.')
    }

    const pwsh = (await shells.shells()).find((shell) => shell.id === 'pwsh' || shell.id === 'powershell')
    if (pwsh) {
      const script =
        "$ErrorActionPreference = 'Stop'; Import-Module Az.Accounts; $t = Get-AzAccessToken -ResourceUrl 'https://management.azure.com/'; $v = $t.Token; if ($v -is [securestring]) { $v = [System.Net.NetworkCredential]::new('', $v).Password }; Write-Output ($v + '|' + $t.ExpiresOn.ToUnixTimeSeconds())"
      const { spec, cleanup } = await shells.invocation(pwsh, script, cwd)
      const result = await runProcess(spec, { timeoutMs: 60_000, signal: never }).finally(cleanup)
      const line = result.output.trim().split(/\r?\n/).at(-1) ?? ''
      const [token, expires] = line.split('|')
      if (result.exitCode === 0 && token && token.length > 100) {
        return { token, expiresAt: Number(expires) * 1000 || Date.now() + 30 * 60_000 }
      }
      failures.push(`Azure PowerShell: ${result.output.trim().slice(0, 500)}`)
    }
    throw new ToolError(
      `No Azure sign-in was found for Cloud Shell. Sign in on this computer with \`az login\` (Azure CLI) or \`Connect-AzAccount\` (Azure PowerShell), then run the command again.\n${failures.join('\n')}`
    )
  }
}

/* ───────────── Runtime ───────────── */

/**
 * Gives a model full use of this computer: files anywhere on disk and every
 * shell that is installed, plus Azure Cloud Shell.
 */
export class AgentRuntime {
  readonly shells: ShellRegistry
  private readonly background = new BackgroundRegistry()
  private readonly cloudShell: CloudShell
  readonly web: WebTools
  private readonly verificationStore: VerificationStore | undefined

  constructor(
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch,
    socketFactory: SocketFactory = (url) => new WebSocket(url) as unknown as ReturnType<SocketFactory>,
    webOptions: Partial<WebOptions> = {},
    private readonly paths?: AgentPaths,
    /** Loads pages for browser probes (the desktop app's hidden windows). */
    private readonly pages?: PageInspector
  ) {
    this.verificationStore = paths?.verification ? new VerificationStore(paths.verification) : undefined
    this.shells = new ShellRegistry(log)
    this.cloudShell = new CloudShell(azureTokens(this.shells), fetchImpl, socketFactory, log)
    this.web = new WebTools(fetchImpl, log, { settings: () => ({ searxngUrl: process.env['ROAR_SEARXNG_URL'] ?? '' }), ...webOptions })
  }

  /** Resolves the folders of one run: working directory, the conversation's files, the memory folder. */
  async session(request: AgentRequest, requestId: string): Promise<AgentSession> {
    const scope = request.projectId ? 'project' : 'general'
    const memoryDir = this.paths ? await privateDir(join(this.paths.memory, request.projectId ? `project-${request.projectId}` : 'general')) : undefined
    return {
      cwd: this.workingDirectory(request.cwd),
      outputDir: conversationDir(this.paths?.outputs, request.conversationId, requestId),
      memoryDir,
      memoryScope: scope,
      startedAt: request.startedAt
    }
  }

  /**
   * The verification of one reply: it observes what the reply changes, runs
   * checks, and reports what the evidence establishes. `enforce` makes Roar run
   * the checks itself when the reply ends with unverified changes.
   */
  verification(session: Pick<AgentSession, 'cwd' | 'outputDir'>, options: { enforce: boolean; maxGateCycles?: number; label?: string }): VerificationSession {
    return new VerificationSession(
      { shells: this.shells, fetch: this.fetchImpl, log: this.log, ...(this.pages ? { pages: this.pages } : {}), ...(this.verificationStore ? { store: this.verificationStore } : {}) },
      { cwd: session.cwd, outputDir: session.outputDir, enforce: options.enforce, ...(options.maxGateCycles !== undefined ? { maxGateCycles: options.maxGateCycles } : {}), ...(options.label ? { label: options.label } : {}) }
    )
  }

  /** Whether a call only reads, so it can run alongside the other reads of its turn. */
  isConcurrencySafe(call: ToolCallRequest): boolean {
    // Malformed calls and unknown tools return their error without doing anything.
    if (call.invalidArguments !== undefined || !(call.name in inputs)) return true
    if (READ_ONLY_TOOLS.has(call.name)) return true
    if (call.name === 'web_fetch') return call.input['save_to'] === undefined
    if (call.name === 'web_crawl') return call.input['save_dir'] === undefined
    return false
  }

  /** The directory the agent works in: the requested one if it exists, else the home folder. */
  workingDirectory(requested: string | null): string {
    if (requested) {
      try {
        if (existsSync(requested) && statSync(requested).isDirectory()) return requested
      } catch {
        // Falls back to home below.
      }
    }
    return homedir()
  }

  async definitions(includeFoldTools = false): Promise<ToolDefinition[]> {
    const tools = definitions(await this.shells.shells(), await this.shells.defaultShell())
    return includeFoldTools ? [...tools, ...foldDefinitions()] : tools
  }

  /**
   * The agent's system prompt. It states facts the model needs to plan its own
   * work (environment, how tools and context behave, where memory lives) and
   * leaves the planning to the model. Everything in it is fixed for the length
   * of a conversation, the date included, so the prompt prefix — and with it
   * the provider's cache and any reasoning bound to it — survives from turn to
   * turn.
   */
  async systemPrompt(cwd: string, session?: Omit<AgentSession, 'cwd'>, facts: ContextFacts = { resultLimit: MAX_RESULT_CHARS }): Promise<string> {
    const shells = await this.shells.shells()
    const fallback = await this.shells.defaultShell()
    const platform =
      process.platform === 'win32' ? `${osVersion()} (Windows ${release()}, ${arch()})` : process.platform === 'darwin' ? `macOS (Darwin ${release()}, ${arch()})` : `${osType()} ${release()} (${arch()})`
    const shellLines = shells.map((shell) => `- ${shell.id}${shell.id === fallback.id ? ' (default)' : ''}: ${shell.label}${shell.detail ? ` — ${shell.detail}` : ''}`)
    const date = session?.startedAt !== undefined ? `${localDate(session.startedAt)} (the day this conversation started; a shell command gives the current time)` : localDate(Date.now())
    const tokens = (value: number): string => value.toLocaleString('en-US')

    const lines = [
      'You are an agent running inside Roar on the user\'s own computer, with full access to it through your tools. You can read, create, edit, move and delete any file or folder anywhere on disk, run any program or command in any of the shells below, and search, read, scrape and crawl the web.',
      '',
      '# Environment',
      `- Operating system: ${platform}`,
      `- Home folder: ${homedir()}`,
      `- Working directory: ${cwd} (relative paths and commands start here)`,
      `- Path separator: ${process.platform === 'win32' ? '\\ (forward slashes also work)' : '/'}`,
      `- Date: ${date}`,
      '',
      '# Shells for run_command',
      ...shellLines,
      '',
      '# How tools behave',
      '- Calls in one turn that only read (read_file, list_directory, glob, grep, command_output, web_search, web_scrape, web_fetch and web_crawl without a save location, and the context tools) run at the same time. Calls that change something run one at a time, in the order given, after the reads listed before them.',
      `- A result longer than ${tokens(facts.resultLimit)} characters is saved in full to a file: you see its beginning and end and the file's path, and can read or search that file like any other.`,
      '- write_file and edit_file save the previous version of a file they change, and the result names the copy. edit_file needs the exact current text of the file.',
      '- Commands get no interactive input. Start servers, watchers and other long-running processes with background: true and read them with command_output.'
    ]

    lines.push(
      '',
      '# Verification',
      "- verify runs the checks that establish whether work is correct — the project's type-check, lint, build and tests, your own commands, and HTTP or browser probes of a running app — and records each result with its exit status, counts, file:line diagnostics and full log, tied to the exact state of the project. Running it before you change anything records a baseline, so failures afterwards are reported as new or as already there.",
      '- A test, type-check, lint or build you run with run_command is recorded as evidence too, when its exit code is its own (no pipes or command sequences).'
    )
    if (facts.verifyGate) {
      lines.push(
        '- When your turn ends with changed code or build configuration, Roar checks the final state of each changed project. Checks without a passing result on that state are run, and if any fail or cannot run — or your reply states a success no passing check supports — you get the results back to continue.'
      )
    }
    lines.push('- The user sees each reply marked verified, partially verified, failed, blocked or unverified, from that evidence. In your summary, name the checks that ran and their results, and say plainly what was not verified.')

    lines.push('', '# Context')
    if (facts.contextWindow) lines.push(`- Your context window is ${tokens(facts.contextWindow)} tokens.`)
    if (facts.clearAt !== undefined) {
      lines.push(
        `- When a request would pass about ${tokens(facts.clearAt)} tokens, the oldest tool results are replaced by a note naming the file that holds each in full. Between turns, the earliest messages may be folded into a summary. Keep anything you will need later in a file rather than only in an old tool result.`
      )
    }
    if (session) lines.push(`- Complete results and previous file versions from this conversation are kept in ${session.outputDir}.`)

    if (session?.memoryDir) {
      lines.push(
        '',
        '# Memory',
        `- ${session.memoryDir} persists across conversations ${session.memoryScope === 'project' ? 'in this project' : 'outside projects'}. Keep there what later work should know: the user's preferences, facts about their setup, decisions and why they were made, lessons from what failed. MEMORY.md in it is the index; a few organized topic files serve better than a log. It may be empty.`
      )
    }

    lines.push(
      '',
      '# Working style',
      '- Do the work with your tools rather than telling the user what to run.',
      '- Continue until the task is done, then summarize what you did and what changed.'
    )
    return lines.join('\n')
  }

  /**
   * Runs one tool call. A result longer than the context allows is saved in
   * full to the run's output folder and the model is shown its beginning and
   * end with the file's path, so nothing it produced is lost to truncation.
   */
  async execute(call: ToolCallRequest, context: ToolContext): Promise<ToolOutcome> {
    const outcome = await this.run(call, context)
    const limit = context.resultLimit ?? MAX_RESULT_CHARS
    if (outcome.output.length <= limit) return outcome
    if (!context.outputDir) return { ...outcome, output: clipMiddle(outcome.output, limit) }
    try {
      const path = await saveToolOutput(context.outputDir, call.id, call.name, outcome.output)
      return { ...outcome, output: previewOutput(outcome.output, path, limit), outputPath: path }
    } catch (error) {
      this.log.warn(`Could not save the full result of ${call.name}`, error)
      const reason = error instanceof Error ? error.message : String(error)
      return { ...outcome, output: `${clipMiddle(outcome.output, limit)}\n\n[The middle of this result was left out and could not be saved to a file: ${reason}]` }
    }
  }

  private async run(call: ToolCallRequest, context: ToolContext): Promise<ToolOutcome> {
    if (call.invalidArguments !== undefined) {
      return { output: `The arguments for ${call.name} were not a valid JSON object: ${call.invalidArguments.slice(0, 2000)}`, isError: true }
    }
    if (!(call.name in inputs)) return { output: `There is no tool named ${call.name}.`, isError: true }
    const name = call.name as ToolName
    const parsed = inputs[name].safeParse(call.input)
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')
      return { output: `Invalid arguments for ${name}: ${issues}`, isError: true }
    }
    try {
      return await this.dispatch(name, parsed.data as never, context)
    } catch (error) {
      if (error instanceof ToolError) return { output: error.message, isError: true }
      this.log.warn(`Tool ${name} failed`, error)
      return { output: error instanceof Error ? error.message : String(error), isError: true }
    }
  }

  private async dispatch<Name extends ToolName>(name: Name, input: z.infer<(typeof inputs)[Name]>, context: ToolContext): Promise<ToolOutcome> {
    const { cwd, signal } = context
    const ok = (output: string): ToolOutcome => ({ output, isError: false })
    const backups = context.outputDir ? join(context.outputDir, 'backups') : undefined
    switch (name) {
      case 'read_file': {
        const args = input as z.infer<typeof inputs.read_file>
        return ok(await readFileTool(resolvePath(args.path, cwd), args.offset, args.limit, context.resultLimit ?? MAX_RESULT_CHARS))
      }
      case 'write_file': {
        const args = input as z.infer<typeof inputs.write_file>
        return ok(await writeFileTool(resolvePath(args.path, cwd), args.content, backups))
      }
      case 'edit_file': {
        const args = input as z.infer<typeof inputs.edit_file>
        return ok(await editFileTool(resolvePath(args.path, cwd), args.old_string, args.new_string, args.replace_all ?? false, backups))
      }
      case 'list_directory': {
        const args = input as z.infer<typeof inputs.list_directory>
        return ok(await listDirectoryTool(resolvePath(args.path ?? '.', cwd)))
      }
      case 'glob': {
        const args = input as z.infer<typeof inputs.glob>
        return ok(await globTool(args.pattern, resolvePath(args.path ?? '.', cwd), signal, args.offset ?? 0))
      }
      case 'grep': {
        const args = input as z.infer<typeof inputs.grep>
        return ok(
          await grepTool(
            {
              pattern: args.pattern,
              path: resolvePath(args.path ?? '.', cwd),
              glob: args.glob,
              caseInsensitive: args.case_insensitive ?? false,
              outputMode: args.output_mode ?? 'files_with_matches',
              context: args.context ?? 0,
              headLimit: args.head_limit,
              offset: args.offset ?? 0,
              multiline: args.multiline ?? false
            },
            signal
          )
        )
      }
      case 'run_command':
        return this.runCommand(input as z.infer<typeof inputs.run_command>, context)
      case 'command_output': {
        const args = input as z.infer<typeof inputs.command_output>
        const entry = this.background.get(args.id)
        if (!entry) return { output: `No background command has the id ${args.id}.`, isError: true }
        await entry.wait(args.wait_ms ?? 0, signal)
        return ok(describeBackground(entry.read()))
      }
      case 'stop_command': {
        const args = input as z.infer<typeof inputs.stop_command>
        const entry = this.background.get(args.id)
        if (!entry) return { output: `No background command has the id ${args.id}.`, isError: true }
        if (!entry.running) return ok(`${args.id} had already finished.\n${describeBackground(entry.read())}`)
        this.background.stop(args.id)
        await entry.waitForExit(5000)
        return ok(`Stopped ${args.id}.\n${describeBackground(entry.read())}`)
      }
      case 'web_search':
        return this.web.search(input as z.infer<typeof inputs.web_search>, signal)
      case 'web_fetch': {
        const args = input as z.infer<typeof inputs.web_fetch>
        // A default page fits one result (leaving room for the headers), so long
        // pages are read with offset rather than saved to a file.
        const pageChars = Math.min(WEB_PAGE_CHARS, Math.max(1_000, (context.resultLimit ?? MAX_RESULT_CHARS) - 3_000))
        return this.web.fetch({ ...args, max_chars: args.max_chars ?? pageChars }, (path) => resolvePath(path, cwd), signal)
      }
      case 'web_scrape':
        return this.web.scrape(input as z.infer<typeof inputs.web_scrape>, signal)
      case 'web_crawl':
        return this.web.crawl(input as z.infer<typeof inputs.web_crawl>, (path) => resolvePath(path, cwd), signal)
      case 'verify': {
        // A call outside the chat loop (no reply to track) still verifies, without the gate.
        let verification = context.verification
        if (!verification) {
          verification = this.verification({ cwd, outputDir: context.outputDir ?? conversationDir(this.paths?.outputs, undefined, `verify-${Date.now()}`) }, { enforce: false })
          await verification.begin()
        }
        return verification.runTool(input as z.infer<typeof inputs.verify>, signal, context.progress)
      }
      case 'unfold_context':
        return executeFoldTool('unfold_context', input as z.infer<typeof inputs.unfold_context>, context.folds, this.foldBudget(context))
      case 'search_context':
        return executeFoldTool('search_context', input as z.infer<typeof inputs.search_context>, context.folds, this.foldBudget(context))
    }
    throw new ToolError(`Unknown tool ${String(name)}`)
  }

  /** The context tools page within the result budget, leaving room for their headers. */
  private foldBudget(context: ToolContext): FoldToolBudget {
    const limit = context.resultLimit ?? MAX_RESULT_CHARS
    return { chars: Math.max(1_000, limit - 1_000), savesLongResults: context.outputDir !== undefined }
  }

  private async resolveShell(requested: string | undefined): Promise<ShellInfo> {
    const shells = await this.shells.shells()
    if (!requested) return this.shells.defaultShell()
    const id = requested.trim().toLowerCase() as ShellId
    const shell = shells.find((candidate) => candidate.id === id)
    if (shell) return shell
    throw new ToolError(`The shell "${requested}" is not available on this computer. Available: ${shells.map((candidate) => candidate.id).join(', ')}.`)
  }

  private async runCommand(args: z.infer<typeof inputs.run_command>, context: ToolContext): Promise<ToolOutcome> {
    const shell = await this.resolveShell(args.shell)
    const timeoutMs = args.timeout_ms ?? DEFAULT_TIMEOUT_MS

    if (shell.id === 'azure-cloud-shell') {
      if (args.background) throw new ToolError('Azure Cloud Shell commands run in one shared remote session; use `nohup … &` inside the command for background work.')
      const outcome = await this.cloudShell.run(args.cwd ? `cd ${JSON.stringify(args.cwd)} && ${args.command}` : args.command, timeoutMs, context.signal)
      const status = outcome.timedOut
        ? `timed out after ${formatDuration(timeoutMs)}; interrupted with Ctrl+C`
        : outcome.aborted
          ? 'interrupted'
          : `exit code ${outcome.exitCode ?? 'unknown'}`
      return { output: `${outcome.output.trim() || '(no output)'}\n\n[azure-cloud-shell · ${status}]`, isError: outcome.exitCode !== 0 }
    }

    const cwd = args.cwd ? resolvePath(args.cwd, context.cwd) : context.cwd
    try {
      if (!statSync(cwd).isDirectory()) throw new ToolError(`${cwd} is not a directory.`)
    } catch (error) {
      if (error instanceof ToolError) throw error
      throw new ToolError(`The working directory ${cwd} does not exist.`)
    }

    const { spec, cleanup } = await this.shells.invocation(shell, args.command, cwd)
    if (args.background) {
      const entry = this.background.start(spec, args.command, shell.id)
      // The temporary script (if any) is needed until the process has read it.
      entry.child.once('exit', () => void cleanup())
      return {
        output: `Started in the background as ${entry.id} (${shell.id}, pid ${entry.child.pid ?? 'unknown'}). Read its output with command_output and end it with stop_command.`,
        isError: false
      }
    }
    let outcome: ProcessOutcome
    try {
      outcome = await runProcess(spec, { timeoutMs, signal: context.signal })
    } finally {
      await cleanup()
    }
    return {
      output: describeOutcome(outcome, shell, timeoutMs),
      isError: outcome.exitCode !== 0,
      command: {
        command: args.command,
        cwd,
        shell: shell.id,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: outcome.timedOut,
        aborted: outcome.aborted,
        durationMs: outcome.durationMs,
        output: outcome.output.replace(/\r\n?/g, '\n')
      }
    }
  }

  /** Ends every background process; called when the app quits. */
  dispose(): void {
    this.background.stopAll()
    this.cloudShell.close()
  }
}

function describeOutcome(outcome: ProcessOutcome, shell: ShellInfo, timeoutMs: number): string {
  // Kept whole: `execute` saves a long result to a file rather than cutting it.
  const output = outcome.output.replace(/\r\n/g, '\n').trimEnd()
  let status: string
  if (outcome.timedOut) status = `timed out after ${formatDuration(timeoutMs)}; the process was stopped`
  else if (outcome.aborted) status = 'stopped by the user'
  else if (outcome.exitCode === null) status = outcome.signal ? `killed by ${outcome.signal}` : 'could not be started'
  else status = `exit code ${outcome.exitCode}`
  return `${output.length > 0 ? output : '(no output)'}\n\n[${shell.id} · ${status} · ${formatDuration(outcome.durationMs)}]`
}

function describeBackground(snapshot: BackgroundSnapshot): string {
  const state = snapshot.running
    ? `running (pid ${snapshot.pid ?? 'unknown'}, for ${formatDuration(Date.now() - snapshot.startedAt)})`
    : snapshot.exitCode !== null
      ? `finished with exit code ${snapshot.exitCode}`
      : `ended${snapshot.signal ? ` by ${snapshot.signal}` : ''}`
  const dropped = snapshot.droppedBytes > 0 ? `(${snapshot.droppedBytes} older bytes were discarded before being read)\n` : ''
  const output = snapshot.output.replace(/\r\n/g, '\n').trimEnd()
  return `${dropped}${output.length > 0 ? output : '(no new output)'}\n\n[${snapshot.id} · ${snapshot.shell} · ${state}]`
}
