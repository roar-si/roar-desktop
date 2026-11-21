import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ToolCallRequest } from '../../src/main/providers/types'
import { findOnPath, ShellRegistry } from '../../src/main/agent/shells'
import type { PageInspector, PageObservation } from '../../src/main/agent/verify/probes'
import { VerificationSession, type CommandRecord, normalizeCommand } from '../../src/main/agent/verify/session'
import { VerificationStore } from '../../src/main/agent/verify/store'
import type { VerifyInput } from '../../src/main/agent/verify/tool'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const git = findOnPath('git', process.env['PATH'])
const never = new AbortController().signal

let shells: ShellRegistry
let project: string
let outputs: string
let storeDir: string

/**
 * A small real project: `typecheck` fails when src/app.js contains TYPE_ERROR,
 * `test` fails when it contains BUG (and reports which test failed). Both are
 * plain Node scripts, run through the project's .roar/verify.json or its
 * package.json scripts.
 */
const CHECK_SCRIPT = `const fs = require('fs')
const mode = process.argv[2]
const src = fs.readFileSync('src/app.js', 'utf8')
if (mode === 'types') {
  if (src.includes('TYPE_ERROR')) { console.log("src/app.js(1,1): error TS2322: Type 'string' is not assignable to type 'number'."); process.exit(2) }
  console.log('types ok')
} else {
  const failures = []
  if (src.includes('BUG')) failures.push('app > adds')
  if (src.includes('OTHER')) failures.push('app > other')
  // Printed as Vitest prints them: one FAIL line per failing test, then the summary.
  for (const name of failures) console.log(' FAIL  ' + name)
  console.log('      Tests  ' + failures.length + ' failed | ' + (3 - failures.length) + ' passed (3)')
  process.exit(failures.length ? 1 : 0)
}
`

function gitRun(dir: string, ...args: string[]): void {
  execFileSync(git!, args, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
}

async function makeProject(options: { source?: string; config?: 'roar' | 'package'; git?: boolean } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'roar-verify-project-'))
  await mkdir(join(dir, 'src'))
  await writeFile(join(dir, 'check.js'), CHECK_SCRIPT)
  await writeFile(join(dir, 'src', 'app.js'), options.source ?? 'module.exports.add = (a, b) => a + b\n')
  if ((options.config ?? 'roar') === 'roar') {
    await mkdir(join(dir, '.roar'))
    await writeFile(
      join(dir, '.roar', 'verify.json'),
      JSON.stringify({ checks: [{ name: 'typecheck', kind: 'typecheck', command: 'node check.js types' }, { name: 'test', kind: 'test', command: 'node check.js tests' }] })
    )
  } else {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { typecheck: 'node check.js types', test: 'node check.js tests' } }))
  }
  if (options.git !== false && git) {
    gitRun(dir, 'init', '-q')
    gitRun(dir, 'config', 'core.autocrlf', 'false')
    gitRun(dir, 'add', '-A')
    gitRun(dir, 'commit', '-qm', 'init')
  }
  return dir
}

function session(options: { enforce?: boolean; cwd?: string; store?: VerificationStore; pages?: PageInspector; maxGateCycles?: number } = {}): VerificationSession {
  return new VerificationSession(
    { shells, fetch: globalThis.fetch, log: silent, ...(options.store ? { store: options.store } : {}), ...(options.pages ? { pages: options.pages } : {}) },
    { cwd: options.cwd ?? project, outputDir: outputs, enforce: options.enforce ?? true, ...(options.maxGateCycles ? { maxGateCycles: options.maxGateCycles } : {}) }
  )
}

let counter = 0
/** Writes a file the way the agent's write_file does, with the hooks the chat loop calls around it. */
async function agentWrite(verification: VerificationSession, path: string, content: string): Promise<void> {
  const call: ToolCallRequest = { id: `w${++counter}`, name: 'write_file', input: { path, content } }
  await verification.beforeTool(call)
  let existed = true
  await readFile(path).catch(() => (existed = false))
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content)
  await verification.afterTool(call, { isError: false, output: `${existed ? 'Overwrote' : 'Created'} ${path} (1 line, 10 B).` })
}

const verify = (verification: VerificationSession, input: VerifyInput = {}) => verification.runTool(input, never)

beforeAll(async () => {
  shells = new ShellRegistry(silent)
  await shells.shells()
})

