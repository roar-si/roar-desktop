import type { TestResult } from '@shared/ipc'
import { contextBudget, digestText, messageBody, modelToolOutput, type ContextBudget } from '@shared/context'
import { DEFAULT_PARAMS, type ApprovalRequest, type ChatEvent, type ChatRequest, type ModelInfo, type ProviderConfig, type Usage, type VerificationSummary } from '@shared/schemas'
import type { AgentPolicy, AgentRuntime, AgentSession, ApprovalAnswer, ApprovalAsk, ToolContext, ToolOutcome } from './agent'
import { CLEAR_TARGET_RATIO, clearOldToolResults } from './agent/clearing'
import { appliedRecord, callPaths, conversationContext, instructionsBlock, requestedPaths, type AppliedFile, type InstructionContext, type InstructionFile, type InstructionSet } from './codebase/instructions'
import { foldSystemBlock, type FoldArchive } from './agent/folds'
import { resultLimit, saveToolOutput } from './agent/output'
import type { ChangeDiff, UndoAction } from './agent/review'
import type { VerificationSession } from './agent/verify/session'
import type { Logger } from './logger'
import { adapterFor } from './providers'
import {
  ProviderError,
  isAbortError,
  type AdapterContext,
  type LoadedAttachment,
  type NormalizedMessage,
  type StreamEmit,
  type StreamRequest,
  type ToolCallRequest,
  type ToolResult,
  type ToolResultImage
} from './providers/types'
import type { ToolImage } from '@shared/schemas'
import { AttachmentError, type AttachmentStore } from './store/attachments'
import type { ConfigStore, ResolvedProvider } from './store/config'

const FLUSH_INTERVAL_MS = 24
/** Characters of a folded text attachment the context tools include per message. */
const MAX_FOLDED_ATTACHMENT_CHARS = 20_000
/** Read-only calls of one turn that run at the same time. */
const MAX_PARALLEL_TOOLS = 8
/** How long a destructive command waits for the user's answer before the app refuses it. */
const APPROVAL_TIMEOUT_MS = 120_000

/** Shown to the model for a tool call that never produced a result (the run was stopped). */
const INTERRUPTED_OUTPUT = 'The tool did not finish: the user stopped the run.'

/**
 * The project instructions of one agent reply: the files are read from disk
 * before every model turn, and the scoped ones apply once the conversation
 * works on a path they cover (or the agent loads them).
 */
interface ReplyInstructions {
  set: InstructionSet
  context: InstructionContext
  /** The files as of the latest turn. */
  files: InstructionFile[]
  /** What was last reported to the renderer, to send only changes. */
  signature: string
}

/** Runs `run` over `count` indexes, at most `size` at a time. */
async function pool(count: number, size: number, run: (index: number) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(size, count) }, async () => {
    for (let index = next++; index < count; index = next++) await run(index)
  })
  await Promise.all(workers)
}

function addUsage(a: Usage, b: Usage): Usage {
  const sum = (x: number | undefined, y: number | undefined): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0))
  return {
    inputTokens: sum(a.inputTokens, b.inputTokens),
    outputTokens: sum(a.outputTokens, b.outputTokens),
    reasoningTokens: sum(a.reasoningTokens, b.reasoningTokens),
    cachedTokens: sum(a.cachedTokens, b.cachedTokens)
  }
}

/**
 * Models without tool support (common on local servers) reject any request
 * that carries tools. Say so plainly instead of leaving a bare 400.
 */
function explainToolRejection(error: unknown): unknown {
  if (!(error instanceof ProviderError)) return error
  const rejected = (error.status === 400 || error.status === 404 || error.status === 422) && /\btools?\b|function[ _-]?call/i.test(error.message)
  if (!rejected) return error
  return new ProviderError(
    `${error.message} — This model appears not to support tool calling, which agent mode needs. Turn off Agent for this chat (in the message box) or pick a model that supports tools.`,
    error.status
  )
}

function userMessage(error: unknown): { message: string; status?: number } {
  if (error instanceof ProviderError) return { message: error.message, status: error.status }
  if (error instanceof AttachmentError) return { message: error.message }
  if (error instanceof Error) return { message: error.message }
  return { message: String(error) }
}

/**
 * Runs model requests in the main process: API keys never reach the renderer,
 * there are no CORS limits, and each request can be cancelled independently.
 */
