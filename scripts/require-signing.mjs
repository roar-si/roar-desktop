#!/usr/bin/env node
/**
 * Decides whether this build may be packaged, and records why.
 *
 *   node scripts/require-signing.mjs <platform>
 *
 * Run from the `dist`, `dist:mac` and `dist:linux` scripts after the build and
 * before electron-builder. It implements the policy in
 * `native/prowl/docs/third-party.md` §3:
 *
 *   - a *release* build (ROAR_RELEASE=1) with no signing identity exits non-zero;
 *     it never produces an unsigned artifact that could be mistaken for a release;
 *   - a *development* build may be unsigned, and says so on stdout so the reason
 *     is visible in the log.
 *
 * It does not sign anything. electron-builder does that from the same variables;
 * this script exists so that absence of a certificate is a failed build rather
 * than a silently unsigned installer.
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

function log(message) {
  console.log(`[signing] ${message}`)
}

function fail(message) {
  console.error(`[signing] ${message}`)
  process.exit(1)
}

/**
 * The signing identity a platform needs, and how electron-builder receives it.
 * Read from package.json so the report names the real configuration rather than
 * a copy of it that can drift.
 */
function requiredFor(platform) {
  const build = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).build ?? {}
  switch (platform) {
    case 'win': {
      // Either a certificate file (CSC_LINK) or Azure Trusted Signing.
      const azure = build.win?.azureSignOptions
      return {
        target: 'Authenticode: Roar Setup *.exe, Roar.exe and roar-prowl.exe',
        variables: azure ? ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET'] : ['CSC_LINK', 'CSC_KEY_PASSWORD'],
        mechanism: azure ? 'win.azureSignOptions' : 'win.certificateFile (CSC_LINK / CSC_KEY_PASSWORD)',
        // The daemon verifies its control-plane peer's executable by this signer
        // thumbprint (docs/third-party.md §3). A release must carry it so the
        // installer writes it into the service's peer-signature policy.
        peerSigner: {
          variables: ['ROAR_PEER_SIGNER_THUMBPRINT'],
          mechanism: 'ROAR_PEER_SIGNER_THUMBPRINT → roar-prowl install --require-peer-signature --peer-signer-thumbprint'
        }
      }
    }
    case 'mac':
      return {
        target: 'Developer ID Application + Installer, notarized and stapled',
        variables: ['CSC_LINK', 'CSC_KEY_PASSWORD'],
        mechanism: 'mac.identity (CSC_LINK / CSC_KEY_PASSWORD)',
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
        target: 'GPG signature on the AppImage',
        variables: ['ROAR_GPG_KEY_ID'],
        keyFiles: ['ROAR_GPG_PRIVATE_KEY'],
        mechanism: 'ROAR_GPG_KEY_ID + ROAR_GPG_PRIVATE_KEY'
      }
    default:
      fail(`Unknown platform "${platform}". Expected win, mac or linux.`)
  }
}

const platform = process.argv[2]
if (!platform) fail('Usage: node scripts/require-signing.mjs <win|mac|linux>')

const release = (process.env.ROAR_RELEASE ?? '').trim() === '1'
const needs = requiredFor(platform)
const unset = (names) => names.filter((name) => (process.env[name] ?? '').trim() === '')
const missing = [...unset(needs.variables), ...unset(needs.keyFiles ?? [])]
const hasIdentity = missing.length === 0

if (hasIdentity && needs.notarization) {
  const complete = needs.notarization.some((group) => group.every((name) => (process.env[name] ?? '').trim() !== ''))
  if (!complete) {
    const groups = needs.notarization.map((group) => group.join(' + ')).join(', or ')
    if (release) {
      fail(`A release macOS build needs one complete notarization credential set (${groups}) in addition to ${needs.mechanism}.`)
    }
    log(`Warning: no complete notarization credential set (${groups}); this development build will not be notarized.`)
  }
}

if (!hasIdentity) {
  if (release) {
    fail(
      `Refusing to package a release build for ${platform}: ${needs.target} requires ${needs.mechanism}, and ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} unset. ` +
        `Unset ROAR_RELEASE to build an internal, explicitly unsigned artifact.`
    )
  }
  log(`Unsigned development build for ${platform} (${missing.join(', ')} unset). It must not be published.`)
} else {
  log(`Signing identity present for ${platform}: ${needs.mechanism}; target ${needs.target}.`)
}

// The control channel's peer-signature policy needs the release signer's
// identity so the installer can write it into the daemon's service definition
// (docs/third-party.md §3). A release build that signs the app but cannot name
// its signer to the daemon would ship a helper that admits any admitted
// account's program, which is the gap this check closes.
if (needs.peerSigner) {
  const peerMissing = unset(needs.peerSigner.variables)
  if (peerMissing.length > 0) {
    if (release && hasIdentity) {
      fail(
        `Refusing to package a signed release for ${platform}: the peer-signature policy needs ${needs.peerSigner.variables.join(', ')} (${needs.peerSigner.mechanism}), and ${peerMissing.join(', ')} ${peerMissing.length === 1 ? 'is' : 'are'} unset.`
      )
    }
    log(`Warning: ${peerMissing.join(', ')} unset, so the packaged daemon will not enforce a peer executable signature. A release must set it.`)
  } else {
    log(`Peer-signature identity present for ${platform}: ${needs.peerSigner.variables.join(', ')}.`)
  }
}
