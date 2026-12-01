import { createServer } from 'node:net'

/**
 * A loopback TCP port nothing is listening on right now. Tests that start
 * Roar's proxy use it instead of the default 8899, so they neither collide with
 * each other when files run in parallel nor with a Roar app the developer has
 * open on the same machine.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('No free port was assigned.'))))
    })
  })
}