export class ChatManager {
  private readonly active = new Map<string, AbortController>()
  /** Destructive commands waiting for the user's answer, by approval id. */
  private readonly approvals = new Map<string, { requestId: string; answer: (approved: boolean, reason?: string) => void }>()
  private approvalSequence = 0

  constructor(
    private readonly config: ConfigStore,
    private readonly attachments: AttachmentStore,
    private readonly fetchImpl: typeof fetch,
    private readonly log: Logger,
    private readonly agent: AgentRuntime | null = null
  ) {}

  private resolve(providerId: string): ResolvedProvider {
    const provider = this.config.resolveProvider(providerId)
    if (!provider) throw new ProviderError('This provider no longer exists. Pick another model.')
    if (!provider.enabled) throw new ProviderError(`${provider.name} is disabled. Enable it in Settings → Providers.`)
    return provider
  }

  /**
   * The bytes of images tool calls returned, for a model that accepts images.
   * Only files in the agent's own output folder are read (a conversation can be
   * imported, so its paths are not trusted); an image that is gone is left out.
   */
  private async toolImages(images: ToolImage[] | undefined, vision: boolean): Promise<ToolResultImage[] | undefined> {
    if (!vision || !images || images.length === 0 || !this.agent) return undefined
    const loaded: ToolResultImage[] = []
    for (const image of images) {
      const data = await this.agent.readToolImage(image.path).catch(() => null)
      if (data) loaded.push({ mimeType: image.mimeType, data })
    }
    return loaded.length > 0 ? loaded : undefined
  }

  private async normalize(provider: ResolvedProvider, request: ChatRequest, folded: ReadonlySet<string>): Promise<StreamRequest> {
    const messages: NormalizedMessage[] = []
    const vision = provider.models.find((model) => model.id === request.modelId)?.vision === true
    const images = new Map<string, ToolResultImage[]>()
    if (request.agent) {
      for (const message of request.messages) {
        if (message.id !== undefined && folded.has(message.id)) continue
        for (const round of message.role === 'assistant' ? (message.rounds ?? []) : []) {
          for (const call of round.calls) {
            if (call.cleared || !call.images) continue
            const loaded = await this.toolImages(call.images, vision)
            if (loaded) images.set(call.id, loaded)
          }
        }
      }
    }
    for (const message of request.messages) {
      // A folded message is represented by its summary in the system prompt.
      if (message.id !== undefined && folded.has(message.id)) continue
      const loaded: LoadedAttachment[] = []
      for (const meta of message.role === 'user' ? (message.attachments ?? []) : []) {
        loaded.push({ meta, data: await this.attachments.read(meta.id) })
      }
      // Earlier agent steps replay as the tool calls and results the model saw
      // then, in the provider's own format where it was kept, and with the
      // same note in place of any result that was cleared from the context.
      const rounds = message.role === 'assistant' ? (message.rounds ?? []) : []
      rounds.forEach((round, roundIndex) => {
        // A verification gate: the turn the model ended, then Roar's message
        // back to it. A turn without text is left out, exactly as it was when
        // the gate first ran, so every replay sends the same messages.
        if (round.gate) {
          if (round.text.trim().length > 0) {
            messages.push({ role: 'assistant', content: round.text, attachments: [], ...(round.native ? { native: round.native } : {}) })
          }
          messages.push({ role: 'user', content: round.gate.message, attachments: [] })
          if (round.calls.length === 0) return
        }
        messages.push({
          role: 'assistant',
          content: round.text,
          attachments: [],
          toolCalls: round.calls.map((call) => ({ id: call.id, name: call.name, input: call.input })),
          ...(round.native ? { native: round.native } : {})
        })
        messages.push({
          role: 'tool',
          results: round.calls.map((call, callIndex): ToolResult => ({
            id: call.id,
            name: call.name,
            output: modelToolOutput(call) ?? INTERRUPTED_OUTPUT,
            isError: call.output === undefined || call.isError === true,
            ...(message.id !== undefined ? { ref: { messageId: message.id, round: roundIndex, call: callIndex } } : {}),
            ...(call.outputPath ? { outputPath: call.outputPath } : {}),
            ...(call.cleared && call.outputPath ? { cleared: true } : {}),
            ...(images.has(call.id) ? { images: images.get(call.id) } : {})
          }))
        })
      })
      if (message.role === 'assistant' && message.content.length === 0 && rounds.length > 0) continue
      messages.push({
        role: message.role,
        content: message.content,
        attachments: loaded,
        ...(message.role === 'assistant' && message.native ? { native: message.native } : {})
      })
    }
    return {
      modelId: request.modelId,
      model: provider.models.find((model) => model.id === request.modelId),
      system: request.system,
      messages,
      params: request.params
    }
  }

