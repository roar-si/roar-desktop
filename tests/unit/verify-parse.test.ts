import { describe, expect, it } from 'vitest'
import { failureKeys, parseOutput } from '../../src/main/agent/verify/parse'
import { gradeOutcome, excerptOf } from '../../src/main/agent/verify/runner'

/*
 * The first group of fixtures is real output, captured on this machine from
 * TypeScript 7, Vitest 5, Node 22's test runner and Python 3.12's unittest.
 * The others follow each tool's documented output format.
 */

const TSC = `src/bad.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.
src/bad.ts(2,41): error TS2551: Property 'toFixed' does not exist on type 'string'. Did you mean 'fixed'?
`

const VITEST = `
 RUN  v5.1.0 C:/Users/someone/AppData/Local/Temp/tmp.dLnm4d1Em4

 ❯ math.test.ts (3 tests | 1 failed | 1 skipped) 5ms
   ❯ math (3)
     × subtracts 3ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  math.test.ts > math > subtracts
AssertionError: expected 2 to be 1 // Object.is equality

- Expected
+ Received

- 1
+ 2

 ❯ math.test.ts:4:41
      2| describe("math", () => {
      4|   it("subtracts", () => { expect(3 - 1).toBe(1) })

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed (1)
      Tests  1 failed | 1 passed | 1 skipped (3)
   Start at  06:31:55
   Duration  119ms (transform 43%, import 27%, tests 19%, worker 10%)
`

const VITEST_NONE = ` RUN  v5.1.0 C:/Users/someone/AppData/Local/Temp/tmp.dLnm4d1Em4

No test files found, exiting with code 1

include: **/*.{test,spec}.?(c|m)[jt]s?(x)
exclude:  **/node_modules/**, **/.git/**
`

const NODE_TAP = `TAP version 13
# Subtest: ok one
ok 1 - ok one
  ---
  duration_ms: 0.4
  ...
# Subtest: bad one
not ok 2 - bad one
  ---
  duration_ms: 0.7
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be loosely equal:
  code: 'ERR_ASSERTION'
  ...
# Subtest: skipped one
ok 3 - skipped one # SKIP
1..3
# tests 3
# suites 0
# pass 1
# fail 1
# cancelled 0
# skipped 1
# todo 0
# duration_ms 45.2243
`

const UNITTEST = `F.s
======================================================================
FAIL: test_bad (test_core.T.test_bad)
----------------------------------------------------------------------
Traceback (most recent call last):
  File "C:\\Temp\\tests\\test_core.py", line 6, in test_bad
    self.assertEqual(1, 2)
AssertionError: 1 != 2

----------------------------------------------------------------------
Ran 3 tests in 0.000s

FAILED (failures=1, skipped=1)
`

const UNITTEST_NONE = `
----------------------------------------------------------------------
Ran 0 tests in 0.000s

NO TESTS RAN
`

describe('real output from the tools installed here', () => {
  it('TypeScript diagnostics with file, position and code', () => {
    const parsed = parseOutput(TSC, { exitCode: 1 })
    expect(parsed.diagnostics).toEqual([
      { file: 'src/bad.ts', line: 1, column: 14, severity: 'error', code: 'TS2322', message: "Type 'string' is not assignable to type 'number'." },
      { file: 'src/bad.ts', line: 2, column: 41, severity: 'error', code: 'TS2551', message: "Property 'toFixed' does not exist on type 'string'. Did you mean 'fixed'?" }
    ])
    expect(parsed.blocked).toBeUndefined()
    expect(parsed.tests).toBeUndefined()
  })

  it('Vitest counts and failing tests', () => {
    const parsed = parseOutput(VITEST, { exitCode: 1 })
    expect(parsed.tests).toEqual({ failed: 1, passed: 1, skipped: 1, total: 3 })
    expect(parsed.failures).toEqual(['math.test.ts > math > subtracts'])
    expect(parsed.noTests).toBe(false)
    expect(parsed.diagnostics).toEqual([])
  })

  it('Vitest with no test files', () => {
    const parsed = parseOutput(VITEST_NONE, { exitCode: 1 })
    expect(parsed.noTests).toBe(true)
    expect(gradeOutcome({ kind: 'test', timeoutMs: 1000 }, { exitCode: 1, signal: null, timedOut: false, aborted: false }, parsed, VITEST_NONE)).toEqual({
      status: 'no_tests',
      summary: 'no tests were found (exit code 1)'
    })
  })

  it('Node test runner (TAP)', () => {
    const parsed = parseOutput(NODE_TAP, { exitCode: 1 })
    expect(parsed.tests).toEqual({ total: 3, passed: 1, failed: 1, skipped: 1 })
    expect(parsed.failures).toEqual(['bad one'])
  })

  it('Python unittest, and a run that found no tests', () => {
    const parsed = parseOutput(UNITTEST, { exitCode: 1 })
    expect(parsed.tests).toEqual({ total: 3, failed: 1, skipped: 1, passed: 1 })
    expect(parsed.failures).toEqual(['test_core.T.test_bad'])
    const none = parseOutput(UNITTEST_NONE, { exitCode: 5 })
    expect(none.noTests).toBe(true)
    expect(gradeOutcome({ kind: 'test', timeoutMs: 1000 }, { exitCode: 5, signal: null, timedOut: false, aborted: false }, none, UNITTEST_NONE).status).toBe('no_tests')
  })
})

