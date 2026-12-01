import { z } from 'zod'
import { browserApprovalSchema, browserProfileSchema, viewportSchema } from './browser'

/**
 * Single source of truth for every structure that crosses the IPC boundary or
 * is persisted to disk. Types are inferred from these schemas so validation
 * and typing can never drift apart.
 */

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/)

export const protocolSchema = z.enum(['openai', 'anthropic', 'gemini'])
export type ProviderProtocol = z.infer<typeof protocolSchema>

export const effortSchema = z.enum(['default', 'low', 'medium', 'high', 'xhigh', 'max'])
export type ReasoningEffort = z.infer<typeof effortSchema>

export const modelInfoSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().max(256).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  vision: z.boolean().optional(),
  /** Anthropic protocol: model accepts `thinking: {type: "adaptive"}`. */
  adaptiveThinking: z.boolean().optional(),
  /** Anthropic protocol: model accepts `thinking: {type: "enabled", budget_tokens}`. */
  budgetThinking: z.boolean().optional(),
  /** Anthropic protocol: effort levels the model accepts in `output_config.effort`. */
  effortLevels: z.array(z.string().max(32)).max(16).optional(),
  /** Added by hand rather than discovered from the provider's model list. */
  custom: z.boolean().optional()
})
export type ModelInfo = z.infer<typeof modelInfoSchema>

const headersSchema = z.record(z.string().min(1).max(256), z.string().max(8192))

const providerBase = {
  id,
  name: z.string().trim().min(1).max(80),
  protocol: protocolSchema,
  presetId: z.string().max(64).optional(),
  baseUrl: z
    .string()
    .trim()
    .max(2048)
    .refine((value) => {
      try {
        const url = new URL(value)
        return url.protocol === 'http:' || url.protocol === 'https:'
      } catch {
        return false
      }
    }, 'Base URL must be a valid http(s) URL'),
  enabled: z.boolean(),
  headers: headersSchema,
  /** Raw JSON object text merged into every request body. Empty string = none. */
  extraBody: z
    .string()
    .max(20000)
    .refine((value) => {
      if (value.trim() === '') return true
      try {
        const parsed: unknown = JSON.parse(value)
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      } catch {
        return false
      }
    }, 'Extra body must be a JSON object'),
  /** OpenAI protocol: which field carries the output token limit. */
  maxTokensParam: z.enum(['max_tokens', 'max_completion_tokens']),
  /** OpenAI protocol: send `stream_options.include_usage`. */
  includeUsage: z.boolean(),
  models: z.array(modelInfoSchema).max(5000),
  createdAt: z.number()
}

export const providerConfigSchema = z.object({ ...providerBase, hasApiKey: z.boolean() })
export type ProviderConfig = z.infer<typeof providerConfigSchema>

/** `apiKey`: undefined keeps the stored key, empty string clears it. */
export const providerInputSchema = z.object({ ...providerBase, apiKey: z.string().max(8192).optional() })
export type ProviderInput = z.infer<typeof providerInputSchema>

/** What is written to config.json: no secrets (key and headers live in the vault). */
export const storedProviderSchema = z.object(providerBase).omit({ headers: true })
export type StoredProvider = z.infer<typeof storedProviderSchema>

export const modelRefSchema = z.object({ providerId: id, modelId: z.string().min(1).max(256) })
export type ModelRef = z.infer<typeof modelRefSchema>

export const chatParamsSchema = z.object({
  temperature: z.number().min(0).max(2).nullable(),
  topP: z.number().min(0).max(1).nullable(),
  maxTokens: z.number().int().min(1).max(2_000_000).nullable(),
  reasoningEffort: effortSchema
})
export type ChatParams = z.infer<typeof chatParamsSchema>

export const DEFAULT_PARAMS: ChatParams = {
  temperature: null,
  topP: null,
  maxTokens: null,
  reasoningEffort: 'default'
}

export const attachmentSchema = z.object({
  id,
  name: z.string().min(1).max(512),
  mimeType: z.string().min(1).max(128),
  size: z.number().int().nonnegative(),
  kind: z.enum(['image', 'pdf', 'text'])
})
export type Attachment = z.infer<typeof attachmentSchema>

export const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cachedTokens: z.number().int().nonnegative().optional()
})
export type Usage = z.infer<typeof usageSchema>

/**
 * `interrupted`: the app stopped or closed before the reply finished, so the
 * stored text is everything the model had produced up to that point. It is
 * distinct from `aborted` (the user stopped the run on purpose) because the
 * reader needs to know the turn was cut short, not ended by them.
 */
export const finishReasonSchema = z.enum(['stop', 'length', 'refusal', 'content_filter', 'aborted', 'interrupted', 'other'])
export type FinishReason = z.infer<typeof finishReasonSchema>

/* ───────────── Verification evidence ───────────── */

/**
 * How one check ended. `error`: it could not run (a missing tool, a missing
 * script, a broken configuration). `no_tests`: a test command found nothing to
 * run, which is not evidence that anything works.
 */
export const checkStatusSchema = z.enum(['passed', 'failed', 'error', 'timed_out', 'cancelled', 'no_tests'])
export type CheckStatus = z.infer<typeof checkStatusSchema>

/** What a check establishes. `run`: a command the agent defined; `probe`: an HTTP request or a page load. */
export const checkKindSchema = z.enum(['typecheck', 'lint', 'build', 'test', 'format', 'run', 'probe'])
export type CheckKind = z.infer<typeof checkKindSchema>

export const diagnosticSchema = z.object({
  file: z.string().max(4096).optional(),
  line: z.number().int().nonnegative().optional(),
  column: z.number().int().nonnegative().optional(),
  severity: z.enum(['error', 'warning']),
  code: z.string().max(64).optional(),
  message: z.string().max(2000)
})
export type Diagnostic = z.infer<typeof diagnosticSchema>

const failureList = z.array(z.string().max(1000)).max(50)

