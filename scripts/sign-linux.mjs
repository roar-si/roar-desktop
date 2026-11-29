#!/usr/bin/env node
/**
 * Signs the Linux release artifacts with GPG and writes their checksums.
 *
 *   node scripts/sign-linux.mjs [dist]
 *
 * For every AppImage, .deb and .rpm in dist/ it writes:
 *
 *   - SHA256SUMS, always: the checksum list a download is verified against.
 *   - <artifact>.asc and SHA256SUMS.asc, when ROAR_GPG_KEY_ID names a secret
 *     key in the keyring: ASCII-armoured detached signatures.
 *
 * Signing is optional (native/prowl/docs/third-party.md §3): without a key the
 * script says so and exits 0, and the artifacts are fully functional. With a
 * key, any signing failure is fatal — a release that claims a signer must not
 * ship with a missing or broken signature.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const dist = resolve(process.argv[2] ?? 'dist')
const artifacts = readdirSync(dist)
  .filter((name) => /\.(AppImage|deb|rpm)$/.test(name))
  .sort()

if (artifacts.length === 0) {
  console.error(`[sign-linux] no AppImage, .deb or .rpm in ${dist}`)
  process.exit(1)
}

const sums = artifacts.map((name) => `${createHash('sha256').update(readFileSync(join(dist, name))).digest('hex')}  ${name}`).join('\n') + '\n'
writeFileSync(join(dist, 'SHA256SUMS'), sums)
console.log(`[sign-linux] wrote SHA256SUMS for ${artifacts.length} artifacts`)

const key = (process.env.ROAR_GPG_KEY_ID ?? '').trim()
if (!key) {
  console.log('[sign-linux] warning: ROAR_GPG_KEY_ID is unset, so the Linux artifacts have no detached signatures. They install and run normally (docs/release-secrets.md).')
  process.exit(0)
}

for (const name of [...artifacts, 'SHA256SUMS']) {
  const file = join(dist, name)
  const result = spawnSync('gpg', ['--batch', '--yes', '--pinentry-mode', 'loopback', '--local-user', key, '--armor', '--detach-sign', '--output', `${file}.asc`, file], {
    encoding: 'utf8',
    env: process.env
  })
  if (result.status !== 0) {
    console.error(`[sign-linux] signing ${name} with ${key} failed:\n${result.stderr}`)
    process.exit(1)
  }
  const verify = spawnSync('gpg', ['--batch', '--verify', `${file}.asc`, file], { encoding: 'utf8' })
  if (verify.status !== 0) {
    console.error(`[sign-linux] the signature just made for ${name} does not verify:\n${verify.stderr}`)
    process.exit(1)
  }
  console.log(`[sign-linux] signed ${name}`)
}
