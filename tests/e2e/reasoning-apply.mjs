// Dedicated end-to-end check for Apply inside the model's reasoning panel: a
// code block in the Thought process carries a file path, and clicking its Apply
// must surface the edit review in the asking session's composer — where both
// Apply to disk and Cancel work. Run with `npm run test:reasoning-apply`.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, waitForApp } from './startup.mjs'
import { KEYS, startMockServer } from '../mock/server.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts/reasoning-apply')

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
  const { page } = await waitForApp(app)
  const consoleErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.setViewportSize({ width: 1360, height: 860 }).catch(() => undefined)
  return { app, page, consoleErrors }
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

async function waitForText(page, text, timeout = 20_000) {
  await page.getByTestId('message-list').getByText(text, { exact: false }).last().waitFor({ timeout })
}

/** Shows a workbench: "agents" (sessions) or "editor" (files). */
async function showWorkbench(page, id) {
  await page.getByTestId(`workbench-${id}`).click()
  await page.getByTestId(id === 'agents' ? 'agents-workbench' : 'editor-workbench').waitFor({ timeout: 10_000 })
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

  // Seed a project folder with the file the model proposes to edit, and point
  // the headless folder picker at it.
  const projectDir = await mkdtemp(join(tmpdir(), 'roar-proj-'))
  await writeFile(join(projectDir, 'notes.txt'), 'Original notes line.\n')
  process.env.ROAR_E2E_PICK_DIR = projectDir

  let session = null
  try {
    console.log('Roar end-to-end test: Apply inside the reasoning panel\n')
    session = await launch(userData)
    const { page } = session

    await skipOnboarding(page)
    await page.getByTestId('connect-provider').waitFor({ timeout: 30_000 })
    await page.getByTestId('connect-provider').click()
    await addProvider(page, 'custom-openai', 'Mock OpenAI', mock.urls.openai, KEYS.openai)
    await page.keyboard.press('Escape')

    await page.getByTestId('new-project').click()
    await page.getByPlaceholder('e.g. Payments service').fill('Reasoning Apply')
    await page.getByRole('button', { name: 'Connect a folder' }).click()
    await page.getByRole('button', { name: 'Create project' }).click()
    await page.getByTestId('session-target').filter({ hasText: 'Reasoning Apply' }).waitFor({ timeout: 10_000 })
    await page.getByTestId('project-row').filter({ hasText: 'Reasoning Apply' }).waitFor()
    log('created the project folder with notes.txt on disk')

    await showWorkbench(page, 'agents')
    await page.getByTestId('new-chat').click()
    await chooseModel(page, 'mock-reasoner')
    await send(page, 'reason an edit to notes.txt')
    await waitForText(page, 'Echo: reason an edit to notes.txt', 30_000)
    // The reasoning panel collapses once the answer starts; expand it again.
    await page.getByRole('button', { name: /Thought process/ }).last().click()
    log('the reasoning reply finished and its Thought process panel expanded')

    await clickCodeAction(page, 'Apply')
    const review = page.getByTestId('edit-approval')
    await review.waitFor({ timeout: 10_000 })
    await review.getByRole('button', { name: 'Apply to disk' }).waitFor({ timeout: 5_000 })
    await page.screenshot({ path: join(artifacts, '01-review-from-reasoning.png') })
    log('Apply inside the Thought process panel surfaced the edit review in the composer')

    await review.getByRole('button', { name: 'Cancel' }).click()
    await review.waitFor({ state: 'detached', timeout: 10_000 })
    assert(
      (await readFile(join(projectDir, 'notes.txt'), 'utf8')) === 'Original notes line.\n',
      'Cancel closed the review without touching the file'
    )
    log('Cancel dismissed the review and left notes.txt untouched')

    await clickCodeAction(page, 'Apply')
    await page.getByTestId('edit-approval').waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: 'Apply to disk' }).click()
    await page.getByText('Updated notes.txt').waitFor({ timeout: 10_000 })
    assert(
      (await readFile(join(projectDir, 'notes.txt'), 'utf8')).includes('Drafted during thought.'),
      'the edit proposed in the reasoning panel was written to disk after approval'
    )
    await page.screenshot({ path: join(artifacts, '02-applied.png') })
    log('Apply to disk wrote the reasoning-proposed edit after the diff was reviewed')

    assert(session.consoleErrors.length === 0, `no renderer errors (got: ${session.consoleErrors.join(' | ')})`)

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
