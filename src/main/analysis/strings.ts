import type { ExtractedString } from '@shared/schemas'

const MIN_RUN = 4
const MAX_STRINGS = 400
const MAX_STRING_LEN = 300
const ENTROPY_SAMPLE = 2_000_000

function isPrintable(byte: number): boolean {
  return byte === 0x09 || (byte >= 0x20 && byte <= 0x7e)
}

/**
 * Extracts readable ASCII and UTF-16LE runs, the classic first pass for
 * understanding an unknown binary (URLs, paths, messages, API names). Pure
 * scanning: it reads bytes and decodes them, nothing more.
 */
export function extractStrings(bytes: Uint8Array): ExtractedString[] {
  const out: ExtractedString[] = []
  const seen = new Set<string>()

  const push = (value: string, encoding: ExtractedString['encoding']): boolean => {
    const trimmed = value.length > MAX_STRING_LEN ? `${value.slice(0, MAX_STRING_LEN)}…` : value
    const key = `${encoding}:${trimmed}`
    if (seen.has(key)) return true
    seen.add(key)
    out.push({ value: trimmed, encoding })
    return out.length < MAX_STRINGS
  }

  // ASCII runs.
  let start = -1
  for (let i = 0; i <= bytes.length; i++) {
    const printable = i < bytes.length && isPrintable(bytes[i]!)
    if (printable) {
      if (start === -1) start = i
    } else if (start !== -1) {
      if (i - start >= MIN_RUN) {
        if (!push(new TextDecoder('latin1').decode(bytes.subarray(start, i)), 'ascii')) return out
      }
      start = -1
    }
  }

  // UTF-16LE runs: a printable byte followed by a zero high byte. Scanned from
  // both alignments, since a run need not start on an even file offset.
  for (let align = 0; align <= 1; align++) {
    let runStart = -1
    for (let i = align; i + 1 < bytes.length; i += 2) {
      const printable = isPrintable(bytes[i]!) && bytes[i + 1] === 0
      if (printable) {
        if (runStart === -1) runStart = i
      } else if (runStart !== -1) {
        const chars = (i - runStart) / 2
        if (chars >= MIN_RUN) {
          let value = ''
          for (let j = runStart; j < i; j += 2) value += String.fromCharCode(bytes[j]!)
          if (!push(value, 'utf16')) return out
        }
        runStart = -1
      }
    }
  }
  return out
}

/** Shannon entropy of the file in bits per byte (0–8). High values suggest packing or encryption. */
export function fileEntropy(bytes: Uint8Array): number {
  const sample = bytes.length > ENTROPY_SAMPLE ? bytes.subarray(0, ENTROPY_SAMPLE) : bytes
  if (sample.length === 0) return 0
  const counts = new Uint32Array(256)
  for (let i = 0; i < sample.length; i++) {
    const byte = sample[i]!
    counts[byte] = counts[byte]! + 1
  }
  let entropy = 0
  for (let b = 0; b < 256; b++) {
    const count = counts[b]!
    if (count === 0) continue
    const p = count / sample.length
    entropy -= p * Math.log2(p)
  }
  return Math.round(entropy * 100) / 100
}
