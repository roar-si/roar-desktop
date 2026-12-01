import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'prepare-prowl-deps.mjs')
const STAGED = join(ROOT, 'resources', 'prowl', 'win')
const CACHE = join(ROOT, 'resources', 'prowl', '.cache')
const MANIFEST = join(ROOT, 'resources', 'prowl', 'manifest.json')

const STAGED_FILES = ['wintun.dll', 'wintun.h', 'WINTUN-LICENSE.txt', 'WinDivert.dll', 'WinDivert64.sys', 'windivert.h', 'WINDIVERT-LICENSE.txt']
const SOURCE_CACHE = 'windivert-2.2.2.tar.gz'

// The healthy and corrupt cases copy the real staged set, which `npm run
// prowl:deps` produces and the repository never commits. A bare checkout (the
// CI unit job runs on Linux) has none of it, so those cases skip there rather
// than fabricate bytes that cannot match the pinned SHA-256s.
const stagingPresent =
  existsSync(MANIFEST) &&
  STAGED_FILES.every((name) => existsSync(join(STAGED, name))) &&
  existsSync(join(CACHE, SOURCE_CACHE))

const sandboxes: string[] = []

async function makeSandbox(staged: 'none' | 'real' | 'corrupt'): Promise<string> {
  const sandbox = await mkdtemp(join(tmpdir(), 'roar-prowl-deps-'))
  sandboxes.push(sandbox)
  await mkdir(join(sandbox, 'scripts'), { recursive: true })
  await copyFile(SCRIPT, join(sandbox, 'scripts', 'prepare-prowl-deps.mjs'))
  if (staged === 'none') return sandbox
  const resources = join(sandbox, 'resources', 'prowl')
  await mkdir(join(resources, 'win'), { recursive: true })
  await mkdir(join(resources, '.cache'), { recursive: true })
  await copyFile(MANIFEST, join(resources, 'manifest.json'))
  for (const name of STAGED_FILES) await copyFile(join(STAGED, name), join(resources, 'win', name))
  await copyFile(join(CACHE, SOURCE_CACHE), join(resources, '.cache', SOURCE_CACHE))
  if (staged === 'corrupt') {
    // Same size, different bytes: present, but not the pinned artifact.
    const bytes = await readFile(join(resources, 'win', 'wintun.dll'))
    bytes[0] = (bytes[0]! + 1) % 256
    await writeFile(join(resources, 'win', 'wintun.dll'), bytes)
  }
  return sandbox
}

function runCheck(sandbox: string, release: boolean): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env }
  if (release) env.ROAR_RELEASE = '1'
  else delete env.ROAR_RELEASE
  const result = spawnSync(process.execPath, [join(sandbox, 'scripts', 'prepare-prowl-deps.mjs'), '--check'], { encoding: 'utf8', env })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

beforeEach(() => {
  expect(existsSync(SCRIPT), 'scripts/prepare-prowl-deps.mjs must exist').toBe(true)
})

afterAll(async () => {
  await Promise.all(sandboxes.map((sandbox) => rm(sandbox, { recursive: true, force: true })))
})

describe('prepare-prowl-deps --check', () => {
  it('warns and continues in development when the dependencies are missing', async () => {
    const sandbox = await makeSandbox('none')
    const result = runCheck(sandbox, false)
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('warning')
    expect(result.stderr).toContain('The Windows dependencies are not fully staged')
    expect(result.stderr).toContain('manifest.json')
    expect(result.stderr).toContain('wintun.dll')
  })

  it('fails in production when the dependencies are missing', async () => {
    const sandbox = await makeSandbox('none')
    const result = runCheck(sandbox, true)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('The Windows dependencies are not fully staged')
    expect(result.stderr).toContain('A release requires every pinned dependency')
  })

  it.skipIf(!stagingPresent)('keeps a size or checksum mismatch fatal in development and production', async () => {
    const sandbox = await makeSandbox('corrupt')
    for (const release of [false, true]) {
      const result = runCheck(sandbox, release)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('do not match their pinned checksums')
      expect(result.stderr).toContain('wintun.dll')
    }
  })

  it.skipIf(!stagingPresent)('verifies a fully staged set in development and in production', async () => {
    const sandbox = await makeSandbox('real')
    for (const release of [false, true]) {
      const result = runCheck(sandbox, release)
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('The Windows dependencies are staged and verified')
      expect(result.stderr).not.toContain('warning')
    }
  })
})
