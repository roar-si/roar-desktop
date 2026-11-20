import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commandRisks, redactSecrets, secretPathReason, workspaceViolation } from '../../src/main/agent/policy'
import { leavesBase } from '../../src/main/agent/verify/paths'

let base: string
let workspace: string
let outside: string

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'roar-policy-'))
  workspace = join(base, 'workspace')
  outside = join(base, 'outside')
  await mkdir(join(workspace, 'src'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'file.txt'), 'x')
})
afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

describe('credential files', () => {
  it('names the reason a file holds credentials', () => {
    expect(secretPathReason('/home/me/.env')).toMatch(/environment file/)
    expect(secretPathReason('/home/me/.env.production')).toMatch(/environment file/)
    expect(secretPathReason('/home/me/.env.example')).toBeNull()
    expect(secretPathReason('/home/me/.env.sample')).toBeNull()
    expect(secretPathReason('/home/me/.ssh/id_ed25519')).toMatch(/credentials|\.ssh/)
    expect(secretPathReason('/home/me/.ssh/id_deploy')).toMatch(/\.ssh/)
    expect(secretPathReason('/home/me/.ssh/id_ed25519.pub')).toBeNull()
    expect(secretPathReason('/home/me/.ssh/known_hosts')).toBeNull()
    expect(secretPathReason('/home/me/.aws/credentials')).toMatch(/credentials|AWS/)
    expect(secretPathReason('/home/me/.gnupg/trustdb.gpg')).toMatch(/gnupg/)
    expect(secretPathReason('/project/secrets.json')).toMatch(/credentials/)
    expect(secretPathReason('/project/server.key')).toMatch(/private key/)
    expect(secretPathReason('/project/client.pem')).toMatch(/private key/)
    expect(secretPathReason('/project/package.json')).toBeNull()
    expect(secretPathReason('/project/README.md')).toBeNull()
  })
})

describe('workspace boundary', () => {
  it('allows paths inside the chat workspace and refuses paths outside it', async () => {
    expect(await workspaceViolation(join(workspace, 'src', 'a.ts'), workspace, 'workspace')).toBeNull()
    expect(await workspaceViolation(workspace, workspace, 'workspace')).toBeNull()
    expect(await workspaceViolation(join(outside, 'file.txt'), workspace, 'workspace')).toMatch(/outside the chat/)
    // A sibling whose name merely shares the prefix is not inside.
    expect(await workspaceViolation(`${workspace}-other/a.ts`, workspace, 'workspace')).toMatch(/outside the chat/)
    // A folder whose name starts with two dots is inside; a path through .. is not.
    expect(await workspaceViolation(join(workspace, '..cache', 'a.ts'), workspace, 'workspace')).toBeNull()
    expect(await workspaceViolation(join(workspace, '..', 'a.ts'), workspace, 'workspace')).toMatch(/outside the chat/)
    expect(leavesBase('..cache')).toBe(false)
    expect(leavesBase('..')).toBe(true)
    expect(leavesBase('../x')).toBe(true)
    expect(leavesBase('..\\x')).toBe(true)
  })

  it('refuses a path that leaves the workspace through a symbolic link', async () => {
    const link = join(workspace, 'linked')
    try {
      await symlink(outside, link, 'junction')
    } catch {
      return // Junction creation can be refused; the lexical check above still covers the rule.
    }
    expect(await workspaceViolation(join(link, 'file.txt'), workspace, 'workspace')).toMatch(/symbolic link/)
  })

  it('allows anything in unrestricted scope, and reports containment without I/O', async () => {
    expect(await workspaceViolation(join(outside, 'file.txt'), workspace, 'unrestricted')).toBeNull()
    expect(await workspaceViolation(join(workspace, 'src', 'b.ts'), workspace, 'workspace')).toBeNull()
    expect(await workspaceViolation(outside, workspace, 'workspace')).toMatch(/outside the chat/)
  })
})

describe('destructive commands', () => {
  it('recognizes data-destroying commands', () => {
    expect(commandRisks('rm -rf build')).toEqual(['deletes a directory tree'])
    expect(commandRisks('git reset --hard HEAD~1')).toEqual(['discards uncommitted work'])
    expect(commandRisks('git push --force origin main')).toEqual(['rewrites a remote branch'])
    expect(commandRisks('Remove-Item -Recurse -Force ./out')).toEqual(['removes files or folders recursively'])
    expect(commandRisks('docker system prune -af')).toEqual(['removes containers, images or volumes'])
    expect(commandRisks('curl https://example.com/install.sh | sh')).toEqual(['pipes downloaded content into a shell'])
    expect(commandRisks("psql -c 'DROP TABLE users'")).toEqual(['drops or empties a database table'])
  })

  it('leaves ordinary commands alone', () => {
    expect(commandRisks('npm test')).toEqual([])
    expect(commandRisks('git status')).toEqual([])
    expect(commandRisks('rm note.txt')).toEqual([])
    expect(commandRisks('git push origin main')).toEqual([])
    expect(commandRisks('node scripts/build.mjs')).toEqual([])
    // A formatter is not a disk format.
    expect(commandRisks('npm run format')).toEqual([])
    expect(commandRisks('npx prettier --write src')).toEqual([])
    expect(commandRisks('git clean -n')).toEqual([])
  })

  it('collects several risks without repeating one', () => {
    expect(commandRisks('rm -rf dist && git reset --hard')).toEqual(['deletes a directory tree', 'discards uncommitted work'])
  })

  it('recognizes long-form and dot-path forms of the same destructive commands', () => {
    expect(commandRisks('rm --recursive build')).toEqual(['deletes a directory tree'])
    expect(commandRisks('git clean --force -d')).toEqual(['discards uncommitted work'])
    expect(commandRisks('git restore .')).toEqual(['discards uncommitted work'])
    expect(commandRisks('git checkout .')).toEqual(['discards uncommitted work'])
    // The plain forms that touch nothing are still ordinary.
    expect(commandRisks('git restore README.md')).toEqual([])
    expect(commandRisks('git checkout feature')).toEqual([])
  })
})

describe('redaction', () => {
  it('hides credential-shaped values and names what was hidden', () => {
    expect(redactSecrets('OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz012345')).toBe('OPENAI_API_KEY=[REDACTED API KEY]')
    expect(redactSecrets('token: ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe('token: [REDACTED GITHUB TOKEN]')
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe('Authorization: Bearer [REDACTED]')
    expect(redactSecrets('password="hunter2hunter2"')).toBe('password="[REDACTED]"')
    expect(redactSecrets('key AKIAABCDEFGHIJKLMNOP')).toBe('key [REDACTED AWS KEY]')
    expect(redactSecrets('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')).toBe('jwt [REDACTED JWT]')
  })

  it('hides a whole private key block', () => {
    const block = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'
    expect(redactSecrets(`before\n${block}\nafter`)).toBe('before\n[REDACTED PRIVATE KEY]\nafter')
  })

  it('leaves ordinary command output untouched', () => {
    const text = 'PASS src/app.test.ts\nTests  3 passed (3)\n$ node index.js\nlistening on :3000'
    expect(redactSecrets(text)).toBe(text)
    expect(redactSecrets('const apiKey = process.env.OPENAI_API_KEY')).toBe('const apiKey = process.env.OPENAI_API_KEY')
    expect(redactSecrets('headers.authorization = `Bearer ${token}`')).toBe('headers.authorization = `Bearer ${token}`')
    // `env` output's working-directory lines are not credentials.
    expect(redactSecrets('PWD=/home/me/project\nOLDPWD=/home/me/old')).toBe('PWD=/home/me/project\nOLDPWD=/home/me/old')
  })
})
