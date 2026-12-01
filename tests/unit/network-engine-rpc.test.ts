import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { PROWL_MAX_FRAME, ProwlError } from '../../src/shared/prowl'
import { encodeFrame, FrameDecoder, ProwlRpc, ProwlTransportError } from '../../src/main/network/engine/rpc'
import { createDuplexPair } from '../helpers/prowl-daemon'

const resultSchema = z.object({ value: z.number() })

describe('wire framing', () => {
  it('round trips a frame', () => {
    const decoder = new FrameDecoder()
    const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }))
    expect(decoder.push(encodeFrame(payload))).toEqual([payload])
  })

  it('reassembles a frame split across chunks at any boundary', () => {
    const decoder = new FrameDecoder()
    const payload = Buffer.from('x'.repeat(1_000))
    const frame = encodeFrame(payload)
    const received: Buffer[] = []
    for (let index = 0; index < frame.length; index += 7) {
      received.push(...decoder.push(frame.subarray(index, Math.min(index + 7, frame.length))))
    }
    expect(received).toEqual([payload])
  })

  it('returns several frames from one chunk in order', () => {
    const decoder = new FrameDecoder()
    const first = Buffer.from('first')
    const second = Buffer.from('second')
    const combined = Buffer.concat([encodeFrame(first), encodeFrame(second)])
    expect(decoder.push(combined)).toEqual([first, second])
  })

  it('refuses a frame above the maximum', () => {
    const decoder = new FrameDecoder()
    const header = Buffer.alloc(4)
    header.writeUInt32BE(PROWL_MAX_FRAME + 1, 0)
    expect(() => decoder.push(header)).toThrow(ProwlTransportError)
  })

  it('refuses an empty frame', () => {
    const decoder = new FrameDecoder()
    const header = Buffer.alloc(4)
    header.writeUInt32BE(0, 0)
    expect(() => decoder.push(header)).toThrow(ProwlTransportError)
  })

  it('refuses encoding an oversized payload', () => {
    expect(() => encodeFrame(Buffer.alloc(PROWL_MAX_FRAME + 1))).toThrow(ProwlTransportError)
  })
})

describe('rpc calls', () => {
  it('answers a call with its matching result', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose: () => {} })
    daemonEnd.on('data', (chunk: Buffer) => {
      const message = JSON.parse(chunk.subarray(4).toString('utf8'))
      daemonEnd.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { value: 42 } })))
    })
    await expect(rpc.call('test.method', { n: 1 }, resultSchema)).resolves.toEqual({ value: 42 })
    rpc.close()
  })

  it('serializes params and omits them when undefined', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose: () => {} })
    const seen: any[] = []
    daemonEnd.on('data', (chunk: Buffer) => {
      seen.push(JSON.parse(chunk.subarray(4).toString('utf8')))
      daemonEnd.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: seen.length, result: null })))
    })
    await rpc.call('with.params', { a: 1 }, z.unknown())
    await rpc.call('without.params', undefined, z.unknown())
    expect(seen[0]).toMatchObject({ method: 'with.params', params: { a: 1 } })
    expect(seen[1]).toMatchObject({ method: 'without.params' })
    expect(seen[1]).not.toHaveProperty('params')
    rpc.close()
  })

  it('throws the typed error the daemon answered with', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose: () => {} })
    daemonEnd.on('data', (chunk: Buffer) => {
      const message = JSON.parse(chunk.subarray(4).toString('utf8'))
      daemonEnd.write(
        encodeFrame(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'Interception is already on.', data: { code: 'E_ALREADY_RUNNING', detail: { state: 'running' } } }
          })
        )
      )
    })
    const failure = await rpc.call('system.start', undefined, resultSchema).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProwlError)
    const prowl = failure as ProwlError
    expect(prowl.type).toBe('E_ALREADY_RUNNING')
    expect(prowl.detail).toEqual({ state: 'running' })
    rpc.close()
  })

  it('cancels a pending call when the connection closes', async () => {
    const [clientEnd] = createDuplexPair()
    const onClose = vi.fn()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose })
    const pending = rpc.call('slow.method', undefined, resultSchema)
    clientEnd.destroy()
    await expect(pending).rejects.toThrow(/closed/)
    expect(onClose).toHaveBeenCalled()
  })

  it('times a call out at its deadline', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    // A daemon that reads and never answers.
    daemonEnd.on('data', () => {})
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose: () => {} }, { timeoutMs: 20 })
    await expect(rpc.call('slow.method', undefined, resultSchema)).rejects.toThrow(/did not answer slow.method/)
    rpc.close()
  })

  it('routes a notification to its owner', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const notifications: Array<{ method: string; params: unknown }> = []
    const rpc = new ProwlRpc(clientEnd, {
      onNotification: (method, params) => notifications.push({ method, params }),
      onClose: () => {}
    })
    daemonEnd.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', method: 'events.push', params: { type: 'diagnostic' } })))
    await vi.waitFor(() => expect(notifications).toHaveLength(1))
    expect(notifications[0]).toEqual({ method: 'events.push', params: { type: 'diagnostic' } })
    rpc.close()
  })

  it('closes the connection when the daemon answers an unknown id', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const onClose = vi.fn()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose })
    daemonEnd.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', id: 99, result: null })))
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(rpc['closed']).toBe(true)
  })

  it('closes the connection on a malformed frame instead of guessing', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const onClose = vi.fn()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose })
    daemonEnd.write(encodeFrame('not json'))
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled())
    rpc.close()
  })

  it('sends notifications without an id', async () => {
    const [clientEnd, daemonEnd] = createDuplexPair()
    const rpc = new ProwlRpc(clientEnd, { onNotification: () => {}, onClose: () => {} })
    const seen: any[] = []
    daemonEnd.on('data', (chunk: Buffer) => seen.push(JSON.parse(chunk.subarray(4).toString('utf8'))))
    rpc.notify('side.channel', { hello: true })
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toMatchObject({ jsonrpc: '2.0', method: 'side.channel', params: { hello: true } })
    expect(seen[0].id).toBeUndefined()
    rpc.close()
  })
})
