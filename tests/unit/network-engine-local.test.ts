import { describe, expect, it } from 'vitest'
import { ENGINE_GODEBUG, engineEnvironment, localEngineArgs, localEngineEndpoint } from '../../src/main/network/engine/local'

describe('the per-account engine launch', () => {
  it('starts the engine with the GODEBUG its HTTP/2 server needs, keeping any other setting', () => {
    expect(engineEnvironment({ PATH: '/bin' })).toEqual({ PATH: '/bin', GODEBUG: ENGINE_GODEBUG })
    expect(engineEnvironment({ GODEBUG: 'madvdontneed=1' }).GODEBUG).toBe(`madvdontneed=1,${ENGINE_GODEBUG}`)
    expect(engineEnvironment({ GODEBUG: ENGINE_GODEBUG }).GODEBUG).toBe(ENGINE_GODEBUG)
  })

  it('ties the engine to its lifeline and admits only this account', () => {
    const windows = localEngineArgs({ stateDir: 'C:/s', tokenPath: 'C:/s/token', endpoint: 'pipe-name', platform: 'win32', sid: 'S-1-5-21-1', uid: null, gid: null })
    expect(windows).toEqual(expect.arrayContaining(['run', '--lifeline-stdin', '--peer-account', 'S-1-5-21-1']))
    const linux = localEngineArgs({ stateDir: '/s', tokenPath: '/s/token', endpoint: '/s/engine.sock', platform: 'linux', sid: null, uid: 1000, gid: 1000 })
    expect(linux).toEqual(expect.arrayContaining(['--peer-uid', '1000', '--peer-gid', '1000', '--lifeline-stdin']))
    expect(() => localEngineArgs({ stateDir: '/s', tokenPath: '/s/t', endpoint: '/s/e', platform: 'win32', sid: null, uid: null, gid: null })).toThrow(/security identifier/)
  })

  it('names a private pipe on Windows and keeps a Unix socket path inside sun_path', () => {
    expect(localEngineEndpoint('C:/state', 'win32', null)).toMatch(/^\\\\\.\\pipe\\roar-prowl-user-[0-9a-f]{12}$/)
    expect(localEngineEndpoint('/home/a/.config/Roar/network/engine', 'linux', 1000)).toBe('/home/a/.config/Roar/network/engine/engine.sock')
    const deep = `/home/${'x'.repeat(120)}/engine`
    const fallback = localEngineEndpoint(deep, 'darwin', 501)
    expect(Buffer.byteLength(fallback)).toBeLessThanOrEqual(104)
    expect(fallback).toMatch(/roar-prowl-501-[0-9a-f]{12}\.sock$/)
  })
})
