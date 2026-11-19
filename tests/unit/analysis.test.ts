import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeBinary } from '../../src/main/analysis'
import { parseElf } from '../../src/main/analysis/elf'
import { parseMacho } from '../../src/main/analysis/macho'
import { parsePe } from '../../src/main/analysis/pe'
import { extractStrings, fileEntropy } from '../../src/main/analysis/strings'

/** Builds a minimal but valid 64-bit little-endian ELF with two needed libraries. */
function buildElf(): Uint8Array {
  const shstrtab = '\0.dynamic\0.dynstr\0.shstrtab\0'
  const dynstr = '\0libc.so.6\0libm.so.6\0'
  const enc = new TextEncoder()
  const shstrBytes = enc.encode(shstrtab)
  const dynstrBytes = enc.encode(dynstr)

  const ehdrSize = 64
  const shstrOff = ehdrSize
  const dynstrOff = shstrOff + shstrBytes.length
  let dynOff = dynstrOff + dynstrBytes.length
  dynOff = Math.ceil(dynOff / 8) * 8
  const dynEntries: Array<[number, number]> = [
    [1, 1], // DT_NEEDED → "libc.so.6"
    [1, 11], // DT_NEEDED → "libm.so.6"
    [5, 0], // DT_STRTAB
    [0, 0] // DT_NULL
  ]
  const dynSize = dynEntries.length * 16
  let shoff = dynOff + dynSize
  shoff = Math.ceil(shoff / 8) * 8
  const total = shoff + 4 * 64

  const buf = new Uint8Array(total)
  const view = new DataView(buf.buffer)
  buf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0) // magic, 64-bit, LE, version
  view.setUint16(16, 2, true) // e_type EXEC
  view.setUint16(18, 0x3e, true) // e_machine x86-64
  view.setUint32(20, 1, true)
  view.setBigUint64(40, BigInt(shoff), true) // e_shoff
  view.setUint16(52, 64, true) // e_ehsize
  view.setUint16(58, 64, true) // e_shentsize
  view.setUint16(60, 4, true) // e_shnum
  view.setUint16(62, 3, true) // e_shstrndx

  buf.set(shstrBytes, shstrOff)
  buf.set(dynstrBytes, dynstrOff)
  for (let i = 0; i < dynEntries.length; i++) {
    view.setBigUint64(dynOff + i * 16, BigInt(dynEntries[i]![0]), true)
    view.setBigUint64(dynOff + i * 16 + 8, BigInt(dynEntries[i]![1]), true)
  }

  const section = (
    index: number,
    name: number,
    type: number,
    offset: number,
    size: number,
    link: number,
    entsize: number
  ): void => {
    const base = shoff + index * 64
    view.setUint32(base, name, true)
    view.setUint32(base + 4, type, true)
    view.setBigUint64(base + 24, BigInt(offset), true)
    view.setBigUint64(base + 32, BigInt(size), true)
    view.setUint32(base + 40, link, true)
    view.setBigUint64(base + 56, BigInt(entsize), true)
  }
  // 0: NULL. 1: .dynamic (link → .dynstr). 2: .dynstr. 3: .shstrtab.
  section(1, 1, 6, dynOff, dynSize, 2, 16)
  section(2, 10, 3, dynstrOff, dynstrBytes.length, 0, 0)
  section(3, 18, 3, shstrOff, shstrBytes.length, 0, 0)
  return buf
}

/** Builds a minimal 64-bit Mach-O with one LC_LOAD_DYLIB. */
function buildMacho(): Uint8Array {
  const name = '/usr/lib/libSystem.B.dylib'
  const enc = new TextEncoder()
  const nameBytes = enc.encode(name)
  const size = Math.ceil((24 + nameBytes.length + 1) / 8) * 8
  const total = 32 + size
  const buf = new Uint8Array(total)
  const view = new DataView(buf.buffer)
  view.setUint32(0, 0xfeedfacf, true) // MH_MAGIC_64
  view.setUint32(4, 0x01000007, true) // CPU_TYPE_X86_64
  view.setUint32(12, 2, true) // MH_EXECUTE
  view.setUint32(16, 1, true) // ncmds
  view.setUint32(20, size, true) // sizeofcmds
  const cmd = 32
  view.setUint32(cmd, 0x0c, true) // LC_LOAD_DYLIB
  view.setUint32(cmd + 4, size, true)
  view.setUint32(cmd + 8, 24, true) // name offset within command
  buf.set(nameBytes, cmd + 24)
  return buf
}

