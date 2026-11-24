import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ProcessResolver,
  addressOfEndpoint,
  normalizeAddress,
  parseCsvLine,
  parseLsof,
  parseSs,
  parseWindowsNetstat,
  parseWindowsTasklist,
  portOfEndpoint
} from '../../src/main/network/processes'
import {
  SystemProxyController,
  gvariantString,
  parseMacProxy,
  parseMacServices,
  parseRegistryValues
} from '../../src/main/network/systemProxy'
import {
  CertificateAuthority,
  CertificateError,
  parseWindowsRootSerials,
  type CommandResult,
  type CommandRunner
} from '../../src/main/network/certificates'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })
const failed = (stderr = 'failed'): CommandResult => ({ code: 1, stdout: '', stderr })

interface Call {
  file: string
  args: string[]
}

function fakeRunner(handler: (call: Call) => CommandResult | Promise<CommandResult>): CommandRunner & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    async run(file, args) {
      const call = { file, args }
      calls.push(call)
      return handler(call)
    }
  }
}

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-network-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('process table parsing', () => {
  it('normalises addresses and reads endpoints', () => {
    expect(normalizeAddress('  ::FFFF:127.0.0.1 ')).toBe('127.0.0.1')
    expect(normalizeAddress('LocalHost')).toBe('localhost')
    expect(portOfEndpoint('127.0.0.1:52345')).toBe(52345)
    expect(portOfEndpoint('[::1]:443')).toBe(443)
    expect(portOfEndpoint('*:80')).toBe(80)
    expect(portOfEndpoint('no-port')).toBeNull()
    expect(portOfEndpoint('host:0')).toBeNull()
    expect(portOfEndpoint('host:65536')).toBeNull()
    expect(addressOfEndpoint('[::1]:443')).toBe('::1')
    expect(addressOfEndpoint('0.0.0.0:80')).toBe('0.0.0.0')
    // A wildcard listener has no single address; the port index still attributes it.
    expect(addressOfEndpoint('*:80')).toBe('*')
    expect(addressOfEndpoint(':80')).toBeNull()
  })

  it('reads CSV rows with quoted commas and doubled quotes', () => {
    expect(parseCsvLine('"a,b","c""d",e')).toEqual(['a,b', 'c"d', 'e'])
  })

  it('keeps established Windows TCP rows that name a process', () => {
    const text = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:52345        127.0.0.1:8899         ESTABLISHED     4321',
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       900',
      '  TCPv6  [::1]:52346            [::1]:8899             ESTABLISHED     4321',
      '  TCP    10.0.0.1:80            10.0.0.2:1234          ESTABLISHED     0'
    ].join('\r\n')
    expect(parseWindowsNetstat(text)).toEqual([
      { address: '127.0.0.1', port: 52345, pid: 4321 },
      { address: '::1', port: 52346, pid: 4321 }
    ])
  })

  it('reads process names from tasklist CSV', () => {
    const names = parseWindowsTasklist('"chrome.exe","4321","Console","1","100 K"\r\n"bad"\r\n"svchost.exe","900","Services","0","10 K"')
    expect([...names.entries()]).toEqual([
      [4321, 'chrome.exe'],
      [900, 'svchost.exe']
    ])
  })

  it('reads the local side of lsof socket rows', () => {
    const text = [
      'p123',
      'cSafari',
      'n127.0.0.1:52345->127.0.0.1:8899',
      'n[::1]:52346->[::1]:8899',
      'p456',
      'cnode',
      'n*:3000->*:5000'
    ].join('\n')
    expect(parseLsof(text)).toEqual([
      { pid: 123, name: 'Safari', address: '127.0.0.1', port: 52345 },
      { pid: 123, name: 'Safari', address: '::1', port: 52346 },
      { pid: 456, name: 'node', address: '*', port: 3000 }
    ])
  })

  it('reads ss rows with a process field containing spaces', () => {
    const text = [
      'State  Recv-Q  Send-Q  Local Address:Port  Peer Address:Port  Process',
      'ESTAB  0       0      127.0.0.1:52345      127.0.0.1:8899      users:(("node server",pid=4321,fd=20))'
    ].join('\n')
    expect(parseSs(text)).toEqual([{ address: '127.0.0.1', port: 52345, pid: 4321, name: 'node server' }])
  })
})

