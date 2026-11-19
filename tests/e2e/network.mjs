// Real-network verification of Electron's Chromium network stack.
//
// The checks themselves live in `src/main/agent/web/selfcheck.ts` because
// `net.request` only works in the Electron main process. This script starts
// the built app with `ROAR_NETWORK_SELFCHECK=1`, reads the report it prints,
// and fails the build when any check did. Run with `npm run test:network`.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const TIMEOUT_MS = 5 * 60_000

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

async function main() {
  const userData = await mkdtemp(join(tmpdir(), 'roar-network-'))
  // A packaged build can be pointed at with ROAR_E2E_EXE, mirroring smoke.mjs.
  const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
  const command = packagedExe ?? electronPath
  const args = packagedExe ? [] : [root]

  console.log('Roar network stack self-check (real requests through Chromium)\n')
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ROAR_USER_DATA: userData, ROAR_NETWORK_SELFCHECK: '1', ELECTRON_RENDERER_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })

  const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS)
  const exitCode = await new Promise((resolveExit) => {
    child.on('exit', (code) => resolveExit(code ?? -1))
    child.on('error', (error) => {
      stderr += `\nFailed to start Electron: ${error.message}`
      resolveExit(-1)
    })
  })
  clearTimeout(timer)

  try {
    const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('ROAR-NETWORK-REPORT '))
    if (!line) {
      throw new Error(`The app did not report its results (exit ${exitCode}).\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    }
    const report = JSON.parse(line.slice('ROAR-NETWORK-REPORT '.length))
    let failed = 0
    for (const check of report.checks) {
      console.log(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.name}${check.ok ? '' : `\n        ${check.detail}`}`)
      if (!check.ok) failed++
    }
    console.log(`\n${report.checks.length - failed}/${report.checks.length} network checks passed.`)
    assert(report.ok && failed === 0, `${failed} network check(s) failed`)
    assert(exitCode === 0, `The app exited with ${exitCode}`)
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error(`\nNetwork test FAILED:\n${error.stack ?? error}`)
  process.exit(1)
})
