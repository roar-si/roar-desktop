import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type {
  BinaryReport,
  ProjectDigest,
  SourceFileDigest
} from '@shared/schemas'
import { parseElf } from './elf'
import { MACHO_FAT, MACHO_MAGICS, parseMacho } from './macho'
import { parsePe } from './pe'
import { extractStrings, fileEntropy } from './strings'

export class AnalysisError extends Error {}

// Large enough to hold real-world binaries (an Electron app's own exe can be
// ~250 MB with its import table near the end) so imports still parse; beyond
// this the file is hashed and scanned only up to the limit.
const PARSE_LIMIT = 320 * 1024 * 1024
const MAX_FILE = 600 * 1024 * 1024

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'out', 'build', '.next', '.nuxt',
  '.cache', '.turbo', 'coverage', '.venv', 'venv', '__pycache__', '.mypy_cache',
  '.pytest_cache', 'target', 'bin', 'obj', '.idea', '.gradle'
])

/** PE imports that commonly appear in code injection, surfaced for defensive review. */
const INJECTION_APIS = new Set([
  'VirtualAllocEx', 'WriteProcessMemory', 'CreateRemoteThread', 'NtCreateThreadEx',
  'SetWindowsHookExA', 'SetWindowsHookExW', 'QueueUserAPC', 'OpenProcess',
  'LoadLibraryA', 'LoadLibraryW', 'GetProcAddress', 'WinExec', 'ShellExecuteA', 'ShellExecuteW'
])

function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function readPrefix(path: string, limit: number): Promise<Uint8Array> {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(limit)
    const { bytesRead } = await handle.read(buffer, 0, limit, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function detectFormat(bytes: Uint8Array): BinaryReport['format'] {
  if (bytes.length >= 4) {
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return 'elf'
    if (bytes[0] === 0x4d && bytes[1] === 0x5a) return 'pe' // "MZ"
    const magicLE = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0
    const magicBE = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
    if (MACHO_MAGICS.has(magicLE) || MACHO_FAT.has(magicBE)) return 'macho'
  }
  return 'unknown'
}

/**
 * Produces a static structural report for a binary file: hashes, format,
 * architecture, sections, imported libraries, readable strings and entropy.
 * It only reads and parses the bytes; it never loads, maps, or executes them.
 */
export async function analyzeBinary(path: string): Promise<BinaryReport> {
  const info = await stat(path)
  if (!info.isFile()) throw new AnalysisError('That path is not a file.')
  if (info.size === 0) throw new AnalysisError('That file is empty.')
  if (info.size > MAX_FILE) throw new AnalysisError('That file is too large to analyze (over 512 MB).')

  const bytes = await readPrefix(path, Math.min(info.size, PARSE_LIMIT))
  const sha256 = await hashFile(path)
  const format = detectFormat(bytes)
  const notes: string[] = []
  if (info.size > PARSE_LIMIT) notes.push(`Only the first ${PARSE_LIMIT / (1024 * 1024)} MB were parsed; the rest was hashed but not scanned.`)

  const report: BinaryReport = {
    kind: 'binary',
    name: basename(path),
    path,
    size: info.size,
    sha256,
    format,
    summary: 'Unrecognized binary format',
    entropy: fileEntropy(bytes),
    sections: [],
    imports: [],
    strings: extractStrings(bytes),
    notes
  }

  try {
    if (format === 'pe') {
      const pe = parsePe(bytes)
      report.summary = pe.summary
      report.arch = pe.arch
      report.subsystem = pe.subsystem
      report.sections = pe.sections
      report.imports = pe.imports
      report.notes.push(...pe.notes)
      flagInjectionApis(report)
    } else if (format === 'elf') {
      const elf = parseElf(bytes)
      report.summary = elf.summary
      report.arch = elf.arch
      report.endianness = elf.endianness
      report.sections = elf.sections
      report.imports = elf.imports
      report.notes.push(...elf.notes)
    } else if (format === 'macho') {
      const macho = parseMacho(bytes)
      report.summary = macho.summary
      report.arch = macho.arch
      report.endianness = macho.endianness
      report.imports = macho.imports
      report.notes.push(...macho.notes)
    } else {
      report.notes.push('No PE, ELF, or Mach-O signature was found. Showing strings and entropy only.')
    }
  } catch (error) {
    report.notes.push(`Header parsing failed (${error instanceof Error ? error.message : 'unknown error'}); showing strings and entropy only.`)
  }

  if (report.entropy >= 7.2) {
    report.notes.push(`High overall entropy (${report.entropy.toFixed(2)}/8). The file may be packed, compressed, or encrypted.`)
  }
  return report
}

function flagInjectionApis(report: BinaryReport): void {
  const found = new Set<string>()
  for (const entry of report.imports) {
    for (const symbol of entry.symbols) if (INJECTION_APIS.has(symbol)) found.add(symbol)
  }
  if (found.size >= 2) {
    report.notes.push(`Imports often seen in code injection or dynamic loading: ${[...found].join(', ')}. Review their use.`)
  }
}

/* ───────────── Source project digest ───────────── */

const DIGEST_MAX_FILES = 4000
const DIGEST_MAX_TREE_LINES = 1200
const DIGEST_MAX_EXCERPTS = 12
const DIGEST_EXCERPT_CHARS = 2000
const DIGEST_EXCERPT_MAX_SIZE = 64 * 1024

const CENTRAL_FILES = new Set([
  'readme.md', 'readme', 'readme.txt', 'package.json', 'cargo.toml', 'go.mod',
  'pyproject.toml', 'requirements.txt', 'pom.xml', 'build.gradle', 'cmakelists.txt',
  'dockerfile', 'makefile', 'tsconfig.json'
])

function isCentral(name: string, depth: number): boolean {
  const lower = name.toLowerCase()
  if (CENTRAL_FILES.has(lower)) return true
  const stem = lower.replace(/\.[^.]+$/, '')
  return depth <= 1 && (stem === 'main' || stem === 'index' || stem === 'app' || stem === 'mod')
}

function looksBinaryName(ext: string): boolean {
  return new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'pdf', 'zip', 'gz', 'tar', 'rar', '7z',
    'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'class', 'jar', 'wasm', 'woff', 'woff2', 'ttf',
    'otf', 'mp3', 'mp4', 'mov', 'avi', 'wav', 'ogg', 'webm', 'psd', 'sqlite', 'db', 'lock'
  ]).has(ext)
}

