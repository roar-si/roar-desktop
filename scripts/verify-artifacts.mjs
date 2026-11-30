#!/usr/bin/env node
/**
 * Verifies the signatures on the packaged artifacts in dist/.
 *
 *   node scripts/verify-artifacts.mjs [--require-signed] [--thumbprint X] [--team-id T] [--require-notarized] [--gpg-key K]
 *
 * What is checked, per platform:
 *
 *   Windows  the installer, Roar.exe and roar-prowl.exe carry a valid
 *            Authenticode signature (by --thumbprint, when given); wintun.dll
 *            and the WinDivert files keep their vendor's signature and were
 *            not re-signed with ours (docs/third-party.md §1–2); and every
 *            Wintun/WinDivert file the package requires for its target
 *            architecture is present — a missing one fails the run whether or
 *            not signatures are required.
 *   macOS    Roar.app passes `codesign --verify --deep --strict`, the helper
 *            inside it is signed by the same identity with the hardened
 *            runtime, and the .pkg carries an installer signature; with
 *            --require-notarized, the app and the pkg have stapled tickets.
 *   Linux    every .asc verifies against its artifact, and SHA256SUMS matches.
 *
 * Without --require-signed an unsigned artifact is reported, not failed:
 * signing is optional (docs/release-secrets.md). With it, anything unsigned
 * or invalid fails, which is how a signed release proves itself in CI.
 * Writes artifact-verification.json beside the artifacts.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
const dist = resolve(value('--dist') ?? 'dist')
const requireSigned = flag('--require-signed')
const thumbprint = value('--thumbprint')?.replace(/\s+/g, '').toUpperCase()
const teamId = value('--team-id')
const results = []
let failures = 0

function record(name, ok, detail, essential = true, required = false) {
  results.push({ name, ok, detail })
  const mark = ok ? 'ok  ' : required || (essential && requireSigned) ? 'FAIL' : 'warn'
  if (!ok && (required || (essential && requireSigned))) failures++
  console.log(`[verify] ${mark} ${name}: ${detail}`)
}

function run(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8' })
  return { code: result.status ?? -1, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

/**
 * The architecture the packaged Roar.exe targets, from its PE machine type:
 * ia32, arm64 or x64, or null when the executable is absent or unreadable.
 * The WinDivert driver file is named for that target, so it decides which
 * vendor files the package must carry.
 */
function targetArchitecture(exe) {
  try {
    const image = readFileSync(exe)
    if (image.length < 0x40 || image.readUInt16LE(0) !== 0x5a4d) return null
    const peOffset = image.readUInt32LE(0x3c)
    if (peOffset + 6 > image.length || image.readUInt32LE(peOffset) !== 0x00004550) return null
    const machine = image.readUInt16LE(peOffset + 4)
    if (machine === 0x014c) return 'ia32'
    if (machine === 0xaa64) return 'arm64'
    if (machine === 0x8664) return 'x64'
    return null
  } catch {
    return null
  }
}

/** The vendor files the package must carry for its target architecture. */
function requiredVendorFiles(arch) {
  return ['wintun.dll', 'WinDivert.dll', arch === 'ia32' ? 'WinDivert32.sys' : 'WinDivert64.sys']
}

function windows() {
  const installer = readdirSync(dist).find((name) => /^Roar-Setup-.*\.exe$/.test(name))
  const unpacked = join(dist, 'win-unpacked')
  const ours = [
    installer ? join(dist, installer) : null,
    join(unpacked, 'Roar.exe'),
    join(unpacked, 'resources', 'prowl', 'roar-prowl.exe')
  ].filter(Boolean)
  const arch = targetArchitecture(join(unpacked, 'Roar.exe'))
  const vendorNames = requiredVendorFiles(arch)
  const vendor = vendorNames.map((name) => join(unpacked, 'resources', 'prowl', name))
  console.log(`[verify] win-unpacked targets ${arch ?? 'x64 (the build target; Roar.exe unreadable)'}; requiring ${vendorNames.join(', ')}`)
  const inspect = (path) => {
    const script = `$s = Get-AuthenticodeSignature -LiteralPath '${path.replace(/'/g, "''")}'; [pscustomobject]@{ Status = [string]$s.Status; Thumbprint = $s.SignerCertificate.Thumbprint; Subject = $s.SignerCertificate.Subject } | ConvertTo-Json -Compress`
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])
    try {
      return JSON.parse(result.out)
    } catch {
      return { Status: 'Unreadable', Thumbprint: null, Subject: result.out }
    }
  }
  if (!installer) record('installer', false, 'no "Roar-Setup-*.exe" in dist/')
  for (const path of ours) {
    if (!existsSync(path)) {
      record(path, false, 'missing')
      continue
    }
    const signature = inspect(path)
    const valid = signature.Status === 'Valid'
    const bySigner = !thumbprint || signature.Thumbprint === thumbprint
    record(path, valid && bySigner, valid ? `signed by ${signature.Subject} (${signature.Thumbprint})${bySigner ? '' : `, expected ${thumbprint}`}` : `not validly signed (${signature.Status})`)
  }
  for (const path of vendor) {
    if (!existsSync(path)) {
      record(path, false, 'missing: the package requires it for this target architecture', true, true)
      continue
    }
    const signature = inspect(path)
    const notOurs = !thumbprint || signature.Thumbprint !== thumbprint
    record(path, signature.Thumbprint !== null && notOurs, signature.Thumbprint ? `vendor signature ${signature.Subject} (${signature.Status})${notOurs ? '' : ' — re-signed with Roar’s identity'}` : 'carries no vendor signature', true)
  }
}

