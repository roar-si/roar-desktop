import type { BinaryImport } from '@shared/schemas'
import { BoundedReader } from './reader'

export interface MachoResult {
  arch: string
  summary: string
  endianness: 'little' | 'big'
  imports: BinaryImport[]
  notes: string[]
}

const CPU: Record<number, string> = {
  7: 'x86',
  0x01000007: 'x86-64',
  12: 'ARM',
  0x0100000c: 'ARM64',
  0x00000012: 'PowerPC',
  0x01000012: 'PowerPC64'
}

const FILETYPE: Record<number, string> = {
  2: 'executable',
  6: 'dynamic library',
  8: 'bundle',
  9: 'dynamic linker'
}

const LC_LOAD_DYLIB = 0x0c
const LC_LOAD_WEAK_DYLIB = 0x18
const LC_REEXPORT_DYLIB = 0x1f
const MAX_COMMANDS = 4096
const MAX_DYLIBS = 256

export const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe])
export const MACHO_FAT = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca])

/**
 * Parses a Mach-O (macOS) binary statically: CPU type, file type, and the
 * dynamic libraries it loads (LC_LOAD_DYLIB and friends). Fat/universal
 * binaries are detected but not split. No bytes are executed.
 */
export function parseMacho(bytes: Uint8Array): MachoResult {
  const notes: string[] = []
  const magicBE = new BoundedReader(bytes, false).u32(0)
  if (MACHO_FAT.has(magicBE)) {
    return {
      arch: 'universal',
      summary: 'Mach-O universal (fat) binary',
      endianness: 'big',
      imports: [],
      notes: ['This is a fat binary containing multiple architectures; per-slice parsing is not performed.']
    }
  }

  const magicLE = new BoundedReader(bytes, true).u32(0)
  // 0xfeedfacf / 0xfeedface are stored little-endian on disk for LE targets.
  const little = magicLE === 0xfeedfacf || magicLE === 0xfeedface
  const reader = new BoundedReader(bytes, little)
  const magic = reader.u32(0)
  const is64 = magic === 0xfeedfacf

  const cpuType = reader.u32(4)
  const fileType = reader.u32(12)
  const ncmds = reader.u32(16)
  const arch = CPU[cpuType] ?? `unknown (0x${cpuType.toString(16)})`
  const summary = `Mach-O ${is64 ? '64-bit' : '32-bit'} ${FILETYPE[fileType] ?? 'object'} (${arch})`

  const imports: BinaryImport[] = []
  let cursor = is64 ? 32 : 28
  const commandCount = Math.min(ncmds, MAX_COMMANDS)
  for (let i = 0; i < commandCount && imports.length < MAX_DYLIBS; i++) {
    let cmd: number
    let cmdSize: number
    try {
      cmd = reader.u32(cursor)
      cmdSize = reader.u32(cursor + 4)
    } catch {
      notes.push('Load commands are truncated; linked libraries may be incomplete.')
      break
    }
    if (cmdSize < 8) break
    if (cmd === LC_LOAD_DYLIB || cmd === LC_LOAD_WEAK_DYLIB || cmd === LC_REEXPORT_DYLIB) {
      try {
        const nameOffset = reader.u32(cursor + 8)
        const library = reader.cString(cursor + nameOffset, Math.min(cmdSize, 1024))
        if (library) imports.push({ library, symbols: [] })
      } catch {
        // Skip a malformed command but keep scanning the rest.
      }
    }
    cursor += cmdSize
  }

  return { arch, summary, endianness: little ? 'little' : 'big', imports, notes }
}
