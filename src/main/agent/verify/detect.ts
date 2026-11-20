import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, sep } from 'node:path'
import { parse as parseJsonc, printParseErrorCode, type ParseError } from 'jsonc-parser'
import { parse as parseToml } from 'smol-toml'
import { z } from 'zod'
import { checkKindSchema, type CheckKind } from '@shared/schemas'
import { findOnPath } from '../shells'
import { PROJECT_CONFIG, PROJECT_CONFIG_NAME, classifyFile, isInside, isTooBroad, pathKey } from './paths'

/**
 * Verification planning: which commands establish that a project still
 * type-checks, lints, builds and passes its tests. The answer comes from the
 * project itself — its manifests and scripts, or an explicit
 * `.roar/verify.json` — never from a fixed list of commands.
 */

export type ShellFamily = 'powershell' | 'cmd' | 'posix'

export function shellFamily(shellId: string): ShellFamily {
  if (shellId === 'powershell' || shellId === 'pwsh' || shellId === 'vs-dev-powershell') return 'powershell'
  if (shellId === 'cmd' || shellId === 'vs-dev-cmd') return 'cmd'
  return 'posix'
}

/** Quotes one argument for the shell it is passed to; plain words are left as they are. */
export function quoteArg(arg: string, family: ShellFamily): string {
  if (/^[\w%+=:,./\\-]+$/.test(arg) && !arg.startsWith('-')) return arg
  if (family === 'posix') return `'${arg.replace(/'/g, `'\\''`)}'`
  if (family === 'powershell') return `'${arg.replace(/'/g, "''")}'`
  return `"${arg.replace(/"/g, '""')}"`
}

/** Runs a script in the current directory (`.\gradlew.bat` in PowerShell, `./gradlew` in sh). */
function localScript(name: string, family: ShellFamily): string {
  return family === 'posix' ? `./${name}` : `.\\${name}`
}

export interface PlannedCheck {
  name: string
  kind: CheckKind
  command: string
  /** Absolute folder it runs in. */
  cwd: string
  /** Shell id; the session's default shell when absent. */
  shell?: string
  timeoutMs: number
  source: 'detected' | 'project' | 'agent'
  /** Why this check was chosen. */
  why: string
  /** Extra environment variables. */
  env?: Record<string, string>
  /** Folders put first on PATH (a virtual environment's scripts). */
  pathPrefix?: string[]
  /** A regular expression the output must also match for the check to pass. */
  expect?: string
  /** Covers part of the full check (related tests only). */
  partial?: boolean
}

export interface ProjectPlan {
  root: string
  ecosystems: string[]
  checks: PlannedCheck[]
  notes: string[]
  /** The .roar/verify.json that defined or extended the checks. */
  config?: string
  /** A .roar/verify.json that could not be used; nothing is run until it is fixed. */
  configError?: string
}

export interface DetectContext {
  platform: NodeJS.Platform
  /** The shell checks run in, for command syntax. */
  shell: string
  /** PATH, to tell which tools are installed. */
  pathValue: string | undefined
  /** Where to stop looking upward for a workspace lockfile (the repository top). */
  boundary?: string
  /** Absolute paths of files changed in this project, for related tests and syntax checks. */
  changed?: string[]
  /** `related`: run only the tests related to the changed files, where the runner supports it. */
  scope?: 'full' | 'related'
}

/** Default time limits per kind of check. */
export const DEFAULT_TIMEOUTS: Record<CheckKind, number> = {
  typecheck: 300_000,
  lint: 300_000,
  format: 300_000,
  build: 600_000,
  test: 900_000,
  run: 300_000,
  probe: 60_000
}

/** The order checks run in: fast, broad signals first. */
export const KIND_ORDER: Record<CheckKind, number> = { typecheck: 0, lint: 1, format: 2, build: 3, test: 4, run: 5, probe: 6 }

/* ───────────── Helpers ───────────── */

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Parses JSON with comments and trailing commas (tsconfig.json, deno.jsonc). */
function readJsonc(path: string): { value?: unknown; error?: string } {
  const text = readText(path)
  if (text === null) return {}
  const errors: ParseError[] = []
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false })
  if (errors.length > 0) {
    const first = errors[0]!
    const line = text.slice(0, first.offset).split('\n').length
    return { error: `${basename(path)} is not valid JSON (${printParseErrorCode(first.error)} on line ${line})` }
  }
  return { value }
}