  /**
   * Archives the folded spans of a request and returns the ids it hides. Every
   * original stays in the renderer's conversation; this is the view the model
   * gets, plus what the agent can read back through the context tools.
   *
   * Bodies are only assembled when the context tools can be offered, which is
   * agent mode. A plain request needs the summaries alone, so it reads no
   * attachments and builds no message text for folded spans.
   */
  private async foldArchive(
    request: ChatRequest,
    withBodies: boolean
  ): Promise<{ archives: FoldArchive[]; folded: Set<string> }> {
    const folds = request.context?.folds ?? []
    if (folds.length === 0) return { archives: [], folded: new Set() }
    const byId = new Map<string, ChatRequest['messages'][number]>()
    for (const message of request.messages) if (message.id !== undefined) byId.set(message.id, message)

    const archives: FoldArchive[] = []
    const folded = new Set<string>()
    for (const fold of folds) {
      const messages: FoldArchive['messages'] = []
      for (const id of fold.messageIds) {
        const message = byId.get(id)
        if (!message) continue
        folded.add(id)
        messages.push({ id, role: message.role, body: withBodies ? await this.foldedBody(message) : '' })
      }
      if (messages.length === 0) continue
      archives.push({
        id: fold.id,
        summary: fold.summary,
        tokens: fold.tokens,
        messageIds: messages.map((message) => message.id),
        messages
      })
    }
    return { archives, folded }
  }

  /**
   * A folded message's text, plus the text of any text attachments it carried,
   * so the context tools hand back what the model would otherwise have seen.
   * Images and PDFs stay as the named files they are.
   */
  private async foldedBody(message: ChatRequest['messages'][number]): Promise<string> {
    const parts = [messageBody(message)]
    for (const attachment of message.role === 'user' ? (message.attachments ?? []) : []) {
      if (attachment.kind !== 'text') continue
      try {
        const text = (await this.attachments.read(attachment.id)).toString('utf8')
        if (text.length > 0) parts.push(`[attachment content: ${attachment.name}]\n${digestText(text, MAX_FOLDED_ATTACHMENT_CHARS)}`)
      } catch {
        // The attachment is gone from disk; its name still appears above.
      }
    }
    return parts.filter((part) => part.trim().length > 0).join('\n\n')
  }

