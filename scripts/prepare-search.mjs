#!/usr/bin/env node
/**
 * Assembles the SearXNG service that Roar ships inside its installer.
 *
 *   npm run search:prepare            # build or refresh the bundle for this OS/arch
 *   npm run search:prepare -- --check # validate an existing bundle only
 *   npm run search:prepare -- --force # rebuild even when the manifest matches
 *
 * The script is deliberately dependency-free: Node 22+ and the system `tar`
 * (bsdtar on Windows 10+, GNU tar on Linux, bsdtar on macOS) are enough.  It
 * downloads only pinned, checksum-verified artifacts:
 *
 *   - the SearXNG source tree at a fixed commit;
 *   - a python-build-standalone CPython runtime for the host platform;
 *   - the wheels in `resources/searxng/requirements.lock`, installed with
 *     `--require-hashes --no-deps --only-binary`.
 *
 * Each platform must be prepared on a machine of that platform: pip evaluates
 * environment markers (for example `colorama ; sys_platform == 'win32'`)
 * against the running interpreter, which is exactly what makes the installed
 * site-packages correct for the target.
 */

import { createHash } from 'node:crypto'
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE = resolve(HERE, '..', 'resources', 'searxng')
const STAGING = join(BUNDLE, '.prepare')
const CACHE = join(BUNDLE, '.cache')
const REQUIREMENTS = join(BUNDLE, 'requirements.lock')

const SEARXNG = {
  commit: '368baa340d87428a4a30077b2b0531032906b811',
  tag: '2026.11.19+368baa340',
  url: 'https://codeload.github.com/searxng/searxng/tar.gz/368baa340d87428a4a30077b2b0531032906b811',
  sha256: 'b028a9c39751d342336e25e3956bf2ba1cc4c3bf171a54e3af62307b521ce30d',
  size: 6_741_953
}

const PYTHON_RELEASE = '20261110'
const PYTHON_VERSION = '3.12.16'

/** python-build-standalone `install_only_stripped` assets for each host we ship. */
const RUNTIMES = {
  'win32-x64': {
    asset: `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz`,
    sha256: '355ee61b8207b91574491b1c6dc9b0ebb4408fc56bfafe498f3ef439314b52dc',
    size: 22_365_213
  },
  'darwin-arm64': {
    asset: `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE}-aarch64-apple-darwin-install_only_stripped.tar.gz`,
    sha256: '2f11b8aa3726bdbd87dd9eb76568412faddf4f47e26913fa45d6a2e424972acd',
    size: 25_237_581
  },
  'darwin-x64': {
    asset: `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE}-x86_64-apple-darwin-install_only_stripped.tar.gz`,
    sha256: 'b78a4c479f1964ec484880bee567568266f68da102269fb93a05fe8716b45f91',
    size: 24_957_926
  },
  'linux-x64': {
    asset: `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`,
    sha256: '6a9e62dad033790aef722dbd370e0ce76ce17b73627ba3ae679f537049350b39',
    size: 34_709_145
  },
  'linux-arm64': {
    asset: `cpython-${PYTHON_VERSION}+${PYTHON_RELEASE}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz`,
    sha256: 'b6a41defec4975d94b4ff1950236e7383e5c02ba40ea48c9ec33c66087a35aab',
    size: 29_440_910
  }
}

/** Top-level source directories that are not used at runtime. */
const PRUNE = [
  '.devcontainer',
  '.github',
  '.helix',
  '.vscode',
  'client',
  'container',
  'docs',
  'searxng_extra',
  'tests',
  'utils'
]

const args = new Set(process.argv.slice(2))
const FORCE = args.has('--force')
const CHECK_ONLY = args.has('--check')
if (args.has('--help') || args.has('-h')) {
  console.log('Usage: node scripts/prepare-search.mjs [--check] [--force]')
  process.exit(0)
}

const hostKey = `${process.platform}-${process.arch}`
const runtime = RUNTIMES[hostKey]
if (!runtime) {
  fail(`No bundled SearXNG runtime is defined for ${hostKey}. Supported: ${Object.keys(RUNTIMES).join(', ')}.`)
}

function log(message) {
  console.log(`[search] ${message}`)
}