function readToml(path: string, notes: string[]): Record<string, unknown> | null {
  const text = readText(path)
  if (text === null) return null
  try {
    return parseToml(text) as Record<string, unknown>
  } catch (error) {
    notes.push(`${basename(path)} could not be parsed: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`)
    return null
  }
}

/** Changed files of these kinds under `root`, as paths relative to it with forward slashes. */
function changedUnder(root: string, changed: string[] | undefined, extensions: string[]): string[] {
  return (changed ?? [])
    .filter((file) => isInside(file, root) && extensions.includes(extname(file).toLowerCase()) && existsSync(file))
    .map((file) => relative(root, file).split(sep).join('/'))
}

class Builder {
  readonly checks: PlannedCheck[] = []
  constructor(
    private readonly root: string,
    private readonly ecosystem: string
  ) {}

  add(kind: CheckKind, name: string, command: string, why: string, extra: Partial<PlannedCheck> = {}): void {
    this.checks.push({ name, kind, command, cwd: this.root, timeoutMs: DEFAULT_TIMEOUTS[kind], source: 'detected', why: `${this.ecosystem}: ${why}`, ...extra })
  }

  has(kind: CheckKind): boolean {
    return this.checks.some((check) => check.kind === kind && !check.partial)
  }
}

/* ───────────── Node.js ───────────── */

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

function packageManager(root: string, pkg: Record<string, unknown>, boundary: string | undefined): PackageManager {
  const declared = typeof pkg['packageManager'] === 'string' ? pkg['packageManager'].split('@')[0] : ''
  if (declared === 'npm' || declared === 'pnpm' || declared === 'yarn' || declared === 'bun') return declared
  // Workspaces keep one lockfile at the top; look upward to the repository top.
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
    if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
    if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun'
    if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json'))) return 'npm'
    const parent = dirname(dir)
    if ((boundary && pathKey(dir) === pathKey(boundary)) || parent === dir || isTooBroad(parent)) return 'npm'
  }
}

/** A script that keeps running and waiting for changes never finishes as a check. */
const WATCH_SCRIPT = /(?:^|\s)--watch(?:All)?(?![=\w-])|(?:^|\s)nodemon(?:\s|$)/
const PLACEHOLDER_TEST = /no test specified/i

const TYPECHECK_SCRIPTS = ['typecheck', 'type-check', 'typecheck:all', 'check-types', 'check:types', 'types:check', 'tsc', 'lint:types', 'types']
const LINT_SCRIPTS = ['lint', 'lint:check', 'check:lint', 'lint:all', 'eslint']
const FORMAT_SCRIPTS = ['format:check', 'check:format', 'fmt:check', 'prettier:check', 'format-check']
const BUILD_SCRIPTS = ['build', 'compile']
const TEST_SCRIPTS = ['test', 'test:unit', 'unit', 'tests', 'test:all']
const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml']
const NODE_SOURCE = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte']

/** A tsconfig that only lists project references checks nothing with plain `tsc --noEmit`. */
function isSolutionTsconfig(path: string): boolean {
  const { value } = readJsonc(path)
  return isRecord(value) && Array.isArray(value['files']) && value['files'].length === 0 && Array.isArray(value['references'])
}

