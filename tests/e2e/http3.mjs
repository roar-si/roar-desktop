// HTTP/3, QUIC and DNS end to end: the plan's Phase 3 check.
//
// This builds the real daemon (native/prowl/cmd/roar-prowl), starts it with a
// fresh token and a peer policy that admits this account, and runs the built
// app twice against it with ROAR_NETWORK_HTTP3_SELFCHECK: `prepare` creates the
// network environment's authority and shared leaf key, and `check` starts with
// that key's pin on its command line and runs the checks in
// src/main/network/http3check.ts — real Chrome started by Roar's browser
// manager, Roar's own browser, an unmanaged Chrome, and DNS — through a real
// tunnel and real routes to a public HTTP/3 origin.
//
// It needs privilege (the tunnel and routes), Go, an installed Chrome (or
// CHROME_PATH), the internet with UDP 443, and on Windows the staged Wintun
// runtime (`npm run prowl:deps`). Without privilege it fails and says so: a
// skipped check is not a passed one. Run with `npm run test:http3`.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const PHASE_TIMEOUT_MS = 5 * 60_000
const REPORT = 'ROAR-NETWORK-HTTP3-REPORT '

function elevated() {
  if (process.platform === 'win32') return spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0
  return typeof process.getuid === 'function' && process.getuid() === 0
}

function buildDaemon() {
  const version = JSON.parse(spawnSync(process.execPath, ['-p', `JSON.stringify(require(${JSON.stringify(join(root, 'package.json'))}).version)`], { encoding: 'utf8' }).stdout || '"dev"')
  const out = join(root, 'resources', 'prowl', 'bin', process.platform === 'win32' ? 'roar-prowl.exe' : 'roar-prowl')
  const build = spawnSync('go', ['build', '-trimpath', '-ldflags', `-X main.version=${version}`, '-o', out, './cmd/roar-prowl'], { cwd: join(root, 'native', 'prowl'), encoding: 'utf8' })
  if (build.status !== 0) throw new Error(`The daemon did not build:\n${build.stderr || build.stdout || build.error}`)
  if (process.platform !== 'win32') return out
  // The daemon loads wintun.dll from its own directory.
  const wintun = join(root, 'resources', 'prowl', 'win', 'wintun.dll')
  if (!existsSync(wintun)) throw new Error(`${wintun} is missing; run \`npm run prowl:deps\` first.`)
  const dir = mkdtempSync(join(tmpdir(), 'roar-prowl-h3-'))
  const binary = join(dir, 'roar-prowl.exe')
  copyFileSync(out, binary)
  copyFileSync(wintun, join(dir, 'wintun.dll'))
  return binary
}

function windowsAccountSid() {
  const whoami = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe')
  const result = spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  const sid = (result.stdout ?? '').trim().split(',').at(-1)?.replace(/"/g, '').trim()
  if (!sid || !sid.startsWith('S-1-')) throw new Error(`Could not read this account's SID: ${result.stdout}`)
  return sid
}

function endpointAnswers(endpoint) {
  return new Promise((done) => {
    const socket = connect({ path: endpoint })
    const finish = (value) => {
      socket.removeAllListeners()
      socket.destroy()
      done(value)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    setTimeout(() => finish(false), 500).unref()
  })
}

async function startDaemon(binary, logFile) {
  const stateDir = await mkdtemp(join(tmpdir(), 'roar-prowl-h3-state-'))
  const token = randomBytes(32).toString('base64url')
  const tokenPath = join(stateDir, 'token')
  await writeFile(tokenPath, `${token}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(tokenPath, 0o600)
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\roar-prowl-h3-${process.pid}` : join(tmpdir(), `rp-h3-${process.pid}.sock`)
  const args = ['run', '--state-dir', stateDir, '--token-file', tokenPath, '--endpoint', endpoint, '--log-level', 'info']
  if (process.platform === 'win32') args.push('--peer-account', windowsAccountSid())
  else args.push('--peer-uid', String(process.getuid()), '--peer-gid', String(process.getgid()))
  const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  let exited = false
  child.on('exit', () => (exited = true))
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && !exited && !(await endpointAnswers(endpoint))) await new Promise((r) => setTimeout(r, 100))
  if (exited || !(await endpointAnswers(endpoint))) {
    child.kill()
    throw new Error(`The daemon did not open ${endpoint}:\n${output}`)
  }
  const stop = async () => {
    if (!exited) {
      child.kill()
      for (let i = 0; i < 100 && !exited; i++) await new Promise((r) => setTimeout(r, 50))
      if (!exited) child.kill('SIGKILL')
    }
    if (logFile) await writeFile(logFile, output).catch(() => undefined)
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined)
  }
  return { endpoint, token, stop, log: () => output }
}

async function runPhase(phase, env) {
  const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
  const command = packagedExe ?? electronPath
  const args = packagedExe ? [] : [root]
  // Electron refuses to run as root without its sandbox switched off; the
  // check runs as root on Linux and macOS because the tunnel needs it.
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox')
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env, ROAR_NETWORK_HTTP3_SELFCHECK: phase, ELECTRON_RENDERER_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const timer = setTimeout(() => child.kill('SIGKILL'), PHASE_TIMEOUT_MS)
  const exitCode = await new Promise((done) => {
    child.on('exit', (code) => done(code ?? -1))
    child.on('error', (error) => {
      stderr += `\nFailed to start Electron: ${error.message}`
      done(-1)
    })
  })
  clearTimeout(timer)
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith(REPORT))
  if (!line) throw new Error(`The ${phase} run did not report (exit ${exitCode}).\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  return JSON.parse(line.slice(REPORT.length))
}

async function main() {
  console.log('Roar HTTP/3, QUIC and DNS end to end (real daemon, real tunnel, real Chrome)\n')
  if (!elevated()) {
    throw new Error('This check needs administrator (Windows) or root (Linux, macOS) privilege: it opens a real tunnel and installs real routes. Run it from an elevated shell.')
  }
  const binary = buildDaemon()
  const saveDir = process.env.ROAR_E2E_SAVE_DIR
  const daemon = await startDaemon(binary, saveDir ? join(saveDir, 'roar-prowl-http3.log') : null)
  const userData = await mkdtemp(join(tmpdir(), 'roar-http3-'))
  // QUIC for the managed Chrome is forced by Roar itself while the daemon
  // terminates QUIC; the check adds only headless mode.
  const chromeArgs = ['--headless=new']
  if (typeof process.getuid === 'function' && process.getuid() === 0) chromeArgs.push('--no-sandbox')
  const env = {
    ROAR_USER_DATA: userData,
    ROAR_PROWL_ENDPOINT: daemon.endpoint,
    ROAR_PROWL_TOKEN: daemon.token,
    ROAR_E2E_CHROME_ARGS: chromeArgs.join(' ')
  }
  let failed = 0
  let total = 0
  try {
    for (const phase of ['prepare', 'check']) {
      const report = await runPhase(phase, env)
      for (const check of report.checks) {
        total++
        if (!check.ok) failed++
        console.log(`${check.ok ? '  ok  ' : '  FAIL'}  [${phase}] ${check.name}\n         ${check.detail}`)
      }
      if (!report.ok) break
    }
  } finally {
    await daemon.stop()
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  }
  console.log(`\n${total - failed}/${total} checks passed`)
  if (failed > 0 || total === 0) process.exit(1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
