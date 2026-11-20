/**
 * The embeddings of one workspace, held in memory for search. Vectors are
 * stored as signed bytes with one scale each (a quarter of the memory of
 * floats, with ranking quality that is practically unchanged for unit-length
 * embeddings), and scored by brute-force dot product — exact, and fast enough
 * for hundreds of thousands of chunks.
 */

/** Scales a unit vector into signed bytes; returns the bytes and the factor that restores them. */
export function quantize(vector: Float32Array): { vector: Int8Array; scale: number } {
  let max = 0
  for (const value of vector) max = Math.max(max, Math.abs(value))
  const scale = max > 0 ? max / 127 : 1
  const bytes = new Int8Array(vector.length)
  for (let index = 0; index < vector.length; index++) bytes[index] = Math.round(vector[index]! / scale)
  return { vector: bytes, scale }
}

export class VectorIndex {
  private dims = 0
  private ids = new Int32Array(0)
  private scales = new Float32Array(0)
  private data = new Int8Array(0)
  private count = 0
  /** Chunk id → slot. */
  private readonly slots = new Map<number, number>()
  private readonly free: number[] = []

  /** Dimensions of the vectors held, or 0 when empty. */
  get dimensions(): number {
    return this.slots.size > 0 ? this.dims : 0
  }

  get size(): number {
    return this.slots.size
  }

  clear(): void {
    this.dims = 0
    this.ids = new Int32Array(0)
    this.scales = new Float32Array(0)
    this.data = new Int8Array(0)
    this.count = 0
    this.slots.clear()
    this.free.length = 0
  }

  has(chunkId: number): boolean {
    return this.slots.has(chunkId)
  }

  add(chunkId: number, vector: Int8Array, scale: number): void {
    if (this.dims === 0) this.dims = vector.length
    if (vector.length !== this.dims) return // A vector from another model; the caller clears the index when the model changes.
    let slot = this.slots.get(chunkId)
    if (slot === undefined) {
      slot = this.free.pop() ?? this.count++
      if (slot >= this.ids.length) this.grow(Math.max(1024, this.ids.length * 2))
      this.slots.set(chunkId, slot)
    }
    this.ids[slot] = chunkId
    this.scales[slot] = scale
    this.data.set(vector, slot * this.dims)
  }

  remove(chunkId: number): void {
    const slot = this.slots.get(chunkId)
    if (slot === undefined) return
    this.slots.delete(chunkId)
    this.ids[slot] = -1
    this.free.push(slot)
  }

  private grow(capacity: number): void {
    const ids = new Int32Array(capacity).fill(-1)
    ids.set(this.ids)
    const scales = new Float32Array(capacity)
    scales.set(this.scales)
    const data = new Int8Array(capacity * this.dims)
    data.set(this.data)
    this.ids = ids
    this.scales = scales
    this.data = data
  }

  /** The `limit` chunks most similar to `query` (a unit vector), best first, with their cosine similarity. */
  search(query: Float32Array, limit: number, accept?: (chunkId: number) => boolean): Array<{ chunkId: number; similarity: number }> {
    if (this.dims === 0 || query.length !== this.dims || limit <= 0) return []
    const best: Array<{ chunkId: number; similarity: number }> = []
    let floor = -Infinity
    const dims = this.dims
    for (let slot = 0; slot < this.count; slot++) {
      const chunkId = this.ids[slot]!
      if (chunkId < 0) continue
      let dot = 0
      const offset = slot * dims
      for (let index = 0; index < dims; index++) dot += this.data[offset + index]! * query[index]!
      const similarity = dot * this.scales[slot]!
      if (best.length >= limit && similarity <= floor) continue
      if (accept && !accept(chunkId)) continue
      best.push({ chunkId, similarity })
      if (best.length > limit * 4) {
        best.sort((a, b) => b.similarity - a.similarity)
        best.length = limit
        floor = best[limit - 1]!.similarity
      }
    }
    best.sort((a, b) => b.similarity - a.similarity)
    return best.slice(0, limit)
  }
}