function detectNode(root: string, context: DetectContext, notes: string[]): PlannedCheck[] {
  const path = join(root, 'package.json')
  const text = readText(path)
  if (text === null) return []
  let pkg: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) throw new Error('not an object')
    pkg = parsed
  } catch (error) {
    notes.push(`package.json is not valid JSON (${error instanceof Error ? error.message : String(error)}); its scripts cannot be used.`)
    return []
  }
  const scripts: Record<string, string> = {}
  if (isRecord(pkg['scripts'])) for (const [name, value] of Object.entries(pkg['scripts'])) if (typeof value === 'string' && value.trim()) scripts[name] = value
  const deps = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    if (isRecord(pkg[field])) for (const name of Object.keys(pkg[field])) deps.add(name)
  }
  const family = shellFamily(context.shell)
  const manager = packageManager(root, pkg, context.boundary)
  const run = (script: string): string => `${manager} run ${script}`
  const exec = (bin: string, args: string): string => {
    const tail = args ? ` ${args}` : ''
    if (manager === 'npm') return `npx --no ${bin}${tail}`
    if (manager === 'pnpm') return `pnpm exec ${bin}${tail}`
    if (manager === 'yarn') return `yarn ${bin}${tail}`
    return `bunx ${bin}${tail}`
  }
  const pick = (names: string[], kind: string): string | undefined => {
    for (const name of names) {
      const body = scripts[name]
      if (!body) continue
      if (WATCH_SCRIPT.test(body)) {
        notes.push(`The "${name}" script runs in watch mode (${body}), so it is not used as the ${kind} check.`)
        continue
      }
      if (name === 'test' && PLACEHOLDER_TEST.test(body)) continue
      return name
    }
    return undefined
  }
  const builder = new Builder(root, 'package.json')
  const script = (kind: CheckKind, names: string[], label: string): boolean => {
    const name = pick(names, label)
    if (!name) return false
    builder.add(kind, label, run(name), `the "${name}" script (${scripts[name]})`)
    return true
  }

  if (!script('typecheck', TYPECHECK_SCRIPTS, 'typecheck')) {
    const tsconfig = join(root, 'tsconfig.json')
    if (deps.has('vue-tsc')) builder.add('typecheck', 'typecheck', exec('vue-tsc', '--noEmit'), 'vue-tsc is a dependency')
    else if (deps.has('svelte-check')) builder.add('typecheck', 'typecheck', exec('svelte-check', ''), 'svelte-check is a dependency')
    else if (existsSync(tsconfig) && deps.has('typescript')) {
      if (isSolutionTsconfig(tsconfig)) notes.push('tsconfig.json only references other projects; add a "typecheck" script or .roar/verify.json to type-check them.')
      else builder.add('typecheck', 'typecheck', exec('tsc', '--noEmit'), 'tsconfig.json with TypeScript installed')
    }
  }
  if (!script('lint', LINT_SCRIPTS, 'lint')) {
    if (deps.has('eslint') && ESLINT_CONFIGS.some((name) => existsSync(join(root, name)))) builder.add('lint', 'lint', exec('eslint', '.'), 'an ESLint configuration')
    else if (deps.has('@biomejs/biome') && (existsSync(join(root, 'biome.json')) || existsSync(join(root, 'biome.jsonc')))) {
      builder.add('lint', 'lint', exec('biome', 'check .'), 'a Biome configuration')
    }
  }
  script('format', FORMAT_SCRIPTS, 'format')
  script('build', BUILD_SCRIPTS, 'build')
  const testScript = pick(TEST_SCRIPTS, 'test')
  const testBody = testScript ? scripts[testScript]! : ''
  const runner = /\bvitest\b/.test(testBody) || (!testScript && deps.has('vitest')) ? 'vitest' : /\bjest\b/.test(testBody) || (!testScript && deps.has('jest')) ? 'jest' : null
  if (context.scope === 'related' && runner) {
    const files = changedUnder(root, context.changed, NODE_SOURCE)
    if (files.length > 0) {
      const args = files.map((file) => quoteArg(file, family)).join(' ')
      builder.add('test', 'test (related)', runner === 'vitest' ? exec('vitest', `related --run ${args}`) : exec('jest', `--findRelatedTests ${args}`), `${runner} tests related to the changed files`, { partial: true })
    }
  }
  if (testScript) builder.add('test', 'test', run(testScript), `the "${testScript}" script (${testBody})`)
  else if (deps.has('vitest')) builder.add('test', 'test', exec('vitest', 'run'), 'vitest is a dependency')
  else if (deps.has('jest')) builder.add('test', 'test', exec('jest', ''), 'jest is a dependency')
  if (!builder.has('typecheck') && !builder.has('lint') && scripts['check'] && !WATCH_SCRIPT.test(scripts['check'])) {
    builder.add('typecheck', 'check', run('check'), `the "check" script (${scripts['check']})`)
  }
  return builder.checks
}

/* ───────────── Deno ───────────── */

function detectDeno(root: string, notes: string[]): PlannedCheck[] {
  const file = ['deno.json', 'deno.jsonc'].map((name) => join(root, name)).find((path) => existsSync(path))
  if (!file) return []
  const { value, error } = readJsonc(file)
  if (error) {
    notes.push(`${error}; its tasks cannot be used.`)
    return []
  }
  const tasks = isRecord(value) && isRecord(value['tasks']) ? value['tasks'] : {}
  const builder = new Builder(root, basename(file))
  const task = (kind: CheckKind, names: string[], label: string): boolean => {
    const name = names.find((candidate) => candidate in tasks)
    if (!name) return false
    builder.add(kind, label, `deno task ${name}`, `the "${name}" task`)
    return true
  }
  task('typecheck', ['check', 'typecheck'], 'typecheck')
  if (!task('lint', ['lint'], 'lint')) builder.add('lint', 'lint', 'deno lint', 'the Deno linter')
  if (!task('test', ['test'], 'test')) builder.add('test', 'test', 'deno test', 'the Deno test runner')
  return builder.checks
}

