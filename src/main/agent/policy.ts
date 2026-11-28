import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, extname } from 'node:path'
import { isInside, pathKey } from './verify/paths'

/**
 * What the agent may do with this computer. These checks are enforced by the
 * runtime itself, before a tool touches anything: they do not depend on the
 * model cooperating, and a tool call that fails one is reported back as an
 * error instead of being run.
 */

/* ───────────── Credential files ───────────── */

/**
 * Files whose content is a credential rather than project material. Reading or
 * writing them is refused outright; recursive search skips them so a token
 * cannot reach the model by accident. The list is deliberately conservative:
 * it covers the places credentials actually live, not every file that might
 * contain a secret.
 */
const SECRET_NAMES = new Set([
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'credentials',
  'credentials.json',
  'credentials.yaml',
  'credentials.yml',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.dockercfg',
  '.authinfo',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'auth.json'
])
const SECRET_EXTENSIONS = new Set(['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'ppk'])
/** Templates that document the variables without holding their values. */
const ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', '.env.example.local'])
/** Files in `.ssh` and `.gnupg` that are safe to read (public keys and client configuration). */
const SAFE_IN_HOME_SECRET_DIRS = new Set(['config', 'known_hosts', 'known_hosts.old', 'authorized_keys'])

/** Why a path holds credentials, or null when it is ordinary project material. */
export function secretPathReason(path: string): string | null {
  const name = basename(path).toLowerCase()
  const extension = extname(name).slice(1)
  if (SECRET_EXTENSIONS.has(extension)) return `it is a ${extension} file, which usually holds a private key`
  if (SECRET_NAMES.has(name)) return `it is named ${name}, which holds credentials`
  if (name === '.env' || (name.startsWith('.env.') && !ENV_TEMPLATES.has(name))) return 'it is an environment file, which holds secrets'
  if (name.endsWith('.pub') || name === 'authorized_keys') return null
  const parts = path.toLowerCase().split(/[\\/]+/)
  if (parts.includes('.ssh') && !SAFE_IN_HOME_SECRET_DIRS.has(name)) return 'it is inside an .ssh folder'
  if (parts.includes('.gnupg')) return 'it is inside a .gnupg folder'
  if (parts.includes('.aws') && (name === 'credentials' || name === 'config')) return 'it holds AWS credentials'
  if (parts.includes('.docker') && name === 'config.json') return 'it holds Docker credentials'
  return null
}

/* ───────────── Workspace boundary ───────────── */

export type AgentScope = 'workspace' | 'unrestricted'

/** The deepest folder that exists on the way to `path`, with symbolic links resolved. */
async function realExistingAncestor(path: string): Promise<string> {
  let current = path
  for (;;) {
    try {
      return await realpath(current)
    } catch {
      const parent = dirname(current)
      if (parent === current) return pathKey(path)
      current = parent
    }
  }
}

/** The synchronous form of `realExistingAncestor`, for callers that cannot await. */
function realExistingAncestorSync(path: string): string {
  let current = path
  for (;;) {
    try {
      return realpathSync(current)
    } catch {
      const parent = dirname(current)
      if (parent === current) return pathKey(path)
      current = parent
    }
  }
}

/**
 * Why the real target of `path` holds credentials, or null. A symbolic link —
 * including a folder link on the way to the file — is followed before the
 * credential rules are applied, so a link with an innocent name cannot reach
 * a file the rules refuse. The deepest existing folder is used for a path that
 * does not exist yet.
 */
export async function secretFileReason(path: string): Promise<string | null> {
  const literal = secretPathReason(path)
  if (literal) return literal
  const resolved = await realExistingAncestor(path)
  return resolved === path ? null : secretPathReason(resolved)
}

/** The synchronous form of `secretFileReason`, for callers that cannot await. */
export function secretFileReasonSync(path: string): string | null {
  const literal = secretPathReason(path)
  if (literal) return literal
  const resolved = realExistingAncestorSync(path)
  return resolved === path ? null : secretPathReason(resolved)
}

/**
 * Whether `path` reaches outside `root` once symbolic links are resolved. The
 * deepest folder that exists on either side is compared, so a path that does
 * not exist yet is checked by the folders it would be created in.
 */
export async function escapesThroughSymlink(path: string, root: string): Promise<boolean> {
  try {
    const [realRoot, realPath] = await Promise.all([realExistingAncestor(root), realExistingAncestor(path)])
    return !isInside(realPath, realRoot)
  } catch {
    // Neither folder could be resolved; the lexical check that precedes this one holds.
    return false
  }
}

/**
 * Why a write (or a command's working directory) is outside the workspace, or
 * null when it is allowed. `workspace` scope limits writes to the chat's
 * working directory and refuses a path that leaves it through a symbolic link
 * as well. Reads are not limited — the agent often needs documentation and
 * configuration from elsewhere — but credential files are refused in every mode.
 */
export async function workspaceViolation(path: string, root: string, scope: AgentScope): Promise<string | null> {
  if (scope === 'unrestricted') return null
  if (!isInside(path, root)) return `it is outside the chat's workspace (${root})`
  if (await escapesThroughSymlink(path, root)) return `it leaves the chat's workspace (${root}) through a symbolic link`
  return null
}

/* ───────────── Destructive commands ───────────── */

interface RiskPattern {
  pattern: RegExp
  risk: string
}

/**
 * Commands that can destroy data or break a machine in ways the user would not
 * expect from an ordinary step. A match does not mean the command is wrong; it
 * means the user should decide, so when confirmations are on the app holds the
 * call until they answer.
 */
const RISK_PATTERNS: RiskPattern[] = [
  { pattern: /(^|[;&|]\s*|\s)rm\s+(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\s+/, risk: 'deletes a directory tree' },
  { pattern: /(^|[;&|]\s*|\s)rm\s+(-[a-zA-Z]*[fF][a-zA-Z]*|--force)\s+/, risk: 'deletes without confirmation' },
  { pattern: /\bdel\s+\/[a-zA-Z]*[sfq]/i, risk: 'deletes files without confirmation' },
  { pattern: /\b(erase|rmdir|rd)\s+\/[a-zA-Z]*[sq]/i, risk: 'deletes files or folders recursively' },
  { pattern: /\bRemove-Item\b[^\n;|]*-(Recurse|Force)/i, risk: 'removes files or folders recursively' },
  { pattern: /\b(Format-Volume|Clear-Disk|Initialize-Disk)\b/i, risk: 'reformats a disk' },
  { pattern: /(^|[;&|]\s*)\s*(format\s+[a-z]:|mkfs(\.[a-z0-9]+)?\s|diskpart|fdisk\s|parted\s)/i, risk: 'partitions or reformats a disk' },
  { pattern: /\bdd\b[^\n]*\bof=\/dev\//, risk: 'writes raw data to a device' },
  {
    pattern: /\bgit\s+(reset\s+--hard|clean\s+(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\b|branch\s+-D|stash\s+(drop|clear)|restore\s+(?:--source|--\s|\.(?:\s|$))|checkout\s+(?:--\s|\.(?:\s|$)))/,
    risk: 'discards uncommitted work'
  },
  { pattern: /\bgit\s+push\b[^\n]*(\s--force(-with-lease)?\b|\s-f\b)/, risk: 'rewrites a remote branch' },
  { pattern: /\b(DROP\s+(DATABASE|SCHEMA|TABLE)|TRUNCATE\s+TABLE)\b/i, risk: 'drops or empties a database table' },
  { pattern: /\bDELETE\s+FROM\s+[^\s;]+\s*(;|$)/i, risk: 'deletes every row of a table' },
  { pattern: /\b(npm\s+publish|cargo\s+publish|twine\s+upload|docker\s+push|gh\s+release\s+delete)\b/, risk: 'publishes or deletes a release' },
  { pattern: /\b(docker\s+(system|volume|image)\s+prune|docker\s+(rm|rmi)\b[^\n]*-f|docker\s+volume\s+rm)\b/i, risk: 'removes containers, images or volumes' },
  { pattern: /\b(kubectl\s+delete|helm\s+uninstall|terraform\s+destroy|aws\s+s3\s+rm\b[^\n]*--recursive)\b/i, risk: 'deletes deployed infrastructure or data' },
  { pattern: /\b(gcloud|az)\b[^\n]*\bdelete\b/i, risk: 'deletes cloud resources' },
  { pattern: /\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i, risk: 'stops or restarts the computer' },
  { pattern: /\b(reg\s+delete|regedit\s+\/s|sc\s+delete|userdel|net\s+user\s+[^\n]*\/delete)\b/i, risk: 'changes system configuration' },
  { pattern: /\b(chmod\s+-R\s+777|chown\s+-R|takeown\s+\/f)\b/i, risk: 'changes ownership or permissions recursively' },
  { pattern: /\b(curl|wget|Invoke-WebRequest|iwr)\b[^\n]*\|\s*(sh|bash|zsh|pwsh|powershell)\b/i, risk: 'pipes downloaded content into a shell' },
  { pattern: /\b(taskkill\b[^\n]*\/f|kill\s+-9\s+-1|killall\s+-9)\b/i, risk: 'force-kills processes' },
  { pattern: /\btruncate\s+-s\s*0\b/, risk: 'empties a file in place' }
]

/** The risks a command carries, empty when it looks like an ordinary step. */
export function commandRisks(command: string): string[] {
  const risks: string[] = []
  for (const { pattern, risk } of RISK_PATTERNS) {
    if (pattern.test(command) && !risks.includes(risk)) risks.push(risk)
  }
  // `rm -rf` matches both patterns; the recursive form says everything the
  // forced one would, so one entry is clearer for the user deciding.
  if (risks.includes('deletes a directory tree')) {
    const forced = risks.indexOf('deletes without confirmation')
    if (forced !== -1) risks.splice(forced, 1)
  }
  return risks
}

/* ───────────── Redaction ───────────── */

interface RedactionPattern {
  pattern: RegExp
  replace: (match: string, ...groups: string[]) => string
}

/** A marker that names what was hidden, ignoring the captured groups. */
const marker = (text: string) => (): string => text

/**
 * Credential shapes that leak through command output (`env`, `cat ~/.aws/…`,
 * a failing request echoing its headers). Replaced before the model is shown a
 * command's result. The patterns match values, not key names, so the model can
 * still tell what leaked without seeing the secret.
 */
const CREDENTIAL_VALUES: RedactionPattern[] = [
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: marker('[REDACTED PRIVATE KEY]') },
  { pattern: /\bsk-(ant-)?[A-Za-z0-9_-]{20,}\b/g, replace: marker('[REDACTED API KEY]') },
  { pattern: /\b(gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/g, replace: marker('[REDACTED GITHUB TOKEN]') },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, replace: marker('[REDACTED SLACK TOKEN]') },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: marker('[REDACTED AWS KEY]') },
  { pattern: /\bASIA[0-9A-Z]{16}\b/g, replace: marker('[REDACTED AWS KEY]') },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: marker('[REDACTED GOOGLE KEY]') },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: marker('[REDACTED JWT]') },
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, replace: (_match, scheme) => `${scheme} [REDACTED]` }
]

