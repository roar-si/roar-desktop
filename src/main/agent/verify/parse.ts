import { isAbsolute, relative, sep } from 'node:path'
import type { Diagnostic } from '@shared/schemas'
import { leavesBase } from './paths'

/**
 * Reads what a check printed: test counts, failing tests, file:line
 * diagnostics, and whether the command could not run at all. The exit code
 * decides pass or fail; this only explains it, so an unrecognized format
 * loses detail, never correctness.
 */

export interface TestCounts {
  passed?: number
  failed?: number
  skipped?: number
  total?: number
}

export interface ParsedOutput {
  tests?: TestCounts
  /** Failing tests or assertions, by name. */
  failures: string[]
  diagnostics: Diagnostic[]
  /** A test run that found nothing to run. */
  noTests: boolean
  /** Why the command could not run at all: a missing program, script or module. */
  blocked?: string
  /** Formats recognized, for the record. */
  formats: string[]
}

const MAX_DIAGNOSTICS = 50
const MAX_FAILURES = 50

function add(counts: TestCounts, key: keyof TestCounts, value: number): void {
  counts[key] = (counts[key] ?? 0) + value
}

function finalize(counts: TestCounts): TestCounts {
  if (counts.total === undefined) counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0)
  return counts
}

/** "1 failed | 12 passed | 2 skipped" or "1 failed, 5 passed, 6 total" into counts. */
function countWords(text: string): TestCounts {
  const counts: TestCounts = {}
  for (const match of text.matchAll(/(\d+)\s+(passed|passing|pass|failed|failing|fail|errors?|skipped|pending|todo|ignored|xfailed|xpassed|total|succeeded)\b/gi)) {
    const value = Number(match[1])
    const word = match[2]!.toLowerCase()
    if (word.startsWith('pass') || word === 'succeeded' || word === 'xpassed') add(counts, 'passed', value)
    else if (word.startsWith('fail') || word.startsWith('error')) add(counts, 'failed', value)
    else if (word === 'total') counts.total = value
    else add(counts, 'skipped', value)
  }
  return counts
}

/* ───────────── Test runners ───────────── */

interface TestFormat {
  name: string
  /** Counts from the run's summary, or null when this format is absent. */
  counts(text: string): TestCounts | null
  failures(text: string): string[]
}

function lastMatch(text: string, pattern: RegExp): RegExpExecArray | null {
  let last: RegExpExecArray | null = null
  for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))) last = match as RegExpExecArray
  return last
}