/* ───────────── Python ───────────── */

function pythonNames(entries: unknown, into: Set<string>): void {
  const add = (spec: string): void => {
    const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)?.[1]
    if (name) into.add(name.toLowerCase().replace(/_/g, '-'))
  }
  if (Array.isArray(entries)) for (const entry of entries) if (typeof entry === 'string') add(entry)
  if (isRecord(entries)) for (const key of Object.keys(entries)) add(key)
}

function pythonDependencies(root: string, pyproject: Record<string, unknown> | null): Set<string> {
  const names = new Set<string>()
  const project = isRecord(pyproject?.['project']) ? pyproject['project'] : {}
  pythonNames(project['dependencies'], names)
  if (isRecord(project['optional-dependencies'])) for (const group of Object.values(project['optional-dependencies'])) pythonNames(group, names)
  if (isRecord(pyproject?.['dependency-groups'])) for (const group of Object.values(pyproject['dependency-groups'])) pythonNames(group, names)
  const tool = isRecord(pyproject?.['tool']) ? pyproject['tool'] : {}
  const poetry = isRecord(tool['poetry']) ? tool['poetry'] : {}
  pythonNames(poetry['dependencies'], names)
  pythonNames(poetry['dev-dependencies'], names)
  if (isRecord(poetry['group'])) for (const group of Object.values(poetry['group'])) if (isRecord(group)) pythonNames(group['dependencies'], names)
  const pdm = isRecord(tool['pdm']) ? tool['pdm'] : {}
  if (isRecord(pdm['dev-dependencies'])) for (const group of Object.values(pdm['dev-dependencies'])) pythonNames(group, names)
  for (const name of listDir(root)) {
    if (!/^requirements[\w.-]*\.txt$/i.test(name)) continue
    for (const line of (readText(join(root, name)) ?? '').split(/\r?\n/)) if (!line.trim().startsWith('#') && !line.trim().startsWith('-')) pythonNames([line], names)
  }
  return names
}

function isPythonTest(name: string): boolean {
  return /^test_.*\.py$/.test(name) || /_test\.py$/.test(name)
}