  /** Streams a response, reporting everything (including failure) through `send`. */
  async run(request: ChatRequest, send: (event: ChatEvent) => void): Promise<void> {
    const { requestId } = request
    if (this.active.has(requestId)) throw new Error('A request with this id is already running')
    const controller = new AbortController()
    this.active.set(requestId, controller)

    // Token deltas are coalesced so a fast model does not flood the IPC channel.
    let text = ''
    let reasoning = ''
    /** Text of the current model turn, kept for the agent transcript. */
    let turnText = ''
    let usageBefore: Usage = {}
    let turnUsage: Usage = {}
    let timer: NodeJS.Timeout | null = null
    const flush = (): void => {
      if (timer) clearTimeout(timer)
      timer = null
      if (reasoning) send({ requestId, type: 'reasoning', delta: reasoning })
      if (text) send({ requestId, type: 'text', delta: text })
      reasoning = ''
      text = ''
    }
    const emit: StreamEmit = (event) => {
      if (event.type === 'usage') {
        flush()
        // Within a turn each report supersedes the last; across agent turns they add up.
        turnUsage = { ...turnUsage, ...event.usage }
        send({ requestId, type: 'usage', usage: addUsage(usageBefore, turnUsage) })
        return
      }
      // Preserve ordering when the stream switches between reasoning and text.
      if (event.type === 'text' && reasoning) flush()
      if (event.type === 'reasoning' && text) flush()
      if (event.type === 'text') {
        text += event.delta
        turnText += event.delta
      } else reasoning += event.delta
      timer ??= setTimeout(flush, FLUSH_INTERVAL_MS)
    }

    const started = Date.now()
    let protocol = 'unknown'
    /** The reply's verification, in agent mode. */
    let verification: VerificationSession | null = null
    const progress = (status: string | null): void => send({ requestId, type: 'verify_status', text: status })
    try {
      const provider = this.resolve(request.providerId)
      protocol = provider.protocol
      const context: AdapterContext = { provider, fetch: this.fetchImpl, signal: controller.signal, log: this.log }
      const adapter = adapterFor(provider.protocol)
      // Folds replace their messages with summaries. Only an agent request can
      // call the context tools, so only it needs the folded originals read back.
      const agent = request.agent ? this.agent : null
      const { archives, folded } = await this.foldArchive(request, agent !== null)
      const input = await this.normalize(provider, request, folded)
      if (request.agent && !agent) throw new Error('Agent mode is not available in this build.')

      const budget = contextBudget(input.model?.contextWindow)
      const limit = resultLimit(input.model?.contextWindow)
      const manageContext = request.agent?.manageContext !== false
      let session: AgentSession | null = null
      let policy: AgentPolicy | null = null
      // The system prompt is composed from parts so the project instructions can be refreshed every turn.
      const chatSystem = input.system
      let agentPrompt = ''
      let foldBlock = ''
      let instructions: ReplyInstructions | null = null
      const compose = (block: string): string => [agentPrompt, block, chatSystem, foldBlock].filter((part) => part.trim().length > 0).join('\n\n')
      if (agent && request.agent) {
        session = await agent.session(request.agent, requestId)
        const settings = this.config.getSettings()
        policy = { scope: settings.agentScope, confirmDestructive: settings.confirmDestructive }
        input.tools = await agent.definitions(archives.length > 0)
        const enforce = request.agent.verify !== false
        verification = agent.verification(session, { enforce, label: requestId })
        await verification.begin()
        const prompt = await agent.systemPrompt(session.cwd, session, {
          contextWindow: input.model?.contextWindow,
          clearAt: manageContext ? budget.threshold : undefined,
          resultLimit: limit,
          verifyGate: enforce,
          scope: policy.scope,
          confirmDestructive: policy.confirmDestructive,
          ...(agent.browserEnabled() ? { browser: { profile: settings.browserProfile, approvals: settings.browserApprovals } } : {}),
          ...(agent.networkEnabled() ? { network: true } : {})
        })
        agentPrompt = prompt
        agent.codebase?.prepare(session.cwd)
        instructions = await this.replyInstructions(requestId, request, session.cwd)
      }
      if (archives.length > 0) foldBlock = foldSystemBlock(archives, agent !== null)
      input.system = compose('')
      const toolContext: ToolContext | null =
        session && policy
          ? {
              cwd: session.cwd,
              signal: controller.signal,
              ...(session.memory ? { memory: session.memory } : {}),
              folds: archives,
              outputDir: session.outputDir,
              resultLimit: limit,
              policy,
              approve: (ask) => this.requestApproval(requestId, ask, send, controller.signal),
              ...(verification ? { verification, progress } : {})
            }
          : null

      let turns = 0
      let toolCalls = 0
      let rounds = 0
      let clearedResults = 0
      let gateCycles = 0
      const clearing = { warned: false }
      for (;;) {
        if (instructions) input.system = compose(await this.refreshInstructions(requestId, instructions, send))
        if (agent && session && manageContext) clearedResults += await this.clearContext(requestId, input, session, budget, send, clearing)
        turnText = ''
        turnUsage = {}
        const result = await adapter.stream(context, input, emit).catch((error: unknown) => {
          throw agent ? explainToolRejection(error) : error
        })
        usageBefore = addUsage(usageBefore, turnUsage)
        turns++
        if (!agent || !toolContext || !result.toolCalls || result.toolCalls.length === 0) {
          flush()
          // The model ended its turn. Before the reply is done, Roar checks the
          // evidence for its final state; work that is not established goes
          // back to the model with the results, instead of being reported done.
          if (verification && result.finishReason === 'stop') {
            const decision = await verification.gate(turnText, controller.signal, progress)
            if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
            if (decision.action === 'continue') {
              gateCycles = decision.cycle
              send({
                requestId,
                type: 'gate',
                cycle: decision.cycle,
                message: decision.message,
                ...(decision.run ? { run: decision.run } : {}),
                ...(result.native ? { native: result.native } : {})
              })
              if (turnText.trim().length > 0) {
                input.messages.push({ role: 'assistant', content: turnText, attachments: [], ...(result.native ? { native: result.native } : {}) })
              }
              input.messages.push({ role: 'user', content: decision.message, attachments: [] })
              continue
            }
          }
          const summary = verification ? await this.verificationSummary(requestId, verification, turnText, {}) : undefined
          send({
            requestId,
            type: 'done',
            finishReason: result.finishReason,
            detail: result.detail,
            ...(result.native ? { native: result.native } : {}),
            ...(summary ? { verification: summary } : {})
          })
          break
        }

        flush()
        const calls = result.toolCalls
        const round = rounds++
        send({
          requestId,
          type: 'round',
          calls: calls.map((call) => ({ id: call.id, name: call.name, input: call.input })),
          ...(result.native ? { native: result.native } : {})
        })
        input.messages.push({ role: 'assistant', content: turnText, attachments: [], toolCalls: calls, native: result.native })
        const results = await this.runTools(agent, calls, round, toolContext, requestId, send, input.model?.vision === true, instructions ? (call) => this.instructionNote(instructions!, call, toolContext.cwd) : undefined)
        toolCalls += results.length
        if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
        input.messages.push({ role: 'tool', results })
      }
      this.log.info(
        `chat ${requestId} done (${protocol}, ${request.modelId}, ${Date.now() - started}ms${
          agent
            ? `, agent: ${turns} turns, ${toolCalls} tool calls${clearedResults > 0 ? `, ${clearedResults} results cleared from context` : ''}${gateCycles > 0 ? `, sent back ${gateCycles}x by verification` : ''}`
            : ''
        })`
      )
    } catch (error) {
      flush()
      const stopped = controller.signal.aborted || isAbortError(error)
      // What the evidence establishes is reported however the reply ended.
      const summary = verification ? await this.verificationSummary(requestId, verification, turnText, stopped ? { stopped: true } : { failed: true }) : undefined
      if (stopped) {
        send({ requestId, type: 'done', finishReason: 'aborted', ...(summary ? { verification: summary } : {}) })
        this.log.info(`chat ${requestId} stopped by user`)
      } else {
        const failure = userMessage(error)
        send({ requestId, type: 'error', ...failure, ...(summary ? { verification: summary } : {}) })
        this.log.warn(`chat ${requestId} failed (${protocol}, ${request.modelId}, status ${failure.status ?? 'n/a'})`, failure.message)
      }
    } finally {
      this.cancelApprovals(requestId)
      this.active.delete(requestId)
    }
  }