function allMatches(text: string, pattern: RegExp, group = 1): string[] {
  const found: string[] = []
  for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`))) {
    const value = match[group]?.trim()
    if (value) found.push(value)
  }
  return found
}

const TEST_FORMATS: TestFormat[] = [
  {
    name: 'vitest',
    counts: (text) => {
      const match = lastMatch(text, /^\s*Tests\s{2,}(.+?)\s+\((\d+)\)\s*$/m)
      if (!match) return null
      return { ...countWords(match[1]!), total: Number(match[2]) }
    },
    failures: (text) => allMatches(text, /^\s*FAIL\s+(.+?)\s*$/m).filter((name) => name.includes('>'))
  },
  {
    name: 'jest',
    counts: (text) => {
      const match = lastMatch(text, /^Tests:\s+(.+)$/m)
      return match ? countWords(match[1]!) : null
    },
    failures: (text) => allMatches(text, /^\s*●\s+(.+?)\s*$/m).filter((name) => name !== 'Console')
  },
  {
    name: 'pytest',
    counts: (text) => {
      const match = lastMatch(text, /^=+ (.*?\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected).*?) in [\d.]+s(?: \([\d:.]+\))? =+$/m)
      return match ? countWords(match[1]!.replace(/\d+ (?:warnings?|deselected|rerun)/g, '')) : null
    },
    failures: (text) => allMatches(text, /^(?:FAILED|ERROR) (\S+)(?: - .*)?$/m)
  },
  {
    name: 'unittest',
    counts: (text) => {
      const ran = lastMatch(text, /^Ran (\d+) tests? in /m)
      if (!ran) return null
      const total = Number(ran[1])
      const failed = lastMatch(text, /^FAILED \(([^)]*)\)/m)
      const okSkipped = lastMatch(text, /^OK \(([^)]*)\)/m)
      let failures = 0
      let skipped = 0
      for (const part of (failed?.[1] ?? okSkipped?.[1] ?? '').split(',')) {
        const [key, value] = part.split('=').map((item) => item.trim())
        if (key === 'failures' || key === 'errors' || key === 'unexpected successes') failures += Number(value) || 0
        if (key === 'skipped' || key === 'expected failures') skipped += Number(value) || 0
      }
      return { total, failed: failures, skipped, passed: Math.max(0, total - failures - skipped) }
    },
    failures: (text) => {
      const found: string[] = []
      for (const match of text.matchAll(/^(?:FAIL|ERROR): (\S+) \((.+?)\)/gm)) {
        const [, method, where] = match
        found.push(where!.endsWith(method!) ? where! : `${where}.${method}`)
      }
      return found
    }
  },
  {
    name: 'node:test',
    counts: (text) => {
      const tests = lastMatch(text, /^(?:ℹ|#) tests (\d+)$/m)
      if (!tests) return null
      const value = (word: string): number => Number(lastMatch(text, new RegExp(`^(?:ℹ|#) ${word} (\\d+)$`, 'm'))?.[1] ?? 0)
      return { total: Number(tests[1]), passed: value('pass'), failed: value('fail'), skipped: value('skipped') + value('todo') + value('cancelled') }
    },
    failures: (text) => [...allMatches(text, /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/m).filter((name) => !/^failing tests:?$/.test(name)), ...allMatches(text, /^\s*not ok \d+ - (.+)$/m)]
  },
  {
    name: 'mocha',
    counts: (text) => {
      const passing = lastMatch(text, /^\s+(\d+) passing\b/m)
      if (!passing) return null
      return {
        passed: Number(passing[1]),
        failed: Number(lastMatch(text, /^\s+(\d+) failing\b/m)?.[1] ?? 0),
        skipped: Number(lastMatch(text, /^\s+(\d+) pending\b/m)?.[1] ?? 0)
      }
    },
    failures: (text) => {
      const section = text.split(/^\s+\d+ failing\s*$/m)[1] ?? ''
      return allMatches(section, /^\s{2}\d+\) (.+?):?$/m)
    }
  },
  {
    name: 'cargo',
    counts: (text) => {
      const counts: TestCounts = {}
      let seen = false
      for (const match of text.matchAll(/^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/gm)) {
        seen = true
        add(counts, 'passed', Number(match[1]))
        add(counts, 'failed', Number(match[2]))
        add(counts, 'skipped', Number(match[3]))
      }
      return seen ? counts : null
    },
    failures: (text) => allMatches(text, /^test (\S+) \.\.\. FAILED$/m)
  },
  {
    name: 'go',
    counts: (text) => {
      const ok = allMatches(text, /^ok\s+(\S+)/m).length
      const failedPackages = allMatches(text, /^FAIL\s+(\S+)\s/m).length
      const failedTests = allMatches(text, /^\s*--- FAIL: (\S+)/m).length
      const passedTests = allMatches(text, /^\s*--- PASS: (\S+)/m).length
      if (ok === 0 && failedPackages === 0 && failedTests === 0) return null
      // Without -v Go prints failing tests only; the passing count is then unknown.
      return passedTests > 0 || failedTests > 0 ? { passed: passedTests || undefined, failed: Math.max(failedTests, failedPackages) } : { failed: 0 }
    },
    failures: (text) => allMatches(text, /^\s*--- FAIL: (\S+)/m)
  },
  {
    name: 'dotnet',
    counts: (text) => {
      const summary = lastMatch(text, /^\s*Test summary: total: (\d+), failed: (\d+), succeeded: (\d+), skipped: (\d+)/m)
      if (summary) return { total: Number(summary[1]), failed: Number(summary[2]), passed: Number(summary[3]), skipped: Number(summary[4]) }
      const counts: TestCounts = {}
      let seen = false
      for (const match of text.matchAll(/^\s*(?:Passed|Failed)!\s+-\s+Failed:\s+(\d+),\s+Passed:\s+(\d+),\s+Skipped:\s+(\d+),\s+Total:\s+(\d+)/gm)) {
        seen = true
        add(counts, 'failed', Number(match[1]))
        add(counts, 'passed', Number(match[2]))
        add(counts, 'skipped', Number(match[3]))
        add(counts, 'total', Number(match[4]))
      }
      return seen ? counts : null
    },
    failures: (text) => allMatches(text, /^\s*Failed (\S+) \[[^\]]+\]\s*$/m)
  },
  {
    name: 'maven',
    counts: (text) => {
      const match = lastMatch(text, /Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+)\s*$/m)
      if (!match) return null
      const total = Number(match[1])
      const failed = Number(match[2]) + Number(match[3])
      const skipped = Number(match[4])
      return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) }
    },
    failures: (text) => allMatches(text, /^\[ERROR\]\s{2,}(\S+?)(?::\d+)?\s+(?:»|\S)/m).filter((name) => /\w\.\w/.test(name))
  },
  {
    name: 'gradle',
    counts: (text) => {
      const match = lastMatch(text, /^(\d+) tests? completed(?:, (\d+) failed)?(?:, (\d+) skipped)?/m)
      if (!match) return null
      const total = Number(match[1])
      const failed = Number(match[2] ?? 0)
      const skipped = Number(match[3] ?? 0)
      return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) }
    },
    failures: (text) => {
      const found: string[] = []
      for (const match of text.matchAll(/^(\S.*?) > (.+?) FAILED$/gm)) found.push(`${match[1]} > ${match[2]}`)
      return found
    }
  }
]

