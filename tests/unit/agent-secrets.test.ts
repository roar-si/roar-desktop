import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentRuntime, type ToolOutcome } from '../../src/main/agent'
import type { Logger } from '../../src/main/logger'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }
const never = new AbortController().signal
const SECRET = 'TOPSECRET-KEY-MATERIAL'

let runtime: AgentRuntime
let root: string
let ssh: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'roar-secrets-'))
  ssh = join(root, 'home', '.ssh')
  await mkdir(ssh, { recursive: true })
  await writeFile(join(ssh, 'deploy-key'), `${SECRET}\n`)
  // A directory link with an innocent name that leads to the credential folder.
  await symlink(ssh, join(root, 'docs'), 'junction')
  runtime = new AgentRuntime(silent, globalThis.fetch)
})

afterEach(async () => {
  runtime.dispose()
  await rm(root, { recursive: true, force: true })
})

function call(name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  return runtime.execute({ id: name, name, input }, { cwd: root, signal: never, policy: { scope: 'workspace', confirmDestructive: false } })
}

describe('credential files reached through a symbolic link', () => {
  it('refuses the direct path but still followed the link before the fix', async () => {
    const direct = await call('read_file', { path: join(ssh, 'deploy-key') })
    expect(direct.isError).toBe(true)
    expect(direct.output).not.toContain(SECRET)
  })

  it('refuses reading, grepping and searching through a linked folder', async () => {
    const read = await call('read_file', { path: 'docs/deploy-key' })
    expect(read.isError).toBe(true)
    expect(read.output).not.toContain(SECRET)

    const grep = await call('grep', { pattern: SECRET, path: 'docs', output_mode: 'content' })
    expect(grep.isError).toBe(true)
    expect(grep.output).not.toContain(SECRET)

    const search = await call('search_repo', { query: SECRET, path: 'docs' })
    expect(search.isError).toBe(true)
    expect(search.output).not.toContain(SECRET)
  })

  it('refuses writing to a credential file through a linked folder', async () => {
    const write = await call('write_file', { path: 'docs/deploy-key', content: 'PWNED' })
    expect(write.isError).toBe(true)
    expect(await readFile(join(ssh, 'deploy-key'), 'utf8')).toBe(`${SECRET}\n`)
  })
})
