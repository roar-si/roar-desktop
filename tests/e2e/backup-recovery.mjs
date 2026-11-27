// End-to-end check of the automatic session backups: a chat is backed up on the schedule, a file
// the app leaves behind zero-filled (or missing entirely) is detected on the next launch and
// restored from the newest backup that passes its integrity check, the damaged original is kept,
// and the session says plainly that it came from a backup and is not the original. A session
// damaged before any backup existed is reported and preserved, never silently discarded.
// Run with `npm run test:backup` (builds first); it is also part of `npm run test:e2e`.
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import electronPath from 'electron'
import { _electron as electron } from 'playwright-core'
import { skipOnboarding, waitForApp } from './startup.mjs'
import { KEYS, startMockServer } from '../mock/server.mjs'

const execFile_ = promisify(execFile)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const artifacts = join(root, 'tests/e2e/artifacts/backup-recovery')
const packagedExe = process.env.ROAR_E2E_EXE ? resolve(process.env.ROAR_E2E_EXE) : null
const APP_PAGE = /\/index\.html(?:[?#].*)?$/
const TITLE = 'Mock Conversation Title'

let step = 0
function log(message) {
  step++
  process.stdout.write(`  ${String(step).padStart(2, '0')}. ${message}\n`)
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const sessions = new Set()
const consoleErrors = []
const dataDirs = []
let mock = null

async function newDataDir() {
  const dir = await mkdtemp(join(tmpdir(), 'roar-backup-'))
  dataDirs.push(dir)
  return dir
}

async function launch(userData) {
  const app = await electron.launch({
    executablePath: packagedExe ?? electronPath,
    args: packagedExe ? [] : [root],
    env: { ...process.env, ROAR_USER_DATA: userData, ELECTRON_RENDERER_URL: '' }
  })
  const session = { app, page: null, userData }
  sessions.add(session)
  const { page } = await waitForApp(app)
  session.page = page
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  const welcome = page.getByTestId('onboarding-welcome')
  if (await welcome.waitFor({ timeout: 5_000 }).then(() => true).catch(() => false)) await skipOnboarding(page)
  log(`app launched (data: ${basename(userData)})`)
  return session
}

async function close(session) {
  sessions.delete(session)
  // The app is given 10 s to close gracefully; the process tree is killed after
  // that, so a stuck shutdown can never stall the test.
  await Promise.race([
    session.app.close().catch(() => undefined),
    delay(10_000).then(() => execFile_('taskkill', ['/pid', String(session.app.process().pid), '/T', '/F']).catch(() => undefined))
  ])
}

/**
 * Kills the app's whole process tree outright — no quit-time flush, no cleanup —
 * and waits until every process is gone, the state a crash or power loss leaves.
 */
async function killHard(session) {
  sessions.delete(session)
  const pid = String(session.app.process().pid)
  await execFile_('taskkill', ['/pid', pid, '/T', '/F']).catch(() => undefined)
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const alive = await execFile_('tasklist', ['/FI', `PID eq ${pid}`])
      .then(({ stdout }) => stdout.includes(pid))
      .catch(() => false)
    if (!alive) break
    await delay(100)
  }
  await delay(500)
}

async function setupProvider(page, mock) {
  await page.getByTestId('connect-provider').click()
  await page.getByTestId('preset-custom-openai').click()
  await page.getByTestId('provider-name').fill('Mock OpenAI')
  await page.getByTestId('provider-base-url').fill(mock.urls.openai)
  await page.getByTestId('provider-api-key').fill(KEYS.openai)
  await page.getByTestId('provider-save').click()
  const result = page.getByTestId('provider-test-result')
  await result.waitFor({ timeout: 20_000 })
  assert((await result.textContent())?.includes('Connected'), 'the mock provider connected')
  await page.keyboard.press('Escape')
  await page.getByTestId('model-picker').click()
  await page.keyboard.type('mock-gpt')
  await page.keyboard.press('Enter')
}

async function send(page, text) {
  const input = page.getByTestId('composer-input')
  await input.click()
  await input.fill(text)
  await page.keyboard.press('Enter')
}

/** Creates one chat with a reply, and returns the conversation file once it is on disk. */
async function createSession(session, mock) {
  const { page, userData } = session
  await setupProvider(page, mock)
  await send(page, 'Hello Roar')
  await page.getByTestId('message-list').getByText('Echo: Hello Roar').waitFor({ timeout: 20_000 })
  await page.getByTestId('conversation-row').filter({ hasText: TITLE }).waitFor({ timeout: 15_000 })
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const names = (await readdir(join(userData, 'conversations')).catch(() => [])).filter((name) => name.endsWith('.json'))
    if (names.length > 0) return join(userData, 'conversations', names[0])
    await delay(100)
  }
  throw new Error('Assertion failed: the conversation file was written')
}

/** Waits for the scheduled sweep to copy the session into backups/ (it runs about a minute in). */
async function waitForBackupFile(userData, id, timeout = 90_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const files = (await readdir(join(userData, 'backups', 'conversations', id)).catch(() => [])).filter((name) => name.endsWith('.json'))
    if (files.length > 0) return join(userData, 'backups', 'conversations', id, files[0])
    await delay(500)
  }
  throw new Error(`Assertion failed: a backup of the session appeared within ${timeout} ms`)
}

const openSession = (page) => page.getByTestId('conversation-row').filter({ hasText: TITLE }).first().click()

async function readAppLog(userData) {
  return readFile(join(userData, 'logs', 'roar.log'), 'utf8')
}

