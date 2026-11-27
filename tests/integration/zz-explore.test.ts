import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'vitest'
import { ProwlClient } from '../../src/main/network/engine/client'
import { ProwlLifecycle } from '../../src/main/network/engine/lifecycle'
import { buildDaemon, root, startDaemon } from './harness'

const ps = (s: string) => spawnSync('powershell.exe', ['-NoProfile', '-Command', s], { encoding: 'utf8' }).stdout
it('explore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rpx-'))
  copyFileSync(buildDaemon(), join(dir, 'roar-prowl.exe'))
  copyFileSync(join(root, 'resources/prowl/win/wintun.dll'), join(dir, 'wintun.dll'))
  const d = await startDaemon({ binary: join(dir, 'roar-prowl.exe'), logLevel: 'debug' })
  const events: unknown[] = []
  const c = new ProwlClient({ token: d.token, clientVersion: 'x', endpoint: d.endpoint, dial: (e) => new Promise((r, j) => { const s = connect({ path: e }); s.once('connect', () => r(s)); s.once('error', j) }), log: { debug: console.log, info: console.log, warn: console.log, error: console.log }, reconnect: false }, { onEvent: (e) => events.push(e), onInvalidEvent: (m) => console.log('INVALID', m) })
  const l = new ProwlLifecycle(c)
  await l.negotiate()
  const st = await l.start({ transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 0 })
  console.log('STATUS', JSON.stringify(st))
  console.log(ps("Get-NetIPAddress -InterfaceAlias 'Roar Prowl' -ErrorAction SilentlyContinue | Format-Table -AutoSize | Out-String -Width 200"))
  console.log(ps("Find-NetRoute -RemoteIPAddress 1.1.1.1 | Select-Object InterfaceAlias,IPAddress,DestinationPrefix,NextHop | Format-List | Out-String -Width 200"))
  const r = await new Promise<string>((res) => { const s = connect({ host: '1.1.1.1', port: 80 }); let d = ''; s.on('connect', () => { console.log('LOCAL', s.localAddress, s.localPort); s.write('HEAD / HTTP/1.1\r\nHost: one.one.one.one\r\nConnection: close\r\n\r\n') }); s.on('data', (b) => (d += b)); s.on('close', () => res(d.slice(0, 40))); s.on('error', (e) => res('ERR ' + e.message)) })
  console.log('TCP', JSON.stringify(r))
  await new Promise((x) => setTimeout(x, 3000))
  console.log('STATUS2', JSON.stringify(await l.status()))
  console.log('EVENTS', JSON.stringify(events).slice(0, 3000))
  await new Promise((x) => setTimeout(x, 12000))
  console.log('STATUS3', JSON.stringify(await l.status()))
  await l.stop().catch((e) => console.log('STOP', String(e)))
  c.close()
  console.log(d.log())
  await d.stop()
}, 120_000)