/** One executed check and what it showed. */
export const checkResultSchema = z.object({
  /** Stable for the same check of the same project: `<root>::<name>`. */
  id: z.string().min(1).max(5000),
  name: z.string().min(1).max(200),
  kind: checkKindSchema,
  /**
   * Where the check came from: found in the project's manifests, listed in
   * .roar/verify.json, defined by the agent, or recognized in a command the
   * agent ran itself.
   */
  source: z.enum(['detected', 'project', 'agent', 'command']),
  /** The project folder it verifies. */
  root: z.string().max(4096),
  command: z.string().max(20_000).optional(),
  cwd: z.string().max(4096).optional(),
  shell: z.string().max(64).optional(),
  url: z.string().max(4096).optional(),
  /** Covers only part of what the full check covers (related tests, a subset the agent chose). */
  partial: z.boolean().optional(),
  status: checkStatusSchema,
  exitCode: z.number().int().nullable().optional(),
  startedAt: z.number(),
  durationMs: z.number().nonnegative(),
  /** One line: "12 passed, 1 failed", "3 errors", "HTTP 200". */
  summary: z.string().max(2000),
  tests: z
    .object({
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
      total: z.number().int().nonnegative()
    })
    .partial()
    .optional(),
  diagnostics: z.array(diagnosticSchema).max(50).optional(),
  /** Failing tests or assertions, by name. */
  failures: failureList.optional(),
  /** The end of the output, kept for checks that did not pass. */
  excerpt: z.string().max(8000).optional(),
  /** The complete output. */
  outputPath: z.string().max(4096).optional(),
  screenshotPath: z.string().max(4096).optional(),
  /** Against an earlier result of the same check on the state before the changes. */
  comparison: z
    .object({
      /** `run`: recorded earlier in this reply; `previous`: kept from an earlier reply on the same state. */
      baseline: z.enum(['run', 'previous']),
      baselineStatus: checkStatusSchema,
      newFailures: failureList,
      fixed: failureList,
      persisting: failureList
    })
    .optional()
})
export type CheckResult = z.infer<typeof checkResultSchema>

/**
 * How well the work of a reply is established by evidence. `verified`: every
 * changed project passed its checks in its final state. `partial`: some of it
 * did, or only failures that predate the changes remain. `failed`: a check
 * failed. `blocked`: checks could not run. `unverified`: nothing established
 * the final state. `not_applicable`: nothing that needs verifying changed.
 */
export const verificationStatusSchema = z.enum(['verified', 'partial', 'failed', 'blocked', 'unverified', 'not_applicable'])
export type VerificationStatus = z.infer<typeof verificationStatusSchema>

export const changedFileSchema = z.object({
  path: z.string().max(4096),
  /** The project folder it belongs to, when it is inside one. */
  root: z.string().max(4096).optional(),
  /** What changed it: a file tool, a command, the checks themselves, or something not observed. */
  via: z.enum(['file_tool', 'command', 'verification', 'unknown']),
  kind: z.enum(['code', 'config', 'doc', 'other']),
  change: z.enum(['added', 'modified', 'deleted']).optional(),
  /** Tool calls that changed it. */
  calls: z.array(z.string().max(256)).max(20).optional()
})
export type ChangedFile = z.infer<typeof changedFileSchema>

/** A requirement the agent linked to the checks that establish it. */
export const criterionSchema = z.object({
  text: z.string().min(1).max(1000),
  checks: z.array(z.string().min(1).max(200)).max(20),
  status: z.enum(['verified', 'failed', 'unverified'])
})
export type Criterion = z.infer<typeof criterionSchema>

/** One verification pass: the checks run together for the projects in scope. */
export const verificationRunSchema = z.object({
  id: z.string().min(1).max(128),
  /** `agent`: the verify tool; `gate`: Roar, when the reply ended; `command`: a check the agent ran with run_command. */
  trigger: z.enum(['agent', 'gate', 'command']),
  startedAt: z.number(),
  durationMs: z.number().nonnegative(),
  roots: z
    .array(
      z.object({
        root: z.string().max(4096),
        /** How changes there are observed: git status, a folder scan, or only the files the agent's tools wrote. */
        tracking: z.enum(['git', 'scan', 'files']),
        changedFiles: z.array(z.string().max(4096)).max(500),
        note: z.string().max(2000).optional()
      })
    )
    .max(20),
  checks: z.array(checkResultSchema).max(100),
  criteria: z.array(criterionSchema).max(50).optional(),
  status: verificationStatusSchema,
  note: z.string().max(4000).optional()
})
export type VerificationRun = z.infer<typeof verificationRunSchema>

/**
 * A file the agent changed in a reply, with the saved copy of its previous
 * content. The app validates the path against its own record of the reply, so
 * a review control can only touch files the agent actually wrote.
 */
export const reviewFileSchema = z.object({
  path: z.string().min(1).max(4096),
  /** Copy of the previous content under the app's agent output folder; absent for a new file. */
  backupPath: z.string().max(4096).optional(),
  /** The tool created this file, so undoing removes it. */
  created: z.boolean(),
  /**
   * The reader's decision on this change: kept as written, or undone (the
   * previous content restored, or the created file moved away). `expired`: the
   * app closed before a decision, so the change stayed as written and its
   * controls ended with that run. Absent while the change still waits for review.
   */
  decision: z.enum(['kept', 'restored', 'removed', 'expired']).optional()
})
export type ReviewFile = z.infer<typeof reviewFileSchema>

/** The agent's changes in a reply, as presented for keep/undo review. */
export const replyReviewSchema = z.object({
  /** The id of the reply; review controls act on this reply's recorded changes only. */
  id: z.string().min(1).max(128),
  files: z.array(reviewFileSchema).max(500)
})
export type ReplyReview = z.infer<typeof replyReviewSchema>

/** The verification status of a whole reply, computed by Roar from evidence when the reply ends. */
export const verificationSummarySchema = z.object({
  status: verificationStatusSchema,
  /** One sentence for the reader. */
  headline: z.string().max(1000),
  changedFiles: z.array(changedFileSchema).max(500),
  /** All changed files, when more than are listed. */
  changedCount: z.number().int().nonnegative(),
  /** The latest result of each check; `fresh` when it describes the final state of its project. */
  checks: z.array(checkResultSchema.extend({ fresh: z.boolean() })).max(100),
  criteria: z.array(criterionSchema).max(50).optional(),
  /** Times Roar sent the model back because the work was not established. */
  gateCycles: z.number().int().nonnegative(),
  runs: z.number().int().nonnegative(),
  /** Success the reply's text claims that the evidence does not support. */
  unsupportedClaims: z.array(z.string().max(300)).max(10).optional(),
  /** Why parts could not be verified. */
  notes: z.array(z.string().max(1000)).max(20).optional(),
  /** The reply's file changes, so each diff can be reviewed and kept or undone. */
  review: replyReviewSchema.optional()
})
export type VerificationSummary = z.infer<typeof verificationSummarySchema>