  /**
   * Asks the user to approve a destructive command. Resolves false when the
   * reply is stopped, when the user denies it, or when they do not answer in
   * time, so the command is never run by default.
   */
  private requestApproval(requestId: string, ask: ApprovalAsk, send: (event: ChatEvent) => void, signal: AbortSignal): Promise<ApprovalAnswer> {
    if (signal.aborted) return Promise.resolve({ approved: false, reason: 'the run was stopped' })
    this.approvalSequence++
    const id = `approval-${Date.now().toString(36)}-${this.approvalSequence}`
    const request: ApprovalRequest = {
      id,
      tool: ask.tool,
      command: ask.command,
      cwd: ask.cwd,
      ...(ask.shell ? { shell: ask.shell } : {}),
      risks: ask.risks,
      expiresAt: Date.now() + APPROVAL_TIMEOUT_MS
    }
    return new Promise<ApprovalAnswer>((resolve) => {
      const finish = (approved: boolean, reason?: string): void => {
        if (!this.approvals.has(id)) return
        this.approvals.delete(id)
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        send({ requestId, type: 'approval_done', id, approved, ...(reason ? { reason } : {}) })
        resolve({ approved, ...(reason ? { reason } : {}) })
      }
      const timer = setTimeout(() => finish(false, 'no answer within two minutes'), APPROVAL_TIMEOUT_MS)
      const onAbort = (): void => finish(false, 'the run was stopped')
      signal.addEventListener('abort', onAbort, { once: true })
      this.approvals.set(id, { requestId, answer: finish })
      send({ requestId, type: 'approval', request })
      this.log.info(`chat ${requestId}: waiting for approval of a destructive command (${ask.risks.join('; ')})`)
    })
  }

