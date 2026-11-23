import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { AppState } from '@shared/ipc'
import {
  DEFAULT_SETTINGS,
  onboardingRecordSchema,
  personaSchema,
  projectSchema,
  settingsSchema,
  storedProviderSchema,
  type AppSettings,
  type ModelInfo,
  type OnboardingOutcome,
  type OnboardingRecord,
  type Persona,
  type Project,
  type ProviderConfig,
  type ProviderInput,
  type StoredProvider
} from '@shared/schemas'
import type { Logger } from '../logger'
import { readJson, writeJsonAtomic } from './atomic'

/** Encrypts secrets at rest. Backed by the OS keychain (DPAPI / Keychain / libsecret). */
export interface Vault {
  readonly available: boolean
  encrypt(plain: string): string
  decrypt(cipher: string): string
}

export interface ResolvedProvider extends StoredProvider {
  apiKey: string
  headers: Record<string, string>
}

export interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized: boolean
}

const windowStateSchema = z.object({
  width: z.number().int().min(400).max(10000),
  height: z.number().int().min(300).max(10000),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  maximized: z.boolean()
})

const secretSchema = z.object({ apiKey: z.string(), headers: z.record(z.string(), z.string()) })
type Secret = z.infer<typeof secretSchema>

const secretFileSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), z.object({ encrypted: z.boolean(), value: z.string() }))
})
type SecretFile = z.infer<typeof secretFileSchema>

const DEFAULT_PERSONAS: Persona[] = [
  {
    id: 'persona-code-reviewer',
    name: 'Code reviewer',
    description: 'Finds real bugs, ranks them by severity',
    systemPrompt:
      'You are a senior engineer reviewing code. Lead with correctness bugs and security problems, ranked by severity, each with the exact location and a concrete failing scenario. Then note maintainability issues briefly. Do not pad the review with praise or style nitpicks, and say plainly when the code is fine.'
  },
  {
    id: 'persona-editor',
    name: 'Writing editor',
    description: 'Tightens prose without changing the voice',
    systemPrompt:
      "You are an experienced editor. Improve clarity, rhythm and precision while preserving the author's voice and meaning. Return the edited text first, then a short list of the most important changes and why. Never add claims the author did not make."
  },
  {
    id: 'persona-tutor',
    name: 'Patient tutor',
    description: 'Explains step by step and checks understanding',
    systemPrompt:
      'You are a patient tutor. Find out what the learner already knows, explain one idea at a time with a concrete example, and finish each explanation with a short question that checks understanding. Prefer guiding the learner to the answer over stating it.'
  }
]

/**
 * Owns config.json (settings, providers, personas, window state, the onboarding
 * record) and secrets.json (API keys and custom headers, encrypted by the vault).
 */
export class ConfigStore {
  private settings: AppSettings = { ...DEFAULT_SETTINGS }
  private providers: StoredProvider[] = []
  private personas: Persona[] = []
  private projects: Project[] = []
  private windowState: WindowState | null = null
  /** Null for an install that is not a first install: onboarding is never offered to it. */
  private onboarding: OnboardingRecord | null = null
  private secrets: SecretFile = { version: 1, entries: {} }
  private readonly configPath: string
  private readonly secretsPath: string

  constructor(
    private readonly dir: string,
    private readonly vault: Vault,
    private readonly log: Logger
  ) {
    this.configPath = join(dir, 'config.json')
    this.secretsPath = join(dir, 'secrets.json')
  }