describe('string and entropy extraction', () => {
  it('extracts ASCII and UTF-16 strings and skips short runs', () => {
    const parts: number[] = []
    for (const ch of 'https://example.com/path') parts.push(ch.charCodeAt(0))
    parts.push(0, 1, 2)
    for (const ch of 'KERNEL32') {
      parts.push(ch.charCodeAt(0), 0) // UTF-16LE
    }
    parts.push(3, 4) // too short to be a string
    const strings = extractStrings(new Uint8Array(parts))
    expect(strings.some((s) => s.value === 'https://example.com/path' && s.encoding === 'ascii')).toBe(true)
    expect(strings.some((s) => s.value === 'KERNEL32' && s.encoding === 'utf16')).toBe(true)
  })

  it('computes entropy: zero for uniform data, near 8 for high-variety data', () => {
    expect(fileEntropy(new Uint8Array(4096))).toBe(0)
    const varied = new Uint8Array(4096)
    for (let i = 0; i < varied.length; i++) varied[i] = i % 256
    expect(fileEntropy(varied)).toBeCloseTo(8, 1)
  })
})

describe('ELF parser', () => {
  it('reads class, machine, sections and needed libraries', () => {
    const result = parseElf(buildElf())
    expect(result.arch).toBe('x86-64')
    expect(result.endianness).toBe('little')
    expect(result.summary).toContain('ELF 64-bit')
    expect(result.sections.map((s) => s.name)).toEqual(expect.arrayContaining(['.dynamic', '.dynstr', '.shstrtab']))
    expect(result.imports.map((i) => i.library)).toEqual(['libc.so.6', 'libm.so.6'])
  })

  it('analyzeBinary recovers from a truncated ELF rather than throwing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'roar-elf-'))
    try {
      const path = join(dir, 'broken.elf')
      await writeFile(path, buildElf().subarray(0, 40))
      const report = await analyzeBinary(path)
      expect(report.format).toBe('elf')
      expect(report.notes.join(' ')).toMatch(/parsing failed/i)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Mach-O parser', () => {
  it('reads CPU type and loaded dylibs', () => {
    const result = parseMacho(buildMacho())
    expect(result.arch).toBe('x86-64')
    expect(result.summary).toContain('Mach-O 64-bit executable')
    expect(result.imports.map((i) => i.library)).toEqual(['/usr/lib/libSystem.B.dylib'])
  })
})

describe('analyzeBinary (end to end)', () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'roar-analysis-'))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const roarExe = resolve('dist/win-unpacked/Roar.exe')

  it.runIf(existsSync(roarExe))('parses the packaged Roar.exe as a PE', async () => {
    const report = await analyzeBinary(roarExe)
    expect(report.kind).toBe('binary')
    expect(report.format).toBe('pe')
    expect(report.summary).toMatch(/PE32\+? (executable|DLL)/)
    expect(report.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(report.sections.length).toBeGreaterThan(0)
    const libraries = report.imports.map((i) => i.library.toLowerCase())
    expect(libraries.some((lib) => lib.includes('kernel32'))).toBe(true)
    expect(report.strings.length).toBeGreaterThan(0)
    // Reads and hashes a ~200 MB file; under the full suite's parallel load
    // that can exceed the 5 s default.
  }, 60_000)

  it('also parses a raw PE buffer directly', () => {
    // A hand-built PE with a DOS stub, PE header, one section and no imports.
    const buf = new Uint8Array(512)
    const view = new DataView(buf.buffer)
    buf.set([0x4d, 0x5a], 0) // MZ
    view.setUint32(0x3c, 0x80, true) // e_lfanew
    view.setUint32(0x80, 0x00004550, true) // "PE\0\0"
    view.setUint16(0x84, 0x8664, true) // machine x64
    view.setUint16(0x86, 1, true) // 1 section
    view.setUint16(0x94, 0xf0, true) // SizeOfOptionalHeader
    view.setUint16(0x96, 0x0022, true) // characteristics (executable)
    view.setUint16(0x98, 0x20b, true) // PE32+
    view.setUint16(0x98 + 68, 3, true) // subsystem = console
    const result = parsePe(buf)
    expect(result.arch).toBe('x64')
    expect(result.summary).toContain('PE32+')
    expect(result.subsystem).toBe('Windows console')
  })

  it('reports an unrecognized file without throwing, still returning strings', async () => {
    const path = join(dir, 'notes.txt')
    await writeFile(path, 'The quick brown fox jumps over the lazy dog. ENDPOINT=/v1/health')
    const report = await analyzeBinary(path)
    expect(report.format).toBe('unknown')
    expect(report.notes.join(' ')).toMatch(/No PE, ELF, or Mach-O/)
    expect(report.strings.some((s) => s.value.includes('quick brown fox'))).toBe(true)
    expect(report.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects an empty file', async () => {
    const path = join(dir, 'empty.bin')
    await writeFile(path, '')
    await expect(analyzeBinary(path)).rejects.toThrow(/empty/)
  })
})
