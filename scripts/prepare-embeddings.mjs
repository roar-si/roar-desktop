#!/usr/bin/env node
/**
 * Assembles the embedding model Roar ships for semantic codebase search.
 *
 *   npm run embeddings:prepare            # download (or reuse) the pinned model
 *   npm run embeddings:prepare -- --check # validate an existing bundle only
 *   npm run embeddings:prepare -- --force # download again even when it is valid
 *
 * Dependency-free (Node 22+). Every file is downloaded from a fixed Hugging Face
 * commit and verified against its size and SHA-256 before it is installed, so
 * the bundle is identical on every machine and nothing is fetched at runtime.
 * The model is platform-independent; the ONNX runtime that executes it comes
 * from the `onnxruntime-node` dependency.
 */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE = resolve(HERE, '..', 'resources', 'embeddings')
const CACHE = join(BUNDLE, '.cache')

/** The model, pinned to a commit of its ONNX export. */
const MODEL = {
  id: 'granite-embedding-small-english-r2',
  source: 'onnx-community/granite-embedding-small-english-r2-ONNX',
  upstream: 'ibm-granite/granite-embedding-small-english-r2',
  commit: '1dc7835ba0cb9c76a3618d0bf0c427c97671b3c8',
  license: 'Apache-2.0',
  dimensions: 384,
  maxTokens: 8192,
  pooling: 'cls',
  files: [
    { path: 'onnx/model_quantized.onnx', name: 'model_quantized.onnx', size: 598_902, sha256: 'a3fad524afc3f060216a8ddbb1ac89c9b6498fba8995b5718bde879076a2e9ba' },
    { path: 'onnx/model_quantized.onnx_data', name: 'model_quantized.onnx_data', size: 51_885_568, sha256: '1f4cf47e4adec7f7ae09db03d071ba8667e07f9a4203142c7efa8d37fe453597' },
    { path: 'tokenizer.json', name: 'tokenizer.json', size: 2_128_614, sha256: 'feeb83348dcb033bc6b9d2e1f7906ca9eb2d122845000c9416d894d7c2927149' },
    { path: 'tokenizer_config.json', name: 'tokenizer_config.json', size: 20_839, sha256: 'ce06781b38bb393db68c9e0709bddd31ef5d88f2c6fbb3fd9f369778fb85e451' },
    { path: 'config.json', name: 'config.json', size: 1_526, sha256: '1a1710c20911da8c96179716bf44058e54cca6fa7952cce77be83ef05edae3ee' }
  ]
}

/** The license text the model is distributed under, shipped next to it. */
const LICENSE = {
  url: 'https://www.apache.org/licenses/LICENSE-2.0.txt',
  name: 'LICENSE',
  size: 11_358,
  sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'
}

const args = new Set(process.argv.slice(2))
const FORCE = args.has('--force')
const CHECK_ONLY = args.has('--check')
if (args.has('--help') || args.has('-h')) {
  console.log('Usage: node scripts/prepare-embeddings.mjs [--check] [--force]')
  process.exit(0)
}

const MODEL_DIR = join(BUNDLE, MODEL.id)
const MANIFEST = join(BUNDLE, 'manifest.json')

function log(message) {
  console.log(`[embeddings] ${message}`)
}