function fail(message) {
  console.error(`[search] ${message}`)
  process.exit(1)
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} kB`
}

async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function sizeOf(path) {
  let total = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += await sizeOf(child)
    else if (entry.isFile()) total += (await stat(child)).size
  }
  return total
}

async function download(url, destination, expected) {
  try {
    const existing = await stat(destination)
    if (existing.size === expected.size && (await sha256File(destination)) === expected.sha256) {
      log(`Using cached ${destination.split(/[\\/]/).pop()} (${formatBytes(existing.size)})`)
      return
    }
  } catch {
    // Missing cache entry; download below.
  }
  await mkdir(dirname(destination), { recursive: true })
  log(`Downloading ${url}`)
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Roar-build/1.0' },
    signal: AbortSignal.timeout(10 * 60_000)
  })
  if (!response.ok) fail(`Download failed: ${response.status} ${response.statusText} for ${url}`)
  if (!response.body) fail(`Download returned no body for ${url}`)
  const partial = `${destination}.part`
  const hash = createHash('sha256')
  let size = 0
  const sink = createWriteStream(partial)
  const { Readable } = await import('node:stream')
  await pipeline(
    Readable.fromWeb(response.body),
    async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk)
        size += chunk.length
        yield chunk
      }
    },
    sink
  )
  const digest = hash.digest('hex')
  if (size !== expected.size) fail(`Size mismatch for ${url}: expected ${expected.size}, got ${size}`)
  if (digest !== expected.sha256) fail(`Checksum mismatch for ${url}: expected ${expected.sha256}, got ${digest}`)
  await rename(partial, destination)
  log(`Downloaded ${formatBytes(size)} (sha256 ${digest.slice(0, 16)}…)`)
}

function run(command, argv, options = {}) {
  const child = spawn(command, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options })
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    stdout += chunk
    if (options.echo) process.stdout.write(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    stderr += chunk
    if (options.echo) process.stderr.write(chunk)
  })
  const done = new Promise((resolvePromise) => {
    child.on('error', (error) => resolvePromise({ code: -1, stdout, stderr, error }))
    child.on('exit', (code, signal) => resolvePromise({ code: code ?? -1, signal, stdout, stderr }))
  })
  return done
}

async function requireTar() {
  const probe = await run('tar', ['--version'])
  if (probe.code !== 0) fail('The system `tar` command is required to unpack the pinned archives.')
}

async function extract(archive, destination, excludeNames = []) {
  await mkdir(destination, { recursive: true })
  // GNU tar treats "C:\..." as a remote host, so hand tar relative,
  // forward-slash paths resolved against the bundle directory.
  const posix = (path) => relative(BUNDLE, path).split(sep).join('/')
  const excludes = excludeNames.map((name) => `--exclude=${name}`)
  const result = await run(
    'tar',
    ['-xzf', posix(archive), '-C', posix(destination), '--strip-components=1', ...excludes],
    { cwd: BUNDLE }
  )
  if (result.code !== 0) fail(`tar failed for ${archive}: ${result.stderr.trim() || result.error?.message || result.code}`)
}

/** The interpreter inside the bundled runtime. */
function bundledPython(root) {
  return process.platform === 'win32' ? join(root, 'python.exe') : join(root, 'bin', 'python3')
}

function runtimeEnv() {
  // A clean environment: no inherited PYTHONPATH/PYTHONHOME, and a private
  // temporary directory so build-time file writes never leak elsewhere.
  const env = { ...process.env }
  for (const key of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONUSERBASE']) delete env[key]
  env.PYTHONUTF8 = '1'
  env.PYTHONDONTWRITEBYTECODE = '1'
  env.PIP_DISABLE_PIP_VERSION_CHECK = '1'
  return env
}

async function installSite(python, site) {
  await mkdir(site, { recursive: true })
  log('Installing pinned wheels with hash verification…')
  const result = await run(
    python,
    [
      '-m',
      'pip',
      'install',
      '--no-input',
      '--no-cache-dir',
      '--no-compile',
      '--no-warn-script-location',
      '--require-hashes',
      '--no-deps',
      '--only-binary=:all:',
      '--target',
      site,
      '-r',
      REQUIREMENTS
    ],
    { env: runtimeEnv(), echo: true }
  )
  if (result.code !== 0) fail(`pip install failed: ${result.stderr.trim() || result.code}`)
}

async function writeVersionFrozen(app) {
  const version = SEARXNG.tag
  const source = [
    '# SPDX-License-Identifier: AGPL-3.0-or-later',
    '# Generated by Roar at build time: SearXNG must not shell out to git.',
    '',
    `VERSION_STRING = "${version}"`,
    `VERSION_TAG = "${version}"`,
    `DOCKER_TAG = "${version.replace('+', '-')}"`,
    'GIT_URL = "https://github.com/searxng/searxng"',
    'GIT_BRANCH = "master"',
    ''
  ].join('\n')
  await writeFile(join(app, 'searx', 'version_frozen.py'), source, 'utf8')
}

async function pruneApp(app) {
  for (const name of PRUNE) await rm(join(app, name), { recursive: true, force: true })
  // Byte-code from the build host is noise and can be stale after upgrades.
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__pycache__') await rm(path, { recursive: true, force: true })
        else await walk(path)
      } else if (entry.name.endsWith('.pyc')) {
        await rm(path, { force: true })
      }
    }
  }
  await walk(app)
}

async function checkBundle(bundleRoot) {
  const python = bundledPython(join(bundleRoot, 'python'))
  const verify = await mkdtemp(join(STAGING, 'verify-'))
  try {
    const settings = join(verify, 'settings.yml')
    const secret = createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex')
    await writeFile(settings, renderVerificationSettings(secret), 'utf8')
    await cp(join(bundleRoot, 'app', 'searx', 'limiter.toml'), join(verify, 'limiter.toml'))
    const result = await run(python, ['-s', '-P', join(bundleRoot, 'runner.py'), '--check'], {
      env: {
        ...runtimeEnv(),
        SEARXNG_SETTINGS_PATH: settings,
        SEARXNG_DISABLE_ETC_SETTINGS: '1',
        TEMP: verify,
        TMP: verify,
        TMPDIR: verify
      },
      cwd: verify
    })
    const line = result.stdout.split(/\r?\n/).find((entry) => entry.startsWith('ROAR-SEARXNG-CHECK '))
    if (result.code !== 0 || !line) {
      fail(`The bundled service failed its startup check.\n${result.stderr.trim() || result.stdout.trim() || result.code}`)
    }
    const payload = JSON.parse(line.slice('ROAR-SEARXNG-CHECK '.length))
    if (!payload.engines || payload.engines.length === 0) fail('SearXNG started but registered no search engines.')
    if (!payload.formats?.includes('json')) fail('SearXNG did not enable the JSON output format.')
    return payload
  } finally {
    await rm(verify, { recursive: true, force: true })
  }
}

/**
 * The configuration used only to validate a fresh build.  It mirrors the
 * production generator in `src/main/search/settings.ts`; the integration test
 * exercises that real generator end to end.
 */
function renderVerificationSettings(secretKey) {
  return `use_default_settings:
  engines:
    remove:
      - ahmia
      - torch
      - wikipedia
      - wikidata
      - openstreetmap

