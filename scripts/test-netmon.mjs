#!/usr/bin/env node
/**
 * `npm run test:netmon` — the network-change matrix: interface switches, VPNs
 * appearing and disappearing, suspend and resume, and the loss of the default
 * route, as the daemon's monitor classifies and reacts to them
 * (native/prowl/internal/netmon), plus the route set it reinstalls
 * (internal/routes) and the backend's fail-open (internal/backend).
 *
 * The decisions run everywhere over recorded tables. The kernel-facing parts
 * need privilege: with ROAR_E2E_ALLOW_PRIVILEGED=1 the Linux netlink source is
 * driven by a real dummy interface, and the privileged data-plane suite
 * (`npm run test:dataplane`) deletes a real split route underneath a running
 * daemon. `go` must be on PATH.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const go = spawnSync('go', ['version'], { encoding: 'utf8' })
if (go.status !== 0) {
  console.error('[test:netmon] `go` is not on PATH; install Go to run the network-change matrix.')
  process.exit(1)
}
const result = spawnSync('go', ['test', '-count=1', './internal/netmon/...', './internal/routes/...', './internal/backend/...'], {
  cwd: join(root, 'native', 'prowl'),
  stdio: 'inherit'
})
process.exit(result.status ?? 1)
