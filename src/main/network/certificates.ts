import 'reflect-metadata'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, X509Certificate, type webcrypto } from 'node:crypto'
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as x509 from '@peculiar/x509'
import type { NetworkCertificateInfo } from '@shared/network'
import { privateDir } from '../agent/output'
import type { Logger } from '../logger'

/**
 * Roar's certificate authority. The proxy answers CONNECT tunnels with a leaf
 * certificate issued here, so Roar can read HTTPS without changing any
 * application. The authority is generated once, kept owner-only in Roar's data
 * folder, and is never uploaded anywhere.
 *
 * Trust is separate from generation: Roar's own browser accepts only the
 * leaves this authority issued (through Electron's certificate verify
 * procedure), while other applications trust it only after the person
 * installs it in the platform's store. Installing is an explicit action.
 */

x509.cryptoProvider.set(globalThis.crypto)

const KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIGN_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' } as const
type KeyPair = Parameters<typeof x509.X509CertificateGenerator.createSelfSigned>[0]['keys']
type SigningKey = KeyPair['privateKey']
const CA_NAME = 'CN=Roar Network CA'
const CA_FILE = 'ca.pem'
const CA_KEY_FILE = 'ca-key.pem'
/**
 * The one key every leaf certifies. A stable leaf key means one SPKI pin covers
 * every Roar leaf, which is what Chrome's `--ignore-certificate-errors-spki-list`
 * takes; it is kept owner-only beside the authority and replaced with it.
 */
const LEAF_KEY_FILE = 'leaf-key.pem'
const CA_DAYS = 3650
const LEAF_DAYS = 365
const MAX_LEAVES = 2000
const TRUST_CACHE_MS = 5000
/** Machine-wide trust changes only through Roar's own elevated command, which invalidates this; a minute bounds a change made by hand. */
const SYSTEM_TRUST_CACHE_MS = 60_000
/** The Linux system anchor directories the helper's trust command writes to (native/prowl/internal/trust). */
const SYSTEM_ANCHOR_DIRS = ['/usr/local/share/ca-certificates', '/etc/pki/ca-trust/source/anchors', '/etc/pki/trust/anchors', '/etc/ca-certificates/trust-source/anchors']

/** A certificate operation that could not be completed, with a message meant for the person. */
export class CertificateError extends Error {}

export interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs a platform program without a shell; injectable so command construction can be tested. */
export interface CommandRunner {
  run(file: string, args: string[], options?: { timeoutMs?: number }): Promise<CommandResult>
}

export const systemRunner: CommandRunner = {
  run(file, args, options = {}) {
    return new Promise((resolve) => {
      execFile(file, args, { timeout: options.timeoutMs ?? 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        const raw = error as { code?: unknown } | null
        const code = typeof raw?.code === 'number' ? raw.code : error ? 1 : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      })
    })
  }
}

export interface CertificateAuthorityOptions {
  dir: string
  log: Logger
  runner?: CommandRunner
  platform?: NodeJS.Platform
  home?: string
}

interface StoredAuthority {
  cert: x509.X509Certificate
  certPem: string
  key: SigningKey
  serial: string
  fingerprint: string
}

export interface LeafCertificate {
  host: string
  certPem: string
  keyPem: string
  serial: string
  fingerprint: string
  notAfter: number
  /** base64(SHA-256(SubjectPublicKeyInfo DER)): the same for every leaf, since they share one key. */
  spki: string
}

interface LeafKey {
  pair: KeyPair
  pem: string
  spki: string
}

function serialNumber(): string {
  const bytes = randomBytes(16)
  const first = bytes[0] ?? 0
  bytes[0] = (first & 0x7f) | 0x01
  return bytes.toString('hex')
}