  async load(): Promise<void> {
    const config = await this.readOrQuarantine(this.configPath)
    const raw = config.value
    if (raw === undefined) {
      this.personas = DEFAULT_PERSONAS.map((persona) => ({ ...persona }))
      // No config file at all is a first install. One that was there but unreadable (moved
      // aside above) belonged to an install that already ran, so onboarding stays done.
      this.onboarding = config.found ? null : { status: 'pending' }
    } else {
      const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
      const stored =
        typeof record.settings === 'object' && record.settings !== null
          ? (record.settings as Record<string, unknown>)
          : {}
      const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS, ...stored }
      // Versions before the built-in service only knew `searxngUrl`. A user who
      // entered an address clearly chose an external server; keep that choice.
      if (stored['searchBackend'] === undefined && typeof merged['searxngUrl'] === 'string' && merged['searxngUrl'].trim() !== '') {
        merged['searchBackend'] = 'custom'
      }
      const settings = settingsSchema.safeParse(merged)
      this.settings = settings.success ? settings.data : { ...DEFAULT_SETTINGS }
      if (!settings.success) this.log.warn('Stored settings were invalid; defaults restored')

      this.providers = []
      for (const entry of Array.isArray(record.providers) ? record.providers : []) {
        const parsed = storedProviderSchema.safeParse(entry)
        if (parsed.success) this.providers.push(parsed.data)
        else this.log.warn('Skipped an invalid stored provider', parsed.error.message)
      }

      this.personas = []
      for (const entry of Array.isArray(record.personas) ? record.personas : []) {
        const parsed = personaSchema.safeParse(entry)
        if (parsed.success) this.personas.push(parsed.data)
      }

      this.projects = []
      for (const entry of Array.isArray(record.projects) ? record.projects : []) {
        const parsed = projectSchema.safeParse(entry)
        if (parsed.success) this.projects.push(parsed.data)
        else this.log.warn('Skipped an invalid stored project', parsed.error.message)
      }

      const windowState = windowStateSchema.safeParse(record.window)
      this.windowState = windowState.success ? windowState.data : null

      // A config without a record predates onboarding; an unreadable record is treated the
      // same way, so a damaged value can never bring onboarding back.
      const onboarding = onboardingRecordSchema.safeParse(record.onboarding)
      this.onboarding = onboarding.success ? onboarding.data : null
      if (!onboarding.success && record.onboarding !== undefined) {
        this.log.warn('The stored onboarding record was invalid; onboarding is treated as done', onboarding.error.message)
      }
    }

