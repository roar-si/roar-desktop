/**
 * Flushes for mounted editors whose typing has not reached the store yet.
 * The editor reports changes after a short debounce, so a close decision must
 * first write what is on screen; otherwise it sees a clean buffer and discards
 * the pending text without asking.
 */
const pending = new Set<() => void>()

/** Registers a mounted editor's flush; the returned function unregisters it. */
export function registerPendingEditor(flush: () => void): () => void {
  pending.add(flush)
  return () => {
    pending.delete(flush)
  }
}

/** Writes every mounted editor's current text to the store, synchronously. */
export function flushPendingEditors(): void {
  for (const flush of [...pending]) flush()
}
