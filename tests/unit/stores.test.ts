import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_PARAMS, type Conversation, type ProviderInput } from '../../src/shared/schemas'
import type { Logger } from '../../src/main/logger'
import { AttachmentError, AttachmentStore } from '../../src/main/store/attachments'
import { ConfigStore, type Vault } from '../../src/main/store/config'
import { ConversationStore } from '../../src/main/store/conversations'
import { conversationsFromImport, safeFileName, toMarkdown } from '../../src/main/export'

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} }

/** Reversible stand-in for the OS keychain: proves values are transformed, not stored verbatim. */
const vault: Vault = {
  available: true,
  encrypt: (plain) => Buffer.from(plain, 'utf8').reverse().toString('base64'),
  decrypt: (cipher) => Buffer.from(cipher, 'base64').reverse().toString('utf8')
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roar-test-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function providerInput(overrides: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: 'prov1',
    name: 'Test',
    protocol: 'openai',
    baseUrl: 'https://api.example.com/v1',
    enabled: true,
    headers: { 'x-org': 'org-secret' },
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [{ id: 'm1' }, { id: 'manual', custom: true }],
    createdAt: 1,
    apiKey: 'sk-very-secret',
    ...overrides
  }
}

describe('ConfigStore', () => {
  it('keeps secrets out of config.json and encrypts them in secrets.json', async () => {
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    const saved = await store.saveProvider(providerInput())
    expect(saved.hasApiKey).toBe(true)
    expect(saved).not.toHaveProperty('apiKey')

    const config = await readFile(join(dir, 'config.json'), 'utf8')
    const secrets = await readFile(join(dir, 'secrets.json'), 'utf8')
    expect(config).not.toContain('sk-very-secret')
    expect(config).not.toContain('org-secret')
    expect(secrets).not.toContain('sk-very-secret')
    expect(secrets).not.toContain('org-secret')

    const reloaded = new ConfigStore(dir, vault, silent)
    await reloaded.load()
    expect(reloaded.resolveProvider('prov1')).toMatchObject({ apiKey: 'sk-very-secret', headers: { 'x-org': 'org-secret' } })
  })

  it('keeps the stored key when the input omits it, and clears it on an empty string', async () => {
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    await store.saveProvider(providerInput())
    await store.saveProvider(providerInput({ name: 'Renamed', apiKey: undefined }))
    expect(store.resolveProvider('prov1')?.apiKey).toBe('sk-very-secret')
    await store.saveProvider(providerInput({ apiKey: '' }))
    expect(store.resolveProvider('prov1')?.apiKey).toBe('')
  })

  it('replaces discovered models but keeps manual ones', async () => {
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    await store.saveProvider(providerInput())
    const updated = await store.setDiscoveredModels('prov1', [{ id: 'fresh' }])
    expect(updated.models.map((model) => model.id)).toEqual(['fresh', 'manual'])
  })

  it('falls back to plaintext storage when no secure storage exists, and still reads it back', async () => {
    const store = new ConfigStore(dir, { available: false, encrypt: () => '', decrypt: () => '' }, silent)
    await store.load()
    await store.saveProvider(providerInput())
    expect(store.resolveProvider('prov1')?.apiKey).toBe('sk-very-secret')
  })

  it('quarantines a corrupt config file instead of overwriting it', async () => {
    await writeFile(join(dir, 'config.json'), '{ not json', 'utf8')
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    const files = await readdir(dir)
    expect(files.some((name) => name.startsWith('config.json.corrupt-'))).toBe(true)
    expect(store.getState().personas.length).toBeGreaterThan(0)
  })

  it('drops invalid stored entries but keeps valid ones', async () => {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ settings: { theme: 'neon' }, providers: [{ id: 'bad' }], personas: [] }),
      'utf8'
    )
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    expect(store.getSettings().theme).toBe('dark')
    expect(store.getState().providers).toEqual([])
  })

  it('clears the default model when its provider is removed', async () => {
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    await store.saveProvider(providerInput())
    await store.updateSettings({ defaultModel: { providerId: 'prov1', modelId: 'm1' } })
    await store.removeProvider('prov1')
    expect(store.getSettings().defaultModel).toBeNull()
    expect(store.resolveProvider('prov1')).toBeNull()
  })

  it('migrates a legacy SearXNG address to the external backend', async () => {
    // Pre-existing installs only stored `searxngUrl`; a non-empty value means
    // the user deliberately pointed Roar at their own server.
    await writeFile(join(dir, 'config.json'), JSON.stringify({ settings: { searxngUrl: 'http://localhost:8888' } }), 'utf8')
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    expect(store.getSettings()).toMatchObject({ searchBackend: 'custom', searxngUrl: 'http://localhost:8888' })
  })

  it('keeps the built-in backend when it was stored explicitly', async () => {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ settings: { searchBackend: 'builtin', searxngUrl: 'http://localhost:8888' } }),
      'utf8'
    )
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    expect(store.getSettings().searchBackend).toBe('builtin')
  })

  it('defaults new installs to the built-in search service', async () => {
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    expect(store.getSettings().searchBackend).toBe('builtin')
    expect(store.getSettings().searxngUrl).toBe('')
  })

  it('defaults new installs to the dark theme and keeps a theme the person chose', async () => {
    const fresh = new ConfigStore(dir, vault, silent)
    await fresh.load()
    expect(fresh.getSettings().theme).toBe('dark')

    await fresh.updateSettings({ theme: 'light' })
    const reloaded = new ConfigStore(dir, vault, silent)
    await reloaded.load()
    expect(reloaded.getSettings().theme).toBe('light')

    await reloaded.updateSettings({ theme: 'system' })
    const again = new ConfigStore(dir, vault, silent)
    await again.load()
    expect(again.getSettings().theme).toBe('system')
  })
})

