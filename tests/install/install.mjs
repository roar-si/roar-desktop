#!/usr/bin/env node
/**
 * Packaged-install test: installs the real installer this checkout produced,
 * silently, on this machine, and proves the helper's lifecycle end to end.
 *
 *   npm run test:install -- [--format deb|rpm|appimage] [--thumbprint X] [--standard-user]
 *
 * Needs an administrator (Windows) or passwordless sudo (macOS, Linux), the
 * packaged artifacts in dist/ (npm run dist / dist:mac / dist:linux), Go on
 * PATH (to build the "previous release" helper the upgrade starts from), and a
 * machine without a Roar install: it installs and removes system services.
 *
 * Every platform runs the same story:
 *
 *   1. A previous helper (built here as 0.0.1-previous) is installed the way
 *      the previous release's installer did.
 *   2. The package installs silently over it: the service is the package's
 *      version, the token survived, the record lists the previous version.
 *   3. Idle until enabled: the service runs, the helper reports idle, there is
 *      no tunnel and no /1 route.
 *   4. A non-administrator account reaches it (the account that ran the
 *      installer on macOS/Linux; a fresh standard account on Windows with
 *      --standard-user), and enabling capture creates the tunnel and routes;
 *      stopping returns to idle with nothing left behind. On Linux, process
 *      attribution sees another account's process.
 *   5. The same package reinstalled silently — the update path — keeps the
 *      service, token and record.
 *   6. Machine-wide trust: Roar's authority placed by the elevated command.
 *   7. With --thumbprint (a signed Windows build): the service requires the
 *      signer, an unsigned client is refused and the signed Roar.exe admitted.
 *   8. Silent uninstall removes the service, token, record, socket, helper
 *      binary and the system trust, and leaves no route.
 *
 * Writes install-report.json to ROAR_E2E_SAVE_DIR (or the temp directory) and
 * exits non-zero if any step failed.
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST = join(ROOT, 'dist')
const CLIENT = join(ROOT, 'tests', 'install', 'client.mjs')
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const PREVIOUS = '0.0.1-previous'
const PROTOCOL = Number(/PROWL_PROTOCOL_VERSION = (\d+)/.exec(readFileSync(join(ROOT, 'src', 'shared', 'prowl.ts'), 'utf8'))[1])
const WINDOWS = process.platform === 'win32'
const MAC = process.platform === 'darwin'
const LINUX = process.platform === 'linux'
const SAVE = process.env.ROAR_E2E_SAVE_DIR || tmpdir()

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const FORMAT = value('--format') ?? (LINUX ? 'deb' : WINDOWS ? 'nsis' : 'pkg')
const THUMBPRINT = value('--thumbprint')?.toUpperCase()

/* ───────────── reporting ───────────── */

const report = { platform: process.platform, format: FORMAT, version: VERSION, steps: [] }
let failed = false

async function step(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    report.steps.push({ name, ok: true, ms: Date.now() - started, ...(detail === undefined ? {} : { detail }) })
    console.log(`PASS ${name}`)
  } catch (error) {
    failed = true
    report.steps.push({ name, ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) })
    console.log(`FAIL ${name}\n     ${error instanceof Error ? error.message.split('\n').join('\n     ') : error}`)
  }
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

/* ───────────── processes ───────────── */

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: options.timeout ?? 15 * 60_000, env: options.env ?? process.env, cwd: options.cwd, windowsHide: true })
  const out = { code: result.status ?? (result.error ? -1 : 0), stdout: result.stdout ?? '', stderr: result.stderr ?? (result.error?.message ?? '') }
  if (options.check !== false && out.code !== 0) {
    throw new Error(`${file} ${args.join(' ')} exited ${out.code}\n${out.stdout.slice(-3000)}\n${out.stderr.slice(-3000)}`)
  }
  return out
}

/** Runs as root on macOS and Linux (passwordless sudo), directly on Windows (already elevated). */
function root(file, args, options = {}) {
  const extra = Object.entries(options.rootEnv ?? {}).map(([key, val]) => `${key}=${val}`)
  if (WINDOWS) return run(file, args, { ...options, env: { ...process.env, ...(options.rootEnv ?? {}) } })
  return run('sudo', ['-n', 'env', ...extra, file, ...args], options)
}

function powershell(script, options = {}) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], options)
}