describe('documented formats of other tools', () => {
  it('Jest', () => {
    const text = `FAIL src/sum.test.js
  ● math › adds numbers

    expect(received).toBe(expected)

  ● Console

    console.log

Tests:       1 failed, 1 skipped, 5 passed, 7 total
Test Suites: 1 failed, 1 passed, 2 total`
    const parsed = parseOutput(text, { exitCode: 1 })
    expect(parsed.tests).toEqual({ failed: 1, skipped: 1, passed: 5, total: 7 })
    expect(parsed.failures).toEqual(['math › adds numbers'])
  })

  it('pytest, counting errors as failures', () => {
    const text = `FAILED tests/test_api.py::test_create - AssertionError: assert 1 == 2
ERROR tests/test_db.py::test_connect - ConnectionError
=========== 1 failed, 10 passed, 2 skipped, 1 error, 3 warnings in 0.53s ===========`
    const parsed = parseOutput(text, { exitCode: 1 })
    expect(parsed.tests).toEqual({ failed: 2, passed: 10, skipped: 2, total: 14 })
    expect(parsed.failures).toEqual(['tests/test_api.py::test_create', 'tests/test_db.py::test_connect'])
    expect(parseOutput('============ no tests ran in 0.01s ============', { exitCode: 5 }).noTests).toBe(true)
  })

  it('Go test with failures and build errors', () => {
    const text = `# example.com/app/pkg/math [example.com/app/pkg/math.test]
pkg/math/add.go:12:9: cannot use "x" (untyped string constant) as int value in return statement
--- FAIL: TestDivide (0.00s)
    divide_test.go:9: got 1, want 2
FAIL
FAIL	example.com/app/pkg/div	0.004s
ok  	example.com/app/pkg/str	0.003s
?   	example.com/app/cmd	[no test files]`
    const parsed = parseOutput(text, { exitCode: 1 })
    expect(parsed.tests?.failed).toBe(1)
    expect(parsed.failures).toEqual(['TestDivide'])
    expect(parsed.diagnostics[0]).toMatchObject({ file: 'pkg/math/add.go', line: 12, column: 9, severity: 'error' })
  })

  it('Cargo test results summed over binaries, and rustc errors', () => {
    const text = `error[E0308]: mismatched types
  --> src/lib.rs:4:5
   |
4  |     "x"
   |     ^^^ expected \`i32\`, found \`&str\`

running 3 tests
test tests::adds ... ok
test tests::divides ... FAILED
test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

running 1 test
test result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out`
    const parsed = parseOutput(text, { exitCode: 101 })
    expect(parsed.tests).toEqual({ passed: 3, failed: 1, skipped: 1, total: 5 })
    expect(parsed.failures).toEqual(['tests::divides'])
    expect(parsed.diagnostics[0]).toEqual({ severity: 'error', code: 'E0308', message: 'mismatched types', file: 'src/lib.rs', line: 4, column: 5 })
  })

  it('dotnet build errors and test summaries (classic and .NET 9)', () => {
    const build = 'C:\\src\\App\\Program.cs(10,5): error CS1002: ; expected [C:\\src\\App\\App.csproj]\nBuild FAILED.'
    expect(parseOutput(build, { exitCode: 1, root: 'C:\\src' }).diagnostics[0]).toMatchObject({ line: 10, column: 5, code: 'CS1002', message: '; expected' })
    const classic = `  Failed App.Tests.MathTests.Divides [12 ms]
Failed!  - Failed:     1, Passed:     4, Skipped:     0, Total:     5, Duration: 30 ms - App.Tests.dll (net9.0)`
    const parsed = parseOutput(classic, { exitCode: 1 })
    expect(parsed.tests).toEqual({ failed: 1, passed: 4, skipped: 0, total: 5 })
    expect(parsed.failures).toEqual(['App.Tests.MathTests.Divides'])
    expect(parseOutput('Test summary: total: 6, failed: 2, succeeded: 4, skipped: 0, duration: 1.1s', { exitCode: 1 }).tests).toEqual({ total: 6, failed: 2, passed: 4, skipped: 0 })
  })

  it('Maven and Gradle', () => {
    const maven = `[ERROR] /work/src/main/java/App.java:[10,5] cannot find symbol
[INFO] Results:
[ERROR] Failures:
[ERROR]   AppTest.divides:14 expected:<2> but was:<1>
[ERROR] Tests run: 5, Failures: 1, Errors: 1, Skipped: 1`
    const parsedMaven = parseOutput(maven, { exitCode: 1 })
    expect(parsedMaven.tests).toEqual({ total: 5, failed: 2, skipped: 1, passed: 2 })
    expect(parsedMaven.failures).toEqual(['AppTest.divides'])
    expect(parsedMaven.diagnostics[0]).toMatchObject({ file: '/work/src/main/java/App.java', line: 10, column: 5 })
    const gradle = `AppTest > divides() FAILED
    org.opentest4j.AssertionFailedError at AppTest.java:14
5 tests completed, 1 failed, 1 skipped`
    const parsedGradle = parseOutput(gradle, { exitCode: 1 })
    expect(parsedGradle.tests).toEqual({ total: 5, failed: 1, skipped: 1, passed: 3 })
    expect(parsedGradle.failures).toEqual(['AppTest > divides()'])
  })

  it('Mocha', () => {
    const text = `  12 passing (30ms)
  2 pending
  1 failing

  1) Array
       #indexOf():
     AssertionError: expected -1 to equal 0`
    const parsed = parseOutput(text, { exitCode: 1 })
    expect(parsed.tests).toEqual({ passed: 12, failed: 1, skipped: 2, total: 15 })
    expect(parsed.failures).toEqual(['Array'])
  })

  it('ESLint, mypy, Ruff, pyright and GCC diagnostics', () => {
    const eslint = `/work/src/app.ts
  10:5  error    'x' is assigned a value but never used  no-unused-vars
  12:1  warning  Unexpected console statement            no-console

✖ 2 problems (1 error, 1 warning)`
    expect(parseOutput(eslint, { exitCode: 1, root: '/work' }).diagnostics).toEqual([
      { file: 'src/app.ts', line: 10, column: 5, severity: 'error', code: 'no-unused-vars', message: "'x' is assigned a value but never used" },
      { file: 'src/app.ts', line: 12, column: 1, severity: 'warning', code: 'no-console', message: 'Unexpected console statement' }
    ])
    expect(parseOutput('app/models.py:12: error: Incompatible return value type (got "str", expected "int")  [return-value]\nFound 1 error in 1 file', { exitCode: 1 }).diagnostics[0]).toEqual({
      file: 'app/models.py',
      line: 12,
      severity: 'error',
      code: 'return-value',
      message: 'Incompatible return value type (got "str", expected "int")'
    })
    expect(parseOutput('app/main.py:1:8: F401 [*] `os` imported but unused', { exitCode: 1 }).diagnostics[0]).toMatchObject({ file: 'app/main.py', line: 1, column: 8, code: 'F401', message: '`os` imported but unused' })
    expect(parseOutput('F401 [*] `os` imported but unused\n --> app/main.py:1:8', { exitCode: 1 }).diagnostics[0]).toMatchObject({ file: 'app/main.py', line: 1, column: 8, code: 'F401' })
    expect(parseOutput('  /work/app.py:3:5 - error: "foo" is not defined (reportUndefinedVariable)', { exitCode: 1, root: '/work' }).diagnostics[0]).toMatchObject({ file: 'app.py', line: 3, severity: 'error' })
    expect(parseOutput("main.c:3:12: error: expected ';' before '}' token", { exitCode: 1 }).diagnostics[0]).toMatchObject({ file: 'main.c', line: 3, column: 12, severity: 'error' })
  })
})

