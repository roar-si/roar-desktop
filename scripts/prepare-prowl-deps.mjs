#!/usr/bin/env node
/**
 * Stages the third-party Windows binaries the daemon loads at runtime.
 *
 *   npm run prowl:deps            # download (or reuse) the pinned binaries
 *   npm run prowl:deps -- --check # validate a staged set only
 *   npm run prowl:deps -- --force # download again even when it is valid
 *
 * Why this exists instead of committing the files: the repository holds source
 * only, and both of these vendors distribute signed binaries that must not be
 * re-signed or rebuilt. The decision record (`native/prowl/docs/third-party.md`)
 * explains the licensing basis; this script is its enforcement. Every archive
 * is pinned to a version, a size and a SHA-256, every extracted file is pinned
 * again, and any mismatch exits non-zero. It never falls back to a newer
 * release. An artifact that is simply unavailable is treated by the kind of
 * build: development warns and carries on without it (the affected capability
 * reports its absence at run time), while a release build — ROAR_RELEASE=1, as
 * the packaging workflow sets — requires every pinned dependency and fails.
 *
 * Prerequisite for Wintun: the Go binding loads `wintun.dll` from the
 * directory of the executable that uses it, so the staged DLL is copied next to
 * `roar-prowl.exe` by the installer, not loaded from `resources/`.
 *
 * Dependency-free (Node 22+), like `prepare-embeddings.mjs`.
 */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile, copyFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const RESOURCES = resolve(HERE, '..', 'resources', 'prowl')
const CACHE = join(RESOURCES, '.cache')
const STAGE = join(RESOURCES, 'win')

/**
 * Wintun. Source is GPL-2.0, but the signed prebuilt DLLs are distributed
 * under the "Wintun Prebuilt Binaries License", which permits shipping an
 * unmodified DLL alongside software that uses only the `wintun.h` API. The
 * daemon uses `golang.zx2c4.com/wintun`, which resolves the exports the header
 * declares and nothing else. See third-party.md §1.
 */
const WINTUN = {
  name: 'wintun',
  version: '0.14.1',
  // The page at wintun.net publishes this hash for the archive.
  url: 'https://www.wintun.net/builds/wintun-0.14.1.zip',
  archive: { size: 750_540, sha256: '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51' },
  files: [
    // The DLL the daemon and the installer's service use. AMD64 only: the
    // Windows target is x64.
    { from: 'wintun/bin/amd64/wintun.dll', to: 'wintun.dll', size: 427_552, sha256: 'e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce' },
    // The header the Permitted API is defined by; kept as the licence's
    // definition of what "the API" means, and for the C-level contract.
    { from: 'wintun/include/wintun.h', to: 'wintun.h', size: 10_362, sha256: '510a5984fbf73efd21a61ada60edfe05e1a38a77c8c47f6d62e0ab1cdbdd460f' },
    // The vendor licence text, shipped verbatim.
    { from: 'wintun/LICENSE.txt', to: 'WINTUN-LICENSE.txt', size: 5_431, sha256: '183adac21e7d96c508c8fd34d394b7b6708bc81564ad1bad61ab66143a008cd2' }
  ]
}

/**
 * WinDivert. LGPL-3.0 (or GPL-2.0, at the distributor's choice; this project
 * takes LGPL-3.0). The driver is loaded by the DLL, both unmodified, neither
 * linked into our executable. See third-party.md §2.
 */
const WINDIVERT = {
  name: 'windivert',
  version: '2.2.2-A',
  url: 'https://github.com/basil00/WinDivert/releases/download/v2.2.2/WinDivert-2.2.2-A.zip',
  archive: { size: 405_137, sha256: '63cb41763bb4b20f600b6de04e991a9c2be73279e317d4d82f237b150c5f3f15' },
  files: [
    { from: 'WinDivert-2.2.2-A/x64/WinDivert.dll', to: 'WinDivert.dll', size: 47_616, sha256: 'c1e060ee19444a259b2162f8af0f3fe8c4428a1c6f694dce20de194ac8d7d9a2' },
    { from: 'WinDivert-2.2.2-A/x64/WinDivert64.sys', to: 'WinDivert64.sys', size: 94_144, sha256: '8da085332782708d8767bcace5327a6ec7283c17cfb85e40b03cd2323a90ddc2' },
    { from: 'WinDivert-2.2.2-A/include/windivert.h', to: 'windivert.h', size: 20_041, sha256: '5017a1768c1592fd664c0c2d3d2d30f81fad4ab98d322b1914c6f0a33fcacdf9' },
    { from: 'WinDivert-2.2.2-A/LICENSE', to: 'WINDIVERT-LICENSE.txt', size: 61_349, sha256: '14a0cb5214d536e4fdae6aa3f5696f981eeda106cd026e9794bba489ee79d628' }
  ],
  // LGPLv3 requires a corresponding-source offer. The tarball is downloaded
  // into the cache (never staged into the installer payload) so the offer can
  // name an artifact this build has itself verified.
  sources: [
    {
      url: 'https://github.com/basil00/WinDivert/archive/refs/tags/v2.2.2.tar.gz',
      cache: 'windivert-2.2.2.tar.gz',
      size: 164_606,
      sha256: '300c1b14e08652e0f8647bf06e9b212f924af76cb2459bd0f88da481c9b08336'
    }
  ]
}