/**
 * Roar's response when the model ended its turn with work that was not
 * established: the checks it ran, if any, and the message sent back.
 */
export const verificationGateSchema = z.object({
  cycle: z.number().int().min(1),
  message: z.string().min(1).max(200_000),
  run: verificationRunSchema.optional()
})
export type VerificationGate = z.infer<typeof verificationGateSchema>

/* ───────────── Agent tool calls ───────────── */

/** An image a tool call returned: a PNG or JPEG file in the agent's output folder. */
function toolImageSchema() {
  return z.object({
    path: z.string().min(1).max(4096),
    mimeType: z.enum(['image/png', 'image/jpeg']),
    width: z.number().int().nonnegative().optional(),
    height: z.number().int().nonnegative().optional()
  })
}
export type ToolImage = z.infer<ReturnType<typeof toolImageSchema>>

/** One tool invocation by the model. `output` is absent while the tool is still running. */
export const toolCallSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  input: z.record(z.string(), z.unknown()),
  /** What the model was shown: the whole result, or its beginning and end when it was saved to `outputPath`. */
  output: z.string().max(4_000_000).optional(),
  isError: z.boolean().optional(),
  /** File holding the complete result, when it was too long to show in full or was cleared from context. */
  outputPath: z.string().max(4096).optional(),
  /** The model's context carries a note pointing at `outputPath` instead of `output`. */
  cleared: z.boolean().optional(),
  durationMs: z.number().nonnegative().optional(),
  /** The verification this call ran or recorded (the verify tool, or a recognized check in run_command). */
  verification: verificationRunSchema.optional(),
  /**
   * Images the call returned (browser screenshots), saved in the agent's output
   * folder. A model that accepts images is shown them with the result.
   */
  images: z.array(toolImageSchema()).max(8).optional()
})
export type ToolCall = z.infer<typeof toolCallSchema>

/**
 * A model turn exactly as the provider produced it: Anthropic content blocks
 * with thinking signatures, Gemini parts with thought signatures, an OpenAI
 * assistant message with `reasoning_content`. Sent back verbatim when the same
 * provider and model continue the conversation; each adapter decides how far
 * back its protocol accepts them. `prefix` fingerprints the request that
 * produced the turn, for protocols that bind reasoning to it.
 */
export const nativeTurnSchema = z.object({
  protocol: protocolSchema,
  providerId: z.string().min(1).max(128),
  modelId: z.string().min(1).max(256),
  prefix: z.string().max(128).optional(),
  data: z.unknown()
})
export type NativeTurnRecord = z.infer<typeof nativeTurnSchema>

/**
 * A step of an agent reply: the text and reasoning the model produced, then
 * either the tool calls it made with their results, or — when the model ended
 * its turn with work that was not established — Roar's verification `gate`,
 * whose message was sent back to it. The reply's own `content` holds the text
 * of the final step.
 */
export const agentRoundSchema = z
  .object({
    text: z.string().max(4_000_000),
    reasoning: z.string().max(4_000_000).optional(),
    calls: z.array(toolCallSchema).max(1000),
    native: nativeTurnSchema.optional(),
    gate: verificationGateSchema.optional()
  })
  .refine((round) => round.calls.length > 0 || round.gate !== undefined, 'A round holds tool calls or a verification gate.')
export type AgentRound = z.infer<typeof agentRoundSchema>

/**
 * Automatic compaction: an earlier span of messages summarized for the model.
 * The originals stay in `conversation.messages` — a fold only changes what the
 * next request sends, and the agent can read or search the originals through
 * its context tools.
 */
export const contextFoldSchema = z.object({
  id,
  /** The folded messages, oldest first. */
  messageIds: z.array(id).min(1).max(100_000),
  /** The running summary the model reads in place of those messages. */
  summary: z.string().min(1).max(200_000),
  /** Estimated tokens the folded messages held. */
  tokens: z.number().int().nonnegative(),
  createdAt: z.number()
})
export type ContextFold = z.infer<typeof contextFoldSchema>

/** How a project instruction file comes to apply. */
export const instructionActivationSchema = z.enum(['always', 'directory', 'glob', 'requested', 'manual'])
export type InstructionActivation = z.infer<typeof instructionActivationSchema>

/** A project instruction file that applied to an agent reply, and why. Its text is never stored with the chat. */
export const appliedInstructionSchema = z.object({
  /** Relative to the workspace, with forward slashes. */
  path: z.string().min(1).max(4096),
  activation: instructionActivationSchema,
  reason: z.string().max(1000),
  /** Only part of the file was given to the model (it is longer than the per-file limit or the budget). */
  truncated: z.boolean().optional()
})
export type AppliedInstruction = z.infer<typeof appliedInstructionSchema>

export const messageSchema = z.object({
  id,
  parentId: id.nullable(),
  role: z.enum(['user', 'assistant']),
  content: z.string().max(4_000_000),
  reasoning: z.string().max(4_000_000).optional(),
  rounds: z.array(agentRoundSchema).max(100_000).optional(),
  /** Assistant only: the final turn in the provider's own format (see `nativeTurnSchema`). */
  native: nativeTurnSchema.optional(),
  attachments: z.array(attachmentSchema).max(32).optional(),
  createdAt: z.number(),
  status: z.enum(['complete', 'streaming', 'error']),
  model: modelRefSchema.optional(),
  modelLabel: z.string().max(256).optional(),
  usage: usageSchema.optional(),
  finishReason: finishReasonSchema.optional(),
  finishDetail: z.string().max(2000).optional(),
  error: z.string().max(4000).optional(),
  durationMs: z.number().nonnegative().optional(),
  firstTokenMs: z.number().nonnegative().optional(),
  /** Assistant only, agent mode: what the evidence establishes about the reply's work. */
  verification: verificationSummarySchema.optional(),
  /** Assistant only, agent mode: the project instruction files that applied, in precedence order. */
  instructions: z.array(appliedInstructionSchema).max(200).optional()
})
export type Message = z.infer<typeof messageSchema>

