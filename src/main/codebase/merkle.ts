import { createHash } from 'node:crypto'

/**
 * The index's manifest is a Merkle tree over the workspace: every file has the
 * SHA-256 of its content, every folder the hash of its sorted entries, and the
 * root hash names the exact snapshot the index holds: the same files with the
 * same content always give the same root, and any change, addition or removal
 * anywhere changes it. The per-file hashes decide what a sync re-indexes.
 */

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export interface MerkleTree {
  root: string
  /** Relative folder ('' for the root) → hash of its entries. */
  dirs: Map<string, string>
}

const EMPTY = sha256('')

/** Builds the folder hashes bottom-up from file hashes. */
export function merkleTree(files: ReadonlyMap<string, string>): MerkleTree {
  // Children of each folder: name → { type, hash }.
  const children = new Map<string, Map<string, { dir: boolean; hash: string }>>()
  const ensure = (dir: string): Map<string, { dir: boolean; hash: string }> => {
    let entries = children.get(dir)
    if (!entries) {
      entries = new Map()
      children.set(dir, entries)
    }
    return entries
  }
  ensure('')
  for (const [path, hash] of files) {
    const slash = path.lastIndexOf('/')
    const dir = slash === -1 ? '' : path.slice(0, slash)
    ensure(dir).set(path.slice(slash + 1), { dir: false, hash })
    // Register each ancestor folder with its parent.
    let current = dir
    while (current !== '') {
      const parentSlash = current.lastIndexOf('/')
      const parent = parentSlash === -1 ? '' : current.slice(0, parentSlash)
      const name = current.slice(parentSlash + 1)
      const siblings = ensure(parent)
      if (siblings.has(name)) break
      siblings.set(name, { dir: true, hash: '' })
      current = parent
    }
  }
  // Deepest folders first, so each folder's subfolders are hashed before it.
  const order = [...children.keys()].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : a > b ? 1 : 0))
  const dirs = new Map<string, string>()
  for (const dir of order) {
    const entries = children.get(dir)!
    const lines: string[] = []
    for (const name of [...entries.keys()].sort()) {
      const entry = entries.get(name)!
      const hash = entry.dir ? (dirs.get(dir === '' ? name : `${dir}/${name}`) ?? EMPTY) : entry.hash
      lines.push(`${entry.dir ? 'd' : 'f'}\t${name}\t${hash}`)
    }
    dirs.set(dir, sha256(lines.join('\n')))
  }
  return { root: dirs.get('') ?? EMPTY, dirs }
}

function depth(dir: string): number {
  if (dir === '') return 0
  let count = 1
  for (let index = dir.indexOf('/'); index !== -1; index = dir.indexOf('/', index + 1)) count++
  return count
}