  /** The reply's project instructions, or null outside a workspace. A failure never fails the reply. */
  private async replyInstructions(requestId: string, request: ChatRequest, cwd: string): Promise<ReplyInstructions | null> {
    try {
      const set = await this.agent?.codebase?.instructionsFor(cwd)
      if (!set) return null
      return { set, context: conversationContext(request.messages, set.root, cwd), files: [], signature: '' }
    } catch (error) {
      this.log.warn(`chat ${requestId}: project instructions are unavailable`, error)
      return null
    }
  }

  /**
   * Reads the instruction files again (each is re-read only when it changed on
   * disk), returns the system-prompt section for this turn, and tells the
   * renderer when the set that applies has changed.
   */
  private async refreshInstructions(requestId: string, state: ReplyInstructions, send: (event: ChatEvent) => void): Promise<string> {
    let applied: AppliedFile[]
    try {
      state.files = await state.set.load()
      applied = state.set.applicable(state.files, state.context)
    } catch (error) {
      // Never an old copy: the model is told the files could not be read this turn.
      this.log.warn(`chat ${requestId}: could not read the project instructions`, error)
      return `# Project instructions\nThe workspace's instruction files (AGENTS.md, .roar/rules) could not be read for this request: ${error instanceof Error ? error.message : String(error)}. Read them with read_file if you need them.`
    }
    const record = appliedRecord(applied)
    const signature = JSON.stringify(record) + applied.map((entry) => entry.file.hash).join(',')
    if (signature !== state.signature) {
      state.signature = signature
      send({ requestId, type: 'instructions', applied: record })
      if (record.length > 0) this.log.info(`chat ${requestId}: ${record.length} project instruction file(s) apply`)
    }
    return instructionsBlock(state.files, applied)
  }

  /**
   * Records the paths one tool call worked on. When that makes more
   * instruction files apply, returns a note for the call's result naming them
   * (their text arrives in the system prompt of the next turn).
   */
  private instructionNote(state: ReplyInstructions, call: ToolCallRequest, cwd: string): string | null {
    const before = new Set(state.set.applicable(state.files, state.context).map((entry) => entry.file.path))
    for (const path of callPaths(call.name, call.input, state.set.root, cwd)) if (!state.context.touched.includes(path)) state.context.touched.push(path)
    for (const path of requestedPaths(call.name, call.input)) if (!state.context.requested.includes(path)) state.context.requested.push(path)
    const added = state.set.applicable(state.files, state.context).filter((entry) => !before.has(entry.file.path))
    if (added.length === 0) return null
    return `[Project instructions now apply: ${added.map((entry) => `${entry.file.path} (${entry.reason})`).join('; ')}. Their text is in your instructions from your next step.]`
  }

  /** Answers a pending approval from the renderer. Unknown ids are ignored. */
  approve(requestId: string, approvalId: string, approved: boolean): boolean {
    const pending = this.approvals.get(approvalId)
    if (!pending || pending.requestId !== requestId) return false
    pending.answer(approved, approved ? undefined : 'the user denied it')
    return true
  }

  /** The content before and after one of a reply's recorded file changes. */
  changeDiff(reviewId: string, path: string): Promise<ChangeDiff> {
    if (!this.agent) throw new Error('Agent mode is not available in this build.')
    return this.agent.review.diff(reviewId, path)
  }

  /** Returns one of a reply's recorded files to its content before the reply. */
  undoChange(reviewId: string, path: string): Promise<UndoAction> {
    if (!this.agent) throw new Error('Agent mode is not available in this build.')
    return this.agent.review.undo(reviewId, path)
  }

  /** Takes back part of one recorded change, if the file still holds `expected`. */
  revertPart(reviewId: string, path: string, expected: string, next: string): Promise<void> {
    if (!this.agent) throw new Error('Agent mode is not available in this build.')
    return this.agent.review.revertPart(reviewId, path, expected, next)
  }

  /** Refuses every pending approval of one reply, so nothing it asked for runs. */
  private cancelApprovals(requestId: string): void {
    for (const [id, pending] of [...this.approvals]) {
      if (pending.requestId === requestId) pending.answer(false, 'the reply ended')
    }
  }