function detectPython(root: string, context: DetectContext, notes: string[]): PlannedCheck[] {
  const has = (name: string): boolean => existsSync(join(root, name))
  const markers = ['pyproject.toml', 'setup.py', 'setup.cfg', 'Pipfile', 'tox.ini', 'pytest.ini', 'requirements.txt']
  if (!markers.some(has)) return []
  const pyproject = has('pyproject.toml') ? readToml(join(root, 'pyproject.toml'), notes) : null
  const tool = isRecord(pyproject?.['tool']) ? pyproject['tool'] : {}
  const setupCfg = readText(join(root, 'setup.cfg')) ?? ''
  const toxIni = readText(join(root, 'tox.ini')) ?? ''
  const deps = pythonDependencies(root, pyproject)
  const family = shellFamily(context.shell)
  const onPath = (name: string): boolean => findOnPath(name, context.pathValue) !== null

  // How Python runs: the project's own runner, its virtual environment, or the system interpreter.
  let prefix = ''
  const extra: Partial<PlannedCheck> = {}
  const venv = ['.venv', 'venv', 'env'].find((name) => existsSync(join(root, name, 'pyvenv.cfg')))
  if (has('uv.lock') && onPath('uv')) prefix = 'uv run '
  else if (has('poetry.lock') && isRecord(tool['poetry']) && onPath('poetry')) prefix = 'poetry run '
  else if (has('pdm.lock') && onPath('pdm')) prefix = 'pdm run '
  else if (venv) {
    const bin = join(root, venv, context.platform === 'win32' ? 'Scripts' : 'bin')
    extra.pathPrefix = [bin]
    extra.env = { VIRTUAL_ENV: join(root, venv) }
  }
  const python = prefix
    ? `${prefix}python`
    : venv
      ? 'python'
      : context.platform === 'win32'
        ? onPath('python') || !onPath('py') ? 'python' : 'py'
        : onPath('python3') ? 'python3' : 'python'
  const runnerNote = prefix ? ` through ${prefix.trim()}` : venv ? ` in the ${venv} virtual environment` : ''
  const builder = new Builder(root, 'Python')

  const pytest =
    deps.has('pytest') ||
    has('pytest.ini') ||
    has('conftest.py') ||
    existsSync(join(root, 'tests', 'conftest.py')) ||
    isRecord(tool['pytest']) ||
    /^\[tool:pytest\]/m.test(setupCfg) ||
    /^\[pytest\]/m.test(toxIni)
  const testDirs = ['tests', 'test'].filter((name) => isDir(join(root, name)))
  const testDir = testDirs.find((dir) => listDir(join(root, dir)).some(isPythonTest))
  const rootTests = listDir(root).some(isPythonTest)

  if (context.scope === 'related' && pytest) {
    const changed = changedUnder(root, context.changed, ['.py'])
    const related = new Set(changed.filter((file) => isPythonTest(basename(file))))
    for (const file of changed) {
      const stem = basename(file, '.py')
      for (const dir of ['', ...testDirs]) {
        for (const candidate of [`test_${stem}.py`, `${stem}_test.py`]) {
          const rel = dir ? `${dir}/${candidate}` : `${dirname(file) === '.' ? '' : `${dirname(file)}/`}${candidate}`
          if (existsSync(join(root, rel))) related.add(rel)
        }
      }
    }
    if (related.size > 0) {
      const args = [...related].map((file) => quoteArg(file, family)).join(' ')
      builder.add('test', 'test (related)', `${python} -m pytest ${args}`, `pytest on the tests for the changed files${runnerNote}`, { ...extra, partial: true })
    } else {
      notes.push('No test files were found for the changed Python files; the full test suite runs instead.')
    }
  }
  if (pytest) builder.add('test', 'test', `${python} -m pytest`, `pytest is configured${runnerNote}`, extra)
  else if (testDir) {
    const importable = existsSync(join(root, testDir, '__init__.py'))
    const pattern = listDir(join(root, testDir)).some((name) => /^test_.*\.py$/.test(name)) ? '' : ` -p ${quoteArg('*_test.py', family)}`
    builder.add('test', 'test', `${python} -m unittest discover -s ${testDir}${importable ? ' -t .' : ''}${pattern}`, `unittest tests in ${testDir}/${runnerNote}`, extra)
  } else if (rootTests) builder.add('test', 'test', `${python} -m unittest discover`, `unittest tests in the project folder${runnerNote}`, extra)

  const mypyIni = readText(join(root, 'mypy.ini')) ?? readText(join(root, '.mypy.ini')) ?? ''
  const mypyTool = isRecord(tool['mypy']) ? tool['mypy'] : null
  if (mypyIni || mypyTool || /^\[mypy\]/m.test(setupCfg) || deps.has('mypy')) {
    const filesConfigured = (mypyTool !== null && 'files' in mypyTool) || /^\s*files\s*=/m.test(mypyIni)
    builder.add('typecheck', 'typecheck', `${python} -m mypy${filesConfigured ? '' : ' .'}`, `mypy is configured${runnerNote}`, extra)
  } else if (has('pyrightconfig.json') || isRecord(tool['pyright']) || deps.has('pyright')) {
    builder.add('typecheck', 'typecheck', `${prefix}pyright`, `pyright is configured${runnerNote}`, extra)
  }
  if (has('ruff.toml') || has('.ruff.toml') || isRecord(tool['ruff']) || deps.has('ruff')) {
    builder.add('lint', 'lint', `${python} -m ruff check .`, `ruff is configured${runnerNote}`, extra)
  } else if (has('.flake8') || /^\[flake8\]/m.test(setupCfg) || /^\[flake8\]/m.test(toxIni) || deps.has('flake8')) {
    builder.add('lint', 'lint', `${python} -m flake8`, `flake8 is configured${runnerNote}`, extra)
  }
  // Without tests or a type checker, compiling the changed files at least proves they parse.
  if (!builder.has('test') && !builder.has('typecheck')) {
    const changed = changedUnder(root, context.changed, ['.py'])
    if (changed.length > 0) {
      builder.add('build', 'syntax', `${python} -m py_compile ${changed.map((file) => quoteArg(file, family)).join(' ')}`, `the changed files compile${runnerNote}`, extra)
    }
  }
  return builder.checks
}

