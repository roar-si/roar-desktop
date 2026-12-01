#!/usr/bin/env node
/**
 * Builds the prowl daemon for the local platform, so the integration suite can
 * drive the *real* binary over a real control channel instead of a fake.
 *
 *   npm run prowl:build            # build into resources/prowl/bin
 *   node scripts/build-prowl.mjs --print  # print the output path only
 *
 * The binary is not committed: `resources/prowl/` is ignored, and a release
 * build produces the signed executable separately. This is the development and
 * test artifact.
 *
 * The build is a plain `go build` of `native/prowl/cmd/roar-prowl`, with the
 * version stamped from package.json so the handshake reports something the test
 * can assert. `go` must be on PATH; a machine without it is told so rather than
 * failing with a stack trace.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const MODULE = join(ROOT, 'native', 'prowl')
const OUT_DIR = join(ROOT, 'resources', 'prowl', 'bin')
const WINDOWS = process.platform === 'win32'
const OUT = join(OUT_DIR, WINDOWS ? 'roar-prowl.exe' : 'roar-prowl')

/** The output path, so another script can find the binary without rebuilding. */
export function prowlBinaryPath() {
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
  // `go build` is idempotent and fast when nothing changed, so a rebuild is
  // cheap; a stale binary left from an earlier source would be worse.
  const go = spawnSync('go', ['version'], { encoding: 'utf8' })
  if (go.status !== 0) {
    console.error('[prowl-build] `go` is not on PATH; install Go to build the daemon for the integration tests.')
    process.exit(1)
  }
  mkdirSync(OUT_DIR, { recursive: true })
  const build = spawnSync('go', ['build', '-trimpath', '-ldflags', `-X main.version=${version()}`, '-o', OUT, './cmd/roar-prowl'], {
    cwd: MODULE,
    stdio: 'inherit',
    env: process.env
  })
  if (build.status !== 0) {
    console.error('[prowl-build] the daemon did not build.')
    process.exit(build.status ?? 1)
  }
  if (!existsSync(OUT)) {
    console.error(`[prowl-build] the build reported success but ${OUT} is missing.`)
    process.exit(1)
  }
  console.log(`[prowl-build] built ${OUT}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