const PACKAGES = [WINTUN, WINDIVERT]
const MANIFEST = join(RESOURCES, 'manifest.json')

const args = new Set(process.argv.slice(2))
const FORCE = args.has('--force')
const CHECK_ONLY = args.has('--check')
if (args.has('--help') || args.has('-h')) {
  console.log('Usage: node scripts/prepare-prowl-deps.mjs [--check] [--force]')
  process.exit(0)
}
for (const arg of args) {
  if (!['--check', '--force', '--help', '-h'].includes(arg)) {
    console.error(`[prowl-deps] Unknown argument: ${arg}`)
    process.exit(1)
  }
}

// A release build must ship every dependency it documents: there, a missing
// prerequisite fails the build. Development keeps the warning-and-continue
// policy — the app still runs, and whatever needed the absent files reports
// that at run time. Corruption and pin mismatches are fatal in both kinds.
const RELEASE = (process.env.ROAR_RELEASE ?? '').trim() === '1'

function log(message) {
  console.log(`[prowl-deps] ${message}`)
}

function warn(message) {
  console.warn(`[prowl-deps] warning: ${message}`)
}

function fail(message) {
  console.error(`[prowl-deps] ${message}`)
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

/** Whether `path` holds exactly the expected bytes. */
async function matches(path, expected) {
  try {
    const info = await stat(path)
    return info.size === expected.size && (await sha256File(path)) === expected.sha256
  } catch {
    return false
  }
}

async function download(url, destination, expected) {
  if (await matches(destination, expected)) {
    log(`Using cached ${destination.split(/[\\/]/).pop()} (${formatBytes(expected.size)})`)
    return true
  }
  await mkdir(dirname(destination), { recursive: true })
  log(`Downloading ${url}`)
  // An unreachable source is a missing prerequisite, not a broken build: warn,
  // say exactly what is unavailable and what its absence costs, and let the
  // caller carry on. This is deliberately different from a checksum or size
  // mismatch below, which is a corrupted artifact and remains fatal — shipping
  // bytes that are not the pinned ones is a defect, whereas shipping without an
  // optional download is a stated limitation.
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': 'Roar-build/1.0' },
      signal: AbortSignal.timeout(10 * 60_000)
    })
  } catch (error) {
    warn(`The pinned artifact could not be reached: ${url} (${error?.cause?.message ?? error?.message ?? error}). The build continues without it.`)
    return false
  }
  if (!response.ok) {
    warn(`Download failed: ${response.status} ${response.statusText} for ${url}. The build continues without it.`)
    return false
  }
  if (!response.body) {
    warn(`Download returned no body for ${url}. The build continues without it.`)
    return false
  }
  const partial = `${destination}.part`
  const hash = createHash('sha256')
  let size = 0
  await pipeline(
    Readable.fromWeb(response.body),
    async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk)
        size += chunk.length
        yield chunk
      }
    },
    createWriteStream(partial)
  )
  const digest = hash.digest('hex')
  if (size !== expected.size) fail(`Size mismatch for ${url}: expected ${expected.size}, got ${size}`)
  if (digest !== expected.sha256) fail(`Checksum mismatch for ${url}: expected ${expected.sha256}, got ${digest}`)
  await rename(partial, destination)
  log(`Downloaded ${formatBytes(size)} (sha256 ${digest.slice(0, 16)}…)`)
  return true
}

/**
 * Reads one entry out of a ZIP archive. The archives here are small and use
 * stored or deflated entries; a full ZIP implementation is unnecessary, and
 * pulling in a dependency for it would be worse than the twenty lines below.
 */