function client(command, extra = [], options = {}) {
  const exe = options.exe ?? process.execPath
  const result = run(exe, [CLIENT, command, '--protocol', String(PROTOCOL), ...extra], { check: false, env: options.env ?? process.env, timeout: 180_000 })
  let parsed = null
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    parsed = null
  }
  return { code: result.code, report: parsed, raw: result.stdout + result.stderr }
}

/** The client the helper admits. With a peer-signature policy (--thumbprint)
 * the service admits only its signer, so the story's own calls run through the
 * signed Roar.exe; without one the plain client reaches it. The refusal of the
 * unsigned client is its own step, not an accident on the way through. */
function admittedClient(command, extra = [], options = {}) {
  if (WINDOWS && THUMBPRINT) {
    return client(command, extra, { ...options, exe: join(facts.installDir, 'Roar.exe'), env: { ...(options.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' } })
  }
  return client(command, extra, options)
}

/* ───────────── platform facts ───────────── */

const facts = WINDOWS
  ? {
      stateDir: join(process.env.ProgramData ?? 'C:\\ProgramData', 'Roar', 'prowl'),
      installDir: join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Roar'),
      helperPath: join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Roar', 'resources', 'prowl', 'roar-prowl.exe'),
      endpoint: '\\\\.\\pipe\\roar-prowl'
    }
  : MAC
    ? { stateDir: '/Library/Application Support/Roar/prowl', helperPath: '/Library/PrivilegedHelperTools/app.roar.prowl', endpoint: '/var/run/roar-prowl.sock', plist: '/Library/LaunchDaemons/app.roar.prowl.plist' }
    : { stateDir: '/var/lib/roar-prowl', helperPath: '/usr/lib/roar/roar-prowl', endpoint: '/run/roar-prowl.sock', unit: '/etc/systemd/system/roar-prowl.service' }
/** The helper inside the unpacked app electron-builder produced on the way to the installers. */
function unpackedHelper() {
  if (WINDOWS) return join(DIST, 'win-unpacked', 'resources', 'prowl', 'roar-prowl.exe')
  if (LINUX) return join(DIST, 'linux-unpacked', 'resources', 'prowl', 'roar-prowl')
  const dir = readdirSync(DIST).find((name) => name.startsWith('mac') && existsSync(join(DIST, name, 'Roar.app')))
  check(dir, 'no unpacked Roar.app under dist/mac*')
  return join(DIST, dir, 'Roar.app', 'Contents', 'Resources', 'prowl', 'roar-prowl')
}
// The helper format on Windows runs the service from the unpacked app, as the
// NSIS installer runs it from the install directory.
if (FORMAT === 'helper' && WINDOWS) facts.helperPath = unpackedHelper()
const tokenPath = join(facts.stateDir, 'token')
const recordPath = join(facts.stateDir, 'install.json')

function readRoot(path) {
  return WINDOWS ? readFileSync(path, 'utf8') : root('cat', [path]).stdout
}

function existsRoot(path) {
  return WINDOWS ? existsSync(path) : root('test', ['-e', path], { check: false }).code === 0
}

function artifact(pattern) {
  const found = readdirSync(DIST).filter((name) => pattern.test(name))
  check(found.length > 0, `no artifact in dist/ matches ${pattern}`)
  return join(DIST, found.sort().at(-1))
}

function serviceState() {
  if (WINDOWS) {
    const out = powershell(`$s = Get-CimInstance Win32_Service -Filter "Name='RoarProwl'"; if ($s) { $s | Select-Object Name,State,StartMode,StartName,PathName | ConvertTo-Json -Compress } else { 'null' }`).stdout.trim()
    return JSON.parse(out || 'null')
  }
  if (MAC) {
    const out = root('launchctl', ['print', 'system/app.roar.prowl'], { check: false })
    if (out.code !== 0) return null
    return { state: /state = (\w+)/.exec(out.stdout)?.[1] ?? 'unknown', program: /program = (.+)/.exec(out.stdout)?.[1]?.trim() ?? '' }
  }
  const active = run('systemctl', ['is-active', 'roar-prowl.service'], { check: false }).stdout.trim()
  if (!existsSync(facts.unit)) return null
  return { state: active, unit: readFileSync(facts.unit, 'utf8') }
}

function running(state) {
  if (!state) return false
  if (WINDOWS) return state.State === 'Running'
  if (MAC) return state.state === 'running'
  return state.state === 'active'
}

function tunnelRoutes() {
  if (WINDOWS) {
    const out = powershell(`Get-NetRoute -PolicyStore ActiveStore -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in '0.0.0.0/1','128.0.0.0/1' } | Measure-Object | Select-Object -ExpandProperty Count`).stdout.trim()
    return Number(out || 0)
  }
  if (MAC) return run('netstat', ['-rn', '-f', 'inet']).stdout.split('\n').filter((line) => /^(0|128\.0)\/1\s/.test(line)).length
  return run('ip', ['route', 'show', 'table', 'main']).stdout.split('\n').filter((line) => /^(0\.0\.0\.0|128\.0\.0\.0)\/1 /.test(line)).length
}

function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},500)'])
  }
  throw new Error(`timed out waiting for ${what}`)
}