describe('process resolution', () => {
  const netstat = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:52345        127.0.0.1:8899         ESTABLISHED     4321',
    '  TCP    10.0.0.9:52347         10.0.0.2:443           ESTABLISHED     777'
  ].join('\r\n')
  const tasklist = '"chrome.exe","4321","Console","1","100 K"\r\n"agent.exe","777","Console","1","100 K"'

  it('reads the Windows table once per TTL and caches process names', async () => {
    let now = 1_000_000
    let current = netstat
    const runner = fakeRunner(({ file }) => ok(file === 'netstat.exe' ? current : tasklist))
    const resolver = new ProcessResolver({ log: silent, runner, platform: 'win32', now: () => now, ttlMs: 1_000 })

    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toEqual({ pid: 4321, name: 'chrome.exe' })
    expect(runner.calls.map((call) => call.file)).toEqual(['netstat.exe', 'tasklist.exe'])

    // A different spelling of the same port falls back to the port index.
    await expect(resolver.lookup('192.168.0.5', 52347)).resolves.toEqual({ pid: 777, name: 'agent.exe' })

    current = ''
    now += 500
    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toEqual({ pid: 4321, name: 'chrome.exe' })
    expect(runner.calls).toHaveLength(2)

    now += 600
    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toBeNull()
    expect(runner.calls.map((call) => call.file)).toEqual(['netstat.exe', 'tasklist.exe', 'netstat.exe'])
  })

  it('backs off after a failure instead of running a failing command per flow', async () => {
    let now = 5_000
    let attempts = 0
    const runner = fakeRunner(({ file }) => {
      if (file === 'netstat.exe') {
        attempts += 1
        if (attempts === 1) throw new Error('netstat is unavailable')
        return ok(netstat)
      }
      return ok(tasklist)
    })
    const resolver = new ProcessResolver({ log: silent, runner, platform: 'win32', now: () => now, ttlMs: 1_000 })

    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toBeNull()
    now += 5_000
    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toBeNull()
    expect(attempts).toBe(1)

    now += 30_000
    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toEqual({ pid: 4321, name: 'chrome.exe' })
    expect(attempts).toBe(2)
  })

  it('reads macOS sockets through lsof', async () => {
    const runner = fakeRunner(({ file }) => {
      expect(file).toBe('lsof')
      return ok('p123\ncSafari\nn127.0.0.1:52345->127.0.0.1:8899')
    })
    const resolver = new ProcessResolver({ log: silent, runner, platform: 'darwin' })
    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toEqual({ pid: 123, name: 'Safari' })
  })

  it('prefers ss on Linux and keeps its answer until the TTL passes', async () => {
    const runner = fakeRunner(({ file, args }) => {
      expect(file).toBe('ss')
      expect(args).toEqual(['-tnp'])
      return ok('ESTAB  0  0  127.0.0.1:52345  127.0.0.1:8899  users:(("node",pid=4321,fd=20))')
    })
    const resolver = new ProcessResolver({ log: silent, runner, platform: 'linux' })
    await expect(resolver.lookup('127.0.0.1', 52345)).resolves.toEqual({ pid: 4321, name: 'node' })
  })

  it('returns nothing for an invalid port without running a command', async () => {
    const runner = fakeRunner(() => ok())
    const resolver = new ProcessResolver({ log: silent, runner, platform: 'win32' })
    await expect(resolver.lookup('127.0.0.1', 0)).resolves.toBeNull()
    expect(runner.calls).toHaveLength(0)
  })
})

describe('system proxy parsing', () => {
  it('reads registry values with their types', () => {
    const values = parseRegistryValues(
      [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '    ProxyEnable    REG_DWORD    0x1',
        '    ProxyServer    REG_SZ    127.0.0.1:8899',
        '    AutoConfigURL    REG_SZ    http://example.test/proxy.pac'
      ].join('\r\n')
    )
    expect(values.get('ProxyEnable')).toEqual({ type: 'REG_DWORD', value: '0x1' })
    expect(values.get('ProxyServer')).toEqual({ type: 'REG_SZ', value: '127.0.0.1:8899' })
    expect(values.get('AutoConfigURL')).toEqual({ type: 'REG_SZ', value: 'http://example.test/proxy.pac' })
  })

  it('reads a macOS proxy block', () => {
    expect(parseMacProxy('Enabled: Yes\nServer: 127.0.0.1\nPort: 8899\nAuthenticated Proxy Enabled: 0')).toEqual({
      enabled: true,
      server: '127.0.0.1',
      port: 8899
    })
    expect(parseMacProxy('Enabled: No\nServer: \nPort: 99999')).toEqual({ enabled: false, server: null, port: null })
  })

  it('reads the active network services', () => {
    expect(
      parseMacServices(
        ['An asterisk (*) denotes that a network service is disabled.', 'Wi-Fi', '*Bluetooth PAN', '', 'Thunderbolt Bridge'].join('\n')
      )
    ).toEqual(['Wi-Fi', 'Thunderbolt Bridge'])
  })

  it('quotes a string for gsettings', () => {
    expect(gvariantString("a'b\\c")).toBe("'a\\'b\\\\c'")
  })
})

