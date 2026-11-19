/**
 * A bounds-checked view over a file buffer for parsing untrusted binaries.
 * Every accessor throws rather than reading past the end, so a malformed or
 * hostile header can only ever cause a caught parse error, never a crash or an
 * out-of-bounds read. The reader never interprets or runs the bytes.
 */
export class BoundedReader {
  readonly view: DataView
  constructor(
    readonly bytes: Uint8Array,
    readonly little = true
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get length(): number {
    return this.bytes.length
  }

  private check(offset: number, size: number): void {
    if (offset < 0 || offset + size > this.bytes.length) {
      throw new RangeError(`read of ${size} byte(s) at ${offset} is out of bounds (length ${this.bytes.length})`)
    }
  }

  u8(offset: number): number {
    this.check(offset, 1)
    return this.view.getUint8(offset)
  }

  u16(offset: number, little = this.little): number {
    this.check(offset, 2)
    return this.view.getUint16(offset, little)
  }

  u32(offset: number, little = this.little): number {
    this.check(offset, 4)
    return this.view.getUint32(offset, little)
  }

  /** 64-bit read as a JS number; exact for values below 2^53, which covers file offsets. */
  u64(offset: number, little = this.little): number {
    this.check(offset, 8)
    const value = this.view.getBigUint64(offset, little)
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : Number.MAX_SAFE_INTEGER
  }

  /** NUL-terminated ASCII string starting at `offset`, bounded by `max` bytes. */
  cString(offset: number, max = 1024): string {
    if (offset < 0 || offset >= this.bytes.length) return ''
    const end = Math.min(this.bytes.length, offset + max)
    let stop = offset
    while (stop < end && this.bytes[stop] !== 0) stop++
    return new TextDecoder('latin1').decode(this.bytes.subarray(offset, stop))
  }

  /** Fixed-width field, trimmed at the first NUL (section names, magic tags). */
  fixedString(offset: number, size: number): string {
    this.check(offset, size)
    const slice = this.bytes.subarray(offset, offset + size)
    let stop = slice.length
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] === 0) {
        stop = i
        break
      }
    }
    return new TextDecoder('latin1').decode(slice.subarray(0, stop))
  }
}
