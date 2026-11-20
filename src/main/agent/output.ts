import { randomBytes } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { idSchema } from '@shared/schemas'

/**
 * Where an agent run keeps what does not fit in the model's context: tool
 * results too long to show in full, results cleared from the context, and the
 * previous versions of files the agent changed. Everything lives in one folder
 * per conversation and is removed with it.
 */

/** Characters of one tool result shown to a model with a large context window. */
export const MAX_RESULT_CHARS = 40_000
/** The smallest result budget, for models with very small windows. */
const MIN_RESULT_CHARS = 4_000

/**
 * The characters one tool result may put into the model's context: about a
 * tenth of the window (at ~3.5 characters per token), capped at
 * MAX_RESULT_CHARS. Small local models get a proportionally smaller budget so a
 * single result cannot fill their window.
 */
export function resultLimit(contextWindow?: number): number {
  if (contextWindow === undefined || contextWindow <= 0) return MAX_RESULT_CHARS
  return Math.max(MIN_RESULT_CHARS, Math.min(MAX_RESULT_CHARS, Math.floor(contextWindow * 0.35)))
}

/** Folders and files created owner-only: tool output can contain anything the agent read, secrets included. */
export async function privateDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  return path
}

function safeName(value: string, max = 48): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, max) || 'x'
}

/**
 * The folder of one conversation's agent files. It is named in the system
 * prompt, so it depends only on the conversation and stays the same from turn
 * to turn. A run outside any conversation gets a temporary folder of its own.
 */
export function conversationDir(root: string | undefined, conversationId: string | undefined, requestId: string): string {
  const base = root ?? join(tmpdir(), 'roar-agent', 'conversations')
  if (conversationId && idSchema.safeParse(conversationId).success) return join(base, conversationId)
  return join(tmpdir(), 'roar-agent', 'requests', safeName(requestId, 64))
}

/** Writes one tool result in full and returns its path. */
export async function saveToolOutput(dir: string, callId: string, toolName: string, text: string): Promise<string> {
  await privateDir(dir)
  const path = join(dir, `${safeName(toolName, 32)}-${safeName(callId)}-${randomBytes(3).toString('hex')}.txt`)
  await writeFile(path, text, { encoding: 'utf8', mode: 0o600 })
  // `mode` only applies when the file is created; make sure of it either way.
  await chmod(path, 0o600).catch(() => undefined)
  return path
}

function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 1
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) lines++
  return text.endsWith('\n') ? lines - 1 : lines
}

/**
 * What the model sees of a result saved to a file: its beginning and end, and
 * where the whole of it is. Commands print their status last and pages their
 * headers first, so both ends carry the most signal.
 */
export function previewOutput(text: string, path: string, limit: number): string {
  const note = `[The full result is ${text.length} characters (${countLines(text)} lines) and is saved at ${path}. The beginning and end are shown; read the rest with read_file (offset/limit) or search it with grep.]`
  const room = Math.max(1_000, limit - note.length - 120)
  const head = Math.ceil(room * 0.6)
  const tail = room - head
  return `${text.slice(0, head)}\n\n… ${text.length - head - tail} characters omitted here …\n\n${text.slice(-tail)}\n\n${note}`
}

/** Removes a conversation's agent files (called when the conversation is deleted). */
export async function removeConversationFiles(root: string, conversationId: string): Promise<void> {
  if (!idSchema.safeParse(conversationId).success) return
  await rm(join(root, conversationId), { recursive: true, force: true })
}