/** Why a session's file had to be restored from a backup. */
export const recoveryReasonSchema = z.enum(['missing', 'unreadable', 'zero-filled', 'truncated', 'malformed'])
export type RecoveryReason = z.infer<typeof recoveryReasonSchema>

/**
 * Recorded on a conversation that was restored from an automatic backup at
 * startup: the session is not the original, and the banner in the transcript
 * says so until the person acknowledges it.
 */
export const conversationRecoverySchema = z.object({
  restoredAt: z.number(),
  backupAt: z.number(),
  reason: recoveryReasonSchema,
  /** Where the damaged original file was kept; absent when the file went missing. */
  damagedFile: z.string().optional(),
  acknowledged: z.boolean().optional()
})
export type ConversationRecovery = z.infer<typeof conversationRecoverySchema>

export const conversationSchema = z.object({
  id,
  title: z.string().max(200),
  titleLocked: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  pinned: z.boolean(),
  model: modelRefSchema.nullable(),
  systemPrompt: z.string().max(200_000),
  personaId: id.nullable(),
  // Conversations written before projects existed have no field; default to none.
  projectId: id.nullable().default(null),
  params: chatParamsSchema,
  /** Agent mode: the model can use tools on this computer. Older chats default to off. */
  agent: z.boolean().default(false),
  /** Earlier turns folded into summaries for the model; every original is kept. */
  folds: z.array(contextFoldSchema).max(1000).default([]),
  /** One-line recap of the session, written after a turn finishes. */
  recap: z.string().max(2000).optional(),
  recapAt: z.number().optional(),
  /** The reply (branch tip) the recap describes, so a turn is recapped once. */
  recapLeaf: id.optional(),
  messages: z.record(id, messageSchema),
  leafId: id.nullable(),
  /** Set when the session was restored from an automatic backup after its file was damaged. */
  recovery: conversationRecoverySchema.optional()
})
export type Conversation = z.infer<typeof conversationSchema>

export interface ConversationMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  messageCount: number
  projectId: string | null
  /** The session runs with tools on this computer. */
  agent: boolean
  /** Changed files on the shown branch still waiting for keep or undo. */
  pendingReview: number
  /** The latest reply on the shown branch failed. */
  failed: boolean
}

export interface SearchHit {
  id: string
  title: string
  snippet: string
  updatedAt: number
}

export const personaSchema = z.object({
  id,
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300),
  systemPrompt: z.string().max(200_000)
})
export type Persona = z.infer<typeof personaSchema>
export const personaListSchema = z.array(personaSchema).max(500)

export const accentSchema = z.enum(['amber', 'coral', 'violet', 'blue', 'green'])
export type Accent = z.infer<typeof accentSchema>

/** Where web and news searches get their results. */
export const searchBackendSchema = z.enum(['builtin', 'custom'])
export type SearchBackend = z.infer<typeof searchBackendSchema>

/** The two workbench experiences: agent sessions first, or files first. */
export const workbenchSchema = z.enum(['agents', 'editor'])
export type Workbench = z.infer<typeof workbenchSchema>

/** The most agent sessions shown side by side. */
export const MAX_TILES = 4

const ratio = z.number().min(0.15).max(0.85)

/**
 * The arrangement of the workbench, restored on the next launch. Every field
 * falls back to its default on its own, so one bad value (an older version's
 * file, a hand edit) never costs the rest of the arrangement, or the settings.
 */
export const layoutSchema = z.object({
  workbench: workbenchSchema.catch('agents'),
  sidebarWidth: z.number().int().min(200).max(480).catch(260),
  agents: z
    .object({
      /** The session in each tile, left to right then top to bottom; null is the new-session draft. */
      tiles: z.array(z.string().min(1).max(128).nullable()).min(1).max(MAX_TILES).catch([null]),
      focused: z.number().int().min(0).max(MAX_TILES - 1).catch(0),
      maximized: z.boolean().catch(false),
      /** Width of the first column, as a share of the tile area. */
      columnRatio: ratio.catch(0.5),
      /** Height of the first row, as a share of the tile area. */
      rowRatio: ratio.catch(0.5),
      reviewOpen: z.boolean().catch(true),
      reviewWidth: z.number().int().min(280).max(960).catch(380)
    })
    .catch({ tiles: [null], focused: 0, maximized: false, columnRatio: 0.5, rowRatio: 0.5, reviewOpen: true, reviewWidth: 380 }),
  editor: z
    .object({
      /** Folders open in the explorer, by absolute path, so they are granted again on launch. */
      // Too many entries are trimmed, not discarded: the newest folders are kept.
      roots: z
        .array(z.string().min(1).max(4096))
        .transform((list) => list.slice(-16))
        .catch([]),
      activeRoot: z.string().max(4096).nullable().catch(null),
      /** Open tabs of each editor group (one or two groups). */
      groups: z
        .array(
          z.object({
            tabs: z
              .array(z.object({ root: z.string().min(1).max(4096), path: z.string().min(1).max(4096) }))
              .transform((list) => list.slice(0, 40)),
            active: z.number().int().min(0).max(39)
          })
        )
        .min(1)
        .max(2)
        .catch([{ tabs: [], active: 0 }]),
      focusedGroup: z.number().int().min(0).max(1).catch(0),
      groupRatio: ratio.catch(0.5),
      agentOpen: z.boolean().catch(true),
      agentWidth: z.number().int().min(300).max(960).catch(420)
    })
    .catch({ roots: [], activeRoot: null, groups: [{ tabs: [], active: 0 }], focusedGroup: 0, groupRatio: 0.5, agentOpen: true, agentWidth: 420 }),
  /** The browser pane, docked beside or below the workbench in both workbenches. */
  browser: z
    .object({
      open: z.boolean().catch(false),
      dock: z.enum(['right', 'bottom']).catch('right'),
      /** Width when docked right, height when docked below, in pixels. */
      size: z.number().int().min(240).max(2400).catch(560),
      /** The inspector (console, network, elements) under the page. */
      inspectorOpen: z.boolean().catch(false),
      inspectorTab: z.enum(['console', 'network', 'design']).catch('console'),
      inspectorHeight: z.number().int().min(120).max(1200).catch(240)
    })
    .catch({ open: false, dock: 'right', size: 560, inspectorOpen: false, inspectorTab: 'console', inspectorHeight: 240 }),
  /** The network panel, beside the workbench. */
  network: z
    .object({
      open: z.boolean().catch(false),
      width: z.number().int().min(360).max(1400).catch(620)
    })
    .catch({ open: false, width: 620 })
})
export type Layout = z.infer<typeof layoutSchema>

