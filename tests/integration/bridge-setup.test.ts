import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExtensionBridge } from '../../src/main/browser/extension-bridge'
import { haveGo, root } from './harness'

/**
 * Repair Setup must succeed while the previous host is still running. On
 * Windows a running executable is locked, so overwriting its fixed name fails;
 * the host is staged under a content-addressed name instead.
 */

const GO = haveGo()
const silent = { debug() {}, info() {}, warn() {}, error() {} }
const binary = join(root, 'resources', 'bridge', 'bin', process.platform === 'win32' ? 'roar-bridge.exe' : 'roar-bridge')

function buildHost(): void {
  const build = spawnSync('node', [join(root, 'scripts', 'build-bridge.mjs')], { encoding: 'utf8', shell: true })
  if (build.status !== 0) throw new Error(`the bridge did not build:\n${build.stderr || build.stdout}`)
  if (!existsSync(binary)) throw new Error(`the bridge binary is missing at ${binary}`)
}

let dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
})

describe.skipIf(!GO)('extension bridge setup', () => {
  it('repairs while the previous host is running, without overwriting it', async () => {
    buildHost()
    const dataDir = await mkdtemp(join(tmpdir(), 'roar-bridge-setup-'))
    const source = await mkdtemp(join(tmpdir(), 'roar-bridge-src-'))
    dirs.push(dataDir, source)
    const hostName = process.platform === 'win32' ? 'roar-bridge.exe' : 'roar-bridge'
    const host = join(source, hostName)
    await copyFile(binary, host)
    await mkdir(join(source, 'ext'), { recursive: true })
    await writeFile(join(source, 'ext', 'manifest.json'), '{"manifest_version":3}')

    const service = new ExtensionBridge({
      dataDir,
      log: silent,
      appVersion: '1.0.0-test',
      locate: () => ({ host, extension: join(source, 'ext') }),
      // No installed browsers: setup still stages the files but writes no registry.
      exists: () => false
    })
    const first = await service.setup()
    expect(existsSync(first.hostPath)).toBe(true)

    // A real host process, as Chrome leaves running, holds the staged executable.
    const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\roar-bridge-setup-${process.pid}-${Date.now()}` : join(dataDir, 'missing.sock')
    const running = spawn(first.hostPath, [], {
      env: { ...process.env, ROAR_BRIDGE_ENDPOINT: endpoint, ROAR_BRIDGE_TOKEN: 'x' },
      stdio: 'ignore'
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 300))
      // A new build (different bytes, so a different staged name).
      await writeFile(host, Buffer.concat([await readFile(binary), Buffer.from([0])]))
      const second = await service.setup()
      expect(second.hostPath).not.toBe(first.hostPath)
      expect(existsSync(second.hostPath)).toBe(true)
      const manifest = JSON.parse(await readFile(second.manifestPath, 'utf8')) as { path: string }
      expect(manifest.path).toBe(second.hostPath)
    } finally {
      running.kill()
      await service.dispose()
    }
  }, 60_000)
})