  /** The reply's verification status; a failure to compute it never fails the reply. */
  private async verificationSummary(
    requestId: string,
    verification: VerificationSession,
    text: string,
    context: { stopped?: boolean; failed?: boolean }
  ): Promise<VerificationSummary | undefined> {
    try {
      const summary = await verification.summary(text, context)
      // The reply's file changes go with its evidence, so the user can review
      // each diff and keep or undo it.
      const review = this.agent?.review.review(requestId)
      if (summary && review) summary.review = review
      return summary
    } catch (error) {
      this.log.warn(`chat ${requestId}: could not compute the verification status`, error)
      return undefined
    }
  }

  /**
   * Runs one turn's tool calls. Calls that only read run together (up to
   * MAX_PARALLEL_TOOLS at once); any other call runs alone, after everything
   * before it, so the order the model gave is kept wherever it can matter.
   * Results are reported as each call finishes and returned in call order.
   */
  private async runTools(
    agent: AgentRuntime,
    calls: ToolCallRequest[],
    round: number,
    context: ToolContext,
    requestId: string,
    send: (event: ChatEvent) => void,
    /** The model accepts images, so images a tool returned are sent with its result. */
    vision: boolean,
    /** A note to add to a call's result (newly applying project instructions). */
    noteFor?: (call: ToolCallRequest) => string | null
  ): Promise<ToolResult[]> {
    const results: Array<ToolResult | undefined> = new Array(calls.length)
    const runOne = async (index: number): Promise<void> => {
      if (context.signal.aborted) return
      const call = calls[index]!
      const started = Date.now()
      // Calls that can change something are observed by verification: what
      // they changed, and any check a command ran.
      const observed = context.verification && !agent.isConcurrencySafe(call) ? context.verification : undefined
      let outcome: ToolOutcome
      try {
        await observed?.beforeTool(call)
        outcome = await agent.execute(call, context)
      } catch (error) {
        // `execute` reports failures as results; this guards a group of parallel calls.
        this.log.warn(`chat ${requestId} tool ${call.name} threw`, error)
        outcome = { output: error instanceof Error ? error.message : String(error), isError: true }
      }
      const recognized = observed ? await observed.afterTool(call, outcome) : undefined
      const note = outcome.isError ? null : (noteFor?.(call) ?? null)
      if (note) outcome = { ...outcome, output: `${outcome.output}\n\n${note}` }
      // Every file the reply changed is recorded for its keep/undo review.
      if (outcome.change && context.outputDir) agent.review.record(requestId, context.outputDir, outcome.change)
      const evidence = outcome.verification ?? recognized
      const durationMs = Date.now() - started
      const outputPath = outcome.outputPath
      const images = await this.toolImages(outcome.images, vision)
      results[index] = { id: call.id, name: call.name, output: outcome.output, isError: outcome.isError, ref: { round, call: index }, ...(outputPath ? { outputPath } : {}), ...(images ? { images } : {}) }
      send({
        requestId,
        type: 'tool_result',
        id: call.id,
        output: outcome.output,
        isError: outcome.isError,
        durationMs,
        ...(outputPath ? { outputPath } : {}),
        ...(evidence ? { verification: evidence } : {}),
        ...(outcome.images && outcome.images.length > 0 ? { images: outcome.images } : {})
      })
      // An audit line per call: which tool, how it ended, how long, how much. Never its content.
      this.log.info(
        `chat ${requestId} tool ${call.name} ${outcome.isError ? 'error' : 'ok'} ${durationMs}ms ${outcome.output.length} chars${outputPath ? ' (full result saved to a file)' : ''}`
      )
    }

    let index = 0
    while (index < calls.length && !context.signal.aborted) {
      if (!agent.isConcurrencySafe(calls[index]!)) {
        await runOne(index)
        index++
        continue
      }
      let end = index
      while (end < calls.length && agent.isConcurrencySafe(calls[end]!)) end++
      const first = index
      await pool(end - first, MAX_PARALLEL_TOOLS, (offset) => runOne(first + offset))
      index = end
    }
    return results.filter((result): result is ToolResult => result !== undefined)
  }