/* ───────────── install / uninstall per format ───────────── */

function installPackage() {
  if (FORMAT === 'helper') {
    // Exactly the command each platform's installer runs.
    const helper = unpackedHelper()
    const policy = join(dirname(helper), 'install-policy.json')
    if (WINDOWS) run(helper, ['install', '--peer-account', 'S-1-5-4', '--policy-file', policy])
    else root(helper, ['install', '--copy-to', facts.helperPath, '--policy-file', policy, '--peer-uid', String(process.getuid())])
    return helper
  }
  if (WINDOWS) {
    const installer = artifact(new RegExp(`^Roar-Setup-${VERSION.replace(/\./g, '\\.')}\\.exe$`))
    const result = run(installer, ['/S'], { check: false, timeout: 15 * 60_000 })
    check(result.code === 0, `the installer exited ${result.code} (3 means the helper did not install)`)
    return installer
  }
  if (MAC) {
    const pkg = artifact(/^Roar-.*\.pkg$/)
    // -dumplog prints the package scripts' own output, so a postinstall that
    // fails says why instead of the installer's one-line refusal.
    const result = root('installer', ['-dumplog', '-pkg', pkg, '-target', '/'], { check: false })
    if (result.code !== 0) {
      // The scripts' stderr lands in the system install log, not in the
      // installer's own output; pull the package's lines so the failure says
      // what the script printed rather than that it printed something.
      const log = root('grep', ['-B2', '-A8', 'app.roar.desktop\\|roar-prowl install', '/var/log/install.log'], { check: false })
      throw new Error(`the installer exited ${result.code}\n${log.stdout.slice(-6000)}`)
    }
    return pkg
  }
  if (FORMAT === 'deb') {
    const deb = artifact(/^roar_.*\.deb$/)
    root('apt-get', ['install', '-y', '--allow-downgrades', '--reinstall', deb], { rootEnv: { DEBIAN_FRONTEND: 'noninteractive' } })
    return deb
  }
  if (FORMAT === 'rpm') {
    const rpm = artifact(/^roar-.*\.rpm$/)
    // Ubuntu's rpm has no Fedora dependency database; the package's scripts and
    // files are what is under test, so dependencies are not resolved here.
    root('rpm', ['-U', '--replacepkgs', '--nodeps', rpm])
    return rpm
  }
  // AppImage: what Roar's Setup does through pkexec, without the prompt.
  const extract = mkdtempSync(join(tmpdir(), 'roar-appimage-'))
  // A private copy: the artifact may belong to another account or sit on
  // read-only media, and it has to be made executable to extract.
  const image = join(extract, 'Roar.AppImage')
  writeFileSync(image, readFileSync(artifact(/^Roar-.*\.AppImage$/)))
  run('chmod', ['+x', image])
  run(image, ['--appimage-extract'], { cwd: extract })
  const helper = join(extract, 'squashfs-root', 'resources', 'prowl', 'roar-prowl')
  root(helper, ['install', '--copy-to', facts.helperPath, '--policy-file', join(extract, 'squashfs-root', 'resources', 'prowl', 'install-policy.json'), '--peer-uid', String(process.getuid())])
  return image
}

/**
 * Removes a directory, waiting out the last handle: the uninstaller stops the
 * service but its process can hold the image file open a moment past the
 * service entry's deletion; a client's process can outlive its step; the
 * real-time scanner reads what was just written. The removal is worth waiting
 * for rather than failing the story on the race.
 */
function removeDir(path) {
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if ((error.code !== 'EPERM' && error.code !== 'EBUSY' && error.code !== 'ENOTEMPTY') || Date.now() > deadline) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
    }
  }
}