describe('ConfigStore onboarding', () => {
  const reload = async (): Promise<ConfigStore> => {
    const store = new ConfigStore(dir, vault, silent)
    await store.load()
    return store
  }
  const storedRecord = async (): Promise<unknown> => JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')).onboarding

  it('is pending on a first install, and stays pending across launches until it is finished', async () => {
    const store = await reload()
    expect(store.getState().onboardingPending).toBe(true)
    // Nothing is written just by launching; a later write (the window moved) records it as pending.
    expect(await readdir(dir)).not.toContain('config.json')
    await store.setWindowState({ width: 1280, height: 840, maximized: false })
    expect(await storedRecord()).toEqual({ status: 'pending' })
    expect((await reload()).getState().onboardingPending).toBe(true)
  })

  it('records completion with the time it happened, together with the choices made during it', async () => {
    const store = await reload()
    await store.updateSettings({ theme: 'light', accent: 'violet', fontScale: 1.15, browserProfile: 'private', browserAgent: false, browserApprovals: 'always' })
    const before = Date.now()
    await store.finishOnboarding('completed')
    expect(store.getState().onboardingPending).toBe(false)

    const record = (await storedRecord()) as { status: string; at: number }
    expect(record.status).toBe('completed')
    expect(record.at).toBeGreaterThanOrEqual(before)
    expect(record.at).toBeLessThanOrEqual(Date.now())

    const reloaded = await reload()
    expect(reloaded.getState().onboardingPending).toBe(false)
    expect(reloaded.getSettings()).toMatchObject({ theme: 'light', accent: 'violet', fontScale: 1.15, browserProfile: 'private', browserAgent: false, browserApprovals: 'always' })
  })

  it('records a skip, keeps the first outcome, and leaves the defaults alone', async () => {
    const store = await reload()
    await store.finishOnboarding('skipped')
    await store.finishOnboarding('completed')
    expect(await storedRecord()).toMatchObject({ status: 'skipped' })

    const reloaded = await reload()
    expect(reloaded.getState().onboardingPending).toBe(false)
    expect(reloaded.getSettings()).toMatchObject({ theme: 'dark', accent: 'amber', fontScale: 1, browserProfile: 'roar', browserAgent: true, browserApprovals: 'sensitive' })
    await reloaded.finishOnboarding('completed')
    expect(await storedRecord()).toMatchObject({ status: 'skipped' })
  })

  it('is never offered to an install whose config predates onboarding, and adds no record to it', async () => {
    await writeFile(join(dir, 'config.json'), JSON.stringify({ version: 1, settings: { theme: 'light' }, providers: [], personas: [] }), 'utf8')
    const store = await reload()
    expect(store.getState().onboardingPending).toBe(false)
    await store.finishOnboarding('completed')
    await store.updateSettings({ accent: 'blue' })
    expect(await storedRecord()).toBeUndefined()
    expect((await reload()).getState().onboardingPending).toBe(false)
  })

  it('is not offered again when the config file was unreadable, since the install already ran', async () => {
    await writeFile(join(dir, 'config.json'), '{ not json', 'utf8')
    const store = await reload()
    expect((await readdir(dir)).some((name) => name.startsWith('config.json.corrupt-'))).toBe(true)
    expect(store.getState().onboardingPending).toBe(false)
  })

  it('treats a damaged record as done, so a bad value can never bring onboarding back', async () => {
    for (const onboarding of [{ status: 'finished' }, { status: 'completed' }, { status: 'skipped', at: -1 }, 'pending', null]) {
      await writeFile(join(dir, 'config.json'), JSON.stringify({ version: 1, settings: {}, onboarding }), 'utf8')
      expect((await reload()).getState().onboardingPending, JSON.stringify(onboarding)).toBe(false)
    }
    await writeFile(join(dir, 'config.json'), JSON.stringify({ version: 1, settings: {}, onboarding: { status: 'pending' } }), 'utf8')
    expect((await reload()).getState().onboardingPending).toBe(true)
  })

  it('keeps the outcome when saving it fails, so the next successful save carries it', async () => {
    const store = await reload()
    // A folder where config.json belongs makes the atomic rename fail.
    await mkdir(join(dir, 'config.json'))
    await expect(store.finishOnboarding('completed')).rejects.toThrow()
    expect(store.getState().onboardingPending).toBe(false)

    await rm(join(dir, 'config.json'), { recursive: true })
    await store.updateSettings({ accent: 'green' })
    expect(await storedRecord()).toMatchObject({ status: 'completed' })
    expect((await reload()).getState().onboardingPending).toBe(false)
  })
})

