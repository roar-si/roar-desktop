import type { BinaryImport, BinarySection } from '@shared/schemas'
import { BoundedReader } from './reader'

export interface ElfResult {
  arch: string
  summary: string
  endianness: 'little' | 'big'
  sections: BinarySection[]
  imports: BinaryImport[]
  notes: string[]
}

const MACHINE: Record<number, string> = {
  0x02: 'SPARC',
  0x03: 'x86',
  0x08: 'MIPS',
  0x14: 'PowerPC',
  0x15: 'PowerPC64',
  0x16: 'S390',
  0x28: 'ARM',
  0x2a: 'SuperH',
  0x32: 'IA-64',
  0x3e: 'x86-64',
  0xb7: 'AArch64',
  0xf3: 'RISC-V'
}

const TYPE: Record<number, string> = {
  1: 'relocatable',
  2: 'executable',
  3: 'shared object / PIE',
  4: 'core dump'
}

const SHT_STRTAB = 3
const SHT_DYNAMIC = 6
const DT_NULL = 0
const DT_NEEDED = 1
const DT_STRTAB = 5

const MAX_SECTIONS = 200
const MAX_NEEDED = 128
const MAX_DYN_ENTRIES = 4096

interface ElfSection {
  nameOffset: number
  name: string
  type: number
  offset: number
  size: number
  addr: number
  entSize: number
  link: number
  flags: number
}

/**
 * Parses an ELF (Linux/Unix) binary header statically: class, endianness,
 * machine, section table, and the shared libraries it needs (DT_NEEDED). The
 * bytes are only read and decoded, never loaded or run.
 */
export function parseElf(bytes: Uint8Array): ElfResult {
  const notes: string[] = []
  const is64 = bytes[4] === 2
  const little = bytes[5] !== 2
  const reader = new BoundedReader(bytes, little)
  if (bytes[4] !== 1 && bytes[4] !== 2) throw new Error('invalid ELF class')

  const type = reader.u16(16)
  const machine = reader.u16(18)
  const arch = MACHINE[machine] ?? `unknown (0x${machine.toString(16)})`

  const shoff = is64 ? reader.u64(0x28) : reader.u32(0x20)
  const shentsize = reader.u16(is64 ? 0x3a : 0x2e)
  const shnum = reader.u16(is64 ? 0x3c : 0x30)
  const shstrndx = reader.u16(is64 ? 0x3e : 0x32)

  const summary = `ELF ${is64 ? '64-bit' : '32-bit'} ${TYPE[type] ?? 'object'} (${arch}, ${little ? 'little' : 'big'}-endian)`

  const sections: ElfSection[] = []
  if (shoff !== 0 && shentsize > 0) {
    const count = Math.min(shnum, MAX_SECTIONS)
    for (let i = 0; i < count; i++) {
      const base = shoff + i * shentsize
      try {
        sections.push({
          nameOffset: reader.u32(base),
          name: '',
          type: reader.u32(base + 4),
          flags: is64 ? reader.u64(base + 8) : reader.u32(base + 8),
          addr: is64 ? reader.u64(base + 16) : reader.u32(base + 12),
          offset: is64 ? reader.u64(base + 24) : reader.u32(base + 16),
          size: is64 ? reader.u64(base + 32) : reader.u32(base + 20),
          link: reader.u32(base + (is64 ? 40 : 24)),
          entSize: is64 ? reader.u64(base + 56) : reader.u32(base + 36)
        })
      } catch {
        notes.push('Section table is truncated; listed sections may be incomplete.')
        break
      }
    }
  }

  // Resolve section names via the section-header string table.
  const shstr = sections[shstrndx]
  if (shstr) {
    for (const section of sections) {
      section.name = reader.cString(shstr.offset + section.nameOffset, 256)
    }
  }

  const reportSections: BinarySection[] = sections
    .filter((section) => section.name !== '' || section.size > 0)
    .map((section) => {
      const flags: string[] = []
      if (section.flags & 0x4) flags.push('execute')
      if (section.flags & 0x2) flags.push('alloc')
      if (section.flags & 0x1) flags.push('write')
      return { name: section.name || '(unnamed)', size: section.size, virtualAddress: section.addr, flags: flags.join(' ') }
    })

  // Needed shared libraries from the .dynamic section.
  const imports: BinaryImport[] = []
  const dynamic = sections.find((section) => section.type === SHT_DYNAMIC)
  if (dynamic) {
    try {
      const needed = readNeeded(reader, sections, dynamic, is64, notes)
      for (const library of needed) imports.push({ library, symbols: [] })
    } catch {
      notes.push('The dynamic section is malformed; linked libraries may be incomplete.')
    }
  } else if (type === 2 || type === 3) {
    notes.push('No dynamic section found; the binary may be statically linked.')
  }

  return { arch, summary, endianness: little ? 'little' : 'big', sections: reportSections, imports, notes }
}

function readNeeded(
  reader: BoundedReader,
  sections: ElfSection[],
  dynamic: ElfSection,
  is64: boolean,
  notes: string[]
): string[] {
  // The string table for .dynamic is named by its link field, or by DT_STRTAB.
  let strtab = sections[dynamic.link]
  const entrySize = is64 ? 16 : 8
  const neededOffsets: number[] = []
  let strtabAddr = 0

  const entries = Math.min(Math.floor(dynamic.size / entrySize), MAX_DYN_ENTRIES)
  for (let i = 0; i < entries; i++) {
    const base = dynamic.offset + i * entrySize
    const tag = is64 ? reader.u64(base) : reader.u32(base)
    const value = is64 ? reader.u64(base + 8) : reader.u32(base + 4)
    if (tag === DT_NULL) break
    if (tag === DT_NEEDED) neededOffsets.push(value)
    else if (tag === DT_STRTAB) strtabAddr = value
  }

  // Prefer the linked .dynstr; fall back to mapping DT_STRTAB's address to a file offset.
  if (!strtab || strtab.type !== SHT_STRTAB) {
    strtab = sections.find((section) => section.type === SHT_STRTAB && section.addr === strtabAddr)
  }
  if (!strtab) {
    if (neededOffsets.length > 0) notes.push('Could not locate the dynamic string table; library names are unavailable.')
    return []
  }

  const names: string[] = []
  for (const offset of neededOffsets.slice(0, MAX_NEEDED)) {
    const name = reader.cString(strtab.offset + offset, 256)
    if (name) names.push(name)
  }
  return names
}