/** Sweeps a temporary directory for hygiene. The story's assertions never
 * depend on the sweep, and the system can hold a just-used temp dir — a
 * scanner reading what a standard account wrote, a handle that outlived its
 * process — far past a minute, so a directory that will not let go is
 * reported, not fatal. */
function sweepDir(path) {
  try {
    removeDir(path)
    return true
  } catch {
    return false
  }
}

function uninstallPackage() {
  if (FORMAT === 'helper') {
    root(facts.helperPath, WINDOWS ? ['uninstall'] : ['uninstall', '--remove-binary'])
    return
  }
  if (WINDOWS) {
    const uninstaller = join(facts.installDir, 'Uninstall Roar.exe')
    check(existsSync(uninstaller), `${uninstaller} is missing`)
    // _?= runs the uninstaller in place so this process waits for it.
    const result = run(uninstaller, ['/S', `_?=${facts.installDir}`], { check: false })
    check(result.code === 0, `the uninstaller exited ${result.code}`)
    // The uninstaller's deletions can land after its exit; wait for the
    // directory to go rather than racing it.
    waitFor(() => !existsRoot(facts.installDir), 60_000, 'the install directory to be removed')
    // Clear whatever a handle held while the uninstaller ran.
    removeDir(facts.installDir)
    return
  }
  if (MAC) {
    root(facts.helperPath, ['uninstall', '--remove-binary'])
    root('rm', ['-rf', '/Applications/Roar.app'])
    root('pkgutil', ['--forget', 'app.roar.desktop'], { check: false })
    return
  }
  if (FORMAT === 'deb') {
    root('apt-get', ['remove', '-y', 'roar'], { rootEnv: { DEBIAN_FRONTEND: 'noninteractive' } })
    return
  }
  if (FORMAT === 'rpm') {
    root('rpm', ['-e', '--nodeps', 'roar'])
    return
  }
  root(facts.helperPath, ['uninstall', '--remove-binary'])
}

/** The previous release's helper, installed the way its installer did. */
function installPrevious() {
  const dir = mkdtempSync(join(tmpdir(), 'roar-previous-'))
  const binary = join(dir, WINDOWS ? 'roar-prowl.exe' : 'roar-prowl')
  run('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags', `-X main.version=${PREVIOUS}`, '-o', binary, './cmd/roar-prowl'], { cwd: join(ROOT, 'native', 'prowl') })
  if (WINDOWS) {
    // A Windows service runs from a directory only administrators can write;
    // the previous release ran from its own install directory.
    const programDir = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'RoarPreviousHelper')
    mkdirSync(programDir, { recursive: true })
    const placed = join(programDir, 'roar-prowl.exe')
    writeFileSync(placed, readFileSync(binary))
    run(placed, ['install', '--peer-account', 'S-1-5-4'])
    return placed
  }
  root(binary, ['install', '--copy-to', facts.helperPath, '--peer-uid', String(process.getuid())])
  return facts.helperPath
}

/* ───────────── the story ───────────── */

