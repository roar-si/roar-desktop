#!/usr/bin/env node
/**
 * A dependency-free control client for the installed helper, for the
 * packaged-install tests (tests/install/install.mjs).
 *
 *   node client.mjs hello  [--endpoint E] [--token-file F]
 *   node client.mjs status [--endpoint E] [--token-file F]
 *   node client.mjs cycle  [--endpoint E] [--token-file F]   # start transparent, check, stop, check idle
 *
 * It speaks the same wire as src/main/network/engine/rpc.ts — a 4-byte
 * big-endian length, then UTF-8 JSON-RPC 2.0 — and needs nothing but Node, so
 * it also runs inside the packaged, signed Roar executable with
 * ELECTRON_RUN_AS_NODE=1. That is how the test proves the installed helper's
 * peer-signature policy: the same script is admitted when Roar runs it and
 * refused when an unsigned (or differently signed) Node does.
 *
 * Prints one JSON object; exits 0 on success, 1 on any failure, 3 when the
 * helper refused the connection.
 */

import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
function repositoryProtocol() {
  return Number(/PROWL_PROTOCOL_VERSION = (\d+)/.exec(readFileSync(join(ROOT, 'src', 'shared', 'prowl.ts'), 'utf8'))?.[1])
}

function defaults() {
  if (process.platform === 'win32') {
    const programData = process.env.ProgramData ?? 'C:\\ProgramData'
    return { endpoint: '\\\\.\\pipe\\roar-prowl', tokenFile: `${programData}\\Roar\\prowl\\token` }
  }
  if (process.platform === 'darwin') return { endpoint: '/var/run/roar-prowl.sock', tokenFile: '/Library/Application Support/Roar/prowl/token' }
  return { endpoint: '/run/roar-prowl.sock', tokenFile: '/var/lib/roar-prowl/token' }
}

function parseArgs(argv) {
  const options = { ...defaults(), command: argv[0] ?? 'hello' }
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--endpoint') options.endpoint = argv[++i]
    else if (argv[i] === '--token-file') options.tokenFile = argv[++i]
    else if (argv[i] === '--expect-pid') options.expectPid = Number(argv[++i])
    else if (argv[i] === '--protocol') options.protocol = Number(argv[++i])
  }
  return options
}

class Channel {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.next = 1
    this.pending = new Map()
    this.closed = null
    socket.on('data', (chunk) => this.onData(chunk))
    socket.on('error', (error) => this.fail(error))
    socket.on('close', () => this.fail(new Error('the helper closed the connection')))
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32BE(0)
      if (this.buffer.length < 4 + size) return
      const message = JSON.parse(this.buffer.subarray(4, 4 + size).toString('utf8'))
      this.buffer = this.buffer.subarray(4 + size)
      if (message.id !== undefined && message.method !== undefined) {
        // The helper asking the control plane something (a leaf): this client
        // offers nothing, which the helper handles as an unavailable control plane.
        this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not offered', data: { code: 'E_UNAVAILABLE' } } })
        continue
      }
      if (message.id === undefined) continue // an event notification
      const waiter = this.pending.get(message.id)
      if (!waiter) continue
      this.pending.delete(message.id)
      if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.data?.code }))
      else waiter.resolve(message.result)
    }
  }

  send(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    const frame = Buffer.alloc(4 + body.length)
    frame.writeUInt32BE(body.length, 0)
    body.copy(frame, 4)
    this.socket.write(frame)
  }

  call(method, params, timeoutMs = 70_000) {
    if (this.closed) return Promise.reject(this.closed)
    const id = this.next++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        }
      })
      this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  fail(error) {
    if (this.closed) return
    this.closed = error
    for (const waiter of this.pending.values()) waiter.reject(error)
    this.pending.clear()
  }

  close() {
    this.socket.destroy()
  }
}

function open(endpoint) {
  return new Promise((resolvePromise, reject) => {
    const socket = connect(endpoint)
    socket.once('connect', () => resolvePromise(new Channel(socket)))
    socket.once('error', reject)
  })
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const report = { command: options.command, executable: process.execPath }
  let channel
  try {
    const token = readFileSync(options.tokenFile, 'utf8').trim()
    channel = await open(options.endpoint)
    const hello = await channel.call('system.hello', { protocol: options.protocol ?? repositoryProtocol(), clientVersion: 'install-test', token })
    report.hello = { version: hello.version, protocol: hello.protocol, elevated: hello.privilege.elevated, user: hello.privilege.user, executable: hello.executable }
    report.status = await channel.call('system.status')
    if (options.command === 'cycle') {
      if (report.status.state !== 'idle') throw new Error(`the helper was ${report.status.state} before capture was enabled`)
      // Heartbeats keep the helper from treating the client as gone while
      // interception runs (10 s without one fails open).
      const beat = setInterval(() => void channel.call('system.heartbeat', undefined, 5_000).catch(() => undefined), 2_000)
      try {
        const started = await channel.call('system.start', { transparent: true, capture: false, captureLan: false, quic: false, dns: false, bodyLimit: 65_536, decrypt: false })
        report.running = { state: started.state, interface: started.interface ?? null, routes: (started.routes ?? []).map((route) => route.network) }
        if (started.state !== 'running') throw new Error(`start left the helper ${started.state}`)
        if (!started.interface) throw new Error('interception is running without a tunnel interface')
        if (options.expectPid) {
          // Attribution must see another account's process: the snapshot is
          // warm while interception runs, so poll it briefly.
          let found = null
          for (let attempt = 0; attempt < 20 && !found; attempt++) {
            const listed = await channel.call('processes.list')
            found = listed.processes.find((entry) => entry.pid === options.expectPid) ?? null
            if (!found) await pause(500)
          }
          report.attributed = found
          if (!found) throw new Error(`process attribution did not see pid ${options.expectPid}`)
        }
        await pause(1_000)
        const stopped = await channel.call('system.stop')
        report.stopped = { state: stopped.state, interface: stopped.interface ?? null, routes: (stopped.routes ?? []).length }
        if (stopped.state !== 'idle') throw new Error(`stop left the helper ${stopped.state}`)
        if (stopped.interface || (stopped.routes ?? []).length > 0) throw new Error('stop left a tunnel or routes behind')
      } finally {
        clearInterval(beat)
      }
    }
    report.ok = true
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    channel.close()
    process.exit(0)
  } catch (error) {
    report.ok = false
    report.error = error instanceof Error ? error.message : String(error)
    report.code = error?.code ?? null
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    channel?.close()
    const refused = /closed the connection|EPIPE|ECONNRESET|E_PIPE_AUTH|E_PEER/i.test(report.error) || report.code === 'E_PIPE_AUTH'
    process.exit(refused ? 3 : 1)
  }
}

void main()
