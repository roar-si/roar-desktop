#!/usr/bin/env node
/**
 * Writes a self-signed certificate authority shaped exactly like the one the
 * control plane creates (CN=Roar Network CA), for the install tests' system
 * trust round trip. Prints the PEM path and the SHA-1 thumbprint as JSON.
 *
 *   node tests/install/make-ca.mjs <out.pem>
 */

import 'reflect-metadata'
import { X509Certificate, webcrypto } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import * as x509 from '@peculiar/x509'

x509.cryptoProvider.set(webcrypto)
const out = process.argv[2]
if (!out) {
  console.error('usage: make-ca.mjs <out.pem>')
  process.exit(2)
}
const algorithm = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
const keys = await webcrypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
const certificate = await x509.X509CertificateGenerator.createSelfSigned({
  serialNumber: Buffer.from(webcrypto.getRandomValues(new Uint8Array(12))).toString('hex').replace(/^[89a-f]/, '1'),
  name: 'CN=Roar Network CA',
  notBefore: new Date(Date.now() - 60_000),
  notAfter: new Date(Date.now() + 24 * 3600_000),
  keys,
  signingAlgorithm: algorithm,
  extensions: [new x509.BasicConstraintsExtension(true, undefined, true), new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true)]
})
const pem = certificate.toString('pem')
writeFileSync(out, `${pem}\n`)
const parsed = new X509Certificate(pem)
process.stdout.write(`${JSON.stringify({ path: out, thumbprint: parsed.fingerprint.replace(/:/g, ''), fingerprint: parsed.fingerprint256.replace(/:/g, '').toLowerCase() })}\n`)
