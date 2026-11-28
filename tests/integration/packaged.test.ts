import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { PROWL_PROTOCOL_VERSION } from '../../src/shared/prowl'
import { binaryExists, buildDaemon, endpointFor, freshToken, haveGo } from './harness'

/**
 * The daemon as a *packaged artifact*: the CLI contract an installer and a
 * deployment script depend on, exercised against the built binary rather than
 * the Go test harness. This is the "-packaged" level for the helper — the app's
 * own packaged E2E (`ROAR_E2E_EXE`) is the Electron half.
 *
 * What it pins: the binary runs, `version` prints the protocol it speaks,
 * `doctor --json` is the documented shape (so the installer's post-install step
 * and CI can read it), and the fail-closed exit codes the deployment scripts
 * branch on.
 */

const GO = haveGo()
const binary = process.platform === 'win32' ? 'resources\\prowl\\bin\\roar-prowl.exe' : 'resources/prowl/bin/roar-prowl'

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(binary, args, { encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
})

describe.skipIf(!GO)('the packaged daemon binary', () => {
  it('is built where the release layout expects it', () => {
    buildDaemon()
    expect(existsSync(binary)).toBe(true)
  })

  it('prints its version and the control protocol it speaks', () => {
    const { status, stdout } = run(['version'])
    expect(status).toBe(0)
    expect(stdout).toMatch(/roar-prowl /)
    expect(stdout).toContain(`control protocol ${PROWL_PROTOCOL_VERSION}`)
  })

  it('treats an unknown subcommand as a usage error, not a failure', () => {
    const { status, stderr } = run(['frobnicate'])
    // exitUsage is 2: a deployment script distinguishes a typo from a broken
    // machine by the code, so this is asserted rather than left to chance.
    expect(status).toBe(2)
    expect(stderr).toContain('unknown command')
  })

  it('prints doctor as the documented JSON shape', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'roar-packaged-'))
    dirs.push(stateDir)
    await writeFile(join(stateDir, 'token'), `${freshToken()}\n`, { mode: 0o600 })
    const { status, stdout } = run(['doctor', '--json', '--state-dir', stateDir, '--endpoint', endpointFor('packaged'), '--token-file', join(stateDir, 'token')])
    // No daemon is running, so doctor reports a failure — but the JSON is complete
    // and parseable, which is what CI reads.
    const report = JSON.parse(stdout) as { ok: boolean; checks: Array<{ id: string; status: string }>; daemonConnected: boolean; version: string }
    expect(report.daemonConnected).toBe(false)
    expect(Array.isArray(report.checks)).toBe(true)
    expect(report.checks.some((check) => check.id === 'daemon' && check.status === 'failed')).toBe(true)
    expect(status).toBe(1)
  })

  it("removes a crashed run's routes with doctor --fix and says so in the report", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'roar-packaged-fix-'))
    dirs.push(stateDir)
    await writeFile(join(stateDir, 'token'), `${freshToken()}\n`, { mode: 0o600 })
    // A journal naming a TEST-NET route the recovery will try to delete. On an
    // unprivileged run it fails and the report names the failure; the point of
    // this assertion is that --fix produced a fix report either way.
    await writeFile(
      join(stateDir, 'routes.json'),
      JSON.stringify({ version: 1, tunnel: 'RoarTun', added: [{ Destination: '198.51.100.0/24', Interface: 'none', Metric: 1 }], held: [] })
    )
    const { stdout } = run(['doctor', '--json', '--fix', '--state-dir', stateDir, '--endpoint', endpointFor('packaged-fix'), '--token-file', join(stateDir, 'token')])
    const report = JSON.parse(stdout) as { fix?: { staleJournal: boolean; failures?: string[] } }
    expect(report.fix).toBeDefined()
    expect(report.fix?.staleJournal).toBe(true)
  })
})