export const DEFAULT_LAYOUT: Layout = layoutSchema.parse({ agents: {}, editor: {} })

/**
 * What `network_send` may reach without asking. Public destinations need no
 * approval; every other class does unless the person opted in here or listed
 * the host. Metadata and link-local destinations are high-risk: their approval
 * needs an explicit acknowledgement unless they were opted in deliberately.
 */
export const networkSendPolicySchema = z.object({
  /** Private ranges (10/8, 172.16/12, 192.168/16, CGNAT, unique-local IPv6). */
  allowPrivate: z.boolean().catch(false),
  /** Link-local ranges (169.254/16, fe80::/10), including LAN device addresses. */
  allowLinkLocal: z.boolean().catch(false),
  /** Cloud instance metadata endpoints (169.254.169.254, fd00:ec2::254 and peers). */
  allowMetadata: z.boolean().catch(false),
  /**
   * Hosts or IP literals that need no destination approval, such as a local
   * test server. An entry never covers a link-local or cloud metadata
   * destination: those need their own switch or the high-risk acknowledgement.
   */
  allowlist: z.array(z.string().trim().min(1).max(300)).max(200).catch([]),
  /** How long an unanswered send approval waits before it is denied. */
  approvalTimeoutSeconds: z.number().int().min(10).max(600).catch(120)
})
export type NetworkSendPolicySettings = z.infer<typeof networkSendPolicySchema>
export const DEFAULT_NETWORK_SEND_POLICY: NetworkSendPolicySettings = networkSendPolicySchema.parse({})

/**
 * Roar's network environment: how the network engine captures, what it keeps,
 * and what the agent may do with it. Every field has a default so an older or hand-edited
 * config keeps working.
 */
export const networkSettingsSchema = z.object({
  /** The network environment runs and captures traffic. */
  enabled: z.boolean().catch(false),
  /**
   * How traffic is captured: `auto` prefers the helper's transparent
   * interception and falls back to proxy mode when it cannot run,
   * `transparent` requires the helper, and `proxy` serves only the proxy
   * listener. Proxy mode is the helper's listener, or the per-account
   * engine's when no helper serves; every path runs in the network engine.
   */
  engineMode: z.enum(['auto', 'transparent', 'proxy']).catch('auto'),
  /** Loopback port the engine's proxy listener uses in proxy mode. */
  port: z.number().int().min(1024).max(65535).catch(8899),
  /** Decrypt HTTPS. With this off, CONNECT tunnels are forwarded without inspection. */
  captureHttps: z.boolean().catch(true),
  /**
   * Which clients' HTTPS decryption may touch: `all` decrypts every
   * application that accepts Roar's certificate, `trusted` only the app's
   * own processes and the browsers it started with Roar's pin, and relays
   * everything else with its metadata.
   */
  decryptScope: z.enum(['all', 'trusted']).catch('all'),
  /**
   * Terminate QUIC (HTTP/3) for the browsers that trust Roar's certificate —
   * Roar's managed Chrome and its own browser. Every other application's QUIC
   * is recorded as metadata only; it is never blocked or forced to fall back.
   */
  quicIntercept: z.boolean().catch(true),
  /** Intercept DNS on port 53: record every query and apply DNS rules. */
  dnsIntercept: z.boolean().catch(true),
  /**
   * HTTP/3 to servers: `auto` uses it for requests that arrived over HTTP/3,
   * `always` also for HTTP/1.1 and HTTP/2 requests to servers that advertise
   * it, `never` uses HTTP/2 or HTTP/1.1 upstream.
   */
  upstreamHttp3: z.enum(['auto', 'always', 'never']).catch('auto'),
  /** Roar's own browser profile sends its traffic through the proxy. */
  browserProxy: z.boolean().catch(true),
  /** Set the operating system's proxy while the proxy runs, and restore it when it stops. */
  systemProxy: z.boolean().catch(false),
  /** The agent may use the network_* tools. */
  agent: z.boolean().catch(true),
  /** Bytes kept of each request and response body. */
  bodyLimit: z.number().int().min(1024).max(16_777_216).catch(2_097_152),
  /** Flows kept on disk; the oldest are removed first. */
  historyFlows: z.number().int().min(100).max(100_000).catch(5000),
  /** Megabytes of captured bodies kept on disk. */
  historyMb: z.number().int().min(16).max(4096).catch(512),
  /** Capture sessions kept; older sessions and their flows are removed. */
  keepSessions: z.number().int().min(1).max(100).catch(20),
  /** Write a pcapng of every tunnel packet while interception runs. */
  liveCapture: z.boolean().catch(false),
  /**
   * Which packet source live capture uses: `tun` records the helper's tunnel,
   * `device` reads the physical interfaces and loopback through WinDivert, BPF
   * or AF_PACKET. A platform that cannot open the device source refuses it by
   * name rather than silently capturing nothing.
   */
  captureMode: z.enum(['tun', 'device']).catch('tun'),
  /** Capture on-link LAN unicast and DNS, not only internet destinations. */
  captureLan: z.enum(['unicast', 'internet-only']).catch('unicast'),
  /** Rotate a live capture file at this size; 0 disables size rotation. */
  captureRotateMb: z.number().int().min(0).max(1_048_576).catch(256),
  /** Rotate a live capture file after this long; 0 disables time rotation. */
  captureRotateMinutes: z.number().int().min(0).max(10_080).catch(0),
  /** Delete the oldest live capture files beyond this many megabytes. */
  captureRetentionMb: z.number().int().min(16).max(8192).catch(1024),
  /** Delete live captures older than this many minutes; 0 keeps them until the size limit. */
  captureRetentionMinutes: z.number().int().min(0).max(10_080).catch(0),
  /** Header names whose values are hidden in the UI and from the agent, comma-separated. */
  redactHeaders: z
    .string()
    .max(4000)
    .catch('authorization,cookie,set-cookie,proxy-authorization,x-api-key,x-auth-token,x-csrf-token,x-xsrf-token'),
  /** Redact credential-shaped values in captured bodies before showing them. */
  redactBodies: z.boolean().catch(true),
  /** What a sent request may reach and do with credentials without asking. */
  sendPolicy: networkSendPolicySchema.catch(() => structuredClone(DEFAULT_NETWORK_SEND_POLICY))
})
export type NetworkSettings = z.infer<typeof networkSettingsSchema>
export const DEFAULT_NETWORK_SETTINGS: NetworkSettings = networkSettingsSchema.parse({})