describe('AttachmentStore', () => {
  it('classifies images, PDFs and text, and rejects binary files', async () => {
    const store = new AttachmentStore(join(dir, 'attachments'))
    const image = await store.importData('photo.PNG', '', new Uint8Array([1, 2, 3]))
    expect(image).toMatchObject({ kind: 'image', mimeType: 'image/png', size: 3 })
    const pdf = await store.importData('paper', '', new TextEncoder().encode('%PDF-1.4 body'))
    expect(pdf).toMatchObject({ kind: 'pdf', mimeType: 'application/pdf' })
    const text = await store.importData('notes.ts', '', new TextEncoder().encode('const a = 1'))
    expect(text).toMatchObject({ kind: 'text', mimeType: 'text/plain' })
    await expect(store.importData('app.exe', '', new Uint8Array([0x4d, 0x5a, 0, 0]))).rejects.toBeInstanceOf(AttachmentError)
    await expect(store.importData('fake.pdf', 'application/pdf', new TextEncoder().encode('nope'))).rejects.toThrow(/not a valid PDF/)
    await expect(store.importData('empty.txt', '', new Uint8Array())).rejects.toThrow(/empty/)
    expect(await store.dataUrl(image.id)).toBe('data:image/png;base64,AQID')
  })

  it('strips directories from names and refuses path-like ids', async () => {
    const store = new AttachmentStore(join(dir, 'attachments'))
    const saved = await store.importData('../../evil.txt', '', new TextEncoder().encode('x'))
    expect(saved.name).toBe('evil.txt')
    await expect(store.read('../config')).rejects.toThrow()
  })
})

function conversation(id: string, attachmentId?: string): Conversation {
  return {
    id,
    title: `Chat ${id}`,
    createdAt: 1,
    updatedAt: Number(id.replace(/\D/g, '')) || 1,
    pinned: false,
    model: null,
    systemPrompt: 'Be nice',
    personaId: null,
    projectId: null,
    agent: false,
    folds: [],
    params: { ...DEFAULT_PARAMS },
    messages: {
      u1: {
        id: 'u1',
        parentId: null,
        role: 'user',
        content: 'Find the needle in this haystack please',
        createdAt: 1,
        status: 'complete',
        attachments: attachmentId ? [{ id: attachmentId, name: 'a.txt', mimeType: 'text/plain', size: 1, kind: 'text' }] : undefined
      },
      a1: { id: 'a1', parentId: 'u1', role: 'assistant', content: 'Partial answ', createdAt: 2, status: 'streaming', modelLabel: 'Mock' }
    },
    leafId: 'a1'
  }
}