const NO_TESTS = [
  /No test files found/,
  /^No tests found/m,
  /^no tests ran\b|=+ no tests ran in/m,
  /^Ran 0 tests in /m,
  /^NO TESTS RAN$/m,
  /No test modules found/,
  /No test is available in|No test matches the given testcase filter/,
  /Error: No test files found/
]

/* ───────────── Diagnostics ───────────── */

function relativeTo(file: string, root: string | undefined): string {
  const clean = file.trim().replace(/^file:\/\/\/?/, '')
  if (!root || !isAbsolute(clean)) return clean.split('\\').join('/')
  const rel = relative(root, clean)
  return leavesBase(rel) ? clean : rel.split(sep).join('/')
}

function severity(word: string): 'error' | 'warning' {
  return /warn|note|info/i.test(word) ? 'warning' : 'error'
}

type LineRule = (line: string, state: { file?: string; pending?: Omit<Diagnostic, 'file'> }) => Diagnostic | null

const LINE_RULES: LineRule[] = [
  // MSBuild style: TypeScript (tsc), C# and other .NET compilers.
  (line) => {
    const match = /^\s*(.+?)\((\d+),(\d+)\): (error|warning) ([A-Z]+\d+): (.+?)(?: \[[^\]]+\])?\s*$/.exec(line)
    return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]), severity: severity(match[4]!), code: match[5], message: match[6]! } : null
  },
  // tsc --pretty.
  (line) => {
    const match = /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.+)$/.exec(line)
    return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]), severity: severity(match[4]!), code: match[5], message: match[6]! } : null
  },
  // pyright.
  (line) => {
    const match = /^\s+(.+?):(\d+):(\d+) - (error|warning): (.+)$/.exec(line)
    return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]), severity: severity(match[4]!), message: match[5]! } : null
  },
  // mypy.
  (line) => {
    const match = /^(.+?\.pyi?):(\d+):(?:(\d+):)? (error|warning): (.+?)(?:\s+\[([\w-]+)\])?$/.exec(line)
    return match
      ? { file: match[1], line: Number(match[2]), ...(match[3] ? { column: Number(match[3]) } : {}), severity: severity(match[4]!), ...(match[6] ? { code: match[6] } : {}), message: match[5]! }
      : null
  },
  // GCC, Clang, javac-like: path:line:col: error: message.
  (line) => {
    const match = /^(.+?):(\d+):(?:(\d+):)? (fatal error|error|warning): (.+)$/.exec(line)
    return match
      ? { file: match[1], line: Number(match[2]), ...(match[3] ? { column: Number(match[3]) } : {}), severity: severity(match[4]!), message: match[5]! }
      : null
  },
  // Ruff (concise) and flake8: path:line:col: CODE message.
  (line) => {
    const match = /^(.+?\.\w+):(\d+):(\d+): ([A-Z]{1,4}\d{1,4}) (.+)$/.exec(line)
    return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]), severity: 'error', code: match[4], message: match[5]!.replace(/^\[\*\]\s*/, '') } : null
  },
  // Maven compiler: [ERROR] /path/X.java:[10,5] message.
  (line) => {
    const match = /^\[(ERROR|WARNING)\] (.+?\.\w+):\[(\d+),(\d+)\] (.+)$/.exec(line)
    return match ? { file: match[2], line: Number(match[3]), column: Number(match[4]), severity: severity(match[1]!), message: match[5]! } : null
  },
  // Kotlin: e: file:///path/X.kt:10:5 message.
  (line) => {
    const match = /^(e|w): (?:file:\/\/)?(.+?\.kts?):(\d+):(\d+) (.+)$/.exec(line)
    return match ? { file: match[2], line: Number(match[3]), column: Number(match[4]), severity: match[1] === 'w' ? 'warning' : 'error', message: match[5]! } : null
  },
  // Go build and vet: path.go:line:col: message.
  (line) => {
    const match = /^(?:vet: )?(\.{0,2}[\w./\\-]*\.go):(\d+):(\d+): (.+)$/.exec(line)
    return match ? { file: match[1], line: Number(match[2]), column: Number(match[3]), severity: 'error', message: match[4]! } : null
  },
  // Rust and Ruff (full): a header line, then `--> path:line:col`.
  (line, state) => {
    const header = /^(error|warning)(?:\[(\w+)\])?: (.+)$/.exec(line) ?? /^([A-Z]{1,4}\d{1,4})(?: \[\*\])? (.+)$/.exec(line)
    if (header) {
      state.pending = header.length === 4 ? { severity: severity(header[1]!), ...(header[2] ? { code: header[2] } : {}), message: header[3]! } : { severity: 'error', code: header[1], message: header[2]! }
      return null
    }
    const arrow = /^\s*--> (.+?):(\d+):(\d+)$/.exec(line)
    if (arrow && state.pending) {
      const diagnostic = { ...state.pending, file: arrow[1], line: Number(arrow[2]), column: Number(arrow[3]) }
      state.pending = undefined
      return diagnostic
    }
    return null
  },
  // ESLint stylish: a file path line, then indented `line:col  severity  message  rule`.
  (line, state) => {
    const entry = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(@?[\w/-]+))?\s*$/.exec(line)
    if (entry && state.file) {
      return { file: state.file, line: Number(entry[1]), column: Number(entry[2]), severity: severity(entry[3]!), ...(entry[5] ? { code: entry[5] } : {}), message: entry[4]! }
    }
    if (/^(?:[A-Za-z]:[\\/]|\/)\S.*\.\w+$/.test(line.trim()) && !/\s{2,}/.test(line)) state.file = line.trim()
    return null
  }
]

