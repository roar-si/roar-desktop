import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { checkKindSchema, checkStatusSchema, type CheckResult } from '@shared/schemas'
import { writeFileAtomic } from '../../store/atomic'
import { privateDir } from '../output'
import { failureKeys } from './parse'
import { pathKey } from './paths'

/**
 * The last known check results of each project, keyed by the exact state of
 * its working tree. When a later reply starts from that same state, they are
 * its baseline: failures it then reports can be told apart as new or as
 * already there. A state that changed in between (by anyone) has no baseline.
 */

const storedCheckSchema = z.object({
  name: z.string(),
  kind: checkKindSchema,
  status: checkStatusSchema,
  keys: z.array(z.string()).max(200),
  summary: z.string().max(2000),
  at: z.number()
})

const storedRootSchema = z.object({
  root: z.string(),
  /** The snapshot digest the results describe. */
  digest: z.string(),
  savedAt: z.number(),
  checks: z.record(z.string(), storedCheckSchema)
})
export type StoredRoot = z.infer<typeof storedRootSchema>
export type StoredCheck = z.infer<typeof storedCheckSchema>

export class VerificationStore {
  constructor(private readonly dir: string) {}

  private file(root: string): string {
    return join(this.dir, `${createHash('sha256').update(pathKey(root)).digest('hex').slice(0, 32)}.json`)
  }

  async load(root: string): Promise<StoredRoot | null> {
    try {
      const parsed = storedRootSchema.safeParse(JSON.parse(await readFile(this.file(root), 'utf8')))
      return parsed.success && pathKey(parsed.data.root) === pathKey(root) ? parsed.data : null
    } catch {
      return null
    }
  }

  /** Records results for a state; results for the same state are merged, an older state is replaced. */
  async save(root: string, digest: string, results: CheckResult[]): Promise<void> {
    const usable = results.filter((result) => result.status === 'passed' || result.status === 'failed' || result.status === 'no_tests')
    if (usable.length === 0) return
    const existing = await this.load(root)
    const checks: StoredRoot['checks'] = existing && existing.digest === digest ? { ...existing.checks } : {}
    for (const result of usable) {
      if (result.partial) continue
      checks[result.name] = { name: result.name, kind: result.kind, status: result.status, keys: failureKeys(result).slice(0, 200), summary: result.summary.slice(0, 2000), at: result.startedAt }
    }
    if (Object.keys(checks).length === 0) return
    await privateDir(this.dir)
    const record: StoredRoot = { root, digest, savedAt: Date.now(), checks }
    await writeFileAtomic(this.file(root), JSON.stringify(record, null, 1))
  }
}