export const settingsSchema = z.object({
  theme: z.enum(['system', 'light', 'dark']),
  accent: accentSchema,
  fontScale: z.number().min(0.85).max(1.3),
  sendOnEnter: z.boolean(),
  autoTitle: z.boolean(),
  defaultModel: modelRefSchema.nullable(),
  defaultSystemPrompt: z.string().max(200_000),
  sidebarOpen: z.boolean(),
  /** How the workbench is arranged; restored on launch. */
  layout: layoutSchema.catch(() => structuredClone(DEFAULT_LAYOUT)),
  /** New chats start in agent mode. */
  agentByDefault: z.boolean(),
  /** Fold earlier turns into a summary when a chat reaches the context threshold. */
  autoCompact: z.boolean(),
  /** Write a one-line recap of the session after each turn. */
  autoRecap: z.boolean(),
  /**
   * When an agent reply ends with changed code that no passing check covers,
   * run the project's checks and send failures back to the model to fix.
   */
  verifyChanges: z.boolean(),
  /** `builtin` runs the SearXNG service that ships with Roar; `custom` uses `searxngUrl`. */
  searchBackend: searchBackendSchema,
  /**
   * How far the agent's file tools and command working directories may reach:
   * `workspace` limits file writes and command working directories to the
   * chat's project folder (or the home folder when it has none); `unrestricted`
   * lets them reach the whole disk. Reads outside the workspace stay available
   * in both modes, except for credential files, which are always refused.
   */
  agentScope: z.enum(['workspace', 'unrestricted']),
  /** Ask before running a command that can destroy data outside version control. */
  confirmDestructive: z.boolean(),
  /** Index workspace folders (project folders and folders opened in the Explorer) for codebase search. */
  codebaseIndexing: z.boolean(),
  /**
   * Where semantic search gets its embeddings: `local` runs the bundled model
   * on this computer, `provider` sends code chunks to an OpenAI-compatible
   * embeddings endpoint of a configured provider, `off` keeps search lexical.
   */
  embeddingSource: z.enum(['local', 'provider', 'off']),
  /** The provider and model used when `embeddingSource` is `provider`. */
  embeddingProvider: z.object({ providerId: id, model: z.string().trim().min(1).max(256) }).nullable(),
  /** Extra exclusions for every workspace index, in .gitignore syntax (one pattern per line). */
  indexExclusions: z.string().max(20_000),
  /** A SearXNG instance (with JSON output enabled) used when `searchBackend` is `custom`; empty falls back to the built-in sources. */
  searxngUrl: z
    .string()
    .max(2048)
    .refine((value) => value === '' || /^https?:\/\/[^\s/]+/i.test(value), 'Enter an http:// or https:// address, or leave it empty.'),
  /** Which browser and profile the browser pane and the agent use (see `browserProfileSchema`). */
  browserProfile: browserProfileSchema.catch('roar'),
  /**
   * For the `chrome` profile: where the running browser listens, as
   * `http://127.0.0.1:9222` or a `ws://` DevTools URL. Empty finds a Chrome,
   * Edge, Brave or Chromium that has remote debugging turned on by itself.
   */
  browserEndpoint: z
    .string()
    .max(2048)
    .refine((value) => value === '' || /^(https?|wss?):\/\/[^\s/]+/i.test(value), 'Enter an http:// or ws:// address, or leave it empty.'),
  /** For the `chrome-roar` profile: the browser program to start. Empty finds an installed Chrome, Edge or Chromium. */
  browserExecutable: z.string().max(4096).catch(''),
  /** The agent may use the browser (its browser_* tools). */
  browserAgent: z.boolean().catch(true),
  /** When the agent's browser actions wait for approval: only sensitive ones, or every action that changes a page. */
  browserApprovals: browserApprovalSchema.catch('sensitive'),
  /** The page size the browser emulates. */
  browserViewport: viewportSchema.catch({ preset: 'fill', width: 1280, height: 800 }),
  /** The address a new tab opens. */
  browserHome: z.string().max(2048).catch('about:blank'),
  /** The local network environment: proxy, capture, rules and the agent's access. */
  network: networkSettingsSchema.catch(() => structuredClone(DEFAULT_NETWORK_SETTINGS))
})
export type AppSettings = z.infer<typeof settingsSchema>
export const settingsPatchSchema = settingsSchema.partial()

export const DEFAULT_SETTINGS: AppSettings = {
  // Roar is dark unless the person chooses otherwise.
  theme: 'dark',
  accent: 'amber',
  fontScale: 1,
  sendOnEnter: true,
  autoTitle: true,
  defaultModel: null,
  defaultSystemPrompt: '',
  sidebarOpen: true,
  layout: DEFAULT_LAYOUT,
  agentByDefault: true,
  autoCompact: true,
  autoRecap: true,
  verifyChanges: true,
  searchBackend: 'builtin',
  agentScope: 'workspace',
  confirmDestructive: true,
  codebaseIndexing: true,
  embeddingSource: 'local',
  embeddingProvider: null,
  indexExclusions: '',
  searxngUrl: '',
  browserProfile: 'roar',
  browserEndpoint: '',
  browserExecutable: '',
  browserAgent: true,
  browserApprovals: 'sensitive',
  browserViewport: { preset: 'fill', width: 1280, height: 800 },
  browserHome: 'about:blank',
  network: DEFAULT_NETWORK_SETTINGS
}

/* ───────────── First-launch onboarding ───────────── */

/** How the person left first-launch onboarding: every step finished, or skipped. */
export const onboardingOutcomeSchema = z.enum(['completed', 'skipped'])
export type OnboardingOutcome = z.infer<typeof onboardingOutcomeSchema>