beforeEach(async () => {
  project = await makeProject()
  outputs = await mkdtemp(join(tmpdir(), 'roar-verify-out-'))
  storeDir = await mkdtemp(join(tmpdir(), 'roar-verify-store-'))
})

afterEach(async () => {
  for (const dir of [project, outputs, storeDir]) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
})

describe('the verify tool', () => {
  it('lists the plan without running anything', async () => {
    const result = await verify(session(), { plan_only: true })
    expect(result.isError).toBe(false)
    expect(result.verification).toBeUndefined()
    expect(result.output).toContain(`Project ${project}`)
    expect(result.output).toContain('typecheck [typecheck] node check.js types')
    expect(result.output).toContain('listed in .roar/verify.json')
  })

  it('runs the project checks on the current state and records them as evidence', async () => {
    const verification = session()
    await verification.begin()
    const result = await verify(verification)
    expect(result.isError).toBe(false)
    expect(result.verification?.status).toBe('verified')
    expect(result.verification?.checks.map((check) => [check.name, check.status, check.source])).toEqual([
      ['typecheck', 'passed', 'project'],
      ['test', 'passed', 'project']
    ])
    expect(result.output).toContain('Status: verified.')
    expect(result.output).toMatch(/- test · node check\.js tests · passed \(0 passed|- test · node check\.js tests · passed \(3 passed/)
  })

  it('uses package.json scripts when the project has no .roar/verify.json', async () => {
    const dir = await makeProject({ config: 'package', git: false })
    try {
      const result = await verify(session({ cwd: dir }))
      expect(result.verification?.checks.map((check) => [check.name, check.command, check.status])).toEqual([
        ['typecheck', 'npm run typecheck', 'passed'],
        ['test', 'npm run test', 'passed']
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('runs a subset by name or kind, and says when a name matches nothing', async () => {
    const result = await verify(session(), { checks: ['test', 'nope'] })
    expect(result.verification?.checks.map((check) => check.name)).toEqual(['test'])
    expect(result.output).toContain('No check named "nope" was found; available: typecheck, test.')
  })

  it("records the agent's own commands, with an expected-output pattern", async () => {
    const result = await verify(session(), {
      checks: ['typecheck'],
      commands: [
        { name: 'cli works', command: 'node -e "console.log(require(\'./src/app.js\').add(2, 3))"', cwd: '.', expect: '^5$' },
        { name: 'cli wrong', command: 'node -e "console.log(require(\'./src/app.js\').add(2, 2))"', cwd: '.', expect: '^5$' }
      ]
    })
    const checks = result.verification!.checks
    expect(checks.map((check) => [check.name, check.status, check.source, check.kind])).toEqual([
      ['typecheck', 'passed', 'project', 'typecheck'],
      ['cli works', 'passed', 'agent', 'run'],
      ['cli wrong', 'failed', 'agent', 'run']
    ])
    expect(checks[2]!.summary).toBe('exit code 0, but the output does not match /^5$/')
    expect(result.isError).toBe(true)
    expect(result.verification!.status).toBe('failed')
  })

  it('stops running checks when the reply is stopped', async () => {
    const controller = new AbortController()
    // Stopped once the check is running: setup before it (detection, the state snapshot) takes
    // longer on a loaded machine, and a stop before the check starts leaves nothing to cancel.
    const progress = (text: string | null): void => {
      if (text?.includes('slow')) setTimeout(() => controller.abort(), 300)
    }
    const result = await session().runTool({ commands: [{ name: 'slow', command: 'node -e "setTimeout(() => {}, 30000)"' }], checks: ['slow'] }, controller.signal, progress)
    expect(result.verification?.checks.map((check) => check.status)).toEqual(['cancelled'])
    expect(result.verification?.status).toBe('unverified')
  })

  it('refuses to verify the home folder or nothing at all', async () => {
    const verification = session({ cwd: homedir() })
    await expect(verification.runTool({}, never)).rejects.toThrow(/Nothing to verify/)
    await expect(verification.runTool({ path: homedir() }, never)).rejects.toThrow(/too broad/)
  })
})

describe('evidence and baselines', () => {
  it('classifies failures after a change as new against a baseline recorded before it', async () => {
    const verification = session()
    await verification.begin()
    expect((await verify(verification)).verification?.status).toBe('verified')
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a - b // BUG\n')
    const after = await verify(verification, { checks: ['test'] })
    const test = after.verification!.checks[0]!
    expect(test.status).toBe('failed')
    expect(test.failures).toEqual(['app > adds'])
    expect(test.comparison).toEqual({ baseline: 'run', baselineStatus: 'passed', newFailures: ['test: app > adds'], fixed: [], persisting: [] })
    expect(after.output).toContain('this check passed then, so its failures are new')
    expect(after.verification!.roots[0]!.changedFiles).toEqual(['src/app.js'])
  })

  it('tells failures that were already there from new ones', async () => {
    const dir = await makeProject({ source: 'module.exports.add = (a, b) => a + b // BUG\n' })
    try {
      const verification = session({ cwd: dir })
      await verification.begin()
      const baseline = await verify(verification, { checks: ['test'] })
      expect(baseline.verification?.checks[0]?.status).toBe('failed')
      // An unrelated change: the same failure remains, nothing new.
      await agentWrite(verification, join(dir, 'src', 'extra.js'), 'module.exports.x = 1\n')
      const same = await verify(verification, { checks: ['test'] })
      expect(same.verification?.checks[0]?.comparison).toMatchObject({ baselineStatus: 'failed', newFailures: [], persisting: ['test: app > adds'] })
      expect(same.verification?.status).toBe('partial')
      expect(same.output).toContain('were already there; nothing new')
      // A change that adds a second failure is a regression.
      await agentWrite(verification, join(dir, 'src', 'app.js'), 'module.exports.add = (a, b) => a + b // BUG OTHER\n')
      const worse = await verify(verification, { checks: ['test'] })
      expect(worse.verification?.checks[0]?.comparison).toMatchObject({ newFailures: ['test: app > other'], persisting: ['test: app > adds'] })
      expect(worse.verification?.status).toBe('failed')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps results across replies, as the baseline of a reply that starts from the same state', async () => {
    const store = new VerificationStore(storeDir)
    const first = session({ store })
    await first.begin()
    await verify(first)
    const second = session({ store })
    await second.begin()
    await agentWrite(second, join(project, 'src', 'app.js'), 'module.exports.add = () => 0 // BUG\n')
    const result = await verify(second, { checks: ['test'] })
    expect(result.verification?.checks[0]?.comparison).toMatchObject({ baseline: 'previous', baselineStatus: 'passed', newFailures: ['test: app > adds'] })
    // A state that changed in between (by anyone) has no baseline.
    const third = session({ store })
    await writeFile(join(project, 'src', 'unrelated.js'), 'x\n')
    await third.begin()
    await agentWrite(third, join(project, 'src', 'app.js'), 'module.exports.add = () => 1 // BUG\n')
    expect((await verify(third, { checks: ['test'] })).verification?.checks[0]?.comparison).toBeUndefined()
  })

  it('treats evidence as stale once anything changes the project afterwards', async () => {
    const verification = session({ enforce: false })
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => b + a\n')
    await verify(verification)
    // A change nothing observed (another program, the user).
    await writeFile(join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a + b + 0\n')
    const summary = await verification.summary('Done.')
    expect(summary?.status).toBe('unverified')
    expect(summary?.checks.every((check) => check.fresh === false)).toBe(true)
    expect(summary?.notes?.join(' ')).toContain('last ran before the final changes')
    expect(summary?.notes?.join(' ')).toContain('Automatic verification is off')
  })
})

describe('checks the agent ran itself', () => {
  const record = (command: string, overrides: Partial<CommandRecord> = {}): CommandRecord => ({
    command,
    cwd: project,
    shell: 'bash',
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 1200,
    output: 'Tests:       0 failed, 3 passed, 3 total\n',
    ...overrides
  })
  const ran = (verification: VerificationSession, command: string, overrides: Partial<CommandRecord> = {}) => {
    const call: ToolCallRequest = { id: `c${++counter}`, name: 'run_command', input: { command } }
    return verification.afterTool(call, { isError: (overrides.exitCode ?? 0) !== 0, output: '', command: record(command, overrides) })
  }

  it('count the same command as a planned check as that check', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => b + a\n')
    const run = await ran(verification, 'node check.js tests')
    expect(run?.trigger).toBe('command')
    expect(run?.checks[0]).toMatchObject({ name: 'test', source: 'command', status: 'passed', tests: { passed: 3, failed: 0, total: 3 } })
    // The gate only runs what has no evidence on the final state: the type check.
    const decision = await verification.gate('Changed the order of the operands.', never)
    expect(decision.action).toBe('finish')
    const summary = await verification.summary('Changed the order of the operands.')
    expect(summary?.status).toBe('verified')
    expect(summary?.checks.map((check) => [check.name, check.source])).toEqual([
      ['typecheck', 'project'],
      ['test', 'command']
    ])
  })

  it('count other known test, type-check and lint commands as partial evidence, and ignore unreliable ones', async () => {
    const verification = session()
    await verification.begin()
    expect((await ran(verification, 'npx vitest run src/app.test.ts'))?.checks[0]).toMatchObject({ name: 'test (command)', partial: true, status: 'passed' })
    expect((await ran(verification, `cd "${project}" && npx tsc --noEmit`, { cwd: homedir(), output: 'ok' }))?.checks[0]).toMatchObject({ kind: 'typecheck', cwd: project })
    expect(await ran(verification, 'npm test | tail -5')).toBeUndefined()
    expect(await ran(verification, 'npm test; echo done')).toBeUndefined()
    expect(await ran(verification, 'npm test', { timedOut: true })).toBeUndefined()
    expect(await ran(verification, 'git status')).toBeUndefined()
  })

  it('normalize equivalent spellings of the same script', () => {
    expect(normalizeCommand('npm  test')).toBe('npm run test')
    expect(normalizeCommand('npm t -- --run')).toBe('npm run test -- --run')
    expect(normalizeCommand('yarn test')).toBe('yarn run test')
    expect(normalizeCommand('npm run-script build')).toBe('npm run build')
    expect(normalizeCommand('npx --no tsc --noEmit')).toBe('npx tsc --noEmit')
  })
})

describe('the completion gate', () => {
  it('lets a reply without code changes or claims finish untouched', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, 'NOTES.md'), '# notes\n')
    expect(await verification.gate('I wrote some notes.', never)).toEqual({ action: 'finish' })
    expect((await verification.summary('I wrote some notes.'))?.status).toBe('not_applicable')
  })

  it('runs the checks when a reply ends with changed code, and sends failures back once per state', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), "module.exports.add = (a, b) => a + b // TYPE_ERROR BUG\n")
    const decision = await verification.gate('Done: implemented add.', never)
    expect(decision.action).toBe('continue')
    if (decision.action !== 'continue') return
    expect(decision.cycle).toBe(1)
    expect(decision.run?.trigger).toBe('gate')
    expect(decision.run?.checks.map((check) => [check.name, check.status])).toEqual([
      ['typecheck', 'failed'],
      ['test', 'failed']
    ])
    expect(decision.message).toMatch(/^\[Roar verification — an automatic message from the app, not from the user\]/)
    expect(decision.message).toContain('src/app.js:1:1 TS2322')
    expect(decision.message).toContain('✗ app > adds')
    expect(decision.message).toContain('Full output: ')
    expect(decision.message).toContain('this was check 1 of 3')
    // Ending again without changing anything is the model's answer: no second message for the same state.
    expect(await verification.gate('These failures cannot be fixed here.', never)).toEqual({ action: 'finish' })
    const summary = await verification.summary('These failures cannot be fixed here.')
    expect(summary).toMatchObject({ status: 'failed', gateCycles: 1 })
    expect(summary?.headline).toBe('Failed: typecheck, test fail on the final state.')
    expect(summary?.changedFiles).toEqual([expect.objectContaining({ path: join(project, 'src', 'app.js'), via: 'file_tool', kind: 'code', change: 'modified' })])
  })

  it('reruns the checks after a repair and finishes verified', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a - b // BUG\n')
    expect((await verification.gate('Done.', never)).action).toBe('continue')
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a + b\n')
    expect(await verification.gate('Fixed: add now adds. typecheck and test pass.', never)).toEqual({ action: 'finish' })
    const summary = await verification.summary('Fixed: add now adds. typecheck and test pass.')
    expect(summary).toMatchObject({ status: 'verified', gateCycles: 1, headline: 'Verified: typecheck, test passed on the final state.' })
    expect(summary?.unsupportedClaims).toBeUndefined()
  })

  it('stops sending the model back after the most cycles for one reply', async () => {
    const verification = session({ maxGateCycles: 2 })
    await verification.begin()
    for (const [index, source] of ['// BUG 1', '// BUG 2', '// BUG 3'].entries()) {
      await agentWrite(verification, join(project, 'src', 'app.js'), `module.exports.add = (a, b) => a - b ${source}\n`)
      expect((await verification.gate('Done.', never)).action).toBe(index < 2 ? 'continue' : 'finish')
    }
    const summary = await verification.summary('Done.')
    expect(summary?.status).toBe('failed')
    expect(summary?.notes?.join(' ')).toContain('sent back 2 times')
  })

  it('does not send back failures that were already there before the reply', async () => {
    const dir = await makeProject({ source: 'module.exports.add = (a, b) => a + b // BUG\n' })
    try {
      const verification = session({ cwd: dir })
      await verification.begin()
      await verify(verification)
      await agentWrite(verification, join(dir, 'src', 'extra.js'), 'module.exports.x = 1\n')
      expect(await verification.gate('Added extra.js; the failing add test was already failing before.', never)).toEqual({ action: 'finish' })
      const summary = await verification.summary('Added extra.js.')
      expect(summary?.status).toBe('partial')
      expect(summary?.headline).toContain('only has failures that were there before')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('sees changes made by commands, not only by file tools', async () => {
    const verification = session()
    await verification.begin()
    const call: ToolCallRequest = { id: 'cmd1', name: 'run_command', input: { command: 'node -e "..."' } }
    await verification.beforeTool(call)
    await writeFile(join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a - b // BUG\n')
    await verification.afterTool(call, { isError: false, output: '' })
    const decision = await verification.gate('Done.', never)
    expect(decision.action).toBe('continue')
    const summary = await verification.summary('Done.')
    expect(summary?.changedFiles).toEqual([expect.objectContaining({ path: join(project, 'src', 'app.js'), via: git ? 'command' : 'unknown', calls: git ? ['cmd1'] : undefined })])
  })

  it('asks for evidence once when no checks exist, and accepts the agent\'s own check', async () => {
    const loose = await mkdtemp(join(tmpdir(), 'roar-loose-'))
    try {
      const verification = session({ cwd: loose })
      await verification.begin()
      await agentWrite(verification, join(loose, 'tool.js'), 'console.log(6 * 7)\n')
      const decision = await verification.gate('Wrote tool.js.', never)
      expect(decision.action).toBe('continue')
      if (decision.action === 'continue') expect(decision.message).toContain('No build, type-check, lint or test command was found')
      const own = await verification.runTool({ commands: [{ name: 'prints 42', command: 'node tool.js', cwd: '.', expect: '^42$' }] }, never)
      expect(own.verification?.checks[0]).toMatchObject({ name: 'prints 42', status: 'passed', source: 'agent', root: loose })
      expect(await verification.gate('Wrote tool.js; it prints 42.', never)).toEqual({ action: 'finish' })
      expect((await verification.summary('Wrote tool.js; it prints 42.'))?.status).toBe('verified')
    } finally {
      await rm(loose, { recursive: true, force: true })
    }
  })

  it('asks the caller to authorize each agent command in the folder it will run in', async () => {
    // The command's `.` is resolved against the project root, not the `path`
    // argument (here a subfolder), so the folder shown for approval is the one
    // the command actually runs in.
    const verification = session()
    await verification.begin()
    const seen: string[] = []
    const result = await verification.runTool(
      { path: join(project, 'src'), checks: [], commands: [{ name: 'where', command: 'node -e "console.log(process.cwd())"', cwd: '.' }] },
      never,
      undefined,
      async (check) => {
        seen.push(check.cwd)
      }
    )
    expect(seen).toEqual([project])
    expect(result.verification?.checks[0]).toMatchObject({ name: 'where', cwd: project, source: 'agent', status: 'passed' })
  })

  it.runIf(git !== null)('reruns a check that could not run once its environment is fixed, though no tracked file changed', async () => {
    const dir = await makeProject({ git: false })
    try {
      // The check needs a dependency installed into an ignored folder (as node_modules is).
      await writeFile(join(dir, '.gitignore'), 'deps/\n')
      await writeFile(
        join(dir, 'needs-deps.js'),
        "if (!require('fs').existsSync('deps/installed')) { console.log(\"'roar-dep-tool' is not recognized as an internal or external command\"); process.exit(1) }\nconsole.log('ok')\n"
      )
      await writeFile(join(dir, '.roar', 'verify.json'), JSON.stringify({ checks: [{ name: 'deps', kind: 'test', command: 'node needs-deps.js' }] }))
      gitRun(dir, 'init', '-q')
      gitRun(dir, 'add', '-A')
      gitRun(dir, 'commit', '-qm', 'init')
      const verification = session({ cwd: dir })
      await verification.begin()
      await agentWrite(verification, join(dir, 'src', 'app.js'), 'module.exports.add = (a, b) => b + a\n')
      const first = await verification.gate('Done.', never)
      expect(first.action).toBe('continue')
      if (first.action === 'continue') expect(first.message).toContain('could not run: roar-dep-tool is not installed or not on PATH.')
      // The agent installs the dependency: nothing tracked changes.
      await mkdir(join(dir, 'deps'))
      await writeFile(join(dir, 'deps', 'installed'), '')
      expect(await verification.gate('Installed the dependency.', never)).toEqual({ action: 'finish' })
      const summary = await verification.summary('Installed the dependency.')
      expect(summary?.status).toBe('verified')
      expect(summary?.checks.map((check) => [check.name, check.status, check.fresh])).toEqual([['deps', 'passed', true]])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('sends back a new failure on an unchanged state, but not the same one twice', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a - b // BUG\n')
    expect((await verification.gate('Done.', never)).action).toBe('continue')
    // The model's own check on the same state fails in a new way: that is new information.
    await verification.runTool({ checks: [], commands: [{ name: 'smoke', command: 'node -e "process.exit(4)"' }] }, never)
    const second = await verification.gate('Done.', never)
    expect(second.action).toBe('continue')
    if (second.action === 'continue') expect(second.message).toContain('smoke')
    expect(await verification.gate('Done.', never)).toEqual({ action: 'finish' })
  })

  it('reports a broken .roar/verify.json as blocked', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, '.roar', 'verify.json'), '{ "checks": [ { "name": "x" } ] }')
    const decision = await verification.gate('Updated the checks.', never)
    expect(decision.action).toBe('continue')
    if (decision.action === 'continue') expect(decision.message).toContain('could not run')
    expect((await verification.summary('Updated the checks.'))?.status).toBe('blocked')
  })

  it('sends back success claims that no evidence supports, and accepts supported ones', async () => {
    const verification = session()
    await verification.begin()
    const decision = await verification.gate('I checked it and all tests pass.', never)
    expect(decision.action).toBe('continue')
    if (decision.action === 'continue') expect(decision.message).toContain('Your reply says "all tests pass", but no passing check on the final state supports that')
    expect(await verification.gate('I checked it and all tests pass.', never)).toEqual({ action: 'finish' })
    expect((await verification.summary('I checked it and all tests pass.'))?.unsupportedClaims).toEqual(['all tests pass'])
    await verify(verification, { checks: ['test'] })
    expect(await verification.gate('Ran them: all tests pass.', never)).toEqual({ action: 'finish' })
    expect((await verification.summary('Ran them: all tests pass.'))?.unsupportedClaims).toBeUndefined()
  })

  it('does nothing when verification is off, but still reports the status', async () => {
    const verification = session({ enforce: false })
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a - b // BUG\n')
    expect(await verification.gate('All tests pass.', never)).toEqual({ action: 'finish' })
    const summary = await verification.summary('All tests pass.')
    expect(summary).toMatchObject({ status: 'unverified', runs: 0, unsupportedClaims: ['All tests pass'] })
  })
})

describe('criteria', () => {
  it('links requirements to the checks that establish them', async () => {
    const verification = session()
    await verification.begin()
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a - b // BUG\n')
    const result = await verify(verification, {
      criteria: [
        { text: 'add returns the sum', checks: ['test'] },
        { text: 'the code type-checks', checks: ['typecheck'] },
        { text: 'documented in the README', checks: [] }
      ]
    })
    expect(result.verification?.criteria?.map((criterion) => [criterion.text, criterion.status])).toEqual([
      ['add returns the sum', 'failed'],
      ['the code type-checks', 'verified'],
      ['documented in the README', 'unverified']
    ])
    expect(result.output).toContain('- [failed] add returns the sum (test)')
    await agentWrite(verification, join(project, 'src', 'app.js'), 'module.exports.add = (a, b) => a + b\n')
    // After the fix, the earlier results are stale until checked again.
    expect((await verification.summary('Fixed.'))?.criteria?.map((criterion) => criterion.status)).toEqual(['unverified', 'unverified', 'unverified'])
    await verify(verification)
    expect((await verification.summary('Fixed.'))?.criteria?.map((criterion) => criterion.status)).toEqual(['verified', 'verified', 'unverified'])
  })
})

describe('probes of a running app', () => {
  let server: Server
  let base: string
  let ready = false

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/late' && !ready) return void response.writeHead(503).end('starting')
      if (request.url === '/broken') return void response.writeHead(500, { 'content-type': 'text/plain' }).end('Internal error: stack trace here')
      response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Hello Roar</h1>')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  })
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  it('checks status and content, and retries while a server starts', async () => {
    setTimeout(() => (ready = true), 900)
    const result = await verify(session(), {
      checks: [],
      probes: [
        { name: 'home', url: `${base}/`, contains: 'Hello Roar' },
        { name: 'wrong text', url: `${base}/`, contains: 'Goodbye' },
        { name: 'broken', url: `${base}/broken` },
        { name: 'late', url: `${base}/late`, wait_ms: 8_000 },
        { name: 'refused', url: 'http://127.0.0.1:9/' }
      ]
    })
    const byName = Object.fromEntries(result.verification!.checks.map((check) => [check.name, check]))
    expect(byName['home']).toMatchObject({ status: 'passed', kind: 'probe', url: `${base}/` })
    expect(byName['home']!.summary).toMatch(/^HTTP 200 in \d+ ms, contains "Hello Roar"$/)
    expect(byName['wrong text']).toMatchObject({ status: 'failed', summary: 'HTTP 200, but the response does not contain "Goodbye"' })
    expect(byName['broken']).toMatchObject({ status: 'failed', summary: 'HTTP 500, expected a status below 400', excerpt: 'Internal error: stack trace here' })
    expect(byName['late']!.status).toBe('passed')
    expect(byName['late']!.summary).toMatch(/after \d+ attempts/)
    expect(byName['refused']!.status).toBe('failed')
    expect(byName['refused']!.summary).toMatch(/^no response: /)
  }, 30_000)

  it('loads pages through the browser inspector and fails on console errors, missing selectors and missing text', async () => {
    const pages: PageInspector = {
      async inspect({ url, selector }): Promise<PageObservation> {
        const broken = url.includes('broken')
        return {
          finalUrl: url,
          status: 200,
          title: 'Fixture',
          text: 'Welcome to the dashboard',
          consoleErrors: broken ? ['Uncaught TypeError: x is undefined (app.js:3)'] : [],
          failedRequests: [{ url: `${url}favicon.ico`, status: 404 }],
          selectorFound: selector === '#app',
          screenshotPath: join(outputs, 'shot.png')
        }
      }
    }
    const result = await verify(session({ pages }), {
      checks: [],
      probes: [
        { name: 'ok page', url: 'http://localhost/', browser: true, selector: '#app', contains: 'dashboard' },
        { name: 'console', url: 'http://localhost/broken', browser: true },
        { name: 'console allowed', url: 'http://localhost/broken', browser: true, allow_console_errors: true },
        { name: 'selector', url: 'http://localhost/', browser: true, selector: '#missing' }
      ]
    })
    const byName = Object.fromEntries(result.verification!.checks.map((check) => [check.name, check]))
    expect(byName['ok page']).toMatchObject({ status: 'passed', screenshotPath: join(outputs, 'shot.png') })
    expect(byName['ok page']!.summary).toBe('page "Fixture" loaded (HTTP 200) with no console errors; #app is present')
    expect(byName['console']).toMatchObject({ status: 'failed', summary: '1 console error' })
    expect(byName['console']!.diagnostics?.[0]).toEqual({ severity: 'error', code: 'console', message: 'Uncaught TypeError: x is undefined (app.js:3)' })
    expect(byName['console allowed']!.status).toBe('passed')
    expect(byName['selector']).toMatchObject({ status: 'failed', summary: 'nothing on the page matches #missing' })
  })

  it('says plainly when no browser is available', async () => {
    const result = await verify(session(), { checks: [], probes: [{ url: 'http://localhost/', browser: true }] })
    expect(result.verification?.checks[0]).toMatchObject({ status: 'error', summary: expect.stringContaining('need the Roar desktop app') })
    expect(result.verification?.status).toBe('blocked')
  })
})