/* ───────────── Rust, Go, .NET, JVM and others ───────────── */

function detectRust(root: string, notes: string[]): PlannedCheck[] {
  if (!existsSync(join(root, 'Cargo.toml'))) return []
  const cargo = readToml(join(root, 'Cargo.toml'), notes)
  const workspace = cargo !== null && isRecord(cargo['workspace']) ? ' --workspace' : ''
  const builder = new Builder(root, 'Cargo.toml')
  builder.add('typecheck', 'check', `cargo check --all-targets${workspace}`, 'cargo check')
  if (existsSync(join(root, 'clippy.toml')) || existsSync(join(root, '.clippy.toml'))) builder.add('lint', 'clippy', `cargo clippy --all-targets${workspace}`, 'a clippy configuration')
  builder.add('test', 'test', `cargo test${workspace}`, 'cargo test')
  return builder.checks
}

function detectGo(root: string, context: DetectContext): PlannedCheck[] {
  if (!existsSync(join(root, 'go.mod'))) return []
  const builder = new Builder(root, 'go.mod')
  builder.add('build', 'build', 'go build ./...', 'go build')
  builder.add('lint', 'vet', 'go vet ./...', 'go vet')
  if (context.scope === 'related') {
    const packages = [...new Set(changedUnder(root, context.changed, ['.go']).map((file) => dirname(file)))]
    if (packages.length > 0) {
      builder.add('test', 'test (related)', `go test ${packages.map((dir) => (dir === '.' ? '.' : `./${dir}`)).join(' ')}`, 'the packages of the changed files', { partial: true })
    }
  }
  builder.add('test', 'test', 'go test ./...', 'go test')
  return builder.checks
}

const DOTNET_SKIP = new Set(['bin', 'obj', 'node_modules', '.git', '.vs', 'packages'])

function hasDotnetTests(root: string, depth = 0): boolean {
  if (depth > 4) return false
  for (const name of listDir(root)) {
    const path = join(root, name)
    if (/\.(cs|fs|vb)proj$/i.test(name)) {
      const text = readText(path) ?? ''
      if (/Microsoft\.NET\.Test\.Sdk|xunit|nunit|MSTest\.TestFramework|MSTest\.Sdk/i.test(text)) return true
    } else if (!DOTNET_SKIP.has(name) && !name.startsWith('.') && isDir(path) && hasDotnetTests(path, depth + 1)) return true
  }
  return false
}

function detectDotnet(root: string, context: DetectContext, notes: string[]): PlannedCheck[] {
  const entries = listDir(root)
  const solutions = entries.filter((name) => /\.slnx?$/i.test(name)).sort()
  const projects = entries.filter((name) => /\.(cs|fs|vb)proj$/i.test(name)).sort()
  if (solutions.length === 0 && projects.length === 0) return []
  let target: string | undefined
  if (solutions.length > 0) {
    target = solutions[0]
    if (solutions.length > 1) notes.push(`Several solutions are here (${solutions.join(', ')}); ${target} is used. List the right one in .roar/verify.json to change that.`)
  } else if (projects.length === 1) target = projects[0]
  else {
    notes.push(`Several projects are here and no solution (${projects.join(', ')}); list the build and test commands in .roar/verify.json.`)
    return []
  }
  const arg = quoteArg(target!, shellFamily(context.shell))
  const builder = new Builder(root, '.NET')
  builder.add('build', 'build', `dotnet build ${arg} --nologo`, `dotnet build of ${target}`)
  if (hasDotnetTests(root)) builder.add('test', 'test', `dotnet test ${arg} --nologo`, `dotnet test of ${target} (a test project references a test framework)`)
  return builder.checks
}

function detectJvm(root: string, context: DetectContext): PlannedCheck[] {
  const family = shellFamily(context.shell)
  const windows = context.platform === 'win32'
  const builder = new Builder(root, 'JVM')
  if (existsSync(join(root, 'pom.xml'))) {
    const wrapper = windows ? 'mvnw.cmd' : 'mvnw'
    const mvn = existsSync(join(root, wrapper)) ? localScript(wrapper, family) : 'mvn'
    builder.add('test', 'test', `${mvn} -B test`, 'Maven (pom.xml)')
  } else if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((name) => existsSync(join(root, name)))) {
    const wrapper = windows ? 'gradlew.bat' : 'gradlew'
    const gradle = existsSync(join(root, wrapper)) ? localScript(wrapper, family) : 'gradle'
    builder.add('test', 'test', `${gradle} test --console=plain`, 'Gradle')
  }
  return builder.checks
}

