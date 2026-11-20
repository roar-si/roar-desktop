/** The part of Electron's `app` that quitting needs. */
export interface QuitSource {
  on(event: 'before-quit', listener: (event: { preventDefault(): void }) => void): unknown
  quit(): void
}

/**
 * Holds the first request to quit until `cleanup` has finished (or `limitMs`
 * has passed, so a stuck cleanup can never keep the app open), then quits for
 * real. Requests that arrive while it runs are held too; cleanup runs once.
 */
export function holdQuitForCleanup(app: QuitSource, cleanup: () => Promise<void> | void, limitMs: number, onError: (error: unknown) => void): void {
  let state: 'running' | 'closing' | 'closed' = 'running'
  app.on('before-quit', (event) => {
    if (state === 'closed') return
    event.preventDefault()
    if (state === 'closing') return
    state = 'closing'
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs)
    })
    void Promise.race([Promise.resolve().then(cleanup), deadline])
      .catch(onError)
      .finally(() => {
        clearTimeout(timer)
        state = 'closed'
        app.quit()
      })
  })
}