/**
 * Onboarding's record in config.json. A first install starts `pending`; finishing or skipping
 * records the outcome and when, and onboarding is never shown again. A config file written before
 * onboarding existed has no record: that install is not a first install, so it is never shown.
 */
export const onboardingRecordSchema = z.union([
  z.object({ status: z.literal('pending') }),
  z.object({ status: onboardingOutcomeSchema, at: z.number().int().nonnegative() })
])
export type OnboardingRecord = z.infer<typeof onboardingRecordSchema>

export const chatRequestMessageSchema = z.object({
  /** The message this turn came from; folds are matched against it and never sent to the provider. */
  id: id.optional(),
  role: z.enum(['user', 'assistant']),
  content: z.string().max(4_000_000),
  attachments: z.array(attachmentSchema).max(32).optional(),
  /** Assistant only: earlier agent steps, replayed to the model as tool calls and results. */
  rounds: z.array(agentRoundSchema).max(100_000).optional(),
  /** Assistant only: the final turn in the provider's own format. */
  native: nativeTurnSchema.optional()
})
export type ChatRequestMessage = z.infer<typeof chatRequestMessageSchema>

export const agentRequestSchema = z.object({
  /** Directory relative paths and commands resolve against; null means the home folder. */
  cwd: z.string().max(4096).nullable(),
  /** The chat this run belongs to: full tool outputs and file backups are kept with it. */
  conversationId: id.optional(),
  /** The project whose memory folder the agent uses; null or absent is the shared one. */
  projectId: id.nullable().optional(),
  /** When the conversation started. Shown as the date, so the system prompt stays the same all conversation. */
  startedAt: z.number().optional(),
  /** Clear the oldest tool results from the model's context when a request nears the model's limit. Default true. */
  manageContext: z.boolean().optional(),
  /**
   * When the reply ends with changed code that no passing check covers, run the
   * project's checks and send failures back to the model. Default true. The
   * reply's verification status is reported either way.
   */
  verify: z.boolean().optional()
})
export type AgentRequest = z.infer<typeof agentRequestSchema>

/** A tool call inside a request's history: the reply (absent `messageId` = the one being written), its round, its position. */
export interface ToolCallRef {
  messageId?: string
  round: number
  call: number
}

/** Folds that apply to this request: the model sees each summary instead of the messages. */
export const chatContextSchema = z.object({
  folds: z.array(contextFoldSchema).max(100)
})
export type ChatContext = z.infer<typeof chatContextSchema>

export const chatRequestSchema = z.object({
  requestId: id,
  providerId: id,
  modelId: z.string().min(1).max(256),
  system: z.string().max(200_000),
  messages: z.array(chatRequestMessageSchema).min(1).max(5000),
  params: chatParamsSchema,
  /** Present when the reply runs as an agent with tools. */
  agent: agentRequestSchema.optional(),
  /** Summaries that replace folded messages in `messages`. */
  context: chatContextSchema.optional()
})
export type ChatRequest = z.infer<typeof chatRequestSchema>

/**
 * A command the agent wants to run that could destroy data: deleting files
 * recursively, resetting a repository, dropping a database, and similar. The
 * app holds the command until the user answers; a denial, a timeout or a stop
 * keeps it from running.
 */
export const approvalRequestSchema = z.object({
  /** Identifies this question; the answer comes back through `chat:approve`. */
  id: z.string().min(1).max(128),
  /** The tool that asked: a shell command, an action in the browser, or a network rule. */
  tool: z.enum(['run_command', 'browser', 'network']),
  /** The command exactly as the model wrote it, the browser action described in words, or the network rule. */
  command: z.string().max(20_000),
  /** Where it would run: the command's folder, the page's address, or the rule set it changes. */
  cwd: z.string().max(4096),
  shell: z.string().max(64).optional(),
  /** Why it is held, one short phrase per matched risk. */
  risks: z.array(z.string().max(300)).min(1).max(20),
  /** When the app denies it on its own if unanswered. */
  expiresAt: z.number()
})
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>

export type ChatEvent = { requestId: string } & (
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'usage'; usage: Usage }
  /** The text streamed since the last round ended in these tool calls; they run next. */
  | { type: 'round'; calls: Array<Pick<ToolCall, 'id' | 'name' | 'input'>>; native?: NativeTurnRecord }
  | { type: 'tool_result'; id: string; output: string; isError: boolean; outputPath?: string; durationMs?: number; verification?: VerificationRun; images?: ToolImage[] }
  /**
   * The model ended its turn with work that was not established. The text
   * streamed since the last round, Roar's checks (if it ran any) and the
   * message sent back to the model form one round; the next step starts empty.
   */
  | { type: 'gate'; cycle: number; message: string; run?: VerificationRun; native?: NativeTurnRecord }
  /** What verification is doing right now, or null when it is idle. Not persisted. */
  | { type: 'verify_status'; text: string | null }
  /** A destructive command is waiting for the user's answer. */
  | { type: 'approval'; request: ApprovalRequest }
  /** The answer to an `approval` event: the command may run, or was refused (`reason` says why). */
  | { type: 'approval_done'; id: string; approved: boolean; reason?: string }
  /**
   * Tool results the model's context no longer carries in full: each is now a
   * note naming the file that holds it. Estimated request tokens before and after.
   */
  | { type: 'context'; cleared: Array<ToolCallRef & { outputPath: string }>; tokensBefore: number; tokensAfter: number }
  /** The project instruction files that apply to the reply so far, in precedence order (sent when the set changes). */
  | { type: 'instructions'; applied: AppliedInstruction[] }
  | { type: 'done'; finishReason: FinishReason; detail?: string; native?: NativeTurnRecord; verification?: VerificationSummary }
  | { type: 'error'; message: string; status?: number; verification?: VerificationSummary }
)

export const exportFormatSchema = z.enum(['markdown', 'json'])
export type ExportFormat = z.infer<typeof exportFormatSchema>

export const idSchema = id

/* ───────────── Projects ───────────── */

export const projectSchema = z.object({
  id,
  name: z.string().trim().min(1).max(100),
  color: accentSchema,
  /** Project-wide instructions, used as the system prompt for its new chats. */
  instructions: z.string().max(200_000),
  /** Absolute path to a workspace folder on disk, or null for a chat-only project. */
  rootPath: z.string().max(4096).nullable(),
  createdAt: z.number(),
  updatedAt: z.number()
})
export type Project = z.infer<typeof projectSchema>
export const projectListSchema = z.array(projectSchema).max(1000)

