// End-to-end check of the built app: drives the real Electron window against
// the local mock providers. Run with `npm run test:e2e` (builds first).
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, splashLogEntries, waitForApp } from './startup.mjs'
import { KEYS, startMockServer } from '../mock/server.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts')
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

// Set ROAR_E2E_EXE to a packaged executable (e.g. dist/win-unpacked/Roar.exe)
// to run the same checks against the installed form of the app.
const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null

/** Where the running app finds its search bundle (the packaged app ships its own). */
function bundleRoot(name) {
  // The packaged app resolves resources/ next to its executable.
  if (!packagedExe) return join(root, 'resources', 'searxng', name)
  return join(dirname(packagedExe), 'resources', 'searxng', name)
}

async function launch(userData) {
  const app = await electron.launch({
    executablePath: packagedExe ?? electronPath,
    args: packagedExe ? [] : [root],
    env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '' }
  })
  const { page, splash } = await waitForApp(app, { splashShot: join(artifacts, '00-splash.png') })
  const consoleErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.setViewportSize({ width: 1360, height: 860 }).catch(() => undefined)
  return { app, page, consoleErrors, splash }
}

async function addProvider(page, preset, name, baseUrl, key) {
  await page.getByTestId(`preset-${preset}`).click()
  await page.getByTestId('provider-name').fill(name)
  await page.getByTestId('provider-base-url').fill(baseUrl)
  await page.getByTestId('provider-api-key').fill(key)
  await page.getByTestId('provider-save').click()
  const result = page.getByTestId('provider-test-result')
  await result.waitFor({ timeout: 20_000 })
  const text = await result.textContent()
  assert(text?.includes('Connected'), `${name} connection test passed (got: ${text})`)
  return text
}

async function chooseModel(page, query) {
  await page.getByTestId('model-picker').click()
  await page.keyboard.type(query)
  await page.keyboard.press('Enter')
}

async function send(page, text) {
  const input = page.getByTestId('composer-input')
  await input.click()
  await input.fill(text)
  await page.keyboard.press('Enter')
}

/**
 * The editor shows `line` selected and in view, and keeps it there: the check
 * waits long enough for any later render to have moved the view again.
 */
async function expectEditorAtLine(page, line) {
  const editor = page.getByTestId('file-editor')
  await editor.waitFor({ timeout: 10_000 })
  await page.waitForTimeout(700)
  const view = await page.evaluate(() => {
    const scroller = document.querySelector('.cm-scroller')
    const gutter = document.querySelector('.cm-activeLineGutter')
    const active = document.querySelector('.cm-activeLine')
    const box = scroller?.getBoundingClientRect()
    const row = active?.getBoundingClientRect()
    return {
      gutterLine: Number(gutter?.textContent ?? 0),
      selectedText: window.getSelection()?.toString() ?? '',
      activeText: active?.textContent ?? '',
      scrollTop: scroller?.scrollTop ?? 0,
      visible: Boolean(box && row && row.top >= box.top && row.bottom <= box.bottom)
    }
  })
  assert(view.gutterLine === line, `line ${line} is the active line (gutter shows ${view.gutterLine})`)
  assert(view.selectedText.length > 0 && view.activeText.includes(view.selectedText.trim()), `the line is highlighted (selection: ${JSON.stringify(view.selectedText)})`)
  assert(view.scrollTop > 0 && view.visible, `line ${line} is in view (scrollTop ${view.scrollTop})`)
}

/** Replaces the whole text of the open editor, the way a person would: select all, then type. */
async function setEditorText(page, text) {
  await page.getByTestId('file-editor').click()
  await page.keyboard.press('Control+A')
  await page.keyboard.insertText(text)
}

/** Saves the open file with the editor's Save button; no confirmation is asked. */
async function saveEditor(page) {
  await page.getByTestId('editor-workbench').getByRole('button', { name: 'Save', exact: true }).click()
}

/** Shows a workbench: "agents" (sessions) or "editor" (files). */
async function showWorkbench(page, id) {
  await page.getByTestId(`workbench-${id}`).click()
  await page.getByTestId(id === 'agents' ? 'agents-workbench' : 'editor-workbench').waitFor({ timeout: 10_000 })
}

async function waitForText(page, text, timeout = 20_000) {
  await page.getByTestId('message-list').getByText(text, { exact: false }).last().waitFor({ timeout })
}

/**
 * Runs a code-block action. The toolbar only accepts the pointer once its
 * block is hovered, so hover the block first, as a reader would.
 */
async function clickCodeAction(page, name) {
  const button = page.getByRole('button', { name, exact: true }).last()
  await button.locator('xpath=../..').hover()
  await button.click()
}

