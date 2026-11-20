import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { findOnPath, ShellRegistry } from '../../src/main/agent/shells'
import type { PlannedCheck } from '../../src/main/agent/verify/detect'
import { runCheck } from '../../src/main/agent/verify/runner'
import { diffSnapshots, gitTopLevel, takeSnapshot, type SnapshotOptions } from '../../src/main/agent/verify/snapshot'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const isWindows = process.platform === 'win32'
const repo = resolve(import.meta.dirname, '../..')
const hasPython = findOnPath('python', process.env['PATH']) !== null || findOnPath('python3', process.env['PATH']) !== null
const python = findOnPath('python', process.env['PATH']) ? 'python' : 'python3'
const git = findOnPath('git', process.env['PATH'])

let shells: ShellRegistry
let work: string
let outputDir: string
const never = new AbortController().signal

beforeAll(async () => {
  shells = new ShellRegistry(silent)
  await shells.shells()
})

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), 'roar-runner-'))
  outputDir = await mkdtemp(join(tmpdir(), 'roar-evidence-'))
})

function check(command: string, overrides: Partial<PlannedCheck> = {}): PlannedCheck {
  return { name: 'check', kind: 'run', command, cwd: work, timeoutMs: 60_000, source: 'agent', why: 'test', ...overrides }
}