function detectOthers(root: string, notes: string[]): PlannedCheck[] {
  const has = (name: string): boolean => existsSync(join(root, name))
  const builder = new Builder(root, 'project')
  if (has('composer.json')) {
    let scripts: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(readText(join(root, 'composer.json')) ?? '{}')
      if (isRecord(parsed) && isRecord(parsed['scripts'])) scripts = parsed['scripts']
    } catch {
      notes.push('composer.json is not valid JSON.')
    }
    if ('test' in scripts) builder.add('test', 'test', 'composer test', 'the composer "test" script')
    else if (has('phpunit.xml') || has('phpunit.xml.dist')) builder.add('test', 'test', 'php vendor/bin/phpunit', 'a PHPUnit configuration')
  }
  if (has('Gemfile')) {
    if (has('.rspec') || isDir(join(root, 'spec'))) builder.add('test', 'test', 'bundle exec rspec', 'RSpec specs')
    else if (/Rake::TestTask|task\s*\(?\s*:test\b/.test(readText(join(root, 'Rakefile')) ?? '')) builder.add('test', 'test', 'bundle exec rake test', 'the Rake test task')
  }
  if (has('Package.swift')) {
    builder.add('build', 'build', 'swift build', 'Swift Package Manager')
    if (isDir(join(root, 'Tests'))) builder.add('test', 'test', 'swift test', 'Swift package tests')
  }
  if (has('mix.exs')) builder.add('test', 'test', 'mix test', 'Mix')
  return builder.checks
}

function detectMake(root: string, context: DetectContext, covered: Set<CheckKind>): PlannedCheck[] {
  const file = ['GNUmakefile', 'Makefile', 'makefile'].find((name) => existsSync(join(root, name)))
  if (!file) return []
  const targets = new Set<string>()
  for (const match of (readText(join(root, file)) ?? '').matchAll(/^([A-Za-z0-9][\w.-]*)\s*:(?![=:])/gm)) targets.add(match[1]!)
  const make = context.platform === 'win32' && !findOnPath('make', context.pathValue) && findOnPath('mingw32-make', context.pathValue) ? 'mingw32-make' : 'make'
  const builder = new Builder(root, file)
  const map: Array<[CheckKind, string[]]> = [
    ['typecheck', ['typecheck', 'type-check', 'types']],
    ['lint', ['lint']],
    ['test', ['test', 'tests', 'check']]
  ]
  for (const [kind, names] of map) {
    if (covered.has(kind)) continue
    const target = names.find((name) => targets.has(name))
    if (target) builder.add(kind, kind === 'test' ? 'test' : kind, `${make} ${target}`, `the "${target}" target`)
  }
  return builder.checks
}

/* ───────────── .roar/verify.json ───────────── */

const projectCheckSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    kind: checkKindSchema.exclude(['probe']).default('run'),
    command: z.string().min(1).max(20_000),
    cwd: z.string().min(1).max(4096).optional(),
    shell: z.string().min(1).max(64).optional(),
    timeout_ms: z.number().int().min(1_000).max(86_400_000).optional(),
    expect: z.string().min(1).max(2_000).optional()
  })
  .strict()

export const projectConfigSchema = z
  .object({
    /** The project's checks, run instead of the detected ones. */
    checks: z.array(projectCheckSchema).max(50),
    /** Run these in addition to the detected checks. */
    extend: z.boolean().optional()
  })
  .strict()