/** `name = value` assignments whose name says the value is a credential. */
const ASSIGNMENT: RedactionPattern = {
  // `pwd` is a key on POSIX, but `PWD=`/`OLDPWD=` are ordinary environment
  // lines in `env` output (the working directory, not a credential), so they
  // are excluded rather than mangled out of every command's result.
  pattern:
    /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|password|passwd|pwd|credential)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(["']?)(?!\[REDACTED)(?!(?:process\.env\.|import\.meta\.env\.|\$))([^\s"',;]{8,})\3/gi,
  replace: (match, key, separator, quote) =>
    key.toUpperCase() === 'PWD' || key.toUpperCase() === 'OLDPWD' ? match : `${key}${separator}${quote}[REDACTED]${quote}`
}

const REDACTIONS: RedactionPattern[] = [...CREDENTIAL_VALUES, ASSIGNMENT]

function applyRedactions(text: string, redactions: RedactionPattern[]): string {
  let result = text
  for (const { pattern, replace } of redactions) {
    pattern.lastIndex = 0
    result = result.replace(pattern, replace)
  }
  return result
}

/** Replaces credential-shaped values with a marker naming what was hidden. */
export function redactSecrets(text: string): string {
  return applyRedactions(text, REDACTIONS)
}

/**
 * Only the value shapes that are credentials wherever they appear — private
 * key blocks, provider keys, tokens, JWTs, authorization headers — for source
 * text. The `name = value` rule of `redactSecrets` is left out: in code it
 * would also hide ordinary expressions such as `token = createToken(user)`.
 */
export function redactCredentialValues(text: string): string {
  // A redacted span keeps its line breaks, so line numbers after it stay those of the file.
  return applyRedactions(
    text,
    CREDENTIAL_VALUES.map(({ pattern, replace }) => ({
      pattern,
      replace: (match: string, ...groups: string[]) => `${replace(match, ...groups)}${'\n'.repeat(match.split('\n').length - 1)}`
    }))
  )
}
