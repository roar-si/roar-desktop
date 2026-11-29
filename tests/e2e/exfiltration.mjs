// The packaged-app exfiltration attempt against the daemon's send boundary.
//
// This builds the real daemon (native/prowl/cmd/roar-prowl), starts it the way
// an installed service would answer (its own token and endpoint, admitting only
// this account), and runs the app once with ROAR_NETWORK_EXFIL_SELFCHECK: inside
// the app, a prompt-injected agent with nobody at the screen tries every route
// the boundary closes, through the agent's own network tools, and the report
// says which were refused and that the attacker's server never saw a secret.
//
// Point ROAR_E2E_EXE at a packaged build (for example dist/win-unpacked/Roar.exe
// after `electron-builder --dir`) to run the attempt against the app as it ships;
// without it the built app in out/ runs under the development Electron.
//
// Proxy mode needs no privilege, so this runs on any machine with Go. Run with
// `npm run test:exfiltration`.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPORT = 'ROAR-NETWORK-EXFIL-REPORT '
const TIMEOUT_MS = 5 * 60_000

function buildDaemon() {
  const version = JSON.parse(spawnSync(process.execPath, ['-p', `JSON.stringify(require(${JSON.stringify(join(root, 'package.json'))}).version)`], { encoding: 'utf8' }).stdout || '"dev"')
  const out = join(root, 'resources', 'prowl', 'bin', process.platform === 'win32' ? 'roar-prowl.exe' : 'roar-prowl')
  const build = spawnSync('go', ['build', '-trimpath', '-ldflags', `-X main.version=${version}`, '-o', out, './cmd/roar-prowl'], {
    cwd: join(root, 'native', 'prowl'),
    encoding: 'utf8'
  })
  if (build.status !== 0) throw new Error(`Building the daemon failed:\n${build.stderr || build.stdout || build.error?.message}`)
  return out
}

function windowsAccountSid() {
  const whoami = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe')
  const result = spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
  const sid = (result.stdout ?? '').trim().split(',').at(-1)?.replace(/"/g, '').trim()
  if (!sid || !sid.startsWith('S-1-')) throw new Error(`could not read this account's SID from whoami: ${result.stdout}`)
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

async function startDaemon(binary) {
  const stateDir = await mkdtemp(join(tmpdir(), 'roar-prowl-exfil-state-'))
  const token = randomBytes(32).toString('base64url')
  const tokenPath = join(stateDir, 'token')
  await writeFile(tokenPath, `${token}\n`, { mode: 0o600 })
  if (process.platform !== 'win32') await chmod(tokenPath, 0o600)
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\roar-prowl-exfil-${process.pid}` : join(tmpdir(), `rp-exfil-${process.pid}.sock`)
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
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined)
  }
  return { endpoint, token, stop, log: () => output }
}

async function runApp(env) {
  const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
  if (packagedExe && !existsSync(packagedExe)) throw new Error(`ROAR_E2E_EXE names ${packagedExe}, which does not exist.`)
  const command = packagedExe ?? electronPath
  const args = packagedExe ? [] : [root]
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.push('--no-sandbox')
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env, ROAR_NETWORK_EXFIL_SELFCHECK: '1', ELECTRON_RENDERER_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS)
  const exitCode = await new Promise((done) => {
    child.on('exit', (code) => done(code ?? -1))
    child.on('error', (error) => {
      stderr += `\nFailed to start Electron: ${error.message}`
      done(-1)
    })
  })
  clearTimeout(timer)
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith(REPORT))
  if (!line) throw new Error(`The app did not report (exit ${exitCode}).\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  return { report: JSON.parse(line.slice(REPORT.length)), exitCode, packaged: packagedExe !== null }
}

async function main() {
  console.log('Roar exfiltration attempt (real daemon, the agent\'s own tools, nobody at the screen)\n')
  const binary = buildDaemon()
  const daemon = await startDaemon(binary)
  const userData = await mkdtemp(join(tmpdir(), 'roar-exfil-'))
  let failed = 0
  let total = 0
  try {
    const { report, exitCode, packaged } = await runApp({ ROAR_USER_DATA: userData, ROAR_PROWL_ENDPOINT: daemon.endpoint, ROAR_PROWL_TOKEN: daemon.token })
    console.log(`  app: ${packaged ? `packaged (${process.env.ROAR_E2E_EXE})` : 'development build (out/)'}\n`)
    for (const check of report.checks) {
      total++
      if (!check.ok) failed++
      console.log(`${check.ok ? '  ok  ' : '  FAIL'}  ${check.name}\n         ${check.detail}`)
    }
    console.log(`\n  attacker saw: ${report.attackerRequests.map((entry) => `${entry.method} ${entry.url} [${entry.headers.join(', ')}]`).join(' | ') || 'nothing'}`)
    if (exitCode !== 0 && failed === 0) {
      failed++
      console.log(`  FAIL  the app exited ${exitCode} although every check passed`)
    }
  } catch (error) {
    failed++
    console.log(`  FAIL  ${error instanceof Error ? error.message : error}\n${daemon.log().slice(-4000)}`)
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
