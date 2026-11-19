import type { BinaryImport, BinarySection } from '@shared/schemas'
import { BoundedReader } from './reader'

export interface PeResult {
  arch: string
  subsystem: string
  summary: string
  sections: BinarySection[]
  imports: BinaryImport[]
  notes: string[]
}

const MACHINE: Record<number, string> = {
  0x014c: 'x86',
  0x0200: 'IA64',
  0x8664: 'x64',
  0x01c0: 'ARM',
  0x01c4: 'ARMv7 (Thumb-2)',
  0xaa64: 'ARM64',
  0x5032: 'RISC-V 32',
  0x5064: 'RISC-V 64',
  0x5128: 'RISC-V 128'
}

const SUBSYSTEM: Record<number, string> = {
  0: 'unknown',
  1: 'native',
  2: 'Windows GUI',
  3: 'Windows console',
  5: 'OS/2 console',
  7: 'POSIX console',
  9: 'Windows CE GUI',
  10: 'EFI application',
  14: 'Xbox'
}

const MAX_DLLS = 64
const MAX_SYMBOLS_PER_DLL = 400
const MAX_TOTAL_SYMBOLS = 3000
const MAX_SECTIONS = 96

interface Section {
  name: string
  virtualAddress: number
  virtualSize: number
  rawSize: number
  rawPointer: number
  characteristics: number
}

/** Maps a relative virtual address to a file offset using the section table. */
function rvaToOffset(sections: Section[], rva: number): number | null {
  for (const section of sections) {
    const span = Math.max(section.virtualSize, section.rawSize)
    if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
      return section.rawPointer + (rva - section.virtualAddress)
    }
  }
  return null
}

/**
 * Parses a PE (Windows EXE/DLL) header: machine, subsystem, section table, and
 * the import table (linked DLLs and the functions imported from each). This is
 * static structural parsing — the file is never loaded or executed.
 */
export function parsePe(bytes: Uint8Array): PeResult {
  const notes: string[] = []
  const reader = new BoundedReader(bytes, true)

  const peOffset = reader.u32(0x3c)
  if (reader.u32(peOffset) !== 0x00004550) throw new Error('missing PE signature')

  const coff = peOffset + 4
  const machine = reader.u16(coff)
  const numberOfSections = reader.u16(coff + 2)
  const sizeOfOptional = reader.u16(coff + 16)
  const characteristics = reader.u16(coff + 18)
  const isDll = (characteristics & 0x2000) !== 0

  const optional = coff + 20
  const magic = reader.u16(optional)
  const pePlus = magic === 0x20b
  if (magic !== 0x10b && magic !== 0x20b) notes.push(`Unusual optional-header magic 0x${magic.toString(16)}.`)

  const subsystemCode = sizeOfOptional >= 70 ? reader.u16(optional + 68) : 0
  const dirCountOffset = optional + (pePlus ? 108 : 92)
  const numberOfRvaAndSizes = sizeOfOptional >= (pePlus ? 112 : 96) ? reader.u32(dirCountOffset) : 0
  const dataDirStart = optional + (pePlus ? 112 : 96)

  const arch = MACHINE[machine] ?? `unknown (0x${machine.toString(16)})`
  const bits = pePlus ? 'PE32+' : 'PE32'
  const summary = `${bits} ${isDll ? 'DLL' : 'executable'} (${arch})`

  // Section table.
  const sectionBase = optional + sizeOfOptional
  const sections: Section[] = []
  const reportSections: BinarySection[] = []
  const count = Math.min(numberOfSections, MAX_SECTIONS)
  for (let i = 0; i < count; i++) {
    const base = sectionBase + i * 40
    try {
      const section: Section = {
        name: reader.fixedString(base, 8),
        virtualSize: reader.u32(base + 8),
        virtualAddress: reader.u32(base + 12),
        rawSize: reader.u32(base + 16),
        rawPointer: reader.u32(base + 20),
        characteristics: reader.u32(base + 36)
      }
      sections.push(section)
      const flags: string[] = []
      if (section.characteristics & 0x20000000) flags.push('execute')
      if (section.characteristics & 0x40000000) flags.push('read')
      if (section.characteristics & 0x80000000) flags.push('write')
      reportSections.push({
        name: section.name,
        size: section.rawSize,
        virtualAddress: section.virtualAddress,
        flags: flags.join(' ')
      })
    } catch {
      notes.push('Section table is truncated; listed sections may be incomplete.')
      break
    }
  }

  // Import directory (data directory index 1).
  const imports: BinaryImport[] = []
  if (numberOfRvaAndSizes > 1) {
    try {
      const importRva = reader.u32(dataDirStart + 8)
      if (importRva !== 0) {
        const importOffset = rvaToOffset(sections, importRva)
        if (importOffset === null) {
          notes.push('Import directory RVA could not be mapped to the file; imports were skipped.')
        } else {
          parseImports(reader, sections, importOffset, pePlus, imports, notes)
        }
      }
    } catch {
      notes.push('The import table is malformed; imports may be incomplete.')
    }
  }

  return {
    arch,
    subsystem: SUBSYSTEM[subsystemCode] ?? `unknown (${subsystemCode})`,
    summary,
    sections: reportSections,
    imports,
    notes
  }
}

function parseImports(
  reader: BoundedReader,
  sections: Section[],
  start: number,
  pePlus: boolean,
  imports: BinaryImport[],
  notes: string[]
): void {
  let totalSymbols = 0
  for (let i = 0; i < MAX_DLLS; i++) {
    const descriptor = start + i * 20
    const nameRva = reader.u32(descriptor + 12)
    const originalThunk = reader.u32(descriptor)
    const firstThunk = reader.u32(descriptor + 16)
    if (nameRva === 0 && originalThunk === 0 && firstThunk === 0) break // Null terminator.

    const nameOffset = rvaToOffset(sections, nameRva)
    const library = nameOffset !== null ? reader.cString(nameOffset, 256) : `(unresolved @0x${nameRva.toString(16)})`
    const symbols: string[] = []

    const thunkRva = originalThunk !== 0 ? originalThunk : firstThunk
    const thunkOffset = thunkRva !== 0 ? rvaToOffset(sections, thunkRva) : null
    if (thunkOffset !== null) {
      const step = pePlus ? 8 : 4
      const ordinalBit = pePlus ? 0x8000000000000000 : 0x80000000
      for (let j = 0; j < MAX_SYMBOLS_PER_DLL && totalSymbols < MAX_TOTAL_SYMBOLS; j++) {
        const entryOffset = thunkOffset + j * step
        let value: number
        try {
          value = pePlus ? reader.u64(entryOffset) : reader.u32(entryOffset)
        } catch {
          break
        }
        if (value === 0) break
        const byOrdinal = pePlus ? BigInt(value) >= BigInt('0x8000000000000000') : (value & ordinalBit) !== 0
        if (byOrdinal) {
          symbols.push(`#${value & 0xffff}`)
        } else {
          const hintOffset = rvaToOffset(sections, value & 0x7fffffff)
          if (hintOffset !== null) symbols.push(reader.cString(hintOffset + 2, 256))
        }
        totalSymbols++
      }
    }
    imports.push({ library, symbols })
    if (totalSymbols >= MAX_TOTAL_SYMBOLS) {
      notes.push('Import list was truncated at the symbol cap.')
      break
    }
  }
}