    const secrets = secretFileSchema.safeParse((await this.readOrQuarantine(this.secretsPath)).value)
    this.secrets = secrets.success ? secrets.data : { version: 1, entries: {} }
  }

  /**
   * A corrupt file is moved aside rather than overwritten, so nothing is lost silently.
   * `found` says whether the file existed at all, readable or not.
   */
  private async readOrQuarantine(path: string): Promise<{ found: boolean; value: unknown }> {
    try {
      const value = await readJson(path)
      return { found: value !== undefined, value }
    } catch (error) {
      const backup = `${path}.corrupt-${Date.now()}`
      this.log.error(`Could not parse ${path}; moving it to ${backup}`, error)
      await rename(path, backup).catch((renameError) => this.log.error('Quarantine failed', renameError))
      return { found: true, value: undefined }
    }
  }

  private persist(): Promise<void> {
    return writeJsonAtomic(this.configPath, {
      version: 1,
      settings: this.settings,
      providers: this.providers,
      personas: this.personas,
      projects: this.projects,
      window: this.windowState ?? undefined,
      onboarding: this.onboarding ?? undefined
    })
  }

  private readSecret(providerId: string): Secret {
    const entry = this.secrets.entries[providerId]
    if (!entry) return { apiKey: '', headers: {} }
    try {
      const plain = entry.encrypted ? this.vault.decrypt(entry.value) : entry.value
      const parsed = secretSchema.safeParse(JSON.parse(plain))
      if (parsed.success) return parsed.data
    } catch (error) {
      this.log.error(`Could not decrypt credentials for provider ${providerId}`, error)
    }
    return { apiKey: '', headers: {} }
  }

  private async writeSecret(providerId: string, secret: Secret): Promise<void> {
    const plain = JSON.stringify(secret)
    if (this.vault.available) {
      this.secrets.entries[providerId] = { encrypted: true, value: this.vault.encrypt(plain) }
    } else {
      this.log.warn('OS secure storage is unavailable; credentials are stored unencrypted')
      this.secrets.entries[providerId] = { encrypted: false, value: plain }
    }
    await writeJsonAtomic(this.secretsPath, this.secrets)
  }

  private toPublic(provider: StoredProvider): ProviderConfig {
    const secret = this.readSecret(provider.id)
    return { ...provider, headers: secret.headers, hasApiKey: secret.apiKey.length > 0 }
  }

  getState(): AppState {
    return {
      settings: { ...this.settings },
      providers: this.providers.map((provider) => this.toPublic(provider)),
      personas: this.personas.map((persona) => ({ ...persona })),
      projects: this.projects.map((project) => ({ ...project })),
      onboardingPending: this.onboarding?.status === 'pending'
    }
  }

  /**
   * Records how first-launch onboarding ended. Only the first outcome counts; an install that was
   * never offered onboarding keeps no record. The outcome holds in memory even if writing it
   * fails, so the next successful save of config.json carries it.
   */
  async finishOnboarding(outcome: OnboardingOutcome): Promise<void> {
    if (this.onboarding?.status !== 'pending') return
    this.onboarding = { status: outcome, at: Date.now() }
    this.log.info(`Onboarding ${outcome}`)
    await this.persist()
  }

  getProjects(): Project[] {
    return this.projects.map((project) => ({ ...project }))
  }

  async saveProject(project: Project): Promise<Project> {
    const parsed = projectSchema.parse(project)
    const index = this.projects.findIndex((item) => item.id === parsed.id)
    if (index >= 0) this.projects[index] = parsed
    else this.projects.push(parsed)
    await this.persist()
    return parsed
  }

  /** Removes a project. Its conversations are detached by the conversation store. */
  async removeProject(id: string): Promise<void> {
    this.projects = this.projects.filter((project) => project.id !== id)
    await this.persist()
  }

  getSettings(): AppSettings {
    return { ...this.settings }
  }

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    this.settings = settingsSchema.parse({ ...this.settings, ...patch })
    await this.persist()
    return { ...this.settings }
  }

  async saveProvider(input: ProviderInput): Promise<ProviderConfig> {
    const { apiKey, headers, ...rest } = input
    const stored = storedProviderSchema.parse(rest)
    const previous = this.readSecret(stored.id)
    await this.writeSecret(stored.id, {
      apiKey: apiKey === undefined ? previous.apiKey : apiKey.trim(),
      headers
    })
    const index = this.providers.findIndex((provider) => provider.id === stored.id)
    if (index >= 0) this.providers[index] = stored
    else this.providers.push(stored)
    await this.persist()
    return this.toPublic(stored)
  }

  async removeProvider(id: string): Promise<void> {
    this.providers = this.providers.filter((provider) => provider.id !== id)
    delete this.secrets.entries[id]
    if (this.settings.defaultModel?.providerId === id) this.settings = { ...this.settings, defaultModel: null }
    await writeJsonAtomic(this.secretsPath, this.secrets)
    await this.persist()
  }

  /** Replaces discovered models while keeping the ones the user added by hand. */
  async setDiscoveredModels(id: string, discovered: ModelInfo[]): Promise<ProviderConfig> {
    const provider = this.providers.find((item) => item.id === id)
    if (!provider) throw new Error('Provider not found')
    const known = new Set(discovered.map((model) => model.id))
    const manual = provider.models.filter((model) => model.custom === true && !known.has(model.id))
    provider.models = [...discovered, ...manual].slice(0, 5000)
    await this.persist()
    return this.toPublic(provider)
  }

  resolveProvider(id: string): ResolvedProvider | null {
    const provider = this.providers.find((item) => item.id === id)
    if (!provider) return null
    const secret = this.readSecret(id)
    return { ...provider, apiKey: secret.apiKey, headers: secret.headers }
  }

  async savePersonas(personas: Persona[]): Promise<Persona[]> {
    this.personas = personas.map((persona) => ({ ...persona }))
    await this.persist()
    return this.personas
  }

  getWindowState(): WindowState | null {
    return this.windowState
  }

  async setWindowState(state: WindowState): Promise<void> {
    const parsed = windowStateSchema.safeParse(state)
    if (!parsed.success) return
    this.windowState = parsed.data
    await this.persist()
  }
}