async function main() {
  console.log(`Roar ${VERSION} packaged install on ${process.platform} (${FORMAT})`)
  let previousToken = null
  let previousBinary = null

  await step('the machine has no Roar helper installed', () => {
    check(serviceState() === null, 'a RoarProwl service is already installed; run this on a clean machine')
  })

  if (FORMAT !== 'appimage') {
    await step(`a previous helper (${PREVIOUS}) is installed and idle`, () => {
      previousBinary = installPrevious()
      waitFor(() => running(serviceState()), 30_000, 'the previous helper to run')
      // A service manager reports the service running as soon as it starts the
      // process (systemd's Type=simple), a moment before it listens.
      waitFor(() => client('hello').code === 0, 30_000, 'the previous helper to answer')
      const hello = client('hello')
      check(hello.code === 0, `the previous helper did not answer: ${hello.raw}`)
      check(hello.report.hello.version === PREVIOUS, `it reported ${hello.report.hello.version}`)
      previousToken = createHash('sha256').update(readRoot(tokenPath).trim()).digest('hex')
      return { version: hello.report.hello.version }
    })
  }

  await step(`the ${FORMAT} package installs silently${FORMAT !== 'appimage' ? ' over it' : ''}`, () => ({ artifact: installPackage() }))

  await step('the service runs as the system account, at boot, from the protected location', () => {
    waitFor(() => running(serviceState()) && admittedClient('hello').code === 0, 60_000, 'the installed helper to answer')
    const state = serviceState()
    check(running(state), `the service is ${JSON.stringify(state)}`)
    if (WINDOWS) {
      check(state.StartMode === 'Auto', `start mode ${state.StartMode}`)
      check(state.StartName === 'LocalSystem', `runs as ${state.StartName}`)
      check(state.PathName.toLowerCase().includes(facts.helperPath.toLowerCase()), `runs ${state.PathName}`)
      const recovery = run('sc.exe', ['qfailure', 'RoarProwl']).stdout
      check(/RESTART/.test(recovery), `no restart recovery action:\n${recovery}`)
    } else if (MAC) {
      check(state.program === facts.helperPath, `runs ${state.program}`)
      const mode = root('stat', ['-f', '%Su:%Sg %Lp', facts.helperPath]).stdout.trim()
      check(mode === 'root:wheel 755', `the helper binary is ${mode}`)
    } else {
      check(state.unit.includes(`ExecStart=${facts.helperPath} run`), 'the unit does not run the protected copy')
      check(/^CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW CAP_CHOWN CAP_SYS_PTRACE CAP_DAC_READ_SEARCH$/m.test(state.unit), 'the unit capabilities are not the documented set')
      check(run('systemctl', ['is-enabled', 'roar-prowl.service'], { check: false }).stdout.trim() === 'enabled', 'the unit is not enabled at boot')
      const mode = root('stat', ['-c', '%U:%G %a', facts.helperPath]).stdout.trim()
      check(mode === 'root:root 755', `the helper binary is ${mode}`)
    }
    return state
  })

  await step(`the installed helper is ${VERSION}${FORMAT !== 'appimage' ? `, upgraded from ${PREVIOUS} with its token kept` : ''}`, () => {
    const record = JSON.parse(readRoot(recordPath))
    check(record.version === VERSION, `the record says ${record.version}`)
    if (FORMAT !== 'appimage') {
      check((record.priorVersions ?? []).includes(PREVIOUS), `the record's history is ${JSON.stringify(record.priorVersions)}`)
      const token = createHash('sha256').update(readRoot(tokenPath).trim()).digest('hex')
      check(token === previousToken, 'the upgrade replaced the token')
      if (WINDOWS && previousBinary) sweepDir(dirname(previousBinary))
    }
    return { record }
  })

  await step('idle until enabled: the helper reports idle with no tunnel and no route', () => {
    const status = admittedClient('status')
    check(status.code === 0, `status failed: ${status.raw}`)
    check(status.report.hello.version === VERSION, `the helper reports ${status.report.hello.version}`)
    check(status.report.hello.elevated === true, 'the helper is not running privileged')
    check(status.report.status.state === 'idle', `the helper is ${status.report.status.state}`)
    check(!status.report.status.interface, `a tunnel exists: ${status.report.status.interface}`)
    check(tunnelRoutes() === 0, 'a /1 route exists before capture was enabled')
    return { user: status.report.hello.user, state: status.report.status.state }
  })

  if (WINDOWS && flag('--standard-user')) {
    await step('a standard (non-administrator) account reaches the helper', () => {
      const name = `roar-std-${randomBytes(3).toString('hex')}`
      // Fourteen characters at most: the runner's local-account policy still
      // measures passwords the old LM way, and a longer one is refused.
      const password = `Rr!${randomBytes(4).toString('base64url')}9a`
      const work = join(process.env.SystemRoot ?? 'C:\\Windows', 'Temp', name)
      mkdirSync(work, { recursive: true })
      writeFileSync(join(work, 'client.mjs'), readFileSync(CLIENT))
      const out = join(work, 'out.json')
      run('net', ['user', name, password, '/add'])
      // The service admits the installer's account and administrators. Roar's
      // own setup widens the install for another account by naming it to the
      // endpoint and reinstalling the service in place; widen the same way.
      const sid = powershell(`(Get-LocalUser -Name '${name}').Sid.Value`).stdout.trim()
      check(/^(S-1-5-21-|S-1-12-1-)/.test(sid), `the account's sid: ${sid}`)
      run(facts.helperPath, ['install', '--peer-account', 'S-1-5-4', '--peer-account', sid, '--policy-file', join(facts.installDir, 'resources', 'prowl', 'install-policy.json')])
      try {
        // With a peer-signature policy the helper admits only its signer, so
        // the account's client is the signed Roar.exe driven as node. A
        // process started under another account's logon receives that logon's
        // environment, not ours, so the variable is set by a launcher script
        // the account itself runs; without a policy the plain interpreter
        // reaches the helper.
        const launcher = join(work, 'client.cmd')
        if (THUMBPRINT) {
          writeFileSync(launcher, `@set ELECTRON_RUN_AS_NODE=1\r\n@"${join(facts.installDir, 'Roar.exe')}" "${join(work, 'client.mjs')}" hello --protocol ${PROTOCOL}\r\n`)
        }
        const exe = THUMBPRINT ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : process.execPath
        const args = THUMBPRINT ? `/d /c "${launcher}"` : `"${join(work, 'client.mjs')}" hello --protocol ${PROTOCOL}`
        const script = [
          `$c = New-Object System.Management.Automation.PSCredential('${name}', (ConvertTo-SecureString '${password}' -AsPlainText -Force))`,
          `$p = Start-Process -FilePath '${exe}' -ArgumentList '${args}' -Credential $c -WorkingDirectory '${work}' -RedirectStandardOutput '${out}' -Wait -PassThru -WindowStyle Hidden`,
          'exit $p.ExitCode'
        ].join('; ')
        const result = powershell(script, { check: false })
        const text = existsSync(out) ? readFileSync(out, 'utf8') : ''
        let parsed = null
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = null
        }
        check(result.code === 0 && parsed?.ok && parsed.hello.version === VERSION, `the standard account's client exited ${result.code}: ${text || '(no output)'}${result.stderr}`)
        return { account: name, workDirRemoved: sweepDir(work) }
      } finally {
        run('net', ['user', name, '/delete'], { check: false })
        sweepDir(work)
      }
    })
  }

  await step(`enabling capture${WINDOWS ? '' : ' from the non-root account'} creates the tunnel and routes; stopping leaves nothing behind`, () => {
    const extra = []
    let other = null
    if (LINUX) {
      // Another account's listening process, for attribution across accounts.
      other = spawnSync('sudo', ['-n', '-u', 'nobody', 'sh', '-c', `python3 -c "import socket,time;s=socket.socket();s.bind(('127.0.0.1',0));s.listen();print(__import__('os').getpid(),flush=True);time.sleep(90)" > /tmp/roar-other.pid 2>&1 & echo started`], { encoding: 'utf8' })
      waitFor(() => existsSync('/tmp/roar-other.pid') && readFileSync('/tmp/roar-other.pid', 'utf8').trim() !== '', 10_000, 'the other account’s listener')
      extra.push('--expect-pid', readFileSync('/tmp/roar-other.pid', 'utf8').trim())
    }
    const result = admittedClient('cycle', extra)
    if (other) spawnSync('sudo', ['-n', 'pkill', '-u', 'nobody', '-f', 'socket.socket'])
    check(result.code === 0, `the capture cycle failed: ${result.raw}`)
    check(result.report.running.routes.length >= 2, `interception ran with routes ${JSON.stringify(result.report.running.routes)}`)
    check(tunnelRoutes() === 0, 'a /1 route remained after stop')
    return { running: result.report.running, stopped: result.report.stopped, attributed: result.report.attributed ?? null }
  })

  await step('reinstalling the same package (the update path) keeps the service, token and record', () => {
    const token = sha256Of(tokenPath)
    installPackage()
    waitFor(() => running(serviceState()), 60_000, 'the service after the reinstall')
    waitFor(() => admittedClient('hello').code === 0, 30_000, 'the helper to answer after the reinstall')
    check(sha256Of(tokenPath) === token, 'the reinstall replaced the token')
    check(JSON.parse(readRoot(recordPath)).version === VERSION, 'the record changed version')
    const hello = admittedClient('hello')
    check(hello.code === 0 && hello.report.hello.version === VERSION, `after the reinstall: ${hello.raw}`)
  })

  let ca = null
  await step('machine-wide trust places Roar’s authority in the system store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'roar-ca-'))
    ca = JSON.parse(run(process.execPath, [join(ROOT, 'tests', 'install', 'make-ca.mjs'), join(dir, 'ca.pem')], { cwd: ROOT }).stdout)
    const placed = root(facts.helperPath, ['trust', 'install', '--certificate', ca.path, '--json'], { check: false })
    if (MAC && placed.code !== 0 && /authorization|interaction|SecTrustSettings/i.test(placed.stderr + placed.stdout)) {
      // macOS refuses admin trust-settings changes without a person at the
      // screen on some versions; the command reports it rather than pretending.
      ca.refused = (placed.stderr + placed.stdout).trim()
      return { refused: ca.refused }
    }
    check(placed.code === 0, `trust install failed: ${placed.stdout}${placed.stderr}`)
    check(systemTrusts(ca), 'the system store does not hold the authority')
    return { thumbprint: ca.thumbprint, store: JSON.parse(placed.stdout).store }
  })

  if (THUMBPRINT && WINDOWS) {
    await step('a signed build requires its signer: an unsigned client is refused, the signed Roar.exe admitted', () => {
      const state = serviceState()
      check(state.PathName.includes('--require-peer-signature') && state.PathName.toUpperCase().includes(THUMBPRINT), `the service does not require ${THUMBPRINT}: ${state.PathName}`)
      const unsigned = client('hello')
      check(unsigned.code === 3, `node (not signed by ${THUMBPRINT}) was not refused: exit ${unsigned.code} ${unsigned.raw}`)
      const signed = client('hello', [], { exe: join(facts.installDir, 'Roar.exe'), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      check(signed.code === 0, `the signed Roar.exe was refused: ${signed.raw}`)
      return { refused: unsigned.report?.error ?? unsigned.raw.slice(0, 200), admitted: signed.report.executable }
    })
  }

  await step('silent uninstall removes the service, token, record, socket, binary and system trust', () => {
    uninstallPackage()
    waitFor(() => serviceState() === null, 60_000, 'the service to be removed')
    check(!existsRoot(tokenPath), 'the token remains')
    check(!existsRoot(recordPath), 'the install record remains')
    if (!WINDOWS) check(!existsRoot(facts.endpoint), 'the control socket remains')
    if (MAC) check(!existsRoot(facts.plist), 'the LaunchDaemon plist remains')
    if (LINUX) check(!existsSync(facts.unit), 'the systemd unit remains')
    // On Windows the installer removes the install directory; the helper
    // format's binary is the unpacked build, which stays.
    if (!(WINDOWS && FORMAT === 'helper')) check(!existsRoot(facts.helperPath), `the helper binary remains at ${facts.helperPath}`)
    if (ca && !ca.refused) check(!systemTrusts(ca), 'the authority is still trusted machine-wide')
    check(tunnelRoutes() === 0, 'a /1 route remains')
    if (WINDOWS && FORMAT === 'nsis') check(!existsSync(join(facts.installDir, 'Roar.exe')), 'the app remains installed')
  })

  // The previous release's directory goes whatever happened above.
  if (WINDOWS && previousBinary) sweepDir(dirname(previousBinary))

  report.ok = !failed
  mkdirSync(SAVE, { recursive: true })
  const file = join(SAVE, `install-report-${process.platform}-${FORMAT}.json`)
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${report.steps.filter((s) => s.ok).length}/${report.steps.length} steps. Report: ${file}`)
  process.exit(failed ? 1 : 0)
}

function sha256Of(path) {
  return createHash('sha256').update(readRoot(path).trim()).digest('hex')
}

function systemTrusts(authority) {
  if (WINDOWS) {
    const out = run('certutil.exe', ['-store', 'Root', authority.thumbprint.toLowerCase()], { check: false })
    return out.code === 0 && out.stdout.replace(/\s+/g, '').toLowerCase().includes(authority.thumbprint.toLowerCase())
  }
  if (MAC) {
    const out = run('security', ['find-certificate', '-a', '-Z', '-c', 'Roar Network CA', '/Library/Keychains/System.keychain'], { check: false })
    return out.stdout.toUpperCase().includes(`SHA-1 HASH: ${authority.thumbprint.toUpperCase()}`)
  }
  const name = `roar-network-ca-${authority.fingerprint.slice(0, 16)}.crt`
  return ['/usr/local/share/ca-certificates', '/etc/pki/ca-trust/source/anchors', '/etc/pki/trust/anchors', '/etc/ca-certificates/trust-source/anchors'].some((dir) => existsSync(join(dir, name)))
}

void main()