async function main() {
  await mkdir(artifacts, { recursive: true })
  const mock = await startMockServer()
  const userData = await mkdtemp(join(tmpdir(), 'roar-e2e-'))

  // Seed a small project folder and point the headless pickers at it.
  const projectDir = await mkdtemp(join(tmpdir(), 'roar-proj-'))
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await writeFile(join(projectDir, 'notes.txt'), 'Original notes line.\n')
  await writeFile(join(projectDir, 'src', 'app.ts'), 'export const greeting = "hello"\n')
  await writeFile(join(projectDir, 'blob.bin'), 'readable strings ENDPOINT=/health inside this test blob file')
  process.env.ROAR_E2E_PICK_DIR = projectDir
  process.env.ROAR_E2E_PICK_FILE = join(projectDir, 'blob.bin')

  let session = null
  try {
    console.log(`Roar end-to-end test (${packagedExe ? `packaged: ${packagedExe}` : 'built sources'})\n  data: ${userData}`)
    session = await launch(userData)
    let { page } = session

    const { splash } = session
    assert(splash.seen && splash.visibleAt !== null, 'the startup splash appeared before the app')
    assert(!splash.appShownEarly, 'the app window stayed hidden while the splash was up')
    assert(splash.onScreenMs >= 2900 && splash.onScreenMs <= 6500, `the splash was on screen for 3–5 s (measured ${splash.onScreenMs} ms)`)
    // A new install's window: 1280×840, up to 90% of a smaller work area, never below 760×520.
    const work = await session.app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
    const launchSize = (preferred, minimum, available) => Math.min(available, Math.max(minimum, Math.min(preferred, Math.round(available * 0.9))))
    const expected = { width: launchSize(1280, 760, work.width), height: launchSize(840, 520, work.height) }
    assert(
      splash.bounds.width === expected.width && splash.bounds.height === expected.height,
      `the splash opens at the app window's launch size (${splash.bounds.width}×${splash.bounds.height}; expected ${expected.width}×${expected.height} on a ${work.width}×${work.height} work area)`
    )
    const chrome = splash.chrome
    assert(
      chrome.resizable && chrome.movable && chrome.minimizable && chrome.maximizable && chrome.closable && chrome.minimumSize[0] === 760 && chrome.minimumSize[1] === 520,
      `the splash is a regular window with the app window's controls and minimum size (${JSON.stringify(chrome)})`
    )
    assert(JSON.stringify(splash.appBounds) === JSON.stringify(splash.bounds), `the app window appeared exactly in the splash's place (splash ${JSON.stringify(splash.bounds)}, app ${JSON.stringify(splash.appBounds)})`)
    const logo = splash.logo
    assert(logo && Math.abs(logo.cx - logo.viewport.width / 2) <= 0.5 && Math.abs(logo.cy - logo.viewport.height / 2) <= 0.5, `the splash logo is centred in the window (${JSON.stringify(logo)})`)
    assert(logo.width === logo.height && logo.width >= 132 && logo.width <= 176, `the splash logo is small: a square of at most 176 px (${logo.width}×${logo.height})`)
    assert(splash.renderer === 'shader' || splash.renderer === 'fallback', `the splash drew its logo (renderer: ${splash.renderer})`)
    log(`startup splash (${splash.renderer}, a ${splash.bounds.width}×${splash.bounds.height} window with a ${logo.width}px logo) was up ${splash.onScreenMs} ms; the app window took its place`)

    await page.getByTestId('onboarding-welcome').waitFor({ timeout: 30_000 })
    await page.screenshot({ path: join(artifacts, '01-onboarding.png') })
    await skipOnboarding(page)
    await page.getByTestId('connect-provider').waitFor({ timeout: 30_000 })
    assert((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'a new install starts in the dark theme')
    await page.screenshot({ path: join(artifacts, '01-welcome.png') })
    log('first launch opens on onboarding; skipped, the app shows its welcome in the dark theme')

    await page.getByTestId('connect-provider').click()
    log(`OpenAI-compatible: ${await addProvider(page, 'custom-openai', 'Mock OpenAI', mock.urls.openai, KEYS.openai)}`)
    await page.screenshot({ path: join(artifacts, '02-provider.png') })
    await page.getByTestId('add-provider').click()
    log(`Anthropic-compatible: ${await addProvider(page, 'custom-anthropic', 'Mock Anthropic', mock.urls.anthropic, KEYS.anthropic)}`)
    await page.getByTestId('add-provider').click()
    log(`Gemini-compatible: ${await addProvider(page, 'custom-gemini', 'Mock Gemini', mock.urls.gemini, KEYS.gemini)}`)
    await page.keyboard.press('Escape')

    await chooseModel(page, 'mock-gpt')
    await send(page, 'Hello Roar')
    await waitForText(page, 'Echo: Hello Roar')
    await page.getByTestId('conversation-row').filter({ hasText: 'Mock Conversation Title' }).waitFor({ timeout: 15_000 })
    const openAiRequest = mock.log.find((entry) => entry.protocol === 'openai' && JSON.stringify(entry.body).includes('Hello Roar'))
    assert(openAiRequest?.body.stream_options?.include_usage === true, 'OpenAI request asked for usage')
    log('OpenAI chat streamed, then the chat was titled by the model')

    await chooseModel(page, 'mock-reasoner')
    await send(page, 'Show your reasoning')
    await waitForText(page, 'Echo: Show your reasoning')
    await page.getByRole('button', { name: /Thought process/ }).last().waitFor()
    log('inline reasoning is shown separately from the answer')

    await page.getByTestId('session-recap').waitFor({ timeout: 20_000 })
    const recap = await page.getByTestId('session-recap').textContent()
    assert(recap?.includes('building the Roar context features'), `a one-line session recap appeared (got: ${recap})`)
    log('a one-line session recap appeared after the turn finished')

    await chooseModel(page, 'Claude Mock')
    await send(page, 'math please')
    await page.locator('.katex').first().waitFor({ timeout: 20_000 })
    // The reply streams: wait for its last sentence before reading the rendered
    // text, otherwise the currency assertion races the rest of the answer.
    await waitForText(page, '$5 to $10')
    const anthropicRequest = mock.log.filter((entry) => entry.protocol === 'anthropic').at(-1)
    assert(anthropicRequest?.body.thinking?.type === 'adaptive', 'Anthropic request used adaptive thinking')
    assert(!('temperature' in anthropicRequest.body), 'Anthropic request carried no temperature')
    // The dollars are literal text: neither KaTeX nor inline code swallowed them.
    const mathText = await page.locator('.katex').first().textContent()
    assert(!mathText?.includes('$5'), 'currency was rendered as math')
    await page.screenshot({ path: join(artifacts, '03-chat.png') })
    log('Claude chat rendered LaTeX and kept dollar amounts as text')

    await page.getByRole('button', { name: 'Regenerate', exact: true }).last().click()
    await page.getByText('2 / 2').last().waitFor({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Previous version' }).last().click()
    await page.getByText('1 / 2').last().waitFor()
    log('regenerating creates a branch that can be navigated')

    const userBubble = page.locator('[data-role="user"]').last()
    await userBubble.hover()
    await userBubble.getByRole('button', { name: 'Edit' }).click()
    await page.keyboard.press('Control+A')
    await page.keyboard.type('an edited question')
    await page.keyboard.press('Enter')
    await waitForText(page, 'Echo: an edited question')
    await page.getByText('2 / 2').first().waitFor()
    log('editing a prompt resends it as a new branch')

    await send(page, 'make html')
    await waitForText(page, 'Done.')
    await clickCodeAction(page, 'Preview')
    const frame = await (async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const found = page.frames().find((item) => item.url().startsWith('roar-preview://'))
        if (found) return found
        await page.waitForTimeout(100)
      }
      return null
    })()
    assert(frame, 'preview frame exists')
    await frame.waitForFunction(() => document.getElementById('hello')?.textContent === 'Script ran', null, { timeout: 10_000 }).catch(async (error) => {
      throw new Error(`${error.message}\nPreview frame (${frame.url()}) contained:\n${(await frame.content()).slice(0, 600)}`)
    })
    const isolated = await frame.evaluate(() => {
      try {
        return typeof window.parent.roar === 'undefined' && typeof window.roar === 'undefined'
      } catch {
        return true
      }
    })
    assert(isolated, 'preview cannot reach the app bridge')
    await page.screenshot({ path: join(artifacts, '04-preview.png') })
    await page.getByRole('button', { name: 'Close preview' }).click()
    log('HTML preview runs scripts in an isolated sandbox')

    await send(page, 'slow reply please slow reply')
    await page.getByRole('button', { name: 'Stop generating' }).click({ timeout: 10_000 })
    await page.getByText('Stopped', { exact: true }).last().waitFor({ timeout: 10_000 })
    log('stopping a response keeps the partial text')

    await chooseModel(page, 'mock-gpt')
    await send(page, 'trigger server error')
    await page.getByText('Mock rejected this request.').last().waitFor({ timeout: 15_000 })
    log('provider errors are shown with a retry')

    await chooseModel(page, 'Gemini Mock')
    await page.getByTestId('composer-input').evaluate((element, base64) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
      const data = new DataTransfer()
      data.items.add(new File([bytes], 'dot.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
    }, PNG_1PX)
    await page.getByRole('button', { name: 'Remove dot.png' }).waitFor({ timeout: 10_000 })
    await send(page, 'describe the pasted image')
    await waitForText(page, 'Echo: describe the pasted image')
    const geminiRequest = mock.log.filter((entry) => entry.protocol === 'gemini').at(-1)
    assert(geminiRequest?.body.contents.at(-1).parts[0].inlineData?.mimeType === 'image/png', 'pasted image reached Gemini as inline data')
    log('pasted image was attached and sent to Gemini')

    await page.getByTestId('new-chat').click()
    await page.getByTestId('sidebar-search').fill('needle-that-does-not-exist')
    await page.getByText('No sessions match “needle-that-does-not-exist”.', { exact: true }).waitFor()
    await page.getByTestId('sidebar-search').fill('Hello Roar')
    await page.locator('nav').getByText('Mock Conversation Title').first().waitFor()
    await page.getByTestId('sidebar-search').fill('')
    log('full-text search finds chats by content')

    const before = await page.evaluate(() => document.documentElement.dataset.theme)
    await page.keyboard.press('Control+K')
    await page.keyboard.type('theme')
    await page.keyboard.press('Enter')
    await page.waitForFunction((previous) => document.documentElement.dataset.theme !== previous, before)
    await page.screenshot({ path: join(artifacts, '05-theme.png') })
    log(`command palette switched the theme (${before} → ${await page.evaluate(() => document.documentElement.dataset.theme)})`)

    // The bundled SearXNG service started with the app; the settings tab sees it
    // through IPC and can restart it. (Real queries are exercised by
    // tests/unit/search-service.test.ts and tests/unit/search-web.test.ts, which
    // do not need the UI.) Without a prepared bundle the app reports the service
    // as unavailable, which is also worth checking.
    const bundleReady = existsSync(bundleRoot('app')) && existsSync(bundleRoot('site'))
    await page.keyboard.press('Control+K')
    await page.keyboard.type('settings')
    await page.keyboard.press('Enter')
    const searchStatus = page.getByTestId('search-status')
    if (bundleReady) {
      await searchStatus.filter({ hasText: 'Running at' }).waitFor({ timeout: 60_000 })
      const searchUrl = (await searchStatus.textContent())?.replace('Running at ', '').trim() ?? ''
      assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(searchUrl), `the service reported a loopback address (got: ${searchUrl})`)
      await page.getByTestId('search-restart').click()
      await page.getByText('The built-in search service restarted.').waitFor({ timeout: 120_000 })
      await searchStatus.filter({ hasText: 'Running at' }).waitFor({ timeout: 60_000 })
      const restartedUrl = (await searchStatus.textContent())?.replace('Running at ', '').trim() ?? ''
      // The "Running at" status is only written after a fresh readiness message,
      // so its reappearance proves a new process answered. The port is not
      // asserted to change: ephemeral ports can be reused immediately, which
      // would make that check flaky.
      assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(restartedUrl), `the restarted service reported a loopback address (got: ${restartedUrl})`)
      log(`built-in search service ran at ${searchUrl}; Settings restarted it at ${restartedUrl}`)
    } else {
      await searchStatus.filter({ hasText: 'Not running' }).waitFor({ timeout: 30_000 })
      log('search service reported that its bundle is missing (run `npm run search:prepare`)')
    }
    await page.keyboard.press('Escape')

    // ── Projects, workspace files, editing, and static analysis ──
    await page.getByTestId('new-project').click()
    await page.getByPlaceholder('e.g. Payments service').fill('Sample Project')
    await page.getByRole('button', { name: 'Connect a folder' }).click()
    await page.getByRole('dialog').getByText('notes.txt', { exact: false }).count().catch(() => 0)
    await page.getByRole('button', { name: 'Create project' }).click()
    await page.getByTestId('session-target').filter({ hasText: 'Sample Project' }).waitFor({ timeout: 10_000 })
    await page.getByTestId('project-row').filter({ hasText: 'Sample Project' }).waitFor()
    await showWorkbench(page, 'editor')
    await page.getByTestId('files-panel').waitFor({ timeout: 15_000 })
    const panel = page.getByTestId('files-panel')
    await panel.getByText('notes.txt').waitFor({ timeout: 10_000 })
    await panel.getByText('src').click()
    await panel.getByText('app.ts').waitFor()
    await page.screenshot({ path: join(artifacts, '07-files.png') })
    log('created a project folder; its file tree loaded and expands')

    await panel.getByText('notes.txt').click()
    await page.getByTestId('file-editor').waitFor({ timeout: 10_000 })
    await setEditorText(page, 'Original notes line.\nEdited in Roar.\n')
    await page.getByTestId('editor-tab').filter({ hasText: 'notes.txt' }).getByRole('button', { name: 'Close (unsaved changes)' }).waitFor({ timeout: 5_000 })
    await page.keyboard.press('Control+S')
    await page.getByText('Saved notes.txt').waitFor({ timeout: 10_000 })
    assert((await readFile(join(projectDir, 'notes.txt'), 'utf8')).includes('Edited in Roar.'), 'editor change was written to disk with Ctrl+S')
    log('edited a workspace file in the editor and saved it with Ctrl+S')

    await panel.getByRole('button', { name: 'Analyze project architecture' }).click()
    await page.getByTestId('analysis-view').waitFor({ timeout: 15_000 })
    await page.getByTestId('analysis-view').getByText('File tree').waitFor()
    log('generated a source architecture digest for the project')

    await page.keyboard.press('Control+K')
    await page.keyboard.type('Analyze a file')
    await page.keyboard.press('Enter')
    await page.getByTestId('analysis-view').getByText('blob.bin').waitFor({ timeout: 15_000 })
    await page.screenshot({ path: join(artifacts, '08-analysis.png') })
    log('ran static file analysis on a chosen file')

    await showWorkbench(page, 'agents')
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    await send(page, 'edit the notes file')
    await waitForText(page, 'Apply it when ready.')
    await clickCodeAction(page, 'Apply')
    await page.getByRole('button', { name: 'Apply to disk' }).click()
    await page.getByText('Updated notes.txt').waitFor({ timeout: 10_000 })
    assert(
      (await readFile(join(projectDir, 'notes.txt'), 'utf8')).includes('Rewritten by the assistant.'),
      'model-proposed edit was written to disk after approval'
    )
    log('applied a model-proposed file edit to disk after reviewing the diff')

    // ── Codebase index and project instructions ──
    const semantic = existsSync(join(packagedExe ? join(dirname(packagedExe), 'resources') : join(root, 'resources'), 'embeddings', 'manifest.json'))
    await showWorkbench(page, 'editor')
    const chip = page.getByTestId('index-status')
    await page.waitForFunction(() => document.querySelector('[data-testid="index-status"]')?.getAttribute('data-state') === 'ready', undefined, { timeout: 120_000 })
    await chip.click()
    const details = page.getByTestId('index-details')
    await details.getByText(semantic ? 'Semantic search on' : 'Keyword, symbol and path search').waitFor({ timeout: 10_000 })
    await page.screenshot({ path: join(artifacts, '08b-index.png') })
    await page.keyboard.press('Escape')
    log(`the project folder was indexed (${semantic ? 'with local embeddings' : 'embedding bundle missing: keywords, symbols and paths'})`)

    await panel.getByTestId('search-mode-codebase').click()
    await panel.getByTestId('folder-search').fill('greeting')
    await panel.getByTestId('code-hit').filter({ hasText: 'src/app.ts:1-1' }).first().waitFor({ timeout: 20_000 })
    const modeLine = await panel.getByTestId('code-search-mode').textContent()
    assert(modeLine.includes(semantic ? 'Hybrid' : 'Lexical'), `codebase search said how it ranked (got: ${modeLine})`)
    // A file created outside Roar is found without a manual sync.
    await writeFile(join(projectDir, 'src', 'payments.ts'), 'export function issueRefund(invoiceId: string) {\n  return invoiceId\n}\n')
    await panel.getByTestId('folder-search').fill('issueRefund')
    await panel.getByTestId('code-hit').filter({ hasText: 'src/payments.ts:1-3' }).first().waitFor({ timeout: 20_000 })
    await page.screenshot({ path: join(artifacts, '08c-code-search.png') })
    await panel.getByTestId('folder-search').fill('')
    await panel.getByTestId('search-mode-text').click()
    log('codebase search showed file, lines and signals, and found a file created outside the app')

    // Opening a result, from either search, keeps the editor at its line.
    const longFile = Array.from({ length: 420 }, (_, i) => `export const filler${i} = ${i}`)
    longFile.splice(359, 0, 'export function farAwayTarget(input: string): string {', '  return input.trim()', '}')
    await writeFile(join(projectDir, 'src', 'long.ts'), `${longFile.join('\n')}\n`)
    await panel.getByTestId('search-mode-codebase').click()
    await panel.getByTestId('folder-search').fill('farAwayTarget')
    const codeHit = panel.getByTestId('code-hit').filter({ hasText: 'src/long.ts:' }).first()
    await codeHit.waitFor({ timeout: 20_000 })
    const hitLine = Number(/src\/long\.ts:(\d+)-/.exec(await codeHit.textContent())[1])
    assert(hitLine > 300, `the result is far down the file (line ${hitLine})`)
    await codeHit.click()
    await expectEditorAtLine(page, hitLine)
    await panel.getByTestId('search-mode-text').click()
    await panel.getByTestId('folder-search').fill('farAwayTarget')
    await panel.getByRole('button').filter({ hasText: 'src/long.ts:360' }).first().click({ timeout: 20_000 })
    await expectEditorAtLine(page, 360)
    await page.screenshot({ path: join(artifacts, '08f-editor-at-line.png') })
    await panel.getByTestId('folder-search').fill('')
    log(`opening a search result kept the editor at its line (codebase result at ${hitLine}, text result at 360)`)

    // Deleting the index needs confirmation; syncing builds it again.
    await chip.click()
    await page.getByTestId('index-details').getByRole('button', { name: 'Delete index' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Delete index' }).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="index-status"]')?.textContent?.includes('Not indexed'), undefined, { timeout: 15_000 })
    await chip.click()
    await page.getByTestId('index-details').getByRole('button', { name: 'Sync now' }).click()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelector('[data-testid="index-status"]')?.getAttribute('data-state') === 'ready', undefined, { timeout: 120_000 })
    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-tab-codebase').click()
    await page.getByTestId('settings-codebase').getByText(projectDir).waitFor({ timeout: 10_000 })
    await page.screenshot({ path: join(artifacts, '08d-settings-codebase.png') })
    await page.keyboard.press('Escape')
    log('deleted the index after confirming, rebuilt it with Sync, and saw it listed in Settings → Codebase')

    // ── Settings navigation regressions ──
    // A search result opens its section, scrolls the row into view and focuses it.
    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-search').fill('API key')
    await page
      .locator('[data-settings-result]')
      .filter({ has: page.getByText('API key', { exact: true }) })
      .click()
    await page.waitForFunction(() => document.querySelector('[data-testid="settings-tab-providers"]')?.getAttribute('aria-current') === 'page')
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-setting-title') === 'API key')
    assert((await page.getByTestId('settings-search').inputValue()) === '', 'the search cleared after opening a result')
    assert(
      await page.evaluate(() => {
        const row = document.querySelector('[data-setting-title="API key"]')
        const main = row?.closest('main')
        if (!row || !main) return false
        const a = row.getBoundingClientRect()
        const b = main.getBoundingClientRect()
        return a.top >= b.top && a.bottom <= b.bottom
      }),
      'the searched row was scrolled into view'
    )
    log('a settings search result opened its section, focused the row and scrolled it into view')

    // Closing clears the query; the next opening shows the section itself.
    await page.getByTestId('settings-search').fill('theme')
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await page.getByTestId('settings-view').waitFor({ state: 'detached' })
    await page.keyboard.press('Control+,')
    assert((await page.getByTestId('settings-search').inputValue()) === '', 'the search was empty when Settings reopened')
    assert((await page.getByTestId('settings-tab-general').getAttribute('aria-current')) === 'page', 'Settings reopened on General')
    await page.keyboard.press('Escape')
    await page.getByTestId('settings-view').waitFor({ state: 'detached' })
    log('closing Settings cleared its search, and the next opening showed the section')

    // Closing returns focus to the control that opened Settings.
    await page.getByTestId('open-settings').click()
    await page.getByTestId('settings-view').waitFor()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'open-settings')
    log('closing Settings returned focus to the button that opened it')

    // A modal owns Ctrl+,; Settings must not open behind it.
    await page.keyboard.press('Control+K')
    await page.locator('#palette-input').waitFor()
    await page.keyboard.press('Control+,')
    assert((await page.getByTestId('settings-view').count()) === 0, 'Ctrl+, did not open Settings behind the palette')
    assert(await page.locator('#palette-input').isVisible(), 'the palette stayed open')
    await page.keyboard.press('Escape')
    await page.locator('#palette-input').waitFor({ state: 'detached' })
    log('Ctrl+, was ignored while the command palette owned the keyboard')

    // Escape closes Settings even while a native select has focus.
    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-tab-providers').click()
    await page.locator('#provider-protocol').focus()
    await page.keyboard.press('Escape')
    await page.getByTestId('settings-view').waitFor({ state: 'detached' })
    log('Escape closed Settings while a select had focus')

    // An unsaved provider draft survives a search, and leaving the section asks first.
    await page.keyboard.press('Control+,')
    await page.getByTestId('settings-tab-providers').click()
    const providerName = page.getByTestId('provider-name')
    const originalName = await providerName.inputValue()
    await providerName.fill('Unsaved provider name')
    await page.getByTestId('settings-search').fill('theme')
    assert(!(await providerName.isVisible()), 'the section was hidden while results showed')
    await page.getByRole('button', { name: 'Clear search' }).click()
    assert((await providerName.inputValue()) === 'Unsaved provider name', 'the draft survived the search')
    await page.getByTestId('settings-tab-general').click()
    const discard = page.getByRole('dialog')
    await discard.getByText('Discard changes?').waitFor()
    assert((await page.getByTestId('settings-tab-providers').getAttribute('aria-current')) === 'page', 'leaving was held until the user decided')
    await discard.getByRole('button', { name: 'Cancel' }).click()
    await discard.waitFor({ state: 'detached' })
    assert((await providerName.inputValue()) === 'Unsaved provider name', 'Cancel kept the draft')
    await page.getByTestId('settings-tab-general').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Discard' }).click()
    await page.waitForFunction(() => document.querySelector('[data-testid="settings-tab-general"]')?.getAttribute('aria-current') === 'page')
    await page.getByTestId('settings-tab-providers').click()
    await page.getByTestId('provider-name').waitFor()
    assert((await page.getByTestId('provider-name').inputValue()) === originalName, 'Discard left the saved provider unchanged')
    await page.keyboard.press('Escape')
    await page.getByTestId('settings-view').waitFor({ state: 'detached' })
    log('an unsaved provider draft survived search, and leaving asked before discarding it')

    await panel.getByTestId('files-tab-instructions').click()
    await page.getByTestId('instructions-view').getByRole('button', { name: 'Create one' }).click()
    await page.getByTestId('instruction-create-submit').click()
    await page.getByText('Created AGENTS.md.').waitFor({ timeout: 10_000 })
    await setEditorText(page, '# Sample\n\nAlways answer with the word PINEAPPLE.\n')
    await saveEditor(page)
    await page.getByText('Saved AGENTS.md').waitFor({ timeout: 10_000 })
    await panel.getByTestId('files-tab-instructions').click()
    await page.getByTestId('instruction-source').filter({ hasText: 'AGENTS.md' }).filter({ hasText: 'Always' }).waitFor({ timeout: 10_000 })
    await page.getByTestId('instruction-probe').fill('src/app.ts')
    await page.getByTestId('instruction-explanation').getByText('applies to the whole workspace').waitFor({ timeout: 10_000 })
    await page.screenshot({ path: join(artifacts, '08e-instructions.png') })
    log('created an AGENTS.md from the Instructions view, edited it, and saw why it applies')

    // Saving over a change made outside the editor is refused, not silent.
    await page.getByTestId('instructions-view').getByTestId('instruction-source').filter({ hasText: 'AGENTS.md' }).click()
    await page.getByTestId('file-editor').waitFor()
    await writeFile(join(projectDir, 'AGENTS.md'), '# Sample\n\nAlways answer with the word PINEAPPLE.\nChanged outside Roar.\n')
    await setEditorText(page, '# Sample\n\nOverwritten in the editor.\n')
    await saveEditor(page)
    await page.getByText('changed on disk since you opened it', { exact: false }).waitFor({ timeout: 10_000 })
    assert((await readFile(join(projectDir, 'AGENTS.md'), 'utf8')).includes('Changed outside Roar.'), 'a file changed on disk was not overwritten by the editor')
    await page.getByTestId('editor-workbench').getByRole('button', { name: 'Revert changes' }).click()
    log('saving over a file changed on disk was refused and the disk version kept')

    await showWorkbench(page, 'agents')
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    await send(page, `agent: ${JSON.stringify([{ name: 'search_repo', input: { query: 'issueRefund' } }])}`)
    await waitForText(page, 'Tool said:', 30_000)
    await page.getByTestId('applied-instructions').last().getByText('AGENTS.md').waitFor({ timeout: 20_000 })
    const instructed = mock.log.filter((entry) => entry.protocol === 'openai' && Array.isArray(entry.body.tools)).at(-1)
    assert(String(instructed?.body.messages[0]?.content).includes('Always answer with the word PINEAPPLE.'), 'the agent received the workspace AGENTS.md in its instructions')
    const searchResult = instructed.body.messages.find((message) => message.role === 'tool')
    assert(String(searchResult?.content).includes('src/payments.ts:1-3'), `search_repo answered from the index with file and lines (got: ${String(searchResult?.content).slice(0, 300)})`)
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('the agent got the project instructions and searched the index; the reply lists the instructions that applied')

    // ── Agent mode: the model works on this computer through tools ──
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    assert((await page.getByTestId('agent-toggle').getAttribute('aria-pressed')) === 'true', 'new chats start in agent mode')
    const agentCalls = [
      { name: 'read_file', input: { path: 'notes.txt' } },
      { name: 'write_file', input: { path: 'made-by-agent/output.txt', content: 'written by the agent' } },
      { name: 'run_command', input: { command: 'echo agent-shell-ok' } }
    ]
    await send(page, `agent: ${JSON.stringify(agentCalls)}`)
    await waitForText(page, 'Tool said:', 30_000)
    const cards = page.getByTestId('message-list').locator('[data-tool]')
    assert((await cards.count()) === 3, `three tool cards rendered (got ${await cards.count()})`)
    assert(
      (await readFile(join(projectDir, 'made-by-agent', 'output.txt'), 'utf8')) === 'written by the agent',
      'the agent wrote a file inside the project folder (its working directory)'
    )
    const finalText = await page.getByTestId('message-list').textContent()
    assert(finalText.includes('agent-shell-ok'), 'the shell output reached the model and its reply')
    await page.locator('[data-tool="run_command"]').last().getByRole('button').click()
    await page.locator('[data-tool="run_command"]').last().getByText('exit code 0', { exact: false }).waitFor()
    await page.screenshot({ path: join(artifacts, '09-agent.png') })
    // Selected by content: the chat's title request can arrive after the agent's last turn.
    const agentFollowUp = mock.log.find(
      (entry) => entry.protocol === 'openai' && entry.body.messages.some((message) => message.role === 'tool' && String(message.content).includes('agent-shell-ok'))
    )
    assert(agentFollowUp && Array.isArray(agentFollowUp.body.tools), 'tool results were sent back to the model, with the tools still offered')
    // The chat is written when the reply finishes; wait for that, then for the write to land.
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    let roundsSaved = false
    for (let attempt = 0; attempt < 50 && !roundsSaved; attempt++) {
      const saved = (await readdir(join(userData, 'conversations'))).filter((name) => name.endsWith('.json'))
      const savedTexts = await Promise.all(saved.map((name) => readFile(join(userData, 'conversations', name), 'utf8').catch(() => '')))
      roundsSaved = savedTexts.some((text) => text.includes('"rounds"') && text.includes('agent-shell-ok') && text.includes('"status": "complete"'))
      if (!roundsSaved) await new Promise((resolve) => setTimeout(resolve, 200))
    }
    assert(roundsSaved, 'agent steps were saved with the chat')
    log('agent mode read, wrote and ran commands from the chat; steps were shown and saved')

    // ── Control: destructive commands are held for a decision, and a refusal is reported ──
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    await send(page, `agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'rm -rf build' } }])}`)
    const approval = page.getByTestId('approval-prompt')
    await approval.getByText('Run this command?').waitFor({ timeout: 30_000 })
    await approval.getByText('deletes a directory tree').waitFor({ timeout: 5_000 })
    const actions = await approval.getByRole('button').allTextContents()
    assert(actions.indexOf('Deny') !== -1 && actions.indexOf('Deny') < actions.indexOf('Run command'), 'Deny is the safe default action')
    await page.screenshot({ path: join(artifacts, '12-approval.png') })
    await approval.getByRole('button', { name: 'Deny' }).click()
    await page.getByText('Command not run: the user denied it.', { exact: false }).waitFor({ timeout: 15_000 })
    const deniedCard = page.locator('[data-tool="run_command"]').last()
    await deniedCard.getByRole('button').click()
    await deniedCard.getByText('was not run: the user denied it', { exact: false }).waitFor({ timeout: 15_000 })
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('a destructive command was held for approval; denying it stopped the command and told the model why')

    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    await send(page, `agent: ${JSON.stringify([{ name: 'run_command', input: { command: 'git reset --hard' } }])}`)
    const approved = page.getByTestId('approval-prompt')
    await approved.getByText('Run this command?').waitFor({ timeout: 30_000 })
    await approved.getByRole('button', { name: 'Run command' }).click()
    await approved
      .waitFor({ state: 'detached', timeout: 20_000 })
      .catch(async () => {
        const open = await page.getByTestId('approval-prompt').allTextContents().catch(() => [])
        await page.screenshot({ path: join(artifacts, 'debug-approval-stuck.png') })
        throw new Error(`the approval prompt stayed open after approval: ${JSON.stringify(open)}`)
      })
    const approvedCard = page.locator('[data-tool="run_command"]').last()
    await approvedCard.getByRole('button').click()
    // The command really ran: its card carries a shell outcome line, which only
    // a call that reached the shell can produce.
    await approvedCard.getByText(/not a git repository|exit code \d/).last().waitFor({ timeout: 20_000 })
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('approving the held command ran it, and its real result reached the reply')

    // ── Control: the write boundary, the plan, and the reply's change review ──
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    const outsideFile = join(projectDir, '..', 'roar-outside.txt')
    await send(page, `agent: ${JSON.stringify([{ name: 'write_file', input: { path: outsideFile, content: 'nope' } }])}`)
    const refusedCard = page.locator('[data-tool="write_file"]').last()
    await refusedCard.getByRole('button').click()
    await refusedCard.getByText("outside the chat's workspace", { exact: false }).waitFor({ timeout: 20_000 })
    assert(
      await access(outsideFile).then(
        () => false,
        () => true
      ),
      'a file outside the workspace was refused and never written'
    )
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('a write outside the workspace was refused by the runtime and reported to the model')

    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    const reviewCalls = [
      {
        name: 'update_plan',
        input: {
          steps: [
            { step: 'Inspect the notes', status: 'done' },
            { step: 'Write the summary', status: 'in_progress' }
          ]
        }
      },
      { name: 'write_file', input: { path: 'review-me.txt', content: 'written for review' } }
    ]
    await send(page, `agent: ${JSON.stringify(reviewCalls)}`)
    await waitForText(page, 'Tool said:', 30_000)
    const plan = page.getByTestId('message-list').getByTestId('agent-plan').last()
    await plan.waitFor({ timeout: 20_000 })
    assert((await plan.textContent()).includes('1/2'), `the plan shows its progress (got: ${await plan.textContent()})`)
    assert((await plan.textContent()).includes('Write the summary'), 'the plan lists its steps')
    const review = page.getByTestId('message-list').getByTestId('change-review').last()
    await review.waitFor({ timeout: 30_000 })
    const changed = review.getByTestId('review-file').filter({ hasText: 'review-me.txt' })
    await changed.locator('[data-review-row]').click()
    await changed.getByText('written for review', { exact: false }).waitFor({ timeout: 15_000 })
    await page.screenshot({ path: join(artifacts, '13-change-review.png') })
    await changed.getByTestId('review-undo').click()
    await page.getByText('Undid the creation of', { exact: false }).waitFor({ timeout: 15_000 })
    assert(
      await access(join(projectDir, 'review-me.txt')).then(
        () => false,
        () => true
      ),
      'undoing a creation moved the file out of the workspace'
    )
    const outputsRoot = join(userData, 'agent', 'outputs')
    const undoneIds = await readdir(outputsRoot)
    const undoneContents = await Promise.all(undoneIds.map((id) => readdir(join(outputsRoot, id, 'undone')).catch(() => [])))
    assert(
      undoneContents.flat().some((name) => name.endsWith('review-me.txt')),
      'the undone file was kept in the reply\'s output folder, not deleted'
    )
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('the plan was shown at the top of the reply, and its file change was reviewable and undoable')


    // ── Agent web tools, through Chromium's network stack in the main process ──
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    const webCalls = [
      { name: 'web_fetch', input: { url: `${mock.urls.web}/article` } },
      { name: 'web_fetch', input: { url: `${mock.urls.web}/paper.pdf` } },
      { name: 'web_scrape', input: { url: `${mock.urls.web}/list`, selector: 'li.item', fields: { title: 'a', link: 'a@href' } } }
    ]
    await send(page, `agent: ${JSON.stringify(webCalls)}`)
    await waitForText(page, 'Tool said:', 30_000)
    const webCards = page.getByTestId('message-list').locator('[data-tool^="web_"]')
    assert((await webCards.count()) === 3, `three web tool cards rendered (got ${await webCards.count()})`)
    const webFollowUp = mock.log.find(
      (entry) => entry.protocol === 'openai' && entry.body.messages.some((message) => message.role === 'tool' && String(message.content).includes('Web fixture article'))
    )
    assert(webFollowUp, 'web tool results were sent back to the model')
    const webResults = webFollowUp.body.messages.filter((message) => message.role === 'tool').map((message) => String(message.content))
    const [article, pdf, scraped] = webResults
    assert(article.includes('Title: Web fixture article') && article.includes('| Item | Price |') && article.includes(`[a relative link](${mock.urls.web}/next)`), `web_fetch returned Markdown: ${article.slice(0, 400)}`)
    assert(!article.includes('NAV-LINKS'), 'web_fetch extracted the main content')
    assert(pdf.includes('--- Page 1 of 2 ---') && pdf.includes('PDF page two from the web'), `web_fetch extracted PDF text: ${pdf.slice(0, 400)}`)
    assert(scraped.includes(`"link": "${mock.urls.web}/2"`) && scraped.includes('"title": "Second item"'), `web_scrape returned fields: ${scraped.slice(0, 400)}`)
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('agent web tools fetched a page as Markdown, read a PDF and scraped a list in the main process')

    // ── Verification: the reply's work is established by running the project's checks ──
    const demo = join(projectDir, 'verify-demo')
    await mkdir(join(demo, 'src'), { recursive: true })
    await mkdir(join(demo, '.roar'), { recursive: true })
    await writeFile(
      join(demo, 'check.js'),
      "const src = require('fs').readFileSync('src/calc.js', 'utf8')\nif (src.includes('BUG')) { console.log(' FAIL  calc > adds'); console.log('      Tests  1 failed | 1 passed (2)'); process.exit(1) }\nconsole.log('      Tests  2 passed (2)')\n"
    )
    await writeFile(join(demo, 'src', 'calc.js'), 'module.exports.add = (a, b) => a + b\n')
    await writeFile(join(demo, '.roar', 'verify.json'), JSON.stringify({ checks: [{ name: 'test', kind: 'test', command: 'node check.js' }] }))
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    const broken = { name: 'write_file', input: { path: 'verify-demo/src/calc.js', content: 'module.exports.add = (a, b) => a - b // BUG\n' } }
    const fixed = { name: 'write_file', input: { path: 'verify-demo/src/calc.js', content: 'module.exports.add = (a, b) => a + b\n' } }
    await send(page, `repair: ${JSON.stringify([fixed])}\nagent: ${JSON.stringify([broken])}`)
    const verificationPanel = page.getByTestId('message-list').getByTestId('verification-panel').last()
    await verificationPanel.waitFor({ timeout: 90_000 })
    assert((await verificationPanel.getAttribute('data-status')) === 'verified', `the repaired reply is marked verified (got ${await verificationPanel.getAttribute('data-status')})`)
    const gateCard = page.getByTestId('message-list').getByTestId('verification-gate')
    assert((await gateCard.count()) === 1, `one gate round is shown (got ${await gateCard.count()})`)
    await gateCard.getByRole('button').first().click()
    await gateCard.locator('[data-check="test"][data-check-status="failed"]').waitFor({ timeout: 10_000 })
    await gateCard.getByText('calc > adds', { exact: false }).first().waitFor({ timeout: 10_000 })
    await verificationPanel.getByRole('button').first().click()
    await verificationPanel.locator('[data-check="test"][data-check-status="passed"]').waitFor({ timeout: 10_000 })
    await page.screenshot({ path: join(artifacts, '10-verification.png') })
    const gateRequest = mock.log.find(
      (entry) => entry.protocol === 'openai' && entry.body.messages.some((message) => message.role === 'user' && String(message.content).startsWith('[Roar verification'))
    )
    assert(gateRequest && String(gateRequest.body.messages.at(-1).content).includes('calc > adds'), 'the failing evidence was sent back to the model')
    assert((await readFile(join(demo, 'src', 'calc.js'), 'utf8')).includes('a + b'), 'the model repaired the file after the evidence came back')
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('verification ran the project check when the reply ended, sent the failure back, and marked the repaired reply verified')

    // ── A browser probe through the real hidden-window inspector ──
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-gpt')
    const probe = {
      name: 'verify',
      input: {
        path: 'verify-demo',
        checks: [],
        probes: [
          { name: 'article page', url: `${mock.urls.web}/article`, browser: true, contains: 'Web fixture article', selector: 'article h1' },
          { name: 'missing page', url: `${mock.urls.web}/missing`, browser: true }
        ]
      }
    }
    await send(page, `agent: ${JSON.stringify([probe])}`)
    await waitForText(page, 'Tool said:', 60_000)
    const verifyCard = page.locator('[data-tool="verify"]').last()
    await verifyCard.getByRole('button').first().click()
    await verifyCard.locator('[data-check="article page"][data-check-status="passed"]').waitFor({ timeout: 15_000 })
    await verifyCard.locator('[data-check="missing page"][data-check-status="failed"]').waitFor({ timeout: 15_000 })
    const probeRequest = mock.log.findLast((entry) => entry.protocol === 'openai' && entry.body.messages.some((message) => message.role === 'tool' && String(message.content).includes('article page')))
    const probeOutput = String(probeRequest?.body.messages.find((message) => message.role === 'tool').content ?? '')
    assert(probeOutput.includes('page "Web fixture article" loaded (HTTP 200) with no console errors; article h1 is present'), `the page probe passed in a real browser window: ${probeOutput.slice(0, 600)}`)
    assert(probeOutput.includes('HTTP 404, expected a status below 400'), `the missing page failed its probe: ${probeOutput.slice(0, 600)}`)
    const screenshotPath = /Screenshot: (.+\.png)/.exec(probeOutput)?.[1]?.trim()
    assert(screenshotPath && screenshotPath.startsWith(join(userData, 'agent', 'outputs')), `a screenshot was saved with the conversation (got ${screenshotPath})`)
    const png = await readFile(screenshotPath)
    assert(png.length > 1000 && png.subarray(1, 4).toString('latin1') === 'PNG', 'the screenshot is a real PNG of the rendered page')
    // Evidence opens from a reply only when it is a file the agent saved; anything else is refused.
    const refusal = await page.evaluate(async (path) => {
      try {
        await window.roar.app.openEvidence(path)
        return 'opened'
      } catch (error) {
        return String(error instanceof Error ? error.message : error)
      }
    }, join(projectDir, 'notes.txt'))
    assert(refusal.includes('cannot be opened from here'), `a file outside the agent's output folder is refused (got: ${refusal})`)
    await page.screenshot({ path: join(artifacts, '11-browser-probe.png') })
    await page.getByTestId('send-button').waitFor({ timeout: 20_000 })
    log('a browser probe loaded pages in a hidden window, checked status, content and console, and saved a screenshot')

    await page.getByTestId('agent-toggle').click()
    assert((await page.getByTestId('agent-toggle').getAttribute('aria-pressed')) === 'false', 'agent mode can be switched off per chat')
    await send(page, 'plain after toggle')
    await waitForText(page, 'Echo: plain after toggle')
    const plainRequest = mock.log.findLast(
      (entry) => entry.protocol === 'openai' && entry.body.messages.at(-1)?.content === 'plain after toggle'
    )
    assert(plainRequest && plainRequest.body.tools === undefined, 'no tools are offered with agent mode off')
    log('switching agent mode off sends plain chat requests')

    assert(session.consoleErrors.length === 0, `no renderer errors (got: ${session.consoleErrors.join(' | ')})`)
    // Leave the index busy embedding a large file, so quitting has to stop that work and close the database.
    const busy = Array.from(
      { length: 160 },
      (_, i) => `/**\n * Step ${i} of the batch: ${'scales the value, offsets it and keeps the running total in range. '.repeat(5)}\n */\nexport function busyWork${i}(value: number): number {\n  return value * ${i} + ${i * 7}\n}\n`
    )
    await writeFile(join(projectDir, 'src', 'busy.ts'), busy.join('\n'))
    await page.waitForTimeout(2000)
    await session.app.close()
    session = null
    // Quitting waits for the indexes to close: no database is left with its write-ahead log.
    const indexDirs = await readdir(join(userData, 'index')).catch(() => [])
    assert(indexDirs.length > 0, 'the project folder has an index on disk')
    for (const name of indexDirs) {
      const files = await readdir(join(userData, 'index', name)).catch(() => [])
      assert(files.includes('index.db') && !files.some((file) => file.endsWith('-wal') || file.endsWith('-shm')), `index ${name} was closed cleanly on quit (files: ${files.join(', ')})`)
    }
    log('quitting while the index was busy embedding finished, and left every index database closed cleanly')

    const secrets = await readFile(join(userData, 'secrets.json'), 'utf8')
    const config = await readFile(join(userData, 'config.json'), 'utf8')
    for (const key of Object.values(KEYS)) {
      assert(!secrets.includes(key) && !config.includes(key), `key ${key.slice(0, 6)}… is not stored in plain text`)
    }
    assert(JSON.parse(secrets).entries && Object.values(JSON.parse(secrets).entries).every((entry) => entry.encrypted), 'all secrets encrypted')
    log('API keys are encrypted at rest and absent from config.json')
    assert(JSON.parse(config).onboarding?.status === 'skipped', `config.json records that onboarding was skipped (got ${JSON.stringify(JSON.parse(config).onboarding)})`)

    session = await launch(userData)
    page = session.page
    const rows = page.getByTestId('conversation-row')
    await rows.first().waitFor({ timeout: 30_000 })
    assert((await page.getByTestId('onboarding').count()) === 0, 'onboarding is not shown again once it was skipped')
    const restoredCount = await rows.count()
    // Several chats share the mock's title, so reopen the first one by its content.
    await page.getByTestId('sidebar-search').fill('Hello Roar')
    await page.locator('nav').getByText('Mock Conversation Title').first().click()
    await waitForText(page, 'Echo: Hello Roar')
    await page.screenshot({ path: join(artifacts, '06-restored.png') })
    log(`after restart ${restoredCount} chats and the project were restored`)

    const appLog = await readFile(join(userData, 'logs', 'roar.log'), 'utf8')
    for (const key of Object.values(KEYS)) assert(!appLog.includes(key), 'log never contains API keys')
    const splashes = splashLogEntries(appLog)
    assert(splashes.length >= 2, `every launch opened on the splash (logged ${splashes.length})`)
    for (const entry of splashes) {
      assert(entry.required >= 3000 && entry.required <= 5000, `the splash time was drawn from 3–5 s (${entry.required} ms)`)
      assert(entry.onScreen >= entry.required, `the splash stayed its full time (${entry.onScreen} of ${entry.required} ms)`)
    }
    log(`the log records each launch's splash: ${splashes.map((entry) => `${entry.onScreen}/${entry.required} ms`).join(', ')}`)
    assert(!/ERROR/.test(appLog), `main process logged no errors:\n${appLog.split('\n').filter((line) => line.includes('ERROR')).join('\n')}`)
    assert(session.consoleErrors.length === 0, `no renderer errors after restart (got: ${session.consoleErrors.join(' | ')})`)
    log('no errors in the main-process log or renderer console')

    console.log(`\nAll ${step} end-to-end checks passed. Screenshots: ${artifacts}`)
  } catch (error) {
    // What the window showed when the step failed, for diagnosis.
    if (session) await session.page.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => undefined)
    throw error
  } finally {
    if (session) await session.app.close().catch(() => undefined)
    await mock.close()
    await rm(userData, { recursive: true, force: true }).catch(() => undefined)
    await rm(projectDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error(`\nEnd-to-end test FAILED at step ${step + 1}:\n${error.stack ?? error}`)
  process.exit(1)
})
