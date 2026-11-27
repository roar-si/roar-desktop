import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const root = import.meta.dirname

// The integration suite drives the real Go daemon (`native/prowl`) over a real
// named pipe or Unix socket, with the real TypeScript engine client. It is kept
// out of `npm test` on purpose: it builds and spawns a privileged helper, which
// a unit run must never do. Run it with `npm run test:integration`.
// `network-send-security.test.ts` is the exception that needs no daemon: it
// drives the real service, proxy and approval controller over loopback origins
// (`npm run test:send-security` runs it alone).
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(root, 'src/shared'),
      '@': resolve(root, 'src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    // One daemon at a time: the tests share a build of the binary and each starts
    // its own endpoint, so running files in parallel would only multiply the
    // build cost and the ports in flight.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000
  }
})