/**
 * Walks a source tree and builds a bounded digest: a file tree, a language
 * breakdown, and short excerpts of the central files, for the model to reason
 * about a project's architecture without ingesting every file.
 */
export async function digestProject(root: string): Promise<ProjectDigest> {
  const info = await stat(root).catch(() => null)
  if (!info?.isDirectory()) throw new AnalysisError('That path is not a folder.')

  const treeLines: string[] = []
  const files: SourceFileDigest[] = []
  const languages = new Map<string, number>()
  let fileCount = 0
  let totalBytes = 0
  let truncatedTree = false

  const walk = async (dir: string, rel: string, depth: number, prefix: string): Promise<void> => {
    if (fileCount >= DIGEST_MAX_FILES || treeLines.length >= DIGEST_MAX_TREE_LINES) {
      truncatedTree = true
      return
    }
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const visible = dirents
      .filter((dirent) => !(dirent.isDirectory() && IGNORED_DIRS.has(dirent.name)))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })

    for (let i = 0; i < visible.length; i++) {
      if (treeLines.length >= DIGEST_MAX_TREE_LINES || fileCount >= DIGEST_MAX_FILES) {
        truncatedTree = true
        return
      }
      const dirent = visible[i]!
      const last = i === visible.length - 1
      const branch = depth === 0 ? '' : `${prefix}${last ? '└─ ' : '├─ '}`
      const childRel = rel === '' ? dirent.name : `${rel}/${dirent.name}`
      if (dirent.isDirectory()) {
        treeLines.push(`${branch}${dirent.name}/`)
        if (depth < 8) await walk(join(dir, dirent.name), childRel, depth + 1, depth === 0 ? '' : `${prefix}${last ? '   ' : '│  '}`)
      } else if (dirent.isFile()) {
        treeLines.push(`${branch}${dirent.name}`)
        const ext = extname(dirent.name).slice(1).toLowerCase()
        if (looksBinaryName(ext)) continue
        let fileInfo
        try {
          fileInfo = await stat(join(dir, dirent.name))
        } catch {
          continue
        }
        fileCount++
        totalBytes += fileInfo.size
        if (ext) languages.set(ext, (languages.get(ext) ?? 0) + 1)
        const digest: SourceFileDigest = { path: childRel, size: fileInfo.size, lines: 0 }
        if (files.length < DIGEST_MAX_EXCERPTS && isCentral(dirent.name, depth) && fileInfo.size <= DIGEST_EXCERPT_MAX_SIZE) {
          try {
            const text = await readFile(join(dir, dirent.name), 'utf8')
            digest.lines = text.split('\n').length
            digest.excerpt = text.length > DIGEST_EXCERPT_CHARS ? `${text.slice(0, DIGEST_EXCERPT_CHARS)}\n…` : text
          } catch {
            // Non-text central file; skip the excerpt.
          }
        }
        files.push(digest)
      }
    }
  }

  await walk(root, '', 0, '')

  const notes: string[] = []
  if (truncatedTree) notes.push('The project is large; the tree and file list were truncated.')
  if (fileCount === 0) notes.push('No readable source files were found under this folder.')

  return {
    kind: 'source',
    name: basename(root) || root,
    root,
    fileCount,
    totalBytes,
    languages: [...languages.entries()].map(([ext, count]) => ({ ext, count })).sort((a, b) => b.count - a.count).slice(0, 20),
    tree: treeLines.join('\n'),
    files,
    notes
  }
}