function parseDiagnostics(text: string, root: string | undefined): Diagnostic[] {
  const found: Diagnostic[] = []
  const seen = new Set<string>()
  const state: { file?: string; pending?: Omit<Diagnostic, 'file'> } = {}
  for (const line of text.split('\n')) {
    if (line.length > 4000) continue
    for (const rule of LINE_RULES) {
      const diagnostic = rule(line, state)
      if (!diagnostic) continue
      const normalized: Diagnostic = { ...diagnostic, ...(diagnostic.file ? { file: relativeTo(diagnostic.file, root) } : {}), message: diagnostic.message.trim().slice(0, 2000) }
      const key = `${normalized.file}|${normalized.line}|${normalized.column}|${normalized.code}|${normalized.message}`
      if (!seen.has(key)) {
        seen.add(key)
        found.push(normalized)
      }
      break
    }
    if (found.length >= MAX_DIAGNOSTICS * 4) break
  }
  // Errors first: they are what failed the check.
  return found.sort((a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning')).slice(0, MAX_DIAGNOSTICS)
}

/* ───────────── Commands that could not run ───────────── */

const BLOCKERS: Array<[RegExp, (match: RegExpExecArray) => string]> = [
  [/The term '(.+?)' is not recognized as (?:the name of )?a cmdlet/, (m) => `${m[1]} is not installed or not on PATH.`],
  [/'(.+?)' is not recognized as an internal or external command/, (m) => `${m[1]} is not installed or not on PATH.`],
  // bash: "bash: line 1: x: command not found"; dash: "sh: 1: x: not found"; zsh: "zsh:1: command not found: x".
  [/(?:^|\n)(?:[^\n:]+: )?(?:line \d+: |\d+: )?([^\s:]+): (?:command )?not found\s*$/m, (m) => `${m[1]} is not installed or not on PATH.`],
  [/(?:^|\n)\S+:\d+: command not found: (\S+)/, (m) => `${m[1]} is not installed or not on PATH.`],
  [/npm (?:ERR!|error) Missing script: "?([\w:.@/-]+)"?/, (m) => `package.json has no "${m[1]}" script.`],
  [/npm (?:ERR!|error) (?:canceled|could not determine executable to run)/, () => 'The program is not installed in this project (npx found no local copy). Install the dependencies first.'],
  [/ERR_PNPM_(?:RECURSIVE_EXEC_FIRST_FAIL|NO_SCRIPT)\S*\s+(?:Command|Missing script:?) "?([\w:.@/-]+)"? (?:not found)?/, (m) => `pnpm could not find "${m[1]}".`],
  [/error Command "(.+?)" not found|Usage Error: Couldn't find a script named "(.+?)"/, (m) => `yarn could not find "${m[1] ?? m[2]}".`],
  [/Python was not found; run without arguments to install/, () => 'Python is not installed (Windows opened the Microsoft Store alias instead).'],
  [/No module named ([\w.]+)(?:\s|$)/, (m) => `The Python module ${m[1]} is not installed in the environment the check ran in.`],
  [/error: no such command: `(\w+)`/, (m) => `cargo has no "${m[1]}" command installed.`],
  [/MSB1003|MSB1009: Project file does not exist/, () => 'dotnet found no project or solution to build.'],
  [/Could not find or load main class org\.gradle\.wrapper\.GradleWrapperMain/, () => 'The Gradle wrapper is incomplete (gradle-wrapper.jar is missing).']
]

function findBlocker(text: string, command: string | undefined): string | undefined {
  for (const [pattern, describe] of BLOCKERS) {
    const match = pattern.exec(text)
    if (!match) continue
    // A missing module only blocks when the check itself runs that module (python -m X).
    if (pattern.source.startsWith('No module named') && !(command && new RegExp(`-m\\s+${match[1]!.split('.')[0]}\\b`).test(command))) continue
    return describe(match)
  }
  return undefined
}

/* ───────────── Entry point ───────────── */

export function parseOutput(text: string, options: { exitCode: number | null; root?: string; command?: string } = { exitCode: null }): ParsedOutput {
  const formats: string[] = []
  let tests: TestCounts | undefined
  const failures: string[] = []
  for (const format of TEST_FORMATS) {
    const counts = format.counts(text)
    if (!counts) continue
    formats.push(format.name)
    if (!tests) tests = finalize(counts)
    for (const name of format.failures(text)) if (!failures.includes(name)) failures.push(name.slice(0, 1000))
  }
  const diagnostics = parseDiagnostics(text, options.root)
  const noTests = NO_TESTS.some((pattern) => pattern.test(text)) || (tests !== undefined && (tests.total ?? 0) === 0 && (tests.failed ?? 0) === 0)
  // Only a command that failed without running any tests can have been blocked.
  const blocked = options.exitCode !== 0 && !tests ? findBlocker(text, options.command) : undefined
  return { ...(tests ? { tests } : {}), failures: failures.slice(0, MAX_FAILURES), diagnostics, noTests, ...(blocked ? { blocked } : {}), formats }
}

/**
 * Keys that identify individual failures across runs, for telling new
 * failures from ones that were already there. Line numbers are left out, since
 * an edit above a diagnostic moves it without changing it.
 */
export function failureKeys(result: { failures?: string[]; diagnostics?: Diagnostic[] }): string[] {
  const keys = new Set<string>()
  for (const name of result.failures ?? []) keys.add(`test: ${name}`)
  for (const diagnostic of result.diagnostics ?? []) {
    if (diagnostic.severity !== 'error') continue
    keys.add(`${diagnostic.file ?? '?'}: ${diagnostic.code ? `${diagnostic.code} ` : ''}${diagnostic.message}`)
  }
  return [...keys]
}
