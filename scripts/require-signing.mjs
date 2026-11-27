#!/usr/bin/env node
/**
 * Reports whether this build can be signed, and warns about anything missing.
 *
 *   node scripts/require-signing.mjs <platform>
 *
 * It implements the policy in `native/prowl/docs/third-party.md` §3:
 *
 *   - Signing is **optional**. A build with no certificate still packages, and
 *     the resulting installer is exactly as functional as a signed one: the app,
 *     the daemon and every feature behave identically. Signing affects how the
 *     operating system presents the artifact (a publisher name instead of
 *     "Unknown publisher", no SmartScreen/Gatekeeper prompt), not what the code
 *     does.
 *   - Missing credentials are reported as **informational warnings**. This
 *     script never exits non-zero, so it can never block, fail or prevent a
 *     release. Warnings still name exactly what is missing and what its absence
 *     costs, so the state is never silent.
 *   - When an identity *is* present, it is used: electron-builder signs from the
 *     same variables, and the daemon's peer-signature policy is wired to the
 *     release signer so the shipped helper verifies its control-plane peer at
 *     full strength.
 *
 * It does not sign anything. electron-builder does that from `CSC_LINK` and the
 * other variables; this script exists so the build log states, plainly and
 * without ambiguity, which parts of the release are signed and which are not.
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

/**
 * Warnings go to stdout, not stderr, and in a single consistent shape. A warning
 * is not an error: the build continues, and a reader scanning for problems sees
 * `warning:` where an error would say `error:`.
 */
function warn(message) {
  console.log(`[signing] warning: ${message}`)
}

function log(message) {
  console.log(`[signing] ${message}`)
}

/**
 * The signing identity a platform can use, and how electron-builder receives it.
 * Read from package.json so the report names the real configuration rather than
 * a copy of it that can drift.
 */
function optionalFor(platform) {
  const build = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).build ?? {}
  switch (platform) {
    case 'win': {
      // Either a certificate file (CSC_LINK) or Azure Trusted Signing.
      const azure = build.win?.azureSignOptions
      return {
        artifact: 'Authenticode: Roar Setup *.exe, Roar.exe and roar-prowl.exe',
        variables: azure ? ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'] : ['CSC_LINK', 'CSC_KEY_PASSWORD'],
        mechanism: azure ? 'win.azureSignOptions' : 'win.certificateFile (CSC_LINK / CSC_KEY_PASSWORD)',
        cost: 'Windows will show "Unknown publisher" and SmartScreen may warn on first run; the app itself is unaffected',
        // When present, the daemon verifies its control-plane peer by this signer
        // thumbprint (docs/third-party.md §3), which is the strongest form of the
        // check. Without it the daemon still runs; the peer check falls back to
        // the account ACL.
        peerSigner: {
          variables: ['ROAR_PEER_SIGNER_THUMBPRINT'],
          mechanism: 'ROAR_PEER_SIGNER_THUMBPRINT → roar-prowl install --require-peer-signature --peer-signer-thumbprint'
        }
      }
    }
    case 'mac':
      return {
        artifact: 'Developer ID Application + Installer, notarized and stapled',
        variables: ['CSC_LINK', 'CSC_KEY_PASSWORD'],
        mechanism: 'mac.identity (CSC_LINK / CSC_KEY_PASSWORD)',
        cost: 'Gatekeeper will refuse to open the app without a manual "Open Anyway", and it cannot be notarized; the app itself is unaffected',
        // Notarization needs one complete group, not one variable from either.
        notarization: [
          ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'],
          ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD']
        ],
        peerSigner: {
          variables: ['ROAR_PEER_SIGNER_TEAM_ID'],
          mechanism: 'ROAR_PEER_SIGNER_TEAM_ID → roar-prowl install --require-peer-signature --peer-signer-team-id'
        }
      }
    case 'linux':
      return {
        artifact: 'GPG signature on the AppImage',
        variables: ['ROAR_GPG_KEY_ID'],
        keyFiles: ['ROAR_GPG_PRIVATE_KEY'],
        mechanism: 'ROAR_GPG_KEY_ID + ROAR_GPG_PRIVATE_KEY',
        cost: 'the AppImage has no detached signature for package managers to check; it installs and runs normally'
      }
    default:
      warn(`Unknown platform "${platform}"; expected win, mac or linux. Skipping the signing report, which does not affect the build.`)
      return null
  }
}

const platform = process.argv[2]
if (!platform) {
  warn('No platform was given (usage: node scripts/require-signing.mjs <win|mac|linux>). Skipping the signing report, which does not affect the build.')
  process.exit(0)
}

const needs = optionalFor(platform)
if (!needs) process.exit(0)

// Whether this is a release build shapes the wording, not the outcome: a release
// without an identity is still produced, and the warning says what it will look
// like to a user. The variable is read only to make the message accurate.
const release = (process.env.ROAR_RELEASE ?? '').trim() === '1'
const unset = (names) => names.filter((name) => (process.env[name] ?? '').trim() === '')
const missing = [...unset(needs.variables), ...unset(needs.keyFiles ?? [])]
const hasIdentity = missing.length === 0

if (hasIdentity) {
  log(`Signing identity present for ${platform}: ${needs.mechanism}; signing ${needs.artifact}.`)
  if (needs.notarization) {
    const complete = needs.notarization.some((group) => group.every((name) => (process.env[name] ?? '').trim() !== ''))
    if (!complete) {
      const groups = needs.notarization.map((group) => group.join(' + ')).join(', or ')
      warn(`No complete notarization credential set (${groups}). This build will be signed but NOT notarized, so Gatekeeper will still warn on first open. Everything else works.`)
    } else {
      log('Notarization credentials present; the build will be notarized and stapled.')
    }
  }
} else {
  const kind = release ? 'release' : 'development'
  warn(
    `This ${kind} build will be UNSIGNED: ${needs.mechanism} is not configured (${missing.join(', ')} unset). ` +
      `The build continues and the artifact is fully functional. Cost of not signing: ${needs.cost}. ` +
      `To sign, set ${missing.join(', ')} (docs/release-secrets.md).`
  )
}

// The peer-signature policy needs the release signer's identity so the installer
// can write it into the daemon's service definition (docs/third-party.md §3).
// Without it the daemon still starts and intercepts normally; its control channel
// authenticates the connecting account by ACL instead of by code signature.
if (needs.peerSigner) {
  const peerMissing = unset(needs.peerSigner.variables)
  if (peerMissing.length > 0) {
    warn(
      `${peerMissing.join(', ')} is unset, so the packaged daemon will not require a peer executable signature; ` +
        `it authenticates the control channel by account ACL only. The daemon and every feature work identically. ` +
        `Set ${needs.peerSigner.variables.join(', ')} to enforce code-signature verification on the control channel.`
    )
  } else {
    log(`Peer-signature identity present for ${platform}: ${needs.peerSigner.variables.join(', ')}; the daemon will verify the control channel's signer.`)
  }
}

// Explicit and unconditional: nothing above can prevent packaging.
process.exit(0)