describe('commands that could not run', () => {
  const blocked = (text: string, command?: string): string | undefined => parseOutput(text, { exitCode: 1, ...(command ? { command } : {}) }).blocked

  it('recognizes missing programs in every shell', () => {
    expect(blocked("vitest : The term 'vitest' is not recognized as the name of a cmdlet, function, script file, or operable program.")).toBe('vitest is not installed or not on PATH.')
    expect(blocked("'tsc' is not recognized as an internal or external command,\noperable program or batch file.")).toBe('tsc is not installed or not on PATH.')
    expect(blocked('bash: line 1: cargo: command not found')).toBe('cargo is not installed or not on PATH.')
    expect(blocked('sh: 1: jest: not found')).toBe('jest is not installed or not on PATH.')
    expect(blocked('zsh:1: command not found: mypy')).toBe('mypy is not installed or not on PATH.')
  })

  it('recognizes missing scripts and modules', () => {
    expect(blocked('npm error Missing script: "typecheck"')).toBe('package.json has no "typecheck" script.')
    expect(blocked('npm ERR! canceled')).toContain('not installed in this project')
    expect(blocked('/usr/bin/python: No module named pytest', 'python -m pytest')).toBe('The Python module pytest is not installed in the environment the check ran in.')
    // A test that fails on a missing import is a failing test, not a missing tool.
    expect(blocked("ModuleNotFoundError: No module named 'requests'", 'python -m pytest')).toBeUndefined()
    expect(blocked('error: no such command: `clippy`')).toBe('cargo has no "clippy" command installed.')
  })

  it('never calls a command blocked once it ran tests or exited 0', () => {
    expect(parseOutput("'x' is not recognized as an internal or external command\nTests:  1 failed, 1 total", { exitCode: 1 }).blocked).toBeUndefined()
    expect(parseOutput("'x' is not recognized as an internal or external command", { exitCode: 0 }).blocked).toBeUndefined()
  })
})