function derToPem(der: ArrayBuffer, label: string): string {
  const body = Buffer.from(der).toString('base64').replace(/.{1,64}/g, (line) => `${line}\n`).trimEnd()
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`
}

function pemToDer(pem: string): ArrayBuffer {
  const body = pem.replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '')
  const bytes = Buffer.from(body, 'base64')
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

async function spkiOf(publicKey: webcrypto.CryptoKey): Promise<string> {
  const der = await crypto.subtle.exportKey('spki', publicKey)
  return createHash('sha256').update(Buffer.from(der)).digest('base64')
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
}

function fingerprintOf(cert: x509.X509Certificate): string {
  return createHash('sha256').update(Buffer.from(cert.rawData)).digest('hex')
}

function sameSerial(left: string, right: string): boolean {
  return left.replace(/[^0-9a-f]/gi, '').toLowerCase() === right.replace(/[^0-9a-f]/gi, '').toLowerCase()
}

/**
 * The authority and the leaves it has issued. `ensure()` is idempotent and
 * serialises generation, so two callers starting at once share one authority.
 */
export class CertificateAuthority {
  private authority: StoredAuthority | null = null
  private loading: Promise<void> | null = null
  private readonly leaves = new Map<string, LeafCertificate>()
  private readonly pendingLeaves = new Map<string, Promise<LeafCertificate>>()
  /** SHA-256 of the leaf's DER -> host, for the browser's verify procedure. */
  private readonly issued = new Map<string, string>()
  private trustCache: { value: { trusted: boolean; store: NetworkCertificateInfo['trustStore'] }; at: number } | null = null
  private systemTrustCache: { value: boolean | null; at: number } | null = null
  private leafKey: LeafKey | null = null

  private readonly runner: CommandRunner
  private readonly platform: NodeJS.Platform
  private readonly home: string
  readonly certPath: string
  private readonly keyPath: string

  constructor(private readonly options: CertificateAuthorityOptions) {
    this.runner = options.runner ?? systemRunner
    this.platform = options.platform ?? process.platform
    this.home = options.home ?? homedir()
    this.certPath = join(options.dir, CA_FILE)
    this.keyPath = join(options.dir, CA_KEY_FILE)
    this.leafKeyPath = join(options.dir, LEAF_KEY_FILE)
  }

  private readonly leafKeyPath: string

  /**
   * Loads the shared leaf key, generating it on first use. A key that cannot
   * be read is replaced: leaves are reissued on demand, so nothing depends on
   * the old one except a pin, which `leafSpki()` always reports afresh.
   */
  private async loadLeafKey(): Promise<LeafKey> {
    if (this.leafKey) return this.leafKey
    if (await exists(this.leafKeyPath)) {
      try {
        const pem = await readFile(this.leafKeyPath, 'utf8')
        const privateKey = (await crypto.subtle.importKey('pkcs8', pemToDer(pem), KEY_ALGORITHM, true, ['sign'])) as unknown as webcrypto.CryptoKey
        const jwk = await crypto.subtle.exportKey('jwk', privateKey)
        const publicKey = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true }, KEY_ALGORITHM, true, ['verify'])
        const pair = { privateKey, publicKey } as unknown as KeyPair
        this.leafKey = { pair, pem, spki: await spkiOf(publicKey) }
        return this.leafKey
      } catch (error) {
        this.options.log.warn('The shared leaf key could not be read and was replaced', error)
      }
    }
    const pair = (await crypto.subtle.generateKey(KEY_ALGORITHM, true, ['sign', 'verify'])) as unknown as KeyPair
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', (pair as unknown as webcrypto.CryptoKeyPair).privateKey)
    const pem = derToPem(pkcs8, 'PRIVATE KEY')
    await writeOwnerOnly(this.leafKeyPath, pem)
    this.leafKey = { pair, pem, spki: await spkiOf((pair as unknown as webcrypto.CryptoKeyPair).publicKey) }
    this.leaves.clear()
    this.issued.clear()
    return this.leafKey
  }

  /** The pin every Roar leaf shares: base64(SHA-256(SubjectPublicKeyInfo DER)). */
  async leafSpki(): Promise<string> {
    await this.ensure()
    return (await this.loadLeafKey()).spki
  }

  /** Loads the authority, generating it on first use. Throws when its files are unreadable. */
  async ensure(): Promise<void> {
    if (this.authority) return
    if (!this.loading) {
      this.loading = this.load().finally(() => {
        this.loading = null
      })
    }
    return this.loading
  }

  private async load(): Promise<void> {
    await privateDir(this.options.dir)
    const [certExists, keyExists] = await Promise.all([exists(this.certPath), exists(this.keyPath)])
    if (!certExists && !keyExists) {
      await this.generate()
      return
    }
    if (certExists !== keyExists) {
      throw new CertificateError('The certificate authority is incomplete. Reset it in Settings → Network to generate a new one.')
    }
    try {
      const [certPem, keyPem] = await Promise.all([readFile(this.certPath, 'utf8'), readFile(this.keyPath, 'utf8')])
      const cert = new x509.X509Certificate(certPem)
      if (!(cert.notAfter.getTime() > Date.now())) throw new Error('the certificate has expired')
      const key = (await crypto.subtle.importKey('pkcs8', pemToDer(keyPem), KEY_ALGORITHM, true, ['sign'])) as unknown as SigningKey
      this.authority = { cert, certPem, key, serial: cert.serialNumber, fingerprint: fingerprintOf(cert) }
      this.options.log.info(`Network certificate authority loaded (${cert.subject})`)
    } catch (error) {
      throw new CertificateError(
        `The certificate authority could not be read: ${error instanceof Error ? error.message : String(error)}. Reset it in Settings → Network to generate a new one.`
      )
    }
  }

  private async generate(): Promise<void> {
    const keys = (await crypto.subtle.generateKey(KEY_ALGORITHM, true, ['sign', 'verify'])) as unknown as KeyPair
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: serialNumber(),
      name: CA_NAME,
      notBefore: new Date(Date.now() - 86_400_000),
      notAfter: new Date(Date.now() + CA_DAYS * 86_400_000),
      signingAlgorithm: SIGN_ALGORITHM,
      keys,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey)
      ]
    })
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keys.privateKey)
    const certPem = cert.toString('pem')
    const keyPem = derToPem(pkcs8, 'PRIVATE KEY')
    // A half-written authority must never be left behind: write the key first,
    // then the certificate that names it, each through a rename.
    await writeOwnerOnly(this.keyPath, keyPem)
    await writeOwnerOnly(this.certPath, certPem)
    this.authority = { cert, certPem, key: keys.privateKey, serial: cert.serialNumber, fingerprint: fingerprintOf(cert) }
    this.trustCache = null
    this.options.log.info(`Network certificate authority generated (${cert.subject})`)
  }

  /**
   * Replaces the authority, removing its trust first so an old trusted copy
   * cannot linger. A corrupt authority is still removed from the store by the
   * name and serial numbers the store itself reports.
   */
  async reset(): Promise<void> {
    try {
      await this.ensure()
    } catch (error) {
      this.options.log.warn('The network certificate authority could not be loaded before it was reset; removing trust by name', error)
    }
    await this.uninstallTrust()
    await Promise.all([rm(this.certPath, { force: true }), rm(this.keyPath, { force: true }), rm(this.leafKeyPath, { force: true })])
    this.authority = null
    this.leafKey = null
    this.trustCache = null
    this.leaves.clear()
    this.pendingLeaves.clear()
    this.issued.clear()
    await this.ensure()
  }

  get certPem(): string {
    if (!this.authority) throw new CertificateError('The certificate authority is not ready.')
    return this.authority.certPem
  }

  get ready(): boolean {
    return this.authority !== null
  }

  /** A leaf for `host`, from the cache or newly issued. */
  async leafFor(host: string): Promise<LeafCertificate> {
    await this.ensure()
    const key = normalizeHost(host)
    const cached = this.leaves.get(key)
    if (cached) {
      // Refresh insertion order for a simple LRU.
      this.leaves.delete(key)
      this.leaves.set(key, cached)
      return cached
    }
    const pending = this.pendingLeaves.get(key)
    if (pending) return pending
    const work = this.issueLeaf(key).finally(() => this.pendingLeaves.delete(key))
    this.pendingLeaves.set(key, work)
    return work
  }

  private async issueLeaf(host: string): Promise<LeafCertificate> {
    const authority = this.authority
    if (!authority) throw new CertificateError('The certificate authority is not ready.')
    const leafKey = await this.loadLeafKey()
    const keys = leafKey.pair
    const san = isIp(host) ? ({ type: 'ip', value: host } as const) : ({ type: 'dns', value: host } as const)
    const notAfter = new Date(Math.min(Date.now() + LEAF_DAYS * 86_400_000, authority.cert.notAfter.getTime() - 86_400_000))
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: serialNumber(),
      subject: `CN=${host.slice(0, 64)}`,
      issuer: authority.cert.subject,
      notBefore: new Date(Date.now() - 86_400_000),
      notAfter,
      signingAlgorithm: SIGN_ALGORITHM,
      publicKey: keys.publicKey,
      signingKey: authority.key,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.ExtendedKeyUsageExtension(['1.3.6.1.5.5.7.3.1'], false),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.SubjectAlternativeNameExtension([san], false),
        await x509.AuthorityKeyIdentifierExtension.create(authority.cert.publicKey)
      ]
    })
    const leaf: LeafCertificate = {
      host,
      certPem: cert.toString('pem'),
      keyPem: leafKey.pem,
      serial: cert.serialNumber,
      fingerprint: fingerprintOf(cert),
      notAfter: notAfter.getTime(),
      spki: leafKey.spki
    }
    this.leaves.set(host, leaf)
    this.issued.set(leaf.fingerprint, host)
    while (this.leaves.size > MAX_LEAVES) {
      const oldest = this.leaves.keys().next().value
      if (oldest === undefined) break
      const evicted = this.leaves.get(oldest)
      this.leaves.delete(oldest)
      if (evicted) this.issued.delete(evicted.fingerprint)
    }
    return leaf
  }

  /**
   * Whether a certificate the browser received is one Roar issued for this
   * host. The verify procedure trusts exactly these leaves and nothing else.
   * The certificate arrives as PEM and is compared by the SHA-256 of its DER,
   * which is immune to the serial-number spellings Chromium versions differ in.
   */
  acceptsCertificate(host: string, pem: string): boolean {
    const key = normalizeHost(host)
    const fingerprint = createHash('sha256').update(Buffer.from(pemToDer(pem))).digest('hex')
    return this.issued.get(fingerprint) === key
  }

  /** The authority's identity and trust, checking the platform store at most every few seconds. */
  async info(): Promise<NetworkCertificateInfo> {
    await this.ensure()
    const authority = this.authority
    if (!authority) throw new CertificateError('The certificate authority is not ready.')
    const trust = await this.trustStatus()
    return {
      subject: authority.cert.subject,
      fingerprint: authority.fingerprint,
      serial: authority.serial,
      notBefore: authority.cert.notBefore.getTime(),
      notAfter: authority.cert.notAfter.getTime(),
      trusted: trust.trusted,
      trustStore: trust.store,
      installHint: this.installHint()
    }
  }

  /**
   * The authority certificate in PEM, for an application that keeps its own
   * trust store (Firefox on Windows and macOS) or a device being configured by
   * hand. Only the certificate leaves; the private key never does.
   */
  async certificatePem(): Promise<string> {
    await this.ensure()
    return readFile(this.certPath, 'utf8')
  }

  /**
   * Whether Roar's authority is trusted machine-wide — LocalMachine Root, the
   * System keychain, or the system CA bundle — which the elevated
   * `roar-prowl trust` command places (native/prowl/internal/trust). Null when
   * the platform cannot be asked. Matched by the certificate's own hash,
   * never by name.
   */
  async systemTrustStatus(force = false): Promise<boolean | null> {
    const now = Date.now()
    if (!force && this.systemTrustCache && now - this.systemTrustCache.at < SYSTEM_TRUST_CACHE_MS) return this.systemTrustCache.value
    let value: boolean | null
    try {
      value = await this.checkSystemTrust()
    } catch (error) {
      this.options.log.debug('Machine-wide certificate trust could not be read', error)
      value = null
    }
    this.systemTrustCache = { value, at: now }
    return value
  }

  /** Forgets the cached machine-wide trust, after an install or removal. */
  invalidateSystemTrust(): void {
    this.systemTrustCache = null
  }

  private async checkSystemTrust(): Promise<boolean | null> {
    let pem: string
    try {
      pem = await readFile(this.certPath, 'utf8')
    } catch {
      return false
    }
    const certificate = new X509Certificate(pem)
    const thumbprint = certificate.fingerprint.replace(/:/g, '').toLowerCase()
    const fingerprint = certificate.fingerprint256.replace(/:/g, '').toLowerCase()
    if (this.platform === 'win32') {
      // No -user: the LocalMachine store, which certutil can read unelevated.
      const result = await this.runner.run('certutil.exe', ['-store', 'Root', thumbprint])
      return result.code === 0 && result.stdout.replace(/\s+/g, '').toLowerCase().includes(thumbprint)
    }
    if (this.platform === 'darwin') {
      const result = await this.runner.run('security', ['find-certificate', '-a', '-Z', '-c', 'Roar Network CA', '/Library/Keychains/System.keychain'])
      return result.code === 0 && result.stdout.toLowerCase().includes(`sha-1 hash: ${thumbprint}`)
    }
    if (this.platform === 'linux') {
      const name = `roar-network-ca-${fingerprint.slice(0, 16)}.crt`
      for (const dir of SYSTEM_ANCHOR_DIRS) {
        if (await exists(join(dir, name))) return true
      }
      return false
    }
    return null
  }

  async trustStatus(force = false): Promise<{ trusted: boolean; store: NetworkCertificateInfo['trustStore'] }> {
    const now = Date.now()
    if (!force && this.trustCache && now - this.trustCache.at < TRUST_CACHE_MS) return this.trustCache.value
    await this.ensure()
    const value = await this.checkTrust()
    this.trustCache = { value, at: now }
    return value
  }

  private async checkTrust(): Promise<{ trusted: boolean; store: NetworkCertificateInfo['trustStore'] }> {
    const authority = this.authority
    if (!authority) return { trusted: false, store: null }
    try {
      if (this.platform === 'win32') {
        // The two Windows stores are separate: the account's own Root store
        // (which `installTrust` writes, unelevated) and the machine's
        // LocalMachine Root store (which the elevated `roar-prowl trust`
        // command writes). Applications trust a root from either, so the
        // status says which one holds it — or that neither does.
        const user = await this.runner.run('certutil.exe', ['-user', '-store', 'Root', authority.serial])
        if (user.code === 0 && sameSerialInText(`${user.stdout}\n${user.stderr}`, authority.serial)) {
          return { trusted: true, store: 'user' }
        }
        // No -user: the LocalMachine store, which certutil can read unelevated.
        const machine = await this.runner.run('certutil.exe', ['-store', 'Root', authority.serial])
        if (machine.code === 0 && sameSerialInText(`${machine.stdout}\n${machine.stderr}`, authority.serial)) {
          return { trusted: true, store: 'machine' }
        }
        return { trusted: false, store: null }
      }
      if (this.platform === 'darwin') {
        const result = await this.runner.run('security', ['dump-trust-settings'])
        const found = result.code === 0 && result.stdout.includes('Roar Network CA')
        return { trusted: found, store: found ? 'login' : null }
      }
      const database = `sql:${join(this.home, '.pki', 'nssdb')}`
      const result = await this.runner.run('certutil', ['-d', database, '-L', '-n', 'Roar Network CA'])
      return { trusted: result.code === 0, store: result.code === 0 ? 'nss' : null }
    } catch (error) {
      this.options.log.debug('Certificate trust could not be read', error)
      return { trusted: false, store: null }
    }
  }

  /** Installs the authority where this platform's applications look for roots. */
  async installTrust(): Promise<void> {
    await this.ensure()
    if (this.platform === 'win32') {
      const result = await this.runner.run('certutil.exe', ['-addstore', '-f', '-user', 'Root', this.certPath])
      if (result.code !== 0) throw new CertificateError(`Windows did not accept the certificate: ${result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`}`)
    } else if (this.platform === 'darwin') {
      const keychain = join(this.home, 'Library', 'Keychains', 'login.keychain-db')
      const result = await this.runner.run('security', ['add-trusted-cert', '-r', 'trustRoot', '-k', keychain, this.certPath])
      if (result.code !== 0) throw new CertificateError(`The login keychain did not accept the certificate: ${result.stderr.trim() || `exit code ${result.code}`}`)
    } else if (this.platform === 'linux') {
      const database = `sql:${join(this.home, '.pki', 'nssdb')}`
      await this.runner.run('certutil', ['-d', database, '-N', '--empty-password']).catch(() => undefined)
      // A previous authority with the same name must not survive beside the new one.
      await this.runner.run('certutil', ['-d', database, '-D', '-n', 'Roar Network CA']).catch(() => undefined)
      const result = await this.runner.run('certutil', ['-d', database, '-A', '-t', 'C,,', '-n', 'Roar Network CA', '-i', this.certPath])
      if (result.code !== 0) throw new CertificateError(`The NSS store did not accept the certificate: ${result.stderr.trim() || `exit code ${result.code}`}`)
    } else {
      throw new CertificateError(`Installing a trusted certificate is not supported on ${this.platform}.`)
    }
    this.trustCache = null
    const status = await this.trustStatus(true)
    if (!status.trusted) {
      throw new CertificateError('The certificate was installed but the platform does not report it as trusted. Check the store by hand, then try again.')
    }
  }

  /**
   * Removes the authority from the platform store. Safe when it is not
   * installed, and does not need the authority's files to be readable: Windows
   * is asked which roots carry Roar's name, then those serials are deleted.
   */
  async uninstallTrust(): Promise<void> {
    if (this.platform === 'win32') {
      const serials = new Set<string>(await this.windowsTrustedSerials())
      if (this.authority) serials.add(this.authority.serial.replace(/[^0-9a-f]/gi, '').toLowerCase())
      for (const serial of serials) {
        if (!serial) continue
        const result = await this.runner.run('certutil.exe', ['-delstore', '-user', 'Root', serial])
        if (result.code !== 0) {
          // A serial found in the store must be removable; a cached serial may
          // already have been deleted by the person or another Roar window.
          if (serials.has(serial) && (await this.isWindowsTrusted(serial))) {
            throw new CertificateError(`Windows did not remove the trusted certificate ${serial}: ${result.stderr.trim() || `exit code ${result.code}`}`)
          }
        }
      }
    } else if (this.platform === 'darwin') {
      const keychain = join(this.home, 'Library', 'Keychains', 'login.keychain-db')
      await this.runner.run('security', ['delete-certificate', '-c', 'Roar Network CA', keychain])
    } else if (this.platform === 'linux') {
      const database = `sql:${join(this.home, '.pki', 'nssdb')}`
      await this.runner.run('certutil', ['-d', database, '-D', '-n', 'Roar Network CA'])
    }
    this.trustCache = null
  }

  private async isWindowsTrusted(serial: string): Promise<boolean> {
    const result = await this.runner.run('certutil.exe', ['-user', '-store', 'Root', serial])
    return result.code === 0 && sameSerialInText(`${result.stdout}\n${result.stderr}`, serial)
  }

  private async windowsTrustedSerials(): Promise<string[]> {
    const result = await this.runner.run('certutil.exe', ['-user', '-store', 'Root'])
    if (result.code !== 0) return []
    return parseWindowsRootSerials(result.stdout)
  }

  installHint(): string {
    if (this.platform === 'win32') {
      return "Installs the authority in your account's Root store (the Windows current-user store, no administrator needed). Chrome, Edge and applications that use the Windows store trust it; Firefox keeps its own store. Machine-wide trust for every account is installed from Setup."
    }
    if (this.platform === 'darwin') {
      return 'Adds the authority to your login keychain as a trusted root. Applications that use the system trust settings trust it; Firefox keeps its own store. Machine-wide trust for every account is installed from Setup.'
    }
    if (this.platform === 'linux') {
      return "Adds the authority to Chrome's user NSS store (~/.pki/nssdb). Trust for the whole system needs administrator rights and is left to the system's own tools, or the network helper's Setup."
    }
    return 'Installing a trusted certificate is not supported on this platform.'
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function writeOwnerOnly(path: string, content: string): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
  await chmod(temp, 0o600).catch(() => undefined)
  await rename(temp, path)
}

function isIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

/**
 * Pulls the serial numbers of roots whose subject carries Roar's name out of
 * `certutil -user -store Root`. certutil prints one block per certificate with
 * a `Serial Number:` line and a `Subject:` line; matching the subject keeps
 * unrelated roots out of the deletion list.
 */
export function parseWindowsRootSerials(text: string): string[] {
  const serials: string[] = []
  for (const block of text.split(/^=+ Certificate \d+ =+$/m)) {
    const subject = /^Subject:\s*([^\r\n]*)/im.exec(block)?.[1] ?? ''
    if (!subject.includes('Roar Network CA')) continue
    const serial = /^Serial Number:\s*([0-9a-f ]+)/im.exec(block)?.[1]
    if (!serial) continue
    const compact = serial.replace(/[^0-9a-f]/gi, '').toLowerCase()
    if (compact) serials.push(compact)
  }
  return serials
}

/** certutil prints serial numbers as spaced pairs of hex digits; compare without separators. */
function sameSerialInText(text: string, serial: string): boolean {
  const wanted = serial.replace(/[^0-9a-f]/gi, '').toLowerCase()
  if (wanted.length < 8) return false
  const compact = text.replace(/[^0-9a-f]/gi, '').toLowerCase()
  return compact.includes(wanted)
}
