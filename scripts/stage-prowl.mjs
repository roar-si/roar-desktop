#!/usr/bin/env node
/**
 * Stages the network helper for packaging:
 *
 *   npm run prowl:stage
 *
 * 1. Builds `roar-prowl` for this platform into resources/prowl/bin, stamped
 *    with package.json's version (scripts/build-prowl.mjs). The helper and the
 *    app ship as one version; the app refuses transparent mode with a helper
 *    of another version (src/main/network/engine/helper.ts).
 * 2. Writes resources/prowl/bin/install-policy.json: the control channel's
 *    peer-signature policy for this build. When the release signer's identity
 *    is configured — ROAR_PEER_SIGNER_THUMBPRINT on Windows,
 *    ROAR_PEER_SIGNER_TEAM_ID on macOS — every installer passes this file to
 *    `roar-prowl install --policy-file`, and the installed helper refuses any
 *    connecting executable not signed by that identity. Without it the policy
 *    is off and the account ACL authenticates the channel, which is the
 *    documented unsigned-build behaviour (native/prowl/docs/third-party.md §3).
 *
 * electron-builder copies both into the app's resources/prowl directory.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const OUT_DIR = join(ROOT, 'resources', 'prowl', 'bin')

/** The policy for a platform from the environment the release job sets. */
export function policyFor(platform, env) {
  const list = (value, normalize) =>
    [...new Set((value ?? '').split(',').map((item) => normalize(item.trim())).filter((item) => item.length > 0))]
  const thumbprints = platform === 'win32' ? list(env.ROAR_PEER_SIGNER_THUMBPRINT, (s) => s.replace(/\s+/g, '').toUpperCase()) : []
  const teamIds = platform === 'darwin' ? list(env.ROAR_PEER_SIGNER_TEAM_ID, (s) => s) : []
  for (const thumbprint of thumbprints) {
    if (!/^[0-9A-F]{40}$/.test(thumbprint)) throw new Error(`ROAR_PEER_SIGNER_THUMBPRINT ${thumbprint} is not a SHA-1 thumbprint (40 hex digits)`)
  }
  for (const team of teamIds) {
    if (!/^[A-Z0-9]{10}$/.test(team)) throw new Error(`ROAR_PEER_SIGNER_TEAM_ID ${team} is not an Apple team identifier (10 characters)`)
  }
  const requirePeerSignature = thumbprints.length > 0 || teamIds.length > 0
  return {
    requirePeerSignature,
    ...(thumbprints.length > 0 ? { thumbprints } : {}),
    ...(teamIds.length > 0 ? { teamIds } : {})
  }
}

function main() {
  const build = spawnSync(process.execPath, [join(HERE, 'build-prowl.mjs')], { stdio: 'inherit', env: process.env })
  if (build.status !== 0) process.exit(build.status ?? 1)
  let policy
  try {
    policy = policyFor(process.platform, process.env)
  } catch (error) {
    console.error(`[prowl-stage] ${error.message}`)
    process.exit(1)
  }
  mkdirSync(OUT_DIR, { recursive: true })
  const path = join(OUT_DIR, 'install-policy.json')
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`)
  console.log(
    policy.requirePeerSignature
      ? `[prowl-stage] ${path}: the installed helper will require peers signed by ${[...(policy.thumbprints ?? []), ...(policy.teamIds ?? [])].join(', ')}`
      : `[prowl-stage] ${path}: no release signer configured; the helper authenticates its control channel by account ACL`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
