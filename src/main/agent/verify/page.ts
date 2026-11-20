import { writeFile } from 'node:fs/promises'
import { BrowserWindow, session } from 'electron'
import type { PageInspector, PageObservation } from './probes'

/**
 * Loads pages for browser probes in a hidden window. The window uses its own
 * in-memory session (nothing it stores outlives the app or reaches the app's
 * own session), cleared before every page, with permissions denied, popups
 * blocked and audio muted. Console errors, failed requests and the page's own
 * HTTP status are recorded, and the rendered page is captured as a PNG.
 */

const PARTITION = 'roar-verify'
const SETTLE_MS = 400
const SELECTOR_POLL_MS = 200

type ConsoleDetails = { level?: string | number; message?: string; sourceId?: string; lineNumber?: number }

export class ElectronPageInspector implements PageInspector {
  /** One page at a time: the request listeners belong to the shared verification session. */
  private queue: Promise<unknown> = Promise.resolve()

  inspect(options: Parameters<PageInspector['inspect']>[0]): Promise<PageObservation> {
    const next = this.queue.then(
      () => this.load(options),
      () => this.load(options)
    )
    this.queue = next.catch(() => undefined)
    return next
  }

  private async load({ url, selector, timeoutMs, screenshotPath, signal }: Parameters<PageInspector['inspect']>[0]): Promise<PageObservation> {
    const observation: PageObservation = { finalUrl: url, title: '', text: '', consoleErrors: [], failedRequests: [] }
    if (signal.aborted) return { ...observation, loadError: 'stopped before it started' }
    const ses = session.fromPartition(PARTITION)
    await ses.clearStorageData().catch(() => undefined)
    await ses.clearCache().catch(() => undefined)
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)

    const window = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      paintWhenInitiallyHidden: true,
      webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false }
    })
    const contents = window.webContents
    const id = contents.id
    contents.setAudioMuted(true)
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('console-message', (event) => {
      const details = event as unknown as ConsoleDetails
      if (details.level === 'error' || details.level === 3) {
        const where = details.sourceId ? ` (${details.sourceId}${details.lineNumber ? `:${details.lineNumber}` : ''})` : ''
        if (observation.consoleErrors.length < 100) observation.consoleErrors.push(`${details.message ?? ''}${where}`)
      }
    })
    contents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
      // -3 is ERR_ABORTED: a navigation replaced by another (a redirect), not a failure.
      if (isMainFrame && errorCode !== -3) observation.loadError ??= `${errorDescription} (${errorCode})`
    })
    contents.on('render-process-gone', (_event, details) => {
      observation.loadError ??= `the page's renderer process ended (${details.reason})`
    })
    ses.webRequest.onCompleted((details) => {
      if (details.webContentsId !== id) return
      if (details.resourceType === 'mainFrame') observation.status = details.statusCode
      else if (details.statusCode >= 400 && observation.failedRequests.length < 100) observation.failedRequests.push({ url: details.url, status: details.statusCode })
    })
    ses.webRequest.onErrorOccurred((details) => {
      if (details.webContentsId !== id || details.error === 'net::ERR_ABORTED') return
      if (details.resourceType === 'mainFrame') observation.loadError ??= details.error
      else if (observation.failedRequests.length < 100) observation.failedRequests.push({ url: details.url, error: details.error })
    })

    let timer: NodeJS.Timeout | undefined
    let abort: (() => void) | undefined
    const deadline = Date.now() + timeoutMs
    try {
      const stopped = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the page did not finish loading within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
        abort = () => reject(new Error('stopped before it finished'))
        signal.addEventListener('abort', abort, { once: true })
      })
      try {
        await Promise.race([contents.loadURL(url), stopped])
      } catch (error) {
        observation.loadError ??= error instanceof Error ? error.message : String(error)
      }
      if (!observation.loadError && selector) {
        observation.selectorFound = false
        while (!signal.aborted && Date.now() < deadline) {
          const found = await contents.executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, true).catch(() => false)
          if (found === true) {
            observation.selectorFound = true
            break
          }
          await new Promise((resolve) => setTimeout(resolve, SELECTOR_POLL_MS))
        }
      }
      if (!observation.loadError) {
        // Late errors (a script that throws after load) still count.
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
        const page = (await contents
          .executeJavaScript('({ title: document.title, text: document.body ? document.body.innerText : "" })', true)
          .catch(() => null)) as { title?: unknown; text?: unknown } | null
        observation.title = typeof page?.title === 'string' ? page.title : ''
        observation.text = typeof page?.text === 'string' ? page.text.slice(0, 200_000) : ''
        if (screenshotPath && !window.isDestroyed()) {
          const image = await contents.capturePage().catch(() => null)
          if (image && !image.isEmpty()) {
            await writeFile(screenshotPath, image.toPNG(), { mode: 0o600 })
            observation.screenshotPath = screenshotPath
          }
        }
      }
      if (!window.isDestroyed()) observation.finalUrl = contents.getURL() || url
      return observation
    } finally {
      if (timer) clearTimeout(timer)
      if (abort) signal.removeEventListener('abort', abort)
      ses.webRequest.onCompleted(null)
      ses.webRequest.onErrorOccurred(null)
      if (!window.isDestroyed()) window.destroy()
    }
  }
}
