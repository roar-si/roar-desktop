import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The pin Roar's own browser needs for HTTP/3.
 *
 * Roar's embedded browser trusts Roar's leaves through the session's
 * certificate verifier. Chromium's QUIC stack accepts a certificate that does
 * not chain to a publicly known root only when it is pinned with
 * `--ignore-certificate-errors-spki-list` — a switch that must be on the
 * command line before the app is ready, long before the certificate
 * authority has loaded. Every Roar leaf shares one key (`leaf-key.pem`), so
 * its pin can be read synchronously from that file at startup. On the first
 * launch the key does not exist yet; the browser then has no QUIC pin for
 * that run, and the daemon relays its QUIC with its metadata instead of
 * terminating it.
 */

/** The leaf key's path inside the app data folder, as `NetworkService` lays it out. */
export function leafKeyPath(dataDir: string): string {
  return join(dataDir, 'network', 'ca', 'leaf-key.pem')
}

/** base64(SHA-256(SubjectPublicKeyInfo DER)) of the shared leaf key, or null when it is absent or unreadable. */
export function leafSpkiSync(dataDir: string): string | null {
  try {
    const pem = readFileSync(leafKeyPath(dataDir), 'utf8')
    const der = createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' })
    return createHash('sha256').update(der).digest('base64')
  } catch {
    return null
  }
}

/** The command-line switch that pins Roar's leaves for a Chromium browser. */
export const SPKI_SWITCH = 'ignore-certificate-errors-spki-list'