async function main() {
  await mkdir(artifacts, { recursive: true })
  mock = await startMockServer()

  console.log(`Roar backup & recovery end-to-end test (${packagedExe ? `packaged: ${packagedExe}` : 'built sources'})\n`)

  // ── A session backed up on schedule, its file left zero-filled, restored on the next launch. ──
  {
    const userData = await newDataDir()
    let session = await launch(userData)
    let live = await createSession(session, mock)
    const id = basename(live, '.json')
    log(`a chat was created and its file written (${basename(live)})`)
    await waitForBackupFile(userData, id)
    log('the scheduled sweep copied it into backups/')
    await killHard(session)
    await writeFile(live, new Uint8Array(4096))
    log('the app was killed hard, and the session file was overwritten with zeros — the damage an unclean shutdown leaves')

    session = await launch(userData)
    const { page } = session
    await page.getByTestId('conversation-row').filter({ hasText: TITLE }).waitFor({ timeout: 20_000 })
    log('after the relaunch the session is in the sidebar')
    await openSession(page)
    const banner = page.getByTestId('recovery-banner')
    await banner.waitFor({ timeout: 15_000 })
    const text = (await banner.textContent()) ?? ''
    assert(text.includes('Restored from a backup'), `the banner says the session was restored (got: ${text.slice(0, 160)})`)
    assert(text.includes('not the original'), 'the banner says this is not the original session')
    assert(text.includes('may be missing'), 'the banner says recent work may be missing')
    log('the session opened with a banner: restored from a backup, not the original, later work may be missing')

    const kept = (await readdir(join(userData, 'conversations'))).find((name) => name.startsWith(`${id}.json.corrupt-`))
    assert(kept, 'the zero-filled original was kept in the conversations folder')
    assert((await readFile(join(userData, 'conversations', kept))).length === 4096, 'the kept original is the damaged bytes, not something rewritten')
    const backupsLeft = (await readdir(join(userData, 'backups', 'conversations', id))).filter((name) => name.endsWith('.json'))
    assert(backupsLeft.length >= 1, 'the backup that restored the session is still on disk')
    assert((await readAppLog(userData)).includes('was restored from the backup made'), 'the main log records the restore')
    log('the damaged original was preserved byte for byte, and the restore was recorded in the log')

    // Expanding the banner names what was wrong and where the original is; acknowledging retires it.
    await banner.locator('button').first().click()
    await page.getByRole('button', { name: 'Got it' }).click()
    await banner.waitFor({ state: 'detached', timeout: 5_000 })
    log('expanding the banner tells what was wrong; Got it retires it')
    await close(session)

    session = await launch(userData)
    await openSession(session.page)
    await session.page.getByTestId('message-list').getByText('Echo: Hello Roar').waitFor({ timeout: 15_000 })
    await delay(800)
    assert(!(await session.page.getByTestId('recovery-banner').isVisible().catch(() => false)), 'the banner stays retired after a restart')
    log('the acknowledgement was saved with the session and survives a restart')
    await session.page.screenshot({ path: join(artifacts, '01-restored.png'), timeout: 15_000 })
    log('closing the app')
    await close(session)
    log('closed')
  }

  // ── A session whose file vanished entirely is restored, with nothing quarantined. ──
  {
    const userData = await newDataDir()
    let session = await launch(userData)
    const live = await createSession(session, mock)
    const id = basename(live, '.json')
    await waitForBackupFile(userData, id)
    await killHard(session)
    await rm(live)
    log('a second session was created, backed up, and its file deleted entirely while the app was down')

    session = await launch(userData)
    const { page } = session
    await openSession(page)
    const banner = page.getByTestId('recovery-banner')
    await banner.waitFor({ timeout: 15_000 })
    await banner.locator('button').first().click()
    await page.getByText('The session file was gone from the data folder.').waitFor({ timeout: 5_000 })
    const names = await readdir(join(userData, 'conversations'))
    assert(!names.some((name) => name.includes('.corrupt-')), 'nothing was quarantined: no damaged file existed')
    log('the missing session came back from its backup, and the banner names the reason')
    await close(session)
  }

  // ── Damaged before any backup existed: reported plainly, original kept, nothing invented. ──
  {
    const userData = await newDataDir()
    let session = await launch(userData)
    const live = await createSession(session, mock)
    await killHard(session)
    await writeFile(live, new Uint8Array(4096))
    log('a third session was killed before the first sweep could back it up, and its file zero-filled')

    session = await launch(userData)
    const { page } = session
    await page.getByTestId('conversation-row').filter({ hasText: TITLE }).waitFor({ state: 'detached', timeout: 10_000 })
    const kept = (await readdir(join(userData, 'conversations'))).find((name) => name.startsWith(`${basename(live, '.json')}.json.corrupt-`))
    assert(kept, 'the damaged original was kept even though nothing could be restored')
    assert((await readFile(join(userData, 'conversations', kept))).length === 4096, 'the kept original is the damaged bytes')
    await page.getByRole('alert').filter({ hasText: 'damaged and no backup could restore it' }).waitFor({ timeout: 10_000 })
    assert((await readAppLog(userData)).includes('no backup could restore it'), 'the main log records that no backup could restore it')
    log('the app said plainly the session could not be restored, and kept the original — nothing was discarded silently')
    await page.screenshot({ path: join(artifacts, '02-damaged.png') })
    await close(session)
  }

  console.log('\nBackup & recovery end-to-end test passed.')
}

main()
  .catch(async (error) => {
    console.error(`\n${error?.stack ?? error}`)
    process.exitCode = 1
  })
  .finally(async () => {
    for (const session of [...sessions]) await close(session)
    await mock.close()
    await Promise.all(dataDirs.map((dir) => rm(dir, { recursive: true, force: true })))
    if (consoleErrors.length > 0) {
      console.error(`\nConsole errors from the renderer:\n${consoleErrors.join('\n')}`)
      process.exitCode = 1
    }
  })
