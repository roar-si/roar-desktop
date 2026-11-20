import { createRequire } from 'node:module'
import type { AsyncSubscription, Event } from '@parcel/watcher'
import { IGNORED_DIRS } from '../workspace'

/**
 * File-change notifications for a workspace, from `@parcel/watcher` (the
 * native watcher VS Code uses: FSEvents, ReadDirectoryChangesW, inotify).
 * Dependency and VCS folders are not watched at all, which keeps large
 * repositories within the operating system's watch limits.
 */

export interface WorkspaceWatch {
  close(): Promise<void>
}

export type WatchEvent = { path: string; type: Event['type'] }

/**
 * Starts watching `root`. Returns null with the reason when watching is not
 * possible here (the native module failed to load, or the OS refused), so the
 * caller can keep working from on-demand checks.
 */
export async function watchWorkspace(
  root: string,
  onEvents: (events: WatchEvent[]) => void,
  onError: (error: Error) => void
): Promise<{ watch: WorkspaceWatch } | { watch: null; reason: string }> {
  let watcher: typeof import('@parcel/watcher')
  try {
    watcher = createRequire(import.meta.url)('@parcel/watcher') as typeof import('@parcel/watcher')
  } catch (error) {
    return { watch: null, reason: `the file watcher is not available on this platform (${error instanceof Error ? error.message : String(error)})` }
  }
  try {
    const subscription: AsyncSubscription = await watcher.subscribe(
      root,
      (error, events) => {
        if (error) onError(error)
        else if (events.length > 0) onEvents(events.map((event) => ({ path: event.path, type: event.type })))
      },
      { ignore: [...IGNORED_DIRS].map((name) => `**/${name}`) }
    )
    return { watch: { close: () => subscription.unsubscribe() } }
  } catch (error) {
    return { watch: null, reason: `the folder could not be watched (${error instanceof Error ? error.message : String(error)})` }
  }
}