general:
  instance_name: "Roar"
  contact_url: false
  enable_metrics: false

search:
  formats:
    - html
    - json

server:
  secret_key: "${secretKey}"
  limiter: false
  public_instance: false
  image_proxy: false
  bind_address: "127.0.0.1"

outgoing:
  user_agent: "Roar/1.0 (desktop research agent)"
  request_timeout: 6.0
`
}

async function readManifest() {
  try {
    return JSON.parse(await readFile(join(BUNDLE, 'manifest.json'), 'utf8'))
  } catch {
    return null
  }
}

async function installDirectory(staged, target) {
  const backup = `${target}.previous`
  await rm(backup, { recursive: true, force: true })
  let hadPrevious = false
  try {
    await rename(target, backup)
    hadPrevious = true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    await rename(staged, target)
  } catch (error) {
    if (hadPrevious) await rename(backup, target).catch(() => undefined)
    throw error
  }
  if (hadPrevious) await rm(backup, { recursive: true, force: true })
}

async function prepare() {
  await requireTar()
  await mkdir(STAGING, { recursive: true })
  await mkdir(CACHE, { recursive: true })

  const searxngArchive = join(CACHE, 'searxng.tar.gz')
  const pythonArchive = join(CACHE, runtime.asset)
  await download(SEARXNG.url, searxngArchive, SEARXNG)
  await download(`https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_RELEASE}/${runtime.asset}`, pythonArchive, runtime)

  const app = join(STAGING, 'app')
  const python = join(STAGING, 'python')
  const site = join(STAGING, 'site')
  await rm(app, { recursive: true, force: true })
  await rm(python, { recursive: true, force: true })
  await rm(site, { recursive: true, force: true })

  log(`Unpacking SearXNG ${SEARXNG.tag}`)
  await extract(searxngArchive, app, PRUNE)
  log(`Unpacking CPython ${PYTHON_VERSION} (${hostKey})`)
  await extract(pythonArchive, python)
  if (process.platform !== 'win32') {
    await chmod(bundledPython(python), 0o755).catch(() => undefined)
  }

  await installSite(bundledPython(python), site)
  await writeVersionFrozen(app)
  await pruneApp(app)

  log('Staging runner and license notice')
  for (const file of ['runner.py', 'NOTICE.md']) await cp(join(BUNDLE, file), join(STAGING, file))
  await cp(join(BUNDLE, 'shim'), join(STAGING, 'shim'), { recursive: true })
  await cp(join(app, 'LICENSE'), join(STAGING, 'LICENSE'), { force: true })

  log('Validating the staged service (configuration, engines, JSON format)')
  const payload = await checkBundle(STAGING)

  const manifest = {
    schema: 2,
    preparedAt: new Date().toISOString(),
    host: hostKey,
    searxng: { commit: SEARXNG.commit, version: SEARXNG.tag, sha256: SEARXNG.sha256 },
    python: { version: PYTHON_VERSION, release: PYTHON_RELEASE, asset: runtime.asset, sha256: runtime.sha256 },
    requirements: { file: 'requirements.lock', sha256: await sha256File(REQUIREMENTS) },
    engines: payload.engines.length,
    formats: payload.formats
  }
  await writeFile(join(STAGING, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  for (const name of ['app', 'python', 'site']) await installDirectory(join(STAGING, name), join(BUNDLE, name))
  for (const name of ['runner.py', 'shim', 'NOTICE.md', 'LICENSE', 'manifest.json']) {
    await rm(join(BUNDLE, name), { recursive: true, force: true })
    await rename(join(STAGING, name), join(BUNDLE, name))
  }
  await rm(STAGING, { recursive: true, force: true })

  const bytes = await sizeOf(join(BUNDLE, 'app')) + await sizeOf(join(BUNDLE, 'python')) + await sizeOf(join(BUNDLE, 'site'))
  log(`Bundle ready: ${payload.engines.length} engines, ${formatBytes(bytes)} unpacked`)
  log(`Location: ${BUNDLE}`)
}

async function verifyExisting() {
  const manifest = await readManifest()
  if (!manifest) fail('No manifest.json found. Run `npm run search:prepare` first.')
  for (const name of ['app', 'python', 'site', 'runner.py', 'shim']) {
    const info = await stat(join(BUNDLE, name)).catch(() => null)
    if (!info) fail(`The bundle is incomplete (${name} is missing). Run \`npm run search:prepare\`.`)
  }
  await mkdir(STAGING, { recursive: true })
  const payload = await checkBundle(BUNDLE)
  log(`Bundle verified: SearXNG ${manifest.searxng.version}, ${payload.engines.length} engines, formats ${payload.formats.join(', ')}`)
}

async function main() {
  if (CHECK_ONLY) {
    await verifyExisting()
    return
  }
  const manifest = await readManifest()
  const requirementsSha = await sha256File(REQUIREMENTS).catch(() => null)
  const expectedReady =
    manifest &&
    manifest.schema === 2 &&
    manifest.host === hostKey &&
    manifest.searxng?.commit === SEARXNG.commit &&
    manifest.python?.sha256 === runtime.sha256 &&
    // A changed wheel set must force a reinstall, not silently reuse the old one.
    requirementsSha !== null &&
    manifest.requirements?.sha256 === requirementsSha
  if (expectedReady && !FORCE) {
    log(`Bundle already built for ${hostKey} (SearXNG ${manifest.searxng.version}). Use --force to rebuild.`)
    return
  }
  if (manifest?.host === hostKey && manifest.requirements?.sha256 && manifest.requirements.sha256 !== requirementsSha) {
    log('requirements.lock changed since the bundle was built; rebuilding.')
  }
  await prepare()
}

main().catch((error) => {
  console.error('[search] Preparation failed:', error)
  process.exit(1)
})