describe('running checks', () => {
  it('passes on exit code 0 and keeps the complete output as evidence', async () => {
    const result = await runCheck(check('node -e "console.log(\'all good\')"'), work, { shells, signal: never, outputDir })
    expect(result).toMatchObject({ status: 'passed', exitCode: 0, summary: 'exit code 0', kind: 'run', source: 'agent', root: work, id: `${work}::check` })
    expect(result.excerpt).toBeUndefined()
    const log = await readFile(result.outputPath!, 'utf8')
    expect(log).toContain('command: node -e')
    expect(log).toContain('status: passed')
    expect(log).toContain('all good')
    if (!isWindows) expect((await stat(result.outputPath!)).mode & 0o777).toBe(0o600)
  })

  it('fails on a non-zero exit code and keeps the end of the output', async () => {
    const result = await runCheck(check('node -e "console.error(\'boom happened\'); process.exit(3)"'), work, { shells, signal: never, outputDir })
    expect(result).toMatchObject({ status: 'failed', exitCode: 3, summary: 'exit code 3' })
    expect(result.excerpt).toContain('boom happened')
  })

  it('runs in CI mode with no colour, so test runners do not wait or decorate', async () => {
    const script = "process.exit(process.env.CI === 'true' && process.env.NO_COLOR === '1' && process.env.FORCE_COLOR === '0' ? 0 : 1)"
    expect((await runCheck(check(`node -e "${script}"`), work, { shells, signal: never })).status).toBe('passed')
  })

  it('puts a virtual environment first on PATH', async () => {
    const bin = join(work, 'venv-bin')
    await mkdir(bin)
    if (isWindows) await writeFile(join(bin, 'roar-probe-tool.cmd'), '@echo off\r\necho from-venv\r\n')
    else {
      await writeFile(join(bin, 'roar-probe-tool'), '#!/bin/sh\necho from-venv\n')
      await chmod(join(bin, 'roar-probe-tool'), 0o755)
    }
    const result = await runCheck(check('roar-probe-tool', { expect: 'from-venv', pathPrefix: [bin] }), work, { shells, signal: never })
    expect(result.status).toBe('passed')
    const without = await runCheck(check('roar-probe-tool'), work, { shells, signal: never })
    expect(without).toMatchObject({ status: 'error' })
    expect(without.summary).toContain('roar-probe-tool is not installed or not on PATH')
  })

  it('stops a check at its time limit and reports it as timed out', async () => {
    const started = Date.now()
    const result = await runCheck(check('node -e "setTimeout(() => {}, 30000)"', { timeoutMs: 1_500 }), work, { shells, signal: never })
    expect(result.status).toBe('timed_out')
    expect(result.summary).toContain('timed out after 1.5 s')
    expect(Date.now() - started).toBeLessThan(15_000)
  })

  it('stops when the reply is stopped', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 700)
    const result = await runCheck(check('node -e "setTimeout(() => {}, 30000)"'), work, { shells, signal: controller.signal })
    expect(result.status).toBe('cancelled')
    expect((await runCheck(check('node -v'), work, { shells, signal: controller.signal })).status).toBe('cancelled')
  })

  it('reports what could not run: a missing folder, an unknown shell, Azure Cloud Shell', async () => {
    expect(await runCheck(check('node -v', { cwd: join(work, 'missing') }), work, { shells, signal: never })).toMatchObject({ status: 'error', summary: expect.stringContaining('does not exist') })
    expect(await runCheck(check('node -v', { shell: 'fish-not-here' }), work, { shells, signal: never })).toMatchObject({ status: 'error', summary: expect.stringContaining('not available') })
    expect(await runCheck(check('ls', { shell: 'azure-cloud-shell' }), work, { shells, signal: never })).toMatchObject({ status: 'error', summary: expect.stringContaining('Azure Cloud Shell') })
  })

  it('reads real Node test runner output', async () => {
    await writeFile(join(work, 'a.test.js'), "const test = require('node:test')\nconst assert = require('node:assert')\ntest('ok one', () => assert.equal(1, 1))\ntest('bad one', () => assert.equal(1, 2))\n")
    const result = await runCheck(check('node --test --test-reporter=tap a.test.js', { kind: 'test' }), work, { shells, signal: never, outputDir })
    expect(result).toMatchObject({ status: 'failed', tests: { total: 2, passed: 1, failed: 1 }, failures: ['bad one'] })
  })

  it.runIf(hasPython)('reads real Python unittest output, and recognizes a run with no tests', async () => {
    await mkdir(join(work, 'tests'))
    await writeFile(join(work, 'tests', 'test_core.py'), 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertEqual(1, 1)\n    def test_bad(self):\n        self.assertEqual(1, 2)\n')
    const failing = await runCheck(check(`${python} -m unittest discover -s tests`, { kind: 'test' }), work, { shells, signal: never })
    expect(failing).toMatchObject({ status: 'failed', tests: { total: 2, failed: 1, passed: 1 }, failures: ['test_core.T.test_bad'] })
    await rm(join(work, 'tests', 'test_core.py'))
    const none = await runCheck(check(`${python} -m unittest discover -s tests`, { kind: 'test' }), work, { shells, signal: never })
    expect(none.status).toBe('no_tests')
  })

  it('reads real TypeScript diagnostics', async () => {
    await mkdir(join(work, 'src'))
    await writeFile(join(work, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "noEmit": true, "target": "ES2022", "module": "ESNext", "moduleResolution": "bundler" }, "include": ["src"] }')
    await writeFile(join(work, 'src', 'bad.ts'), 'export const a: number = "x"\n')
    const tsc = join(repo, 'node_modules', 'typescript', 'bin', 'tsc')
    const result = await runCheck(check(`node "${tsc}" --noEmit -p .`, { kind: 'typecheck' }), work, { shells, signal: never })
    expect(result.status).toBe('failed')
    expect(result.diagnostics).toEqual([{ file: 'src/bad.ts', line: 1, column: 14, severity: 'error', code: 'TS2322', message: "Type 'string' is not assignable to type 'number'." }])
    expect(result.summary).toBe('exit code 1 — 1 error')
  }, 60_000)
})

