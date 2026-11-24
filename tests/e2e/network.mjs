// Real-network verification of Electron's Chromium network stack and of Roar's
// own proxy in front of it.
//
// The checks themselves live in the Electron main process because `net.request`
// and `session` only work there: `src/main/agent/web/selfcheck.ts` covers the
// transport Chromium gives the agent, and `src/main/network/selfcheck.ts` covers
// the proxy, rules, HTTPS decryption and the send/replay/export paths through
// real Chromium traffic. This script runs the built app once per phase, reads
// the report it prints, and fails the build when any check did. Run with
// `npm run test:network`.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const TIMEOUT_MS = 5 * 60_000

const PHASES = [
  { label: 'Chromium transport', flag: 'ROAR_NETWORK_SELFCHECK', report: 'ROAR-NETWORK-REPORT ' },
  { label: "Roar's proxy", flag: 'ROAR_NETWORK_PROXY_SELFCHECK', report: 'ROAR-NETWORK-PROXY-REPORT ' }
]

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

async function runPhase(phase) {
  const userData = await mkdtemp(join(tmpdir(), 'roar-network-'))
  // A packaged build can be pointed at with ROAR_E2E_EXE, mirroring smoke.mjs.
  const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
  const command = packagedExe ?? electronPath
  const args = packagedExe ? [] : [root]

  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ROAR_USER_DATA: userData, [phase.flag]: '1', ELECTRON_RENDERER_URL: '' },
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
    const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith(phase.report))
    if (!line) {
      throw new Error(`The app did not report its results (exit ${exitCode}).\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    }
    return { report: JSON.parse(line.slice(phase.report.length)), exitCode }
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  }
}

async function main() {
  console.log('Roar network stack self-check (real requests through Chromium)\n')
  const problems = []
  let total = 0
  let failed = 0

  for (const phase of PHASES) {
    console.log(`${phase.label}\n`)
    let result
    try {
      result = await runPhase(phase)
    } catch (error) {
      problems.push(`${phase.label}: ${error.message}`)
      console.error(`  FAIL  ${phase.label} did not report\n        ${error.message.split('\n').join('\n        ')}`)
      continue
    }
    let phaseFailed = 0
    for (const check of result.report.checks) {
      console.log(`  ${check.ok ? 'PASS' : 'FAIL'}  ${check.name}${check.ok ? '' : `\n        ${check.detail}`}`)
      total++
      if (!check.ok) {
        failed++
        phaseFailed++
      }
    }
    if (!result.report.ok) problems.push(`${phase.label}: ${phaseFailed} check(s) failed`)
    if (result.exitCode !== 0) problems.push(`${phase.label}: the app exited with ${result.exitCode}`)
    console.log('')
  }

  console.log(`${total - failed}/${total} network checks passed.`)
  assert(problems.length === 0, problems.join('\n'))
}

main().catch((error) => {
  console.error(`\nNetwork test FAILED:\n${error.stack ?? error}`)
  process.exit(1)
})
