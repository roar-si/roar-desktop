import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const root = import.meta.dirname

// The integration suite drives the real Go daemon (`native/prowl`) over a real
// named pipe or Unix socket, with the real TypeScript engine client. It is kept
// out of `npm test` on purpose: it builds and spawns a privileged helper, which
// a unit run must never do. Run it with `npm run test:integration`.
// `network-send-security.test.ts` is the exception that needs no daemon: it
// runs the send security matrix with the service as the executor, over loopback
// origins; `network-send-security-daemon.test.ts` runs the same matrix with the
// real daemon executing every send (`npm run test:send-security` runs both).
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