describe.runIf(git !== null)('working tree snapshots (git)', () => {
  let options: SnapshotOptions
  const gitRun = (...args: string[]): void => {
    execFileSync(git!, args, { cwd: work, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
  }

  beforeEach(async () => {
    options = { git, env: process.env }
    gitRun('init', '-q')
    gitRun('config', 'core.autocrlf', 'false')
    await mkdir(join(work, 'pkg', 'src'), { recursive: true })
    await writeFile(join(work, 'pkg', 'src', 'a.ts'), 'export const a = 1\n')
    await writeFile(join(work, 'top.ts'), 'export const top = 1\n')
    await writeFile(join(work, '.gitignore'), 'dist/\n')
    gitRun('add', '-A')
    gitRun('commit', '-qm', 'init')
  })

  const changed = async (before: Awaited<ReturnType<typeof takeSnapshot>>, top: string | null): Promise<Array<[string, string]>> =>
    (await diffSnapshots(before, await takeSnapshot(before.root, top, options), options, top)).map((change): [string, string] => [change.path.slice(work.length + 1).replace(/\\/g, '/'), change.change]).sort()

  it('sees modified, added and deleted files, and nothing for ignored output', async () => {
    const top = await gitTopLevel(work, options)
    expect(top && resolve(top).toLowerCase()).toBe(resolve(work).toLowerCase())
    const before = await takeSnapshot(work, top, options)
    expect(before.tracking).toBe('git')
    await writeFile(join(work, 'pkg', 'src', 'a.ts'), 'export const a = 2\n')
    await writeFile(join(work, 'pkg', 'src', 'new file.ts'), 'new\n')
    await rm(join(work, 'top.ts'))
    await mkdir(join(work, 'dist'))
    await writeFile(join(work, 'dist', 'bundle.js'), 'built\n')
    expect(await changed(before, top)).toEqual([
      ['pkg/src/a.ts', 'modified'],
      ['pkg/src/new file.ts', 'added'],
      ['top.ts', 'deleted']
    ])
  })

  it('treats a file changed back to its committed content as unchanged, and a second edit of a dirty file as a change', async () => {
    const top = await gitTopLevel(work, options)
    await writeFile(join(work, 'top.ts'), 'dirty before the reply\n')
    const before = await takeSnapshot(work, top, options)
    await writeFile(join(work, 'pkg', 'src', 'a.ts'), 'temporary\n')
    await writeFile(join(work, 'pkg', 'src', 'a.ts'), 'export const a = 1\n')
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    await writeFile(join(work, 'top.ts'), 'dirty, then edited again by the reply\n')
    expect(await changed(before, top)).toEqual([['top.ts', 'modified']])
  })

  it('includes files a commit changed, and limits a snapshot to its project folder', async () => {
    const top = await gitTopLevel(work, options)
    const before = await takeSnapshot(join(work, 'pkg'), top, options)
    await writeFile(join(work, 'pkg', 'src', 'a.ts'), 'export const a = 3\n')
    await writeFile(join(work, 'top.ts'), 'outside the package\n')
    gitRun('commit', '-qam', 'change')
    expect(await changed(before, top)).toEqual([['pkg/src/a.ts', 'modified']])
  })

  it('gives identical states identical digests', async () => {
    const top = await gitTopLevel(work, options)
    const a = await takeSnapshot(work, top, options)
    const b = await takeSnapshot(work, top, options)
    expect(a.digest).toBe(b.digest)
    await writeFile(join(work, 'top.ts'), 'changed\n')
    expect((await takeSnapshot(work, top, options)).digest).not.toBe(a.digest)
  })
})

describe('working tree snapshots (folder scan)', () => {
  it('sees changes, skips dependency and cache folders', async () => {
    const options: SnapshotOptions = { git: null, env: process.env }
    await writeFile(join(work, 'a.py'), 'x = 1\n')
    await writeFile(join(work, 'b.py'), 'y = 1\n')
    const before = await takeSnapshot(work, null, options)
    expect(before.tracking).toBe('scan')
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    await writeFile(join(work, 'a.py'), 'x = 2\n')
    await rm(join(work, 'b.py'))
    await writeFile(join(work, 'c.py'), 'z = 1\n')
    await mkdir(join(work, 'node_modules', 'dep'), { recursive: true })
    await writeFile(join(work, 'node_modules', 'dep', 'index.js'), '')
    await mkdir(join(work, '__pycache__'))
    await writeFile(join(work, '__pycache__', 'a.pyc'), '')
    const changes = (await diffSnapshots(before, await takeSnapshot(work, null, options), options)).map((change) => [change.path.slice(work.length + 1), change.change]).sort()
    expect(changes).toEqual([
      ['a.py', 'modified'],
      ['b.py', 'deleted'],
      ['c.py', 'added']
    ])
  })
})

afterAll(async () => {
  await rm(work, { recursive: true, force: true }).catch(() => undefined)
  await rm(outputDir, { recursive: true, force: true }).catch(() => undefined)
})