describe('grading', () => {
  const outcome = (exitCode: number | null, extra: Partial<{ timedOut: boolean; aborted: boolean; signal: string | null }> = {}) => ({ exitCode, signal: null, timedOut: false, aborted: false, ...extra })
  const check = { kind: 'test' as const, timeoutMs: 60_000 }

  it('uses the exit code as the grader, and the output only to explain it', () => {
    expect(gradeOutcome(check, outcome(0), parseOutput('Tests  3 passed (3)', { exitCode: 0 }), '')).toEqual({ status: 'passed', summary: '3 passed' })
    expect(gradeOutcome(check, outcome(2), parseOutput('something odd', { exitCode: 2 }), '')).toEqual({ status: 'failed', summary: 'exit code 2' })
    expect(gradeOutcome({ kind: 'typecheck', timeoutMs: 1 }, outcome(1), parseOutput(TSC, { exitCode: 1 }), TSC).summary).toBe('exit code 1 — 2 errors')
  })

  it('fails a zero exit code that reports failing tests, or misses the expected output', () => {
    expect(gradeOutcome(check, outcome(0), parseOutput('Tests:  1 failed, 2 passed, 3 total', { exitCode: 0 }), '').status).toBe('failed')
    expect(gradeOutcome({ ...check, kind: 'run', expect: '^OK$' }, outcome(0), parseOutput('NOT OK', { exitCode: 0 }), 'NOT OK')).toEqual({ status: 'failed', summary: 'exit code 0, but the output does not match /^OK$/' })
    expect(gradeOutcome({ ...check, kind: 'run', expect: '^OK$' }, outcome(0), parseOutput('OK', { exitCode: 0 }), 'line\nOK').status).toBe('passed')
  })

  it('distinguishes timeouts, cancellation and commands that never started', () => {
    expect(gradeOutcome(check, outcome(null, { timedOut: true }), parseOutput('', { exitCode: null }), '').status).toBe('timed_out')
    expect(gradeOutcome(check, outcome(null, { aborted: true }), parseOutput('', { exitCode: null }), '').status).toBe('cancelled')
    expect(gradeOutcome(check, outcome(null), parseOutput('', { exitCode: null }), '')).toEqual({ status: 'error', summary: 'the command could not be started' })
    expect(gradeOutcome(check, outcome(1), parseOutput('npm error Missing script: "test"', { exitCode: 1 }), '').status).toBe('error')
  })
})

describe('failure keys and excerpts', () => {
  it('identify failures without line numbers, so a moved failure is the same failure', () => {
    const before = failureKeys({ failures: ['a > b'], diagnostics: [{ file: 'x.ts', line: 3, severity: 'error', code: 'TS1', message: 'm' }, { file: 'x.ts', line: 4, severity: 'warning', message: 'w' }] })
    const after = failureKeys({ failures: ['a > b'], diagnostics: [{ file: 'x.ts', line: 9, severity: 'error', code: 'TS1', message: 'm' }] })
    expect(before).toEqual(['test: a > b', 'x.ts: TS1 m'])
    expect(after).toEqual(before)
  })

  it('keep the start of the failure and the end of a long output', () => {
    const noise = Array.from({ length: 400 }, (_, index) => `ok line ${index}`).join('\n')
    const text = `${noise}\nFAIL thing > broken\nexpected 1 got 2\n${noise}\nTests 1 failed (1)`
    const excerpt = excerptOf(text, 2_000)
    expect(excerpt.length).toBeLessThan(2_200)
    expect(excerpt).toContain('FAIL thing > broken')
    expect(excerpt).toContain('Tests 1 failed (1)')
    expect(excerptOf('short')).toBe('short')
  })
})