function fail(message) {
  console.error(`[embeddings] ${message}`)
  process.exit(1)
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} kB`
}

async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** Whether `path` holds exactly the expected bytes. */
async function matches(path, expected) {
  try {
    const info = await stat(path)
    return info.size === expected.size && (await sha256File(path)) === expected.sha256
  } catch {
    return false
  }
}

async function download(url, destination, expected) {
  if (await matches(destination, expected)) {
    log(`Using cached ${destination.split(/[\\/]/).pop()} (${formatBytes(expected.size)})`)
    return
  }
  await mkdir(dirname(destination), { recursive: true })
  log(`Downloading ${url}`)
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'Roar-build/1.0' },
    signal: AbortSignal.timeout(10 * 60_000)
  })
  if (!response.ok) fail(`Download failed: ${response.status} ${response.statusText} for ${url}`)
  if (!response.body) fail(`Download returned no body for ${url}`)
  const partial = `${destination}.part`
  const hash = createHash('sha256')
  let size = 0
  await pipeline(
    Readable.fromWeb(response.body),
    async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk)
        size += chunk.length
        yield chunk
      }
    },
    createWriteStream(partial)
  )
  const digest = hash.digest('hex')
  if (size !== expected.size) fail(`Size mismatch for ${url}: expected ${expected.size}, got ${size}`)
  if (digest !== expected.sha256) fail(`Checksum mismatch for ${url}: expected ${expected.sha256}, got ${digest}`)
  await rename(partial, destination)
  log(`Downloaded ${formatBytes(size)} (sha256 ${digest.slice(0, 16)}…)`)
}

/** Every installed file with its expected size and checksum. */
function installedFiles() {
  return [...MODEL.files.map((file) => ({ ...file, target: join(MODEL_DIR, file.name) })), { ...LICENSE, target: join(MODEL_DIR, LICENSE.name) }]
}

async function check() {
  let manifest
  try {
    manifest = JSON.parse(await readFile(MANIFEST, 'utf8'))
  } catch {
    return { ok: false, reason: 'manifest.json is missing or unreadable' }
  }
  if (manifest.model?.id !== MODEL.id || manifest.model?.commit !== MODEL.commit) {
    return { ok: false, reason: `the bundle holds ${manifest.model?.id ?? 'an unknown model'}@${manifest.model?.commit ?? '?'}, expected ${MODEL.id}@${MODEL.commit}` }
  }
  for (const file of installedFiles()) {
    if (!(await matches(file.target, file))) return { ok: false, reason: `${file.name} is missing or does not match its checksum` }
  }
  return { ok: true }
}

async function main() {
  const status = await check()
  if (CHECK_ONLY) {
    if (!status.ok) fail(`The embedding bundle is not valid: ${status.reason}. Run npm run embeddings:prepare.`)
    log(`The embedding bundle is valid (${MODEL.id}@${MODEL.commit.slice(0, 12)}).`)
    return
  }
  if (status.ok && !FORCE) {
    log(`The embedding bundle is up to date (${MODEL.id}@${MODEL.commit.slice(0, 12)}).`)
    return
  }
  if (!status.ok) log(`Preparing the bundle: ${status.reason}.`)

  for (const file of MODEL.files) {
    await download(`https://huggingface.co/${MODEL.source}/resolve/${MODEL.commit}/${file.path}`, join(CACHE, file.name), file)
  }
  await download(LICENSE.url, join(CACHE, LICENSE.name), LICENSE)

  // Install into a fresh folder, then swap it in, so a failed run never leaves
  // a half-written model behind.
  const staging = `${MODEL_DIR}.staging`
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  for (const file of installedFiles()) {
    const data = await readFile(join(CACHE, file.name))
    await writeFile(join(staging, file.name), data)
  }
  await rm(MODEL_DIR, { recursive: true, force: true })
  await rename(staging, MODEL_DIR)
  await writeFile(
    MANIFEST,
    `${JSON.stringify(
      {
        model: {
          id: MODEL.id,
          source: MODEL.source,
          upstream: MODEL.upstream,
          commit: MODEL.commit,
          license: MODEL.license,
          dimensions: MODEL.dimensions,
          maxTokens: MODEL.maxTokens,
          pooling: MODEL.pooling,
          onnx: 'model_quantized.onnx',
          files: installedFiles().map((file) => ({ name: file.name, size: file.size, sha256: file.sha256 }))
        }
      },
      null,
      2
    )}\n`
  )
  const verified = await check()
  if (!verified.ok) fail(`The bundle did not verify after installing: ${verified.reason}`)
  const total = installedFiles().reduce((sum, file) => sum + file.size, 0)
  log(`Installed ${MODEL.id} (${formatBytes(total)}) in ${MODEL_DIR}`)
}

await main()