describe('ConversationStore', () => {
  it('saves, lists newest first, searches and reloads, settling interrupted replies', async () => {
    const attachments = new AttachmentStore(join(dir, 'attachments'))
    const store = new ConversationStore(join(dir, 'conversations'), attachments, silent)
    await store.load()
    await store.save(conversation('c1'))
    await store.save(conversation('c2'))
    expect(store.list().map((meta) => meta.id)).toEqual(['c2', 'c1'])
    expect(store.list()[0]?.messageCount).toBe(2)

    const hits = store.search('NEEDLE')
    expect(hits).toHaveLength(2)
    expect(hits[0]?.snippet).toContain('needle')
    expect(store.search('   ')).toEqual([])

    const reloaded = new ConversationStore(join(dir, 'conversations'), attachments, silent)
    await reloaded.load()
    const message = reloaded.get('c1')?.messages.a1
    expect(message?.status).toBe('complete')
    expect(message?.finishReason).toBe('interrupted')
    // What it had produced is still there: the reply is cut short, not discarded.
    expect(message?.content).toBe('Partial answ')
  })

  it('keeps a reply\'s tool work when the app closes before the turn ends, and settles the call that never finished', async () => {
    const attachments = new AttachmentStore(join(dir, 'attachments'))
    const store = new ConversationStore(join(dir, 'conversations'), attachments, silent)
    await store.load()
    const interrupted = conversation('c10')
    interrupted.agent = true
    interrupted.messages.a1 = {
      ...interrupted.messages.a1!,
      content: '',
      rounds: [
        {
          text: 'Let me check the build.',
          calls: [
            { id: 'k1', name: 'read_file', input: { path: 'a' }, output: 'file body', isError: false },
            { id: 'k2', name: 'run_command', input: { command: 'npm test' } }
          ]
        }
      ]
    }
    await store.save(interrupted)
    const reloaded = new ConversationStore(join(dir, 'conversations'), attachments, silent)
    await reloaded.load()
    const reply = reloaded.get('c10')?.messages.a1
    expect(reply?.status).toBe('complete')
    expect(reply?.finishReason).toBe('interrupted')
    // The call that reported a result keeps it; the one cut off says so plainly.
    expect(reply?.rounds?.[0]?.text).toBe('Let me check the build.')
    expect(reply?.rounds?.[0]?.calls[0]).toMatchObject({ id: 'k1', output: 'file body', isError: false })
    expect(reply?.rounds?.[0]?.calls[1]).toMatchObject({ id: 'k2', isError: true })
    expect(reply?.rounds?.[0]?.calls[1]?.output).toContain('The app closed before this call finished')
  })

  it('turns a reply with no output at all into an error, not an empty complete one', async () => {
    const attachments = new AttachmentStore(join(dir, 'attachments'))
    const folder = join(dir, 'empty-conversations')
    const store = new ConversationStore(folder, attachments, silent)
    await store.load()
    const empty = conversation('c11')
    empty.messages.a1 = { ...empty.messages.a1!, content: '', reasoning: '', rounds: [] }
    await store.save(empty)
    const reloaded = new ConversationStore(folder, attachments, silent)
    await reloaded.load()
    const reply = reloaded.get('c11')?.messages.a1
    expect(reply?.status).toBe('error')
    expect(reply?.error).toBe('The app closed before this response arrived.')
    expect(reloaded.list().find((item) => item.id === 'c11')?.failed).toBe(true)
  })

  it('counts undecided changes as waiting for review this run, and as expired once reloaded', async () => {
    const attachments = new AttachmentStore(join(dir, 'attachments'))
    const folder = join(dir, 'reviewed-conversations')
    const store = new ConversationStore(folder, attachments, silent)
    await store.load()
    const reviewed = conversation('c9')
    reviewed.agent = true
    reviewed.messages.a1 = {
      ...reviewed.messages.a1!,
      status: 'complete',
      verification: {
        status: 'unverified',
        headline: 'Nothing checked.',
        changedFiles: [],
        changedCount: 0,
        checks: [],
        gateCycles: 0,
        runs: 0,
        review: {
          id: 'reply-1',
          files: [
            { path: '/w/a.ts', created: false },
            { path: '/w/b.ts', created: true, decision: 'kept' }
          ]
        }
      }
    }
    const meta = await store.save(reviewed)
    expect(meta).toMatchObject({ agent: true, pendingReview: 1, failed: false })

    // A later run cannot undo through the review any more: the change stayed as written.
    const reloaded = new ConversationStore(folder, attachments, silent)
    await reloaded.load()
    const files = reloaded.get('c9')?.messages.a1?.verification?.review?.files
    expect(files?.map((file) => file.decision)).toEqual(['expired', 'kept'])
    expect(reloaded.list().find((item) => item.id === 'c9')?.pendingReview).toBe(0)
  })

  it('deletes attachment files with the conversation and when messages are removed', async () => {
    const attachments = new AttachmentStore(join(dir, 'attachments'))
    const store = new ConversationStore(join(dir, 'conversations'), attachments, silent)
    await store.load()
    const first = await attachments.importData('a.txt', '', new TextEncoder().encode('a'))
    const second = await attachments.importData('b.txt', '', new TextEncoder().encode('b'))

    await store.save(conversation('c1', first.id))
    const edited = conversation('c1')
    await store.save(edited)
    await expect(attachments.read(first.id)).rejects.toThrow()

    await store.save(conversation('c2', second.id))
    await store.remove('c2')
    await expect(attachments.read(second.id)).rejects.toThrow()
    expect(store.get('c2')).toBeNull()
  })

  it('imports conversations, renaming clashing ids and skipping invalid ones', async () => {
    const store = new ConversationStore(join(dir, 'conversations'), new AttachmentStore(join(dir, 'attachments')), silent)
    await store.load()
    await store.save(conversation('c1'))
    const imported = await store.importMany([conversation('c1'), { nonsense: true }, conversation('c9')])
    expect(imported).toBe(2)
    expect(store.list()).toHaveLength(3)
  })

  it('ignores unreadable files on load and moves them aside', async () => {
    const folder = join(dir, 'conversations')
    const store = new ConversationStore(folder, new AttachmentStore(join(dir, 'attachments')), silent)
    await store.load()
    await writeFile(join(folder, 'broken.json'), '{', 'utf8')
    const reloaded = new ConversationStore(folder, new AttachmentStore(join(dir, 'attachments')), silent)
    await reloaded.load()
    expect(reloaded.list()).toEqual([])
    // A corrupt file is quarantined, not left to fail on every launch.
    const files = await readdir(folder)
    expect(files.some((name) => name.startsWith('broken.json.corrupt-'))).toBe(true)
    expect(files).not.toContain('broken.json')
  })

  it('keeps the good files when one is zero-filled by an unclean shutdown', async () => {
    const folder = join(dir, 'conversations')
    const attachments = new AttachmentStore(join(dir, 'attachments'))
    const store = new ConversationStore(folder, attachments, silent)
    await store.load()
    await store.save(conversation('c1'))
    await writeFile(join(folder, 'c2.json'), new Uint8Array(4096))

    const reloaded = new ConversationStore(folder, attachments, silent)
    await reloaded.load()
    expect(reloaded.list().map((meta) => meta.id)).toEqual(['c1'])
    expect((await readdir(folder)).some((name) => name.startsWith('c2.json.corrupt-'))).toBe(true)
  })
})

describe('export helpers', () => {
  it('renders the visible thread as Markdown', () => {
    const markdown = toMarkdown(conversation('c1'))
    expect(markdown).toContain('# Chat c1')
    expect(markdown).toContain('## System prompt\n\nBe nice')
    expect(markdown).toContain('## You\n\nFind the needle')
    expect(markdown).toContain('## Assistant (Mock)\n\nPartial answ')
  })

  it('makes safe file names', () => {
    expect(safeFileName('a/b:c*d?"<>|. ')).toBe('a b c d')
    expect(safeFileName('   ')).toBe('conversation')
    expect(safeFileName('x'.repeat(200))).toHaveLength(80)
  })

  it('accepts every export shape', () => {
    const single = conversation('c1')
    expect(conversationsFromImport({ format: 'roar.conversation', conversation: single })).toEqual([single])
    expect(conversationsFromImport({ conversations: [single, single] })).toHaveLength(2)
    expect(conversationsFromImport([single])).toHaveLength(1)
    expect(conversationsFromImport(single)).toEqual([single])
    expect(conversationsFromImport('nope')).toEqual([])
  })
})