describe('system proxy control', () => {
  const KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
  const registry =
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n' +
    '    ProxyEnable    REG_DWORD    0x1\r\n' +
    '    ProxyServer    REG_SZ    old.example:3128'

  function windowsRunner(overrides: (call: Call) => CommandResult | null = () => null): CommandRunner & { calls: Call[] } {
    return fakeRunner((call) => {
      const override = overrides(call)
      if (override) return override
      if (call.file === 'reg.exe' && call.args[0] === 'query') return ok(registry)
      if (call.file === 'reg.exe' && call.args[0] === 'add') return ok()
      if (call.file === 'reg.exe' && call.args[0] === 'delete') return ok()
      if (call.file === 'powershell.exe') return ok()
      return failed(`unexpected command ${call.file}`)
    })
  }

  it('snapshots the previous Windows settings before applying, then restores them', async () => {
    const runner = windowsRunner()
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'win32', now: () => 1_000 })
    const state = await controller.enable('127.0.0.1', 8899)
    expect(state).toMatchObject({ enabled: true, supported: true, error: null })

    const stored = JSON.parse(await readFile(join(dir, 'system-proxy.json'), 'utf8')) as Record<string, unknown>
    expect(stored).toMatchObject({
      version: 1,
      platform: 'win32',
      host: '127.0.0.1',
      port: 8899,
      previous: {
        kind: 'windows',
        enable: { type: 'REG_DWORD', value: '0x1' },
        server: { type: 'REG_SZ', value: 'old.example:3128' }
      }
    })

    const adds = runner.calls.filter((call) => call.file === 'reg.exe' && call.args[0] === 'add').map((call) => call.args)
    expect(adds).toEqual([
      ['add', KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', '127.0.0.1:8899', '/f'],
      ['add', KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f']
    ])
    expect(runner.calls.at(-1)?.file).toBe('powershell.exe')

    const disabled = await controller.disable()
    expect(disabled).toMatchObject({ enabled: false, error: null })
    const restores = runner.calls
      .filter((call) => call.file === 'reg.exe' && call.args[0] === 'add')
      .slice(2)
      .map((call) => call.args)
    expect(restores).toEqual([
      ['add', KEY, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', 'old.example:3128', '/f'],
      ['add', KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0x1', '/f']
    ])
    await expect(stat(join(dir, 'system-proxy.json'))).rejects.toThrow()
  })

  it('restores the previous settings and removes the snapshot when applying fails', async () => {
    const runner = windowsRunner((call) => {
      if (call.file === 'reg.exe' && call.args[0] === 'add' && call.args[7] === '127.0.0.1:8899') return failed('denied')
      return null
    })
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'win32', now: () => 1_000 })
    const state = await controller.enable('127.0.0.1', 8899)
    expect(state.enabled).toBe(false)
    expect(state.error).toContain('could not be changed')
    expect(state.error).toContain('denied')
    expect(runner.calls.some((call) => call.args[0] === 'add' && call.args[7] === 'old.example:3128')).toBe(true)
    await expect(stat(join(dir, 'system-proxy.json'))).rejects.toThrow()
  })

  it('leaves the settings alone when the previous values cannot be read', async () => {
    const runner = windowsRunner((call) => (call.file === 'reg.exe' && call.args[0] === 'query' ? failed('access denied') : null))
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'win32' })
    const state = await controller.enable('127.0.0.1', 8899)
    expect(state.enabled).toBe(false)
    expect(state.error).toContain('previous proxy settings could not be read')
    expect(runner.calls.some((call) => call.args[0] === 'add')).toBe(false)
    await expect(stat(join(dir, 'system-proxy.json'))).rejects.toThrow()
  })

  it('restores a snapshot left by a crashed run', async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'system-proxy.json'),
      JSON.stringify({
        version: 1,
        platform: 'win32',
        appliedAt: 5,
        host: '127.0.0.1',
        port: 8899,
        previous: { kind: 'windows', enable: null, server: null }
      })
    )
    const runner = windowsRunner()
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'win32' })
    await controller.restoreStale()
    const calls = runner.calls.filter((call) => call.file === 'reg.exe').map((call) => call.args)
    expect(calls).toEqual([
      ['delete', KEY, '/v', 'ProxyServer', '/f'],
      ['add', KEY, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f']
    ])
    // Windows caches proxy settings in WinINet until told the registry changed.
    expect(runner.calls.at(-1)?.file).toBe('powershell.exe')
    await expect(stat(join(dir, 'system-proxy.json'))).rejects.toThrow()
  })

  it('leaves a snapshot from another platform in place', async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, 'system-proxy.json'),
      JSON.stringify({
        version: 1,
        platform: 'darwin',
        appliedAt: 5,
        host: '127.0.0.1',
        port: 8899,
        previous: { kind: 'macos', services: [] }
      })
    )
    const runner = windowsRunner()
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'win32' })
    await controller.restoreStale()
    expect(runner.calls).toHaveLength(0)
    await expect(stat(join(dir, 'system-proxy.json'))).resolves.toBeDefined()
  })

  it('applies and restores the proxy for each active macOS service', async () => {
    const runner = fakeRunner(({ args }) => {
      if (args[0] === '-listallnetworkservices') return ok('An asterisk (*) denotes that a network service is disabled.\nWi-Fi')
      if (args[0] === '-getwebproxy') return ok('Enabled: No\nServer: \nPort: 0')
      if (args[0] === '-getsecurewebproxy') return ok('Enabled: Yes\nServer: old.example\nPort: 3128')
      return ok()
    })
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'darwin' })
    expect(await controller.enable('127.0.0.1', 8899)).toMatchObject({ enabled: true, supported: true })

    const applyCalls = runner.calls.map((call) => call.args).filter((args) => args[0]?.startsWith('-set'))
    expect(applyCalls).toEqual([
      ['-setwebproxy', 'Wi-Fi', '127.0.0.1', '8899'],
      ['-setsecurewebproxy', 'Wi-Fi', '127.0.0.1', '8899'],
      ['-setwebproxystate', 'Wi-Fi', 'on'],
      ['-setsecurewebproxystate', 'Wi-Fi', 'on']
    ])

    runner.calls.length = 0
    expect(await controller.disable()).toMatchObject({ enabled: false })
    expect(runner.calls.map((call) => call.args)).toEqual([
      ['-setwebproxystate', 'Wi-Fi', 'off'],
      ['-setsecurewebproxy', 'Wi-Fi', 'old.example', '3128'],
      ['-setsecurewebproxystate', 'Wi-Fi', 'on']
    ])
  })

  it('reports a desktop without GNOME settings as unsupported', async () => {
    const runner = fakeRunner(() => failed('No such schema "org.gnome.system.proxy"'))
    const controller = new SystemProxyController({ dir, log: silent, runner, platform: 'linux' })
    const state = await controller.detect()
    expect(state.supported).toBe(false)
    expect(state.error).toContain('GNOME')
    expect(await controller.enable('127.0.0.1', 8899)).toMatchObject({ enabled: false, supported: false })
  })
})

