import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'verify-artifacts.mjs')

// The Windows checks run only on win32 (the script dispatches on the host
// platform), so these cases run where they can exercise that branch.
const win32 = process.platform === 'win32'

interface ImageFileMachine {
  ia32: number
  x64: number
  arm64: number
}
const MACHINE: ImageFileMachine = { ia32: 0x014c, x64: 0x8664, arm64: 0xaa64 }

/** A minimal PE image whose COFF header announces `machine`. */
function peExecutable(machine: number): Buffer {
  const image = Buffer.alloc(0x200)
  image.writeUInt16LE(0x5a4d, 0) // 'MZ'
  image.writeUInt32LE(0x80, 0x3c) // e_lfanew
  image.write('PE\0\0', 0x80, 'latin1')
  image.writeUInt16LE(machine, 0x84) // COFF Machine
  return image
}

const sandboxes: string[] = []

async function makeDist(machine: number, prowl: string[]): Promise<string> {
  const dist = await mkdtemp(join(tmpdir(), 'roar-verify-artifacts-'))
  sandboxes.push(dist)
  const unpacked = join(dist, 'win-unpacked')
  const resources = join(unpacked, 'resources', 'prowl')
  await mkdir(resources, { recursive: true })
  await writeFile(join(unpacked, 'Roar.exe'), peExecutable(machine))
  await writeFile(join(resources, 'roar-prowl.exe'), Buffer.alloc(64))
  for (const name of prowl) await writeFile(join(resources, name), Buffer.alloc(64))
  return dist
}

function verify(dist: string, args: string[] = []): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [SCRIPT, '--dist', dist, ...args], { encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout ?? '' }
}

afterAll(async () => {
  await Promise.all(sandboxes.map((dist) => rm(dist, { recursive: true, force: true })))
})

describe.skipIf(!win32)('verify-artifacts windows() vendor files', () => {
  it('fails on a missing Wintun or WinDivert file even when signatures are not required', async () => {
    const dist = await makeDist(MACHINE.x64, [])
    const result = verify(dist)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('wintun.dll: missing')
    expect(result.stdout).toContain('WinDivert.dll: missing')
    expect(result.stdout).toContain('WinDivert64.sys: missing')
    const report = JSON.parse(await readFile(join(dist, 'artifact-verification.json'), 'utf8')) as {
      results: { name: string; ok: boolean; detail: string }[]
    }
    const missing = report.results.filter((entry) => entry.detail.startsWith('missing'))
    expect(missing.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/wintun\.dll$/),
        expect.stringMatching(/WinDivert\.dll$/),
        expect.stringMatching(/WinDivert64\.sys$/)
      ])
    )
  })

  it('requires the WinDivert driver that matches the target architecture', async () => {
    // An x86 package needs WinDivert32.sys; the x64 driver set does not satisfy it.
    const dist = await makeDist(MACHINE.ia32, ['wintun.dll', 'WinDivert.dll', 'WinDivert64.sys'])
    const result = verify(dist)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('targets ia32')
    expect(result.stdout).toContain('WinDivert32.sys: missing')
    expect(result.stdout).not.toContain('WinDivert64.sys: missing')
  })

  it('fails when a vendor file is not the pinned bytes', async () => {
    // Stand-ins prove the pin: anything that is not the vendors' recorded
    // binary fails, whether or not signatures are required.
    const dist = await makeDist(MACHINE.x64, ['wintun.dll', 'WinDivert.dll', 'WinDivert64.sys'])
    const result = verify(dist)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('does not match the recorded pin')
  })

  it('passes when the vendor files are the pinned bytes', async () => {
    // The pins are content hashes of the vendors' own binaries, which
    // `npm run prowl:deps` stages into resources/prowl/win; without them
    // there is nothing real for the pass path to accept.
    const staged = join(ROOT, 'resources', 'prowl', 'win')
    const names = ['wintun.dll', 'WinDivert.dll', 'WinDivert64.sys']
    if (!names.every((name) => existsSync(join(staged, name)))) return
    const dist = await makeDist(MACHINE.x64, [])
    for (const name of names) {
      await writeFile(join(dist, 'win-unpacked', 'resources', 'prowl', name), await readFile(join(staged, name)))
    }
    const result = verify(dist)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('matches the recorded pin')
    expect(result.stdout).toContain('targets x64')
    expect(result.stdout).not.toContain(': missing')
    expect(result.stdout).not.toContain('FAIL')
    const report = JSON.parse(await readFile(join(dist, 'artifact-verification.json'), 'utf8')) as {
      results: { ok: boolean; detail: string }[]
    }
    expect(report.results.some((entry) => entry.detail.startsWith('missing'))).toBe(false)
  })
})