function mac() {
  const app = readdirSync(dist)
    .filter((name) => name.startsWith('mac'))
    .map((dir) => join(dist, dir, 'Roar.app'))
    .find((path) => existsSync(path))
  if (!app) return record('Roar.app', false, 'no Roar.app under dist/mac*')
  const deep = run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])
  record('Roar.app', deep.code === 0, deep.code === 0 ? 'codesign --verify --deep --strict passes' : deep.out)
  const helper = join(app, 'Contents', 'Resources', 'prowl', 'roar-prowl')
  const details = run('codesign', ['-dvvv', helper])
  const appDetails = run('codesign', ['-dvvv', app])
  const authority = (text) => /Authority=([^\n]+)/.exec(text)?.[1] ?? null
  const team = (text) => /TeamIdentifier=([^\n]+)/.exec(text)?.[1]?.trim() ?? null
  const hardened = /flags=0x[0-9a-f]*\(.*runtime.*\)/.test(details.out)
  const sameSigner = authority(details.out) !== null && authority(details.out) === authority(appDetails.out)
  record('the helper inside Roar.app', details.code === 0 && hardened && sameSigner, `${authority(details.out) ?? 'unsigned'}; hardened runtime ${hardened ? 'on' : 'off'}; ${sameSigner ? 'same signer as the app' : 'a different signer from the app'}`)
  if (teamId) record('team identifier', team(appDetails.out) === teamId, `the app's team is ${team(appDetails.out)}, expected ${teamId}`)
  const pkg = readdirSync(dist).find((name) => /\.pkg$/.test(name))
  if (!pkg) return record('installer package', false, 'no .pkg in dist/')
  const signature = run('pkgutil', ['--check-signature', join(dist, pkg)])
  const signed = signature.code === 0 && /Status: signed/.test(signature.out)
  record(pkg, signed, signed ? signature.out.split('\n').slice(0, 3).join(' | ') : signature.out.split('\n')[0] ?? 'unsigned')
  if (flag('--require-notarized')) {
    for (const target of [app, join(dist, pkg)]) {
      const staple = run('xcrun', ['stapler', 'validate', target])
      record(`notarization of ${target}`, staple.code === 0, staple.code === 0 ? 'stapled ticket validates' : staple.out)
    }
  }
}

function linux() {
  const artifacts = readdirSync(dist).filter((name) => /\.(AppImage|deb|rpm)$/.test(name))
  if (artifacts.length === 0) return record('artifacts', false, 'no AppImage, .deb or .rpm in dist/')
  const sumsFile = join(dist, 'SHA256SUMS')
  if (existsSync(sumsFile)) {
    for (const line of readFileSync(sumsFile, 'utf8').trim().split('\n')) {
      const [sum, name] = line.split(/\s+/)
      const actual = createHash('sha256').update(readFileSync(join(dist, name))).digest('hex')
      record(`checksum of ${name}`, actual === sum, actual === sum ? 'matches SHA256SUMS' : `is ${actual}, SHA256SUMS says ${sum}`)
    }
  } else {
    record('SHA256SUMS', false, 'missing')
  }
  for (const name of [...artifacts, 'SHA256SUMS']) {
    const signature = join(dist, `${name}.asc`)
    if (!existsSync(signature)) {
      record(`signature of ${name}`, false, 'no detached signature')
      continue
    }
    const verify = run('gpg', ['--batch', '--status-fd', '1', '--verify', signature, join(dist, name)])
    const signer = /VALIDSIG ([0-9A-F]+)/.exec(verify.out)?.[1] ?? null
    const expected = value('--gpg-key')?.toUpperCase()
    const bySigner = !expected || (signer !== null && signer.endsWith(expected.replace(/^0X/, '')))
    record(`signature of ${name}`, verify.code === 0 && bySigner, verify.code === 0 ? `good signature by ${signer}${bySigner ? '' : `, expected ${expected}`}` : verify.out.split('\n').slice(-2).join(' '))
  }
}

if (process.platform === 'win32') windows()
else if (process.platform === 'darwin') mac()
else linux()

writeFileSync(join(dist, 'artifact-verification.json'), `${JSON.stringify({ requireSigned, thumbprint: thumbprint ?? null, teamId: teamId ?? null, results }, null, 2)}\n`)
console.log(`[verify] ${failures === 0 ? 'passed' : `${failures} failure(s)`}${requireSigned ? '' : ' (signatures not required for this build)'}`)
process.exit(failures === 0 ? 0 : 1)