function readZipEntry(archive, entryName) {
  // Locate the End of Central Directory record.
  let eocd = -1
  for (let index = archive.length - 22; index >= Math.max(0, archive.length - 65_557); index--) {
    if (archive.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) throw new Error('the archive has no end-of-central-directory record')
  const entries = archive.readUInt16LE(eocd + 10)
  let offset = archive.readUInt32LE(eocd + 16)
  for (let index = 0; index < entries; index++) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw new Error('a central-directory entry is malformed')
    const method = archive.readUInt16LE(offset + 10)
    const compressedSize = archive.readUInt32LE(offset + 20)
    const uncompressedSize = archive.readUInt32LE(offset + 24)
    const nameLength = archive.readUInt16LE(offset + 28)
    const extraLength = archive.readUInt16LE(offset + 30)
    const commentLength = archive.readUInt16LE(offset + 32)
    const localOffset = archive.readUInt32LE(offset + 42)
    const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength)
    if (name === entryName) {
      // The local header's name and extra lengths can differ from the central
      // directory's, so the data offset must be computed from the local header.
      if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`the local header for ${entryName} is malformed`)
      const localNameLength = archive.readUInt16LE(localOffset + 26)
      const localExtraLength = archive.readUInt16LE(localOffset + 28)
      const start = localOffset + 30 + localNameLength + localExtraLength
      const data = archive.subarray(start, start + compressedSize)
      if (method === 0) return data
      if (method === 8) {
        const inflated = inflateRawSync(data)
        if (inflated.length !== uncompressedSize) throw new Error(`${entryName} inflated to ${inflated.length} bytes, expected ${uncompressedSize}`)
        return inflated
      }
      throw new Error(`${entryName} uses compression method ${method}, which is not supported`)
    }
    offset += 46 + nameLength + extraLength + commentLength
  }
  throw new Error(`the archive does not contain ${entryName}`)
}

/** Every staged file with its expected size and checksum. */
function stagedFiles() {
  return PACKAGES.flatMap((pkg) => pkg.files.map((file) => ({ ...file, target: join(STAGE, file.to) })))
}

/** Every verified source archive in the cache, with the name it is cached under. */
function sourceFiles() {
  return PACKAGES.flatMap((pkg) => (pkg.sources ?? []).map((source) => ({ ...source, path: join(CACHE, source.cache) })))
}

/** Whether `path` exists at all, separately from whether its bytes are right. */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Inspects the staged set and classifies what it finds. The distinction matters:
 *
 *   - `missing` is a prerequisite that is not present (no archive, no staged
 *     file, no manifest). In development that is a warning and the build
 *     proceeds; the affected capability reports its absence at run time. A
 *     release build (ROAR_RELEASE=1) requires every pinned dependency, so the
 *     same missing set is fatal there.
 *   - `corrupt` is a file that is present but is not the pinned bytes. That is a
 *     defect, not a missing prerequisite, and stays fatal: shipping bytes that
 *     are not the audited artifact would defeat the pinning entirely.
 */
async function check() {
  const missing = []
  const corrupt = []

  let manifest = null
  try {
    manifest = JSON.parse(await readFile(MANIFEST, 'utf8'))
  } catch {
    missing.push('manifest.json')
  }

  for (const pkg of PACKAGES) {
    if (!manifest) continue
    const recorded = manifest.packages?.[pkg.name]
    // A manifest that does not describe this pin is stale, not tampered with:
    // it needs re-staging, which is a missing prerequisite in the same sense.
    if (recorded?.version !== pkg.version || recorded?.archiveSha256 !== pkg.archive.sha256) {
      missing.push(`${pkg.name}@${pkg.version} (the manifest records ${recorded?.version ?? 'nothing'})`)
    }
  }

  for (const file of stagedFiles()) {
    if (!(await exists(file.target))) missing.push(file.to)
    else if (!(await matches(file.target, file))) corrupt.push(file.to)
  }
  for (const source of sourceFiles()) {
    if (!(await exists(source.path))) missing.push(source.cache)
    else if (!(await matches(source.path, source))) corrupt.push(source.cache)
  }

  return { ok: missing.length === 0 && corrupt.length === 0, missing, corrupt }
}

/** Renders a check result as one line, for a log or a warning. */
function describe(status) {
  const parts = []
  if (status.missing.length) parts.push(`missing: ${status.missing.join(', ')}`)
  if (status.corrupt.length) parts.push(`corrupt: ${status.corrupt.join(', ')}`)
  return parts.join('; ')
}