/* ───────────── Workspace (file access) ───────────── */

export const fileEntrySchema = z.object({
  name: z.string(),
  /** POSIX-style path relative to the workspace root. '' is the root itself. */
  path: z.string(),
  type: z.enum(['file', 'dir']),
  size: z.number().nonnegative(),
  /** Lowercase extension without the dot, e.g. "ts". */
  ext: z.string()
})
export type FileEntry = z.infer<typeof fileEntrySchema>

export interface WorkspaceRoot {
  /** Stable id derived from the absolute path. */
  id: string
  path: string
  name: string
}

export interface DirListing {
  root: WorkspaceRoot
  /** The directory that was listed, relative to the root. */
  dir: string
  entries: FileEntry[]
}

export interface FileContent {
  path: string
  content: string
  /** True when the file was longer than the read limit and was cut. */
  truncated: boolean
  /** Bytes on disk. */
  size: number
  /** False for files that are not UTF-8 text (binary); content is then empty. */
  text: boolean
  /** SHA-256 of the bytes on disk when the file was read; a write can require it to be unchanged. */
  hash: string
}

export interface WorkspaceSearchHit {
  path: string
  line: number
  preview: string
}

/* ───────────── Codebase index ───────────── */

export type CodebaseIndexState = 'idle' | 'scanning' | 'indexing' | 'embedding' | 'ready' | 'paused' | 'error' | 'disabled'

/** One workspace's index, as the Explorer and settings show it. */
export interface CodebaseStatus {
  /** The workspace folder (absolute). */
  root: string
  state: CodebaseIndexState
  /** What the current step is doing, in a few words. */
  phase: string | null
  progress: { done: number; total: number } | null
  files: { indexed: number; pending: number; failed: number; skipped: number }
  /** Files left out of the index, counted by reason. */
  excluded: Record<string, number>
  chunks: number
  symbols: number
  /** Chunks that have an embedding from the current model. */
  embedded: number
  semantic: { available: boolean; model: string | null; reason: string | null }
  /** File changes are picked up as they happen. */
  watching: boolean
  /** Files changed on disk that are not re-indexed yet. */
  stale: number
  /** Merkle root of the indexed files: the same snapshot gives the same value. */
  snapshot: string | null
  lastSyncAt: number | null
  /** The scan stopped at the file limit, so part of the workspace is not indexed. */
  limited: boolean
  error: string | null
  /** Size of the index on disk. */
  bytes: number
}

/** One ranked result, with where it is and which signals found it. */
export interface CodebaseSearchHit {
  /** Relative to the workspace, with forward slashes. */
  path: string
  startLine: number
  endLine: number
  symbol: string | null
  kind: string | null
  /** A few lines of the chunk around the first match. */
  snippet: string
  /** The line `snippet` starts at. */
  snippetLine: number
  /** Fused score; higher is better. */
  score: number
  /** 1-based rank in each signal that found this chunk. */
  signals: { semantic?: number; keyword?: number; symbol?: number; path?: number }
  /** Cosine similarity to the query, when semantic search took part. */
  similarity?: number
}

export interface CodebaseSearchResponse {
  root: string
  query: string
  /** `hybrid`: semantic with keyword, symbol and path signals; `lexical`: without semantic. */
  mode: 'hybrid' | 'lexical'
  /** Why semantic search did not take part, or what limits the answer. */
  note: string | null
  hits: CodebaseSearchHit[]
  /** Files re-read before answering because they had changed since they were indexed. */
  refreshed: number
  elapsedMs: number
}

/** A project instruction file (AGENTS.md or a .roar/rules file) found in a workspace. */
export interface InstructionSourceInfo {
  path: string
  kind: 'agents' | 'rule'
  activation: InstructionActivation
  /** The folder its scope is relative to ('' is the workspace root). */
  scope: string
  globs: string[]
  description: string | null
  /** Position in precedence order: 1 is the most general, later ones win on conflict. */
  order: number
  bytes: number
  truncated: boolean
  modifiedAt: number
  hash: string
  /** Why the file is not used (for example invalid frontmatter). */
  error: string | null
  /** When it applies, in a sentence. */
  when: string
}

export interface InstructionReport {
  root: string
  sources: InstructionSourceInfo[]
  /** How conflicts between files are resolved. */
  precedence: string
  scannedAt: number
}

/** Which instruction files apply to one path, and why the others do not. */
export interface InstructionExplanation {
  path: string
  applies: Array<{ path: string; activation: InstructionActivation; reason: string }>
  notApplied: Array<{ path: string; reason: string }>
}

/* ───────────── Static analysis ───────────── */

export const binaryFormatSchema = z.enum(['pe', 'elf', 'macho', 'unknown'])
export type BinaryFormat = z.infer<typeof binaryFormatSchema>

export interface BinarySection {
  name: string
  size: number
  virtualAddress?: number
  flags?: string
}

export interface BinaryImport {
  library: string
  symbols: string[]
}

export interface ExtractedString {
  value: string
  encoding: 'ascii' | 'utf16'
}

export interface BinaryReport {
  kind: 'binary'
  name: string
  path: string
  size: number
  sha256: string
  format: BinaryFormat
  /** Human label, e.g. "PE32+ executable (x64)". */
  summary: string
  arch?: string
  subsystem?: string
  endianness?: 'little' | 'big'
  /** Overall file entropy 0–8; high values suggest packing or encryption. */
  entropy: number
  sections: BinarySection[]
  imports: BinaryImport[]
  strings: ExtractedString[]
  /** Observations worth surfacing (packing, suspicious imports, parse limits). */
  notes: string[]
}

export interface SourceFileDigest {
  path: string
  size: number
  lines: number
  /** A short head excerpt for small, central files. */
  excerpt?: string
}

export interface ProjectDigest {
  kind: 'source'
  name: string
  root: string
  fileCount: number
  totalBytes: number
  /** Count of files per language/extension, most common first. */
  languages: Array<{ ext: string; count: number }>
  /** An indented tree rendering of the project (bounded). */
  tree: string
  files: SourceFileDigest[]
  notes: string[]
}

export type AnalysisReport = BinaryReport | ProjectDigest
