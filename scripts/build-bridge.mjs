#!/usr/bin/env node
/**
 * Builds the Roar bridge, the native-messaging host Chrome launches for the
 * Roar extension, for the local platform.
 *
 *   npm run bridge:build            # build into resources/bridge/bin
 *   node scripts/build-bridge.mjs --print  # print the output path only
 *
 * The binary is not committed: `resources/bridge/` is a build artifact, like
 * `resources/prowl/`. A plain `go build` of `native/bridge/cmd/roar-bridge`,
 * with the version stamped from package.json. `go` must be on PATH.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const MODULE = join(ROOT, 'native', 'bridge')
const OUT_DIR = join(ROOT, 'resources', 'bridge', 'bin')
const WINDOWS = process.platform === 'win32'
const OUT = join(OUT_DIR, WINDOWS ? 'roar-bridge.exe' : 'roar-bridge')

/** The output path, so another script can find the binary without rebuilding. */
export function bridgeBinaryPath() {
  return OUT
}

function version() {
  try {
    return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? 'dev'
  } catch {
    return 'dev'
  }
}

function main() {
  if (process.argv.includes('--print')) {
    process.stdout.write(`${OUT}\n`)
    return
  }
  const go = spawnSync('go', ['version'], { encoding: 'utf8' })
  if (go.status !== 0) {
    console.error('[bridge-build] `go` is not on PATH; install Go to build the native-messaging host.')
    process.exit(1)
  }
  mkdirSync(OUT_DIR, { recursive: true })
  const build = spawnSync('go', ['build', '-trimpath', '-ldflags', `-X main.version=${version()}`, '-o', OUT, './cmd/roar-bridge'], {
    cwd: MODULE,
    stdio: 'inherit',
    env: process.env
  })
  if (build.status !== 0) {
    console.error('[bridge-build] the native-messaging host did not build.')
    process.exit(build.status ?? 1)
  }
  if (!existsSync(OUT)) {
    console.error(`[bridge-build] the build reported success but ${OUT} is missing.`)
    process.exit(1)
  }
  console.log(`[bridge-build] built ${OUT}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