function loadProjectConfig(root: string): { checks?: PlannedCheck[]; extend?: boolean; path?: string; error?: string } {
  const path = join(root, PROJECT_CONFIG)
  if (!existsSync(path)) return {}
  const { value, error } = readJsonc(path)
  if (error) return { path, error: `${PROJECT_CONFIG_NAME}: ${error}` }
  const parsed = projectConfigSchema.safeParse(value)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`).join('; ')
    return { path, error: `${PROJECT_CONFIG_NAME} is not valid: ${issues}` }
  }
  const names = new Set<string>()
  const checks: PlannedCheck[] = []
  for (const entry of parsed.data.checks) {
    if (names.has(entry.name)) return { path, error: `${PROJECT_CONFIG_NAME}: the check name "${entry.name}" is used twice.` }
    names.add(entry.name)
    if (entry.expect) {
      try {
        new RegExp(entry.expect)
      } catch (regexError) {
        return { path, error: `${PROJECT_CONFIG_NAME}: "expect" of ${entry.name} is not a valid regular expression (${regexError instanceof Error ? regexError.message : String(regexError)}).` }
      }
    }
    const cwd = entry.cwd ? join(root, entry.cwd) : root
    if (!isInside(cwd, root)) return { path, error: `${PROJECT_CONFIG_NAME}: the cwd of ${entry.name} is outside the project.` }
    checks.push({
      name: entry.name,
      kind: entry.kind,
      command: entry.command,
      cwd,
      ...(entry.shell ? { shell: entry.shell } : {}),
      timeoutMs: entry.timeout_ms ?? DEFAULT_TIMEOUTS[entry.kind],
      source: 'project',
      why: `listed in ${PROJECT_CONFIG_NAME}`,
      ...(entry.expect ? { expect: entry.expect } : {})
    })
  }
  return { checks, extend: parsed.data.extend ?? false, path }
}

/* ───────────── Planning ───────────── */

/** Every check that establishes the state of the project at `root`, in the order they should run. */
export function detectProject(root: string, context: DetectContext): ProjectPlan {
  const plan: ProjectPlan = { root, ecosystems: [], checks: [], notes: [] }
  const config = loadProjectConfig(root)
  if (config.error) {
    plan.configError = config.error
    plan.config = config.path
    return plan
  }
  if (config.checks && !config.extend) {
    plan.config = config.path
    plan.ecosystems.push(PROJECT_CONFIG_NAME)
    plan.checks = config.checks
    return finish(plan)
  }

  const groups: Array<[string, PlannedCheck[]]> = [
    ['Node.js', detectNode(root, context, plan.notes)],
    ['Deno', detectDeno(root, plan.notes)],
    ['Python', detectPython(root, context, plan.notes)],
    ['Rust', detectRust(root, plan.notes)],
    ['Go', detectGo(root, context)],
    ['.NET', detectDotnet(root, context, plan.notes)],
    ['JVM', detectJvm(root, context)],
    ['other', detectOthers(root, plan.notes)]
  ]
  const covered = new Set<CheckKind>()
  for (const [ecosystem, found] of groups) {
    if (found.length === 0) continue
    // Related tests replace the ecosystem's full test run when they could be determined.
    const checks = found.some((check) => check.partial && check.kind === 'test') ? found.filter((check) => check.kind !== 'test' || check.partial) : found
    plan.ecosystems.push(ecosystem === 'other' ? 'project' : ecosystem)
    for (const check of checks) {
      if (!check.partial) covered.add(check.kind)
      // Names stay unique within a project: a second ecosystem's "test" becomes "test (Python)".
      const name = plan.checks.some((existing) => existing.name === check.name) ? `${check.name} (${ecosystem})` : check.name
      plan.checks.push({ ...check, name })
    }
  }
  const make = detectMake(root, context, covered)
  if (make.length > 0) {
    plan.ecosystems.push('Make')
    for (const check of make) plan.checks.push(plan.checks.some((existing) => existing.name === check.name) ? { ...check, name: `${check.name} (make)` } : check)
  }
  if (existsSync(join(root, 'CMakeLists.txt')) && plan.checks.length === 0) {
    plan.notes.push('CMake projects build in a configured build folder; list the build and test commands in .roar/verify.json.')
  }
  if (config.checks) {
    plan.config = config.path
    plan.ecosystems.push(PROJECT_CONFIG_NAME)
    for (const check of config.checks) {
      const index = plan.checks.findIndex((existing) => existing.name === check.name)
      if (index >= 0) plan.checks[index] = check
      else plan.checks.push(check)
    }
  }
  return finish(plan)
}

function finish(plan: ProjectPlan): ProjectPlan {
  plan.checks.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || Number(Boolean(b.partial)) - Number(Boolean(a.partial)))
  return plan
}

/** Whether changed files in a project include anything its checks cover. */
export function hasVerifiableChanges(files: string[]): boolean {
  return files.some((file) => {
    const kind = classifyFile(file)
    return kind === 'code' || kind === 'config'
  })
}