async function main() {
  const status = await check()

  // Corruption is always fatal, in either mode: these bytes are not the audited
  // ones, and no policy makes shipping them acceptable.
  if (status.corrupt.length) {
    fail(`The staged third-party files do not match their pinned checksums: ${status.corrupt.join(', ')}. Run npm run prowl:deps to re-fetch them.`)
  }

  if (CHECK_ONLY) {
    // --check is the Windows packaging gate. A missing set here warns loudly
    // and succeeds in development: the app still ships and runs, and the
    // capability that needs them reports its absence rather than the build
    // failing. A release build requires every pinned dependency, so the same
    // missing set is fatal there.
    if (status.missing.length) {
      const detail = `The Windows dependencies are not fully staged: ${status.missing.join(', ')}.`
      if (RELEASE) fail(`${detail} A release requires every pinned dependency; run npm run prowl:deps to stage them.`)
      warn(`${detail} The build continues; anything that needs them will report its absence at run time. Run npm run prowl:deps to stage them.`)
      return
    }
    log(`The Windows dependencies are staged and verified in ${STAGE}.`)
    return
  }
  if (status.ok && !FORCE) {
    log(`The Windows dependencies are up to date (${PACKAGES.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ')}).`)
    return
  }
  if (!status.ok) log(`Staging the dependencies: ${describe(status)}.`)

  for (const pkg of PACKAGES) {
    const archivePath = join(CACHE, `${pkg.name}-${pkg.version}.zip`)
    if (!(await download(pkg.url, archivePath, pkg.archive))) {
      // The archive could not be fetched. The files this package would stage are
      // simply absent; the daemon falls back to the platform's own facilities for
      // whatever the package provides (on Windows, Wintun's DNS/tunnel helper is
      // the one-loss case, and the app still runs). Development warns once per
      // package and goes on rather than aborting the whole staging run; a
      // release build cannot ship with the gap, so it fails here.
      const reason = `${pkg.name}@${pkg.version}: its archive is unavailable.`
      if (RELEASE) fail(`${reason} A release requires every pinned dependency.`)
      warn(`Skipping ${reason} The build continues; anything that depends on it will report its absence at run time rather than failing the build.`)
      continue
    }
    const archive = await readFile(archivePath)
    const digest = createHash('sha256').update(archive).digest('hex')
    if (digest !== pkg.archive.sha256) fail(`The cached archive for ${pkg.name} changed on disk`)
    // Extract into a staging directory, then swap it in, so a failed run never
    // leaves a half-written set behind.
    const staging = join(RESOURCES, `.staging-${pkg.name}`)
    await rm(staging, { recursive: true, force: true })
    await mkdir(staging, { recursive: true })
    for (const file of pkg.files) {
      const data = readZipEntry(archive, file.from)
      const hash = createHash('sha256').update(data).digest('hex')
      if (data.length !== file.size) fail(`${pkg.name}: ${file.from} is ${data.length} bytes, expected ${file.size}`)
      if (hash !== file.sha256) fail(`${pkg.name}: ${file.from} has sha256 ${hash}, expected ${file.sha256}`)
      await writeFile(join(staging, file.to), data)
    }
    await mkdir(STAGE, { recursive: true })
    for (const file of pkg.files) await copyFile(join(staging, file.to), join(STAGE, file.to))
    await rm(staging, { recursive: true, force: true })
    log(`Staged ${pkg.name}@${pkg.version} (${pkg.files.length} files)`)

    // The LGPL corresponding-source offer names a tarball this build has
    // verified; it is cached, not added to the installer payload.
    for (const source of pkg.sources ?? []) {
      await download(source.url, join(CACHE, source.cache), source)
      log(`Cached the corresponding source ${source.cache} (${formatBytes(source.size)})`)
    }
  }

  await writeFile(
    MANIFEST,
    `${JSON.stringify(
      {
        note: 'Generated by scripts/prepare-prowl-deps.mjs. Third-party binaries are staged here, never committed. See native/prowl/docs/third-party.md.',
        packages: Object.fromEntries(
          PACKAGES.map((pkg) => [
            pkg.name,
            {
              version: pkg.version,
              url: pkg.url,
              archiveSize: pkg.archive.size,
              archiveSha256: pkg.archive.sha256,
              files: pkg.files.map((file) => ({ name: file.to, size: file.size, sha256: file.sha256 })),
              sources: (pkg.sources ?? []).map((source) => ({ url: source.url, cachedAs: source.cache, size: source.size, sha256: source.sha256 }))
            }
          ])
        )
      },
      null,
      2
    )}\n`
  )

  const verified = await check()
  if (verified.corrupt.length) {
    fail(`The dependencies did not verify after staging: ${verified.corrupt.join(', ')} did not match their pins.`)
  }
  const total = stagedFiles().reduce((sum, file) => sum + file.size, 0)
  if (verified.missing.length) {
    const detail = `after staging, these are still missing: ${verified.missing.join(', ')}.`
    if (RELEASE) fail(`${detail} A release requires every pinned dependency.`)
    warn(`Staged the files that were available, but ${detail} Their archives could not be fetched from the pinned sources. Everything else is in place and the build continues.`)
    return
  }
  log(`Staged ${formatBytes(total)} of third-party binaries in ${STAGE}`)
}

await main()