  /**
   * Clears the oldest tool results from the request when it nears the model's
   * threshold, and tells the renderer which ones, so the conversation records
   * the change and every later request sends the same notes. Returns how many
   * results were cleared.
   */
  private async clearContext(
    requestId: string,
    input: StreamRequest,
    session: AgentSession,
    budget: ContextBudget,
    send: (event: ChatEvent) => void,
    state: { warned: boolean }
  ): Promise<number> {
    const outcome = await clearOldToolResults(input, {
      threshold: budget.threshold,
      target: Math.floor(budget.threshold * CLEAR_TARGET_RATIO),
      save: (result) => saveToolOutput(session.outputDir, result.id, result.name, result.output),
      onSaveError: (result, error) => this.log.warn(`chat ${requestId}: could not save a ${result.name} result before clearing it; it stays in context`, error)
    })
    if (!outcome) return 0
    if (outcome.cleared.length === 0) {
      if (!state.warned) {
        this.log.warn(`chat ${requestId}: request is ~${outcome.tokensBefore} tokens (threshold ${budget.threshold}) and no older tool result can be cleared`)
        state.warned = true
      }
      return 0
    }
    send({
      requestId,
      type: 'context',
      cleared: outcome.cleared.map((result) => ({ ...result.ref!, outputPath: result.outputPath! })),
      tokensBefore: outcome.tokensBefore,
      tokensAfter: outcome.tokensAfter
    })
    this.log.info(
      `chat ${requestId}: cleared ${outcome.cleared.length} tool result(s) from context (~${outcome.tokensBefore} → ~${outcome.tokensAfter} tokens, threshold ${budget.threshold})`
    )
    return outcome.cleared.length
  }

  stop(requestId: string): void {
    this.active.get(requestId)?.abort()
    this.cancelApprovals(requestId)
  }

  stopAll(): void {
    for (const controller of this.active.values()) controller.abort()
    for (const pending of [...this.approvals.values()]) pending.answer(false, 'the app is closing')
  }

  /** Runs a request to completion and returns the text (used for chat titles). */
  async complete(request: ChatRequest, timeoutMs = 60_000): Promise<string> {
    let output = ''
    let failure: string | null = null
    const timer = setTimeout(() => this.stop(request.requestId), timeoutMs)
    try {
      await this.run(request, (event) => {
        if (event.type === 'text') output += event.delta
        else if (event.type === 'error') failure = event.message
      })
    } finally {
      clearTimeout(timer)
    }
    if (failure !== null) throw new ProviderError(failure)
    return output
  }

  async listModels(providerId: string): Promise<ModelInfo[]> {
    const provider = this.config.resolveProvider(providerId)
    if (!provider) throw new ProviderError('Provider not found.')
    const signal = AbortSignal.timeout(30_000)
    try {
      return await adapterFor(provider.protocol).listModels({ provider, fetch: this.fetchImpl, signal })
    } catch (error) {
      if (signal.aborted) throw new ProviderError('The provider did not answer within 30 seconds.')
      throw error
    }
  }

  /**
   * Verifies a provider end to end. Listing models proves the URL and key; if
   * the endpoint has no model list, a one-token chat with a known model does.
   */
  async test(providerId: string): Promise<{ result: TestResult; provider?: ProviderConfig }> {
    const started = Date.now()
    const elapsed = (): number => Date.now() - started
    let listFailure: string
    try {
      const models = await this.listModels(providerId)
      const provider = await this.config.setDiscoveredModels(providerId, models)
      return {
        provider,
        result: { ok: true, message: `Connected — ${models.length} model${models.length === 1 ? '' : 's'} available.`, latencyMs: elapsed() }
      }
    } catch (error) {
      listFailure = userMessage(error).message
      const status = error instanceof ProviderError ? error.status : undefined
      if (status === 401 || status === 403) return { result: { ok: false, message: listFailure, latencyMs: elapsed() } }
    }

    const provider = this.config.resolveProvider(providerId)
    const model = provider?.models[0]
    if (!provider || !model) {
      return {
        result: {
          ok: false,
          message: `${listFailure} If this endpoint has no model list, add a model name by hand and test again.`,
          latencyMs: elapsed()
        }
      }
    }
    try {
      await this.complete(
        {
          requestId: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          providerId,
          modelId: model.id,
          system: '',
          messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
          params: { ...DEFAULT_PARAMS }
        },
        30_000
      )
      return { result: { ok: true, message: `Connected — "${model.id}" responded.`, latencyMs: elapsed() } }
    } catch (error) {
      return { result: { ok: false, message: userMessage(error).message, latencyMs: elapsed() } }
    }
  }
}