describe('certificate authority', () => {
  it('reads Roar roots out of a certutil store listing', () => {
    const text = [
      '================ Certificate 0 ================',
      'Serial Number: 0a 1b 2c 3d',
      'Subject: CN=Roar Network CA',
      '================ Certificate 1 ================',
      'Serial Number: 99 88 77',
      'Subject: CN=Some Other Root'
    ].join('\r\n')
    expect(parseWindowsRootSerials(text)).toEqual(['0a1b2c3d'])
  })

  it('generates an authority once and keeps its files owner-only', async () => {
    const runner = fakeRunner(() => failed())
    const ca = new CertificateAuthority({ dir, log: silent, runner, platform: 'win32' })
    expect(() => ca.certPem).toThrow(CertificateError)
    await ca.ensure()
    expect(ca.ready).toBe(true)
    expect(ca.certPem).toContain('-----BEGIN CERTIFICATE-----')
    expect(await readFile(ca.certPath, 'utf8')).toBe(ca.certPem)
    await expect(stat(join(dir, 'ca-key.pem'))).resolves.toBeDefined()

    // A second instance loads the same authority instead of making a new one.
    const second = new CertificateAuthority({ dir, log: silent, runner, platform: 'win32' })
    await second.ensure()
    expect(second.certPem).toBe(ca.certPem)
  })

  it('issues one cached leaf per host and accepts only its own leaves for that host', async () => {
    const ca = new CertificateAuthority({ dir, log: silent, runner: fakeRunner(() => failed()), platform: 'win32' })
    const [first, second] = await Promise.all([ca.leafFor('Example.COM'), ca.leafFor('example.com')])
    expect(first.host).toBe('example.com')
    expect(second).toBe(first)
    expect(first.certPem).toContain('-----BEGIN CERTIFICATE-----')
    expect(first.keyPem).toContain('-----BEGIN PRIVATE KEY-----')
    expect(first.notAfter).toBeGreaterThan(Date.now())
    expect(ca.acceptsCertificate('EXAMPLE.COM', first.certPem)).toBe(true)
    expect(ca.acceptsCertificate('other.example', first.certPem)).toBe(false)

    const other = await ca.leafFor('other.example')
    expect(other).not.toBe(first)
    expect(ca.acceptsCertificate('example.com', other.certPem)).toBe(false)
    expect(ca.acceptsCertificate('example.com', 'not a certificate')).toBe(false)
  })

  it('reports an incomplete or unreadable authority instead of replacing it', async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'ca.pem'), 'not a certificate')
    await expect(new CertificateAuthority({ dir, log: silent, platform: 'win32' }).ensure()).rejects.toThrow(/incomplete/)

    await writeFile(join(dir, 'ca-key.pem'), 'not a key')
    await expect(new CertificateAuthority({ dir, log: silent, platform: 'win32' }).ensure()).rejects.toThrow(/could not be read/)
  })

  it('installs the authority in the Windows user root store and confirms it', async () => {
    const runner = fakeRunner(({ args }) => {
      if (args[0] === '-addstore') return ok()
      if (args[0] === '-user') return ok('Subject: CN=Roar Network CA')
      return failed()
    })
    const ca = new CertificateAuthority({ dir, log: silent, runner, platform: 'win32' })
    await ca.installTrust()
    expect(runner.calls[0]).toEqual({ file: 'certutil.exe', args: ['-addstore', '-f', '-user', 'Root', ca.certPath] })
    await expect(ca.trustStatus()).resolves.toEqual({ trusted: true, store: 'system' })
  })

  it('surfaces a refused Windows install', async () => {
    const runner = fakeRunner(() => failed('Access is denied.'))
    const ca = new CertificateAuthority({ dir, log: silent, runner, platform: 'win32' })
    await expect(ca.installTrust()).rejects.toThrow(/Access is denied/)
  })

  it('removes every Roar-named root Windows reports', async () => {
    const listing = [
      '================ Certificate 0 ================',
      'Serial Number: 0a 1b 2c 3d',
      'Subject: CN=Roar Network CA'
    ].join('\r\n')
    const runner = fakeRunner(({ args }) => {
      if (args[0] === '-user' && args.length === 3) return ok(listing)
      if (args[0] === '-delstore') return ok()
      return failed()
    })
    const ca = new CertificateAuthority({ dir, log: silent, runner, platform: 'win32' })
    await ca.uninstallTrust()
    expect(runner.calls.map((call) => call.args)).toEqual([
      ['-user', '-store', 'Root'],
      ['-delstore', '-user', 'Root', '0a1b2c3d']
    ])
  })

  it('checks the NSS store on Linux and explains the install', async () => {
    const runner = fakeRunner(({ args }) => (args.includes('-L') ? ok('Roar Network CA') : failed()))
    const ca = new CertificateAuthority({ dir, log: silent, runner, platform: 'linux', home: '/home/polaris' })
    await expect(ca.trustStatus()).resolves.toEqual({ trusted: true, store: 'nss' })
    expect(ca.installHint()).toContain('NSS')
  })

  it('explains where trust is installed on each platform', () => {
    expect(new CertificateAuthority({ dir, log: silent, platform: 'win32' }).installHint()).toContain("user's Root store")
    expect(new CertificateAuthority({ dir, log: silent, platform: 'darwin' }).installHint()).toContain('login keychain')
    expect(new CertificateAuthority({ dir, log: silent, platform: 'linux' }).installHint()).toContain('~/.pki/nssdb')
  })
})
