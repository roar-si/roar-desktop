// End-to-end check of the workbench: the Agents and Editor experiences, tiled
// sessions, the review flow, and the arrangement surviving a relaunch. Drives
// the built app against the local mock providers. Run with
// `npm run test:workbench` (builds first).
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, waitForApp } from './startup.mjs'
import { KEYS, startMockServer } from '../mock/server.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts/workbench')

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

async function launch(userData) {
  const app = await electron.launch({
    executablePath: electronPath,
    args: [root],
    env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '' }
  })
  const { page, splash } = await waitForApp(app)
  const consoleErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined)
  return { app, page, consoleErrors, splash }
}

/** The tile that has focus; its session is the one the workbench acts on. */
const focusedTile = (page) => page.locator('[data-tile-focused="true"]')

async function send(page, text) {
  const input = focusedTile(page).getByTestId('composer-input')
  await input.click()
  await input.fill(text)
  await page.keyboard.press('Enter')
}

async function waitInTile(tile, text, timeout = 20_000) {
  await tile.getByTestId('message-list').getByText(text, { exact: false }).last().waitFor({ timeout })
}

async function shot(page, name) {
  await page.screenshot({ path: join(artifacts, `${name}.png`) })
}

async function main() {
  await rm(artifacts, { recursive: true, force: true })
  await mkdir(artifacts, { recursive: true })
  const mock = await startMockServer()
  const userData = await mkdtemp(join(tmpdir(), 'roar-wb-'))
  const projectDir = await mkdtemp(join(tmpdir(), 'roar-wb-proj-'))
  const original = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  await writeFile(join(projectDir, 'config.txt'), original)
  await writeFile(join(projectDir, 'readme.txt'), 'Read me.\n')
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await writeFile(join(projectDir, 'src', 'main.c'), '#include <stdio.h>\n\nint main(void) {\n  puts("hello");\n  return 0;\n}\n')
  process.env.ROAR_E2E_PICK_DIR = projectDir

  let session = null
  try {
    console.log(`Roar workbench end-to-end test\n  data: ${userData}`)
    session = await launch(userData)
    let { page } = session

    // ── First launch: past onboarding, the Agents workbench with one draft tile ──
    await skipOnboarding(page)
    await page.getByTestId('agents-workbench').waitFor({ timeout: 30_000 })
    assert((await page.getByTestId('session-tile').count()) === 1, 'one tile on first launch')
    assert((await page.getByTestId('workbench-agents').getAttribute('aria-selected')) === 'true', 'Agents is the default workbench')
    await page.getByTestId('review-pane').waitFor()
    await shot(page, `01-first-launch-${await page.evaluate(() => document.documentElement.dataset.theme)}`)
    log('first launch opens the Agents workbench: a draft tile, the sidebar and the review pane')

    await page.getByTestId('connect-provider').click()
    await page.getByTestId('preset-custom-openai').click()
    await page.getByTestId('provider-name').fill('Mock OpenAI')
    await page.getByTestId('provider-base-url').fill(mock.urls.openai)
    await page.getByTestId('provider-api-key').fill(KEYS.openai)
    await page.getByTestId('provider-save').click()
    await page.getByTestId('provider-test-result').filter({ hasText: 'Connected' }).waitFor({ timeout: 20_000 })
    await page.keyboard.press('Escape')

    // A project with a folder, so the agent works inside it.
    await page.getByTestId('new-project').click({ force: true })
    await page.getByPlaceholder('e.g. Payments service').fill('Firmware')
    await page.getByRole('button', { name: 'Connect a folder' }).click()
    await page.getByRole('button', { name: 'Create project' }).click()
    await page.getByTestId('session-target').filter({ hasText: 'Firmware' }).waitFor({ timeout: 10_000 })
    log('connected a provider and created a project; new sessions start in it')

    // ── Sessions in tiles ──
    await page.keyboard.press('Control+N')
    await send(page, 'first session question')
    await waitInTile(focusedTile(page), 'Echo: first session question')
    const firstId = await page.locator('[data-testid="conversation-row"][aria-current="true"]').getAttribute('data-session-id')
    assert(firstId, 'the started session is listed and current in the sidebar')
    assert((await focusedTile(page).getByTestId('tile-title').textContent()) !== 'New session', 'the draft tile became the session')

    await page.keyboard.press('Control+\\')
    await page.getByTestId('session-tile').nth(1).waitFor()
    assert((await page.getByTestId('session-tile').count()) === 2, 'Ctrl+\\ opened a second tile')
    assert((await focusedTile(page).getAttribute('data-tile-index')) === '1', 'the new tile has focus')
    await send(page, 'second session question')
    await waitInTile(focusedTile(page), 'Echo: second session question')
    const tileTexts = await page.getByTestId('session-tile').allTextContents()
    assert(tileTexts[0].includes('first session question') && tileTexts[1].includes('second session question'), 'each tile shows its own session')
    await shot(page, '02-two-tiles')

    await page.keyboard.press('Control+1')
    assert((await focusedTile(page).getAttribute('data-tile-index')) === '0', 'Ctrl+1 focuses the first tile')
    assert((await page.locator('[data-testid="conversation-row"][aria-current="true"]').getAttribute('data-session-id')) === firstId, 'focusing a tile makes its session current')
    await page.keyboard.press('Control+Shift+Enter')
    assert((await page.getByTestId('session-tile').count()) === 1, 'maximize shows only the focused tile')
    await page.keyboard.press('Control+Shift+Enter')
    assert((await page.getByTestId('session-tile').count()) === 2, 'restore brings the tiles back')
    log('split the workbench with Ctrl+\\, ran two sessions side by side, focused with Ctrl+1 and maximized with Ctrl+Shift+Enter')

    // Keyboard resizing of the tile columns.
    const columns = page.getByRole('separator', { name: 'Resize tile columns' })
    const before = Number(await columns.getAttribute('aria-valuenow'))
    await columns.focus()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    const after = Number(await columns.getAttribute('aria-valuenow'))
    assert(after === before + 10, `arrow keys resize the tile columns (${before} → ${after})`)
    log(`the tile divider is a keyboard-operable separator (${before}% → ${after}%)`)

    // Dragging a session from the sidebar onto a tile opens it there.
    await page.keyboard.press('Control+2')
    await page.keyboard.press('Control+N')
    assert((await focusedTile(page).getByTestId('tile-title').textContent()) === 'New session', 'Ctrl+N put a new session in the focused tile')
    await page.locator(`[data-testid="conversation-row"][data-session-id="${firstId}"]`).first().dragTo(page.getByTestId('session-tile').nth(1), { targetPosition: { x: 80, y: 200 } })
    await page.waitForTimeout(300)
    // The session was already in tile 1, so the drop focuses it there instead of showing it twice.
    assert((await page.locator(`[data-tile-focused="true"]`).getAttribute('data-tile-index')) === '0', 'dropping a session that is already shown focuses its tile')
    log('a session is never shown twice: dropping it focuses the tile that has it')

    // ── Review: granular keep and undo of the agent's changes ──
    await page.keyboard.press('Control+2')
    const edited = original.replace('line 2\n', 'line 2 changed\n').replace('line 28\n', 'line 28 changed\n')
    const reviewCalls = [
      { name: 'write_file', input: { path: 'config.txt', content: edited } },
      { name: 'write_file', input: { path: 'readme.txt', content: 'Read me again.\n' } }
    ]
    await send(page, `agent: ${JSON.stringify(reviewCalls)}`)
    await waitInTile(focusedTile(page), 'Tool said:', 30_000)
    await focusedTile(page).getByTestId('send-button').waitFor({ timeout: 30_000 })
    const pane = page.getByTestId('review-pane')
    await pane.getByTestId('review-file').first().waitFor({ timeout: 20_000 })
    assert((await pane.getByTestId('review-file').count()) === 2, 'the review pane lists both changed files')
    await page.getByTestId('needs-you').getByTestId('conversation-row').first().waitFor({ timeout: 10_000 })
    log('the agent changed two files; the review pane lists them and the session moved to "Needs you"')

    const configRow = pane.getByTestId('review-file').filter({ hasText: 'config.txt' })
    await configRow.locator('[data-review-row]').click()
    await configRow.getByTestId('hunk').nth(1).waitFor({ timeout: 10_000 })
    assert((await configRow.getByTestId('hunk').count()) === 2, 'the change is shown as two hunks')
    await shot(page, '03-review-hunks')
    await configRow.getByRole('button', { name: /Undo change at line 28/ }).click()
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await readFile(join(projectDir, 'config.txt'), 'utf8')).includes('line 28\n')) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const partly = await readFile(join(projectDir, 'config.txt'), 'utf8')
    assert(partly.includes('line 2 changed\n') && partly.includes('line 28\n') && !partly.includes('line 28 changed'), 'undoing one hunk reverted only that hunk on disk')
    await configRow.getByTestId('hunk').first().waitFor()
    assert((await configRow.getByTestId('hunk').count()) === 1, 'the remaining change is still under review')
    log('undid one hunk: only that part of the file went back; the rest stays for review')

    // A comment on a line goes to the agent as review feedback.
    await configRow.getByRole('button', { name: 'Comment on line 2' }).click()
    await page.getByRole('textbox', { name: 'Comment for the agent' }).fill('Use the name from the spec here.')
    await page.getByRole('button', { name: 'Add comment' }).click()
    await pane.getByTestId('review-comment').waitFor()
    await configRow.getByTestId('review-keep').click()
    assert((await configRow.getAttribute('data-decision')) === 'kept', 'Keep records the decision')
    const readmeRow = pane.getByTestId('review-file').filter({ hasText: 'readme.txt' })
    await readmeRow.getByTestId('review-undo').click()
    await page.getByText('Restored', { exact: false }).last().waitFor({ timeout: 10_000 })
    assert((await readFile(join(projectDir, 'readme.txt'), 'utf8')) === 'Read me.\n', 'Undo restored the whole file')
    assert((await readmeRow.getAttribute('data-decision')) === 'restored', 'the undo is recorded')
    await pane.getByTestId('send-comments').click()
    await waitInTile(focusedTile(page), 'Review comments on your changes', 20_000)
    const feedback = mock.log.filter((entry) => entry.protocol === 'openai').map((entry) => JSON.stringify(entry.body.messages.at(-1))).find((text) => text.includes('Use the name from the spec here.'))
    assert(feedback && feedback.includes('config.txt'), 'the comment reached the agent with its file and line')
    await shot(page, '04-review-decided')
    log('kept one file, undid the other, and sent a line comment to the agent')

    await pane.getByTestId('review-tab-activity').click()
    await pane.getByTestId('review-activity').waitFor()
    log('the activity view lists the latest reply and its tool calls')
    await pane.getByTestId('review-tab-changes').click()

    // ── The Editor workbench ──
    await page.keyboard.press('Control+E')
    await page.getByTestId('editor-workbench').waitFor()
    await page.getByTestId('files-panel').getByText('src').click()
    await page.getByTestId('files-panel').getByText('main.c').click()
    await page.getByTestId('file-editor').waitFor()
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent?.includes('puts'))
    // The C grammar loads on demand and colours the keywords.
    await page.waitForFunction(() => [...document.querySelectorAll('.cm-line span')].some((span) => span.textContent === 'return' && getComputedStyle(span).color !== getComputedStyle(span.parentElement).color), undefined, { timeout: 10_000 })
    log('Ctrl+E switched to the Editor; a C file opened with syntax highlighting')

    await page.getByTestId('files-panel').getByText('config.txt').click()
    assert((await page.getByTestId('editor-tab').count()) === 2, 'opening a second file adds a tab')
    await page.getByTestId('file-editor').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('appended in the editor')
    await page.getByTestId('editor-tab').filter({ hasText: 'config.txt' }).getByRole('button', { name: 'Close (unsaved changes)' }).waitFor({ timeout: 5_000 })
    await page.keyboard.press('Control+S')
    await page.getByText('Saved config.txt').waitFor({ timeout: 10_000 })
    assert((await readFile(join(projectDir, 'config.txt'), 'utf8')).endsWith('appended in the editor'), 'Ctrl+S wrote the file, without a confirmation dialog')
    log('edited a file in a tab; the tab showed it unsaved; Ctrl+S saved it directly')

    // Selected lines go to the agent as a quoted snippet.
    await page.getByTestId('file-editor').click()
    await page.keyboard.press('Control+Home')
    await page.keyboard.press('Shift+ArrowDown')
    await page.keyboard.press('Shift+ArrowDown')
    await page.getByTestId('ask-agent-selection').waitFor()
    await page.keyboard.press('Control+L')
    const composer = page.getByTestId('agent-pane').getByTestId('composer-input')
    await page.waitForFunction(() => document.querySelector('[data-testid="agent-pane"] textarea')?.value.includes('config.txt'))
    const quoted = await composer.inputValue()
    assert(quoted.includes('lines 1-2') && quoted.includes('line 1\nline 2'), `the selection was quoted with its lines (got: ${quoted.slice(0, 120)})`)
    await shot(page, `05-editor-${await page.evaluate(() => document.documentElement.dataset.theme)}`)
    log('selected lines were quoted into the agent beside the editor with Ctrl+L')

    await page.getByTestId('split-editor').first().click()
    await page.getByTestId('editor-group').nth(1).waitFor()
    assert((await page.getByTestId('editor-group').count()) === 2, 'Split moved the active tab into a second group')
    assert((await page.getByTestId('editor-group').nth(1).getByTestId('editor-tab').count()) === 1, 'the second group holds the moved tab')
    log('split the editor into two groups')

    // Leaving the editor and coming back shows each file from its kept state; edits there still save.
    await page.keyboard.press('Control+E')
    await page.getByTestId('agents-workbench').waitFor()
    await page.keyboard.press('Control+E')
    await page.getByTestId('editor-workbench').waitFor()
    const secondGroup = page.getByTestId('editor-group').nth(1)
    await secondGroup.getByTestId('file-editor').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type(' and again')
    await secondGroup.getByRole('button', { name: 'Close (unsaved changes)' }).waitFor({ timeout: 5_000 })
    await page.keyboard.press('Control+S')
    await page.getByText('Saved', { exact: false }).last().waitFor({ timeout: 10_000 })
    for (let attempt = 0; attempt < 30 && !(await readFile(join(projectDir, 'config.txt'), 'utf8')).endsWith(' and again'); attempt++) await page.waitForTimeout(100)
    assert((await readFile(join(projectDir, 'config.txt'), 'utf8')).endsWith('appended in the editor and again'), 'an edit after the editor was shown again was saved')
    log('after leaving the editor and coming back, the kept file state still edits and saves')

    // ── Regression: Ctrl+W immediately after typing must ask first ──
    // The editor reports typing to the store 120 ms later; closing in the same
    // tick must still see the live text and confirm before discarding it.
    await secondGroup.getByTestId('file-editor').click()
    await page.keyboard.press('Control+End')
    await page.keyboard.type('closetest')
    await page.keyboard.press('Control+W')
    await page.getByRole('dialog').filter({ hasText: 'Close config.txt?' }).waitFor({ timeout: 2_000 })
    assert((await secondGroup.getByTestId('editor-tab').count()) === 1, 'the tab stays open while the unsaved close is confirmed')
    await page.getByRole('button', { name: 'Cancel' }).click()
    await secondGroup.getByTestId('file-editor').click()
    await page.keyboard.press('Control+S')
    await page.getByText('Saved', { exact: false }).last().waitFor({ timeout: 10_000 })
    for (let attempt = 0; attempt < 30 && !(await readFile(join(projectDir, 'config.txt'), 'utf8')).endsWith('closetest'); attempt++) await page.waitForTimeout(100)
    assert((await readFile(join(projectDir, 'config.txt'), 'utf8')).endsWith('closetest'), 'Cancel kept the text typed just before Ctrl+W, and it could be saved')
    log('Ctrl+W right after typing asked before discarding the pending text; Cancel kept it')

    // ── Theme and persistence ──
    const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme)
    await page.keyboard.press('Control+K')
    await page.keyboard.type('theme')
    await page.keyboard.press('Enter')
    await page.waitForFunction((previous) => document.documentElement.dataset.theme !== previous, themeBefore)
    const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme)
    await shot(page, `06-editor-${themeAfter}`)
    await page.keyboard.press('Control+E')
    await page.getByTestId('agents-workbench').waitFor()
    await shot(page, `07-agents-${themeAfter}`)
    log(`the palette switched the theme (${themeBefore} → ${themeAfter}); both workbenches were captured in each`)
    const sidebar = page.getByRole('separator', { name: 'Resize sidebar' })
    await sidebar.focus()
    await page.keyboard.press('ArrowRight')
    const sidebarWidth = Number(await sidebar.getAttribute('aria-valuenow'))
    await page.keyboard.press('Control+E')
    await page.getByTestId('editor-workbench').waitFor()
    await page.waitForTimeout(800)
    assert(session.consoleErrors.length === 0, `no renderer errors (got: ${session.consoleErrors.join(' | ')})`)
    await session.app.close()
    session = null

    session = await launch(userData)
    page = session.page
    await page.getByTestId('editor-workbench').waitFor({ timeout: 30_000 })
    assert((await page.getByTestId('editor-group').count()) === 2, 'both editor groups came back')
    const tabs = await page.getByTestId('editor-tab').allTextContents()
    assert(tabs.some((text) => text.includes('main.c')) && tabs.some((text) => text.includes('config.txt')), `the open tabs came back (got: ${tabs.join(', ')})`)
    assert(Number(await page.getByRole('separator', { name: 'Resize sidebar' }).getAttribute('aria-valuenow')) === sidebarWidth, 'the sidebar width came back')
    await page.keyboard.press('Control+E')
    await page.getByTestId('agents-workbench').waitFor()
    assert((await page.getByTestId('session-tile').count()) === 2, 'both tiles came back')
    const restored = await page.getByTestId('session-tile').allTextContents()
    assert(restored[0].includes('first session question'), 'the first tile shows its session again')
    const decided = page.getByTestId('review-pane').getByTestId('review-file')
    await decided.first().waitFor({ timeout: 10_000 })
    const decisions = await decided.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-decision')))
    assert(decisions.includes('kept') && decisions.includes('restored'), `review decisions came back (got: ${decisions.join(', ')})`)
    assert(session.consoleErrors.length === 0, `no renderer errors after relaunch (got: ${session.consoleErrors.join(' | ')})`)
    await shot(page, '08-restored')
    log('after a relaunch: the workbench, both tiles, the editor groups and tabs, the sidebar width and the review decisions were restored')

    // A narrow window collapses the review instead of covering the tiles; the
    // rail can still float it over them when the user asks for it.
    await page.keyboard.press('Control+B')
    await page.setViewportSize({ width: 900, height: 700 })
    await page.keyboard.press('Control+Shift+Enter')
    const rail = page.getByTestId('show-review')
    await rail.waitFor()
    assert((await page.getByTestId('review-pane').count()) === 0, 'the review collapses when the workbench is too narrow to dock it')
    const tileBox = await page.getByTestId('session-tile').first().boundingBox()
    assert(tileBox && tileBox.width > 700, `the tile keeps the window's width when it is narrow (got ${tileBox?.width})`)
    await rail.click()
    const floating = page.getByTestId('review-pane')
    await floating.waitFor()
    const paneBox = await floating.boundingBox()
    const composerBox = await page.locator('[data-composer]').boundingBox()
    assert(paneBox && paneBox.height > 300, `the floating review is measured, not collapsed to zero height (got ${paneBox?.height})`)
    assert(paneBox && composerBox && paneBox.y + paneBox.height <= composerBox.y, 'the floating review stops above the composer')
    await page.waitForTimeout(400)
    await shot(page, '09-narrow')
    log(`in a 900 px window the review collapses to its rail; on request it floats over a ${Math.round(tileBox.width)} px tile above the composer`)

    // The editor collapses its agent the same way: both groups keep their
    // width, and the agent floats over them only when the user asks for it.
    await page.keyboard.press('Control+E')
    await page.getByTestId('editor-workbench').waitFor()
    const agentRail = page.getByTestId('show-agent')
    await agentRail.waitFor()
    assert((await page.getByTestId('agent-pane').count()) === 0, 'the agent collapses when the editor is too narrow to dock it')
    const groupBox = await page.getByTestId('editor-group').first().boundingBox()
    assert(groupBox && groupBox.width > 360, `an editor group keeps its minimum width when the agent cannot dock (got ${groupBox?.width})`)
    await page.waitForFunction(() => document.querySelector('[data-testid="toggle-right-pane"]')?.getAttribute('aria-label') === 'Show agent (Ctrl+L)')
    await page.keyboard.press('Control+L')
    const floatingAgent = page.getByTestId('agent-pane')
    await floatingAgent.waitFor()
    const agentBox = await floatingAgent.boundingBox()
    assert(agentBox && agentBox.width >= 300 && agentBox.width <= 420, `the floating agent keeps its narrow width (got ${agentBox?.width})`)
    assert(agentBox && agentBox.height > 300, `the floating agent is measured, not collapsed (got ${agentBox?.height})`)
    await page.waitForFunction(() => document.querySelector('[data-testid="toggle-right-pane"]')?.getAttribute('aria-label') === 'Hide agent (Ctrl+L)')
    await page.keyboard.press('Control+L')
    await agentRail.waitFor()
    assert((await page.getByTestId('agent-pane').count()) === 0, 'Ctrl+L hides the floating agent again')
    await agentRail.click()
    await floatingAgent.waitFor()
    await page.waitForTimeout(400)
    await shot(page, '10-narrow-editor')
    assert(session.consoleErrors.length === 0, `no renderer errors in the narrow editor (got: ${session.consoleErrors.join(' | ')})`)
    log(`in a 900 px editor window the agent collapses to its rail; on request it floats ${Math.round(agentBox.width)} px wide over the groups`)

    console.log('\nWorkbench end-to-end test passed.')
  } catch (error) {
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
  console.error(error)
  process.exit(1)
})
