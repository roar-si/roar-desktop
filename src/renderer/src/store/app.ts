import { create } from 'zustand'
import type { AppInfo } from '@shared/ipc'
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type Layout,
  type ModelInfo,
  type ModelRef,
  type OnboardingOutcome,
  type Persona,
  type Project,
  type ProviderConfig,
  type ProviderInput
} from '@shared/schemas'
import { api, errorMessage, logError, uid } from '@/lib/utils'

export type SettingsTab = 'general' | 'codebase' | 'browser' | 'network' | 'providers' | 'personas' | 'data' | 'about'

/**
 * The control that had focus when Settings opened. It is captured before the
 * shell turns inert, which would otherwise report <body> as the focused element.
 */
let settingsOpener: HTMLElement | null = null

/** Where focus returns when Settings closes: the control that opened it. */
export function settingsReturnFocus(): HTMLElement | null {
  return settingsOpener
}

export interface Toast {
  id: string
  kind: 'info' | 'success' | 'error'
  message: string
}

export interface ConfirmRequest {
  title: string
  message: string
  confirmLabel: string
  danger?: boolean
  onConfirm: () => void | Promise<void>
}

export interface PreviewState {
  title: string
  url: string
}

interface AppStore {
  ready: boolean
  info: AppInfo | null
  settings: AppSettings
  providers: ProviderConfig[]
  personas: Persona[]
  projects: Project[]
  /** First-launch onboarding owns the window: this install has neither completed nor skipped it. */
  onboardingPending: boolean
  /** The project whose chats are shown, or null for all chats. */
  activeProjectId: string | null
  /** The project being created or edited, or null when the dialog is closed. */
  projectDialog: { project: Project | null } | null
  settingsTab: SettingsTab | null
  /** Provider to open in the editor when Settings → Providers is shown. */
  settingsFocusProvider: string | null
  paletteOpen: boolean
  preview: PreviewState | null
  confirm: ConfirmRequest | null
  toasts: Toast[]

  init(): Promise<void>
  reload(): Promise<void>
  /**
   * Records how onboarding ended, so it is never shown again; a failure to save is reported.
   * Onboarding stays on screen until `closeOnboarding`, so its exit can finish first.
   */
  finishOnboarding(outcome: OnboardingOutcome): Promise<void>
  closeOnboarding(): void
  updateSettings(patch: Partial<AppSettings>): Promise<void>
  /**
   * Changes the workbench arrangement. It applies at once and is written to
   * disk shortly after, one write at a time, so rapid changes (focusing tiles,
   * switching tabs) cost one save and never land out of order.
   */
  updateLayout(change: (layout: Layout) => Layout): void
  saveProvider(input: ProviderInput): Promise<ProviderConfig>
  removeProvider(id: string): Promise<void>
  fetchModels(id: string): Promise<ProviderConfig>
  savePersonas(personas: Persona[]): Promise<void>
  saveProject(project: Project): Promise<Project>
  removeProject(id: string): Promise<void>
  setActiveProject(id: string | null): void
  openProjectDialog(project: Project | null): void
  closeProjectDialog(): void
  openSettings(tab?: SettingsTab, providerId?: string): void
  closeSettings(): void
  setPalette(open: boolean): void
  openPreview(title: string, html: string): Promise<void>
  closePreview(): void
  ask(request: ConfirmRequest): void
  closeConfirm(): void
  toast(kind: Toast['kind'], message: string): void
  dismissToast(id: string): void
}

/** Debounce for writing the arrangement; the latest one always wins. */
const LAYOUT_SAVE_MS = 250
let layoutTimer: number | null = null
let layoutWrite: Promise<void> = Promise.resolve()

/**
 * Settings writes run one at a time, and each carries the sequence number it
 * was issued with: a save that resolves after a newer patch was applied must
 * not echo its older snapshot over that newer state.
 */
let settingsWrite: Promise<void> = Promise.resolve()
let settingsWriteSeq = 0

/** Writes an arrangement change still waiting for its debounce (the window is closing). */
export function flushLayout(): void {
  if (layoutTimer === null) return
  window.clearTimeout(layoutTimer)
  layoutTimer = null
  void api.settings.update({ layout: useApp.getState().settings.layout }).catch((error) => logError('settings.layout', error))
}

export const useApp = create<AppStore>((set, get) => ({
  ready: false,
  info: null,
  settings: { ...DEFAULT_SETTINGS },
  providers: [],
  personas: [],
  projects: [],
  onboardingPending: false,
  activeProjectId: null,
  projectDialog: null,
  settingsTab: null,
  settingsFocusProvider: null,
  paletteOpen: false,
  preview: null,
  confirm: null,
  toasts: [],

  async init() {
    const [info, state] = await Promise.all([api.app.info(), api.state.load()])
    set({ info, ...state, ready: true })
  },

  async reload() {
    set(await api.state.load())
  },

  async finishOnboarding(outcome) {
    try {
      await api.onboarding.finish(outcome)
    } catch (error) {
      logError('onboarding.finish', error)
      get().toast('error', `Could not save that onboarding is finished: ${errorMessage(error)}`)
    }
  },
  closeOnboarding() {
    set({ onboardingPending: false })
  },

  async updateSettings(patch) {
    // Apply optimistically so sliders and toggles feel instant.
    const previous = get().settings
    set({ settings: { ...previous, ...patch } })
    // Serialize the writes, and apply an echo only while it is still the
    // newest write: a rapid slider sends several patches at once, and an
    // older save resolving late would otherwise snap the control back to its
    // own older value — the onboarding text-size step ended one press behind
    // exactly this way. The latest patch's echo is the truth.
    const seq = ++settingsWriteSeq
    const write = settingsWrite.then(async () => {
      if (seq !== settingsWriteSeq) return
      try {
        const saved = await api.settings.update(patch)
        if (seq !== settingsWriteSeq) return
        // The arrangement has its own writer; a save of other settings returns the
        // last arrangement written, which may be older than the one on screen.
        set((state) => ({ settings: patch.layout ? saved : { ...saved, layout: state.settings.layout } }))
      } catch (error) {
        if (seq !== settingsWriteSeq) return
        set((state) => ({ settings: { ...previous, layout: state.settings.layout } }))
        logError('settings.update', error)
        get().toast('error', `Could not save settings: ${errorMessage(error)}`)
      }
    })
    settingsWrite = write.catch(() => {})
    await write
  },

  updateLayout(change) {
    const previous = get().settings.layout
    const next = change(previous)
    if (next === previous) return
    set((state) => ({ settings: { ...state.settings, layout: next } }))
    if (layoutTimer !== null) window.clearTimeout(layoutTimer)
    layoutTimer = window.setTimeout(() => {
      layoutTimer = null
      layoutWrite = layoutWrite.then(async () => {
        // Whatever is current when the write starts is what is saved.
        const layout = get().settings.layout
        try {
          await api.settings.update({ layout })
        } catch (error) {
          logError('settings.layout', error)
        }
      })
    }, LAYOUT_SAVE_MS)
  },

  async saveProvider(input) {
    const saved = await api.providers.save(input)
    set((state) => {
      const exists = state.providers.some((provider) => provider.id === saved.id)
      return {
        providers: exists
          ? state.providers.map((provider) => (provider.id === saved.id ? saved : provider))
          : [...state.providers, saved]
      }
    })
    return saved
  },

  async removeProvider(id) {
    await api.providers.remove(id)
    await get().reload()
  },

  async fetchModels(id) {
    const updated = await api.providers.fetchModels(id)
    set((state) => ({ providers: state.providers.map((provider) => (provider.id === id ? updated : provider)) }))
    return updated
  },

  async savePersonas(personas) {
    set({ personas: await api.personas.save(personas) })
  },

  async saveProject(project) {
    const saved = await api.projects.save(project)
    set((state) => {
      const exists = state.projects.some((item) => item.id === saved.id)
      return {
        projects: exists ? state.projects.map((item) => (item.id === saved.id ? saved : item)) : [...state.projects, saved]
      }
    })
    return saved
  },

  async removeProject(id) {
    await api.projects.remove(id)
    set((state) => ({
      projects: state.projects.filter((project) => project.id !== id),
      activeProjectId: state.activeProjectId === id ? null : state.activeProjectId
    }))
    // Conversations were detached in the main process; refresh their list.
    await get().reload()
  },

  setActiveProject(id) {
    set({ activeProjectId: id })
  },

  openProjectDialog(project) {
    set({ projectDialog: { project }, paletteOpen: false })
  },
  closeProjectDialog() {
    set({ projectDialog: null })
  },

  openSettings(tab = 'general', providerId) {
    // Capture before the shell becomes inert; afterwards the focused element is <body>.
    if (get().settingsTab === null) {
      settingsOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    set({ settingsTab: tab, settingsFocusProvider: providerId ?? null, paletteOpen: false })
  },
  closeSettings() {
    set({ settingsTab: null, settingsFocusProvider: null })
  },
  setPalette(open) {
    set({ paletteOpen: open })
  },

  async openPreview(title, html) {
    try {
      set({ preview: { title, url: await api.preview.create(html) } })
    } catch (error) {
      logError('preview.create', error)
      get().toast('error', `Could not open the preview: ${errorMessage(error)}`)
    }
  },
  closePreview() {
    set({ preview: null })
  },

  ask(request) {
    set({ confirm: request })
  },
  closeConfirm() {
    set({ confirm: null })
  },

  toast(kind, message) {
    const id = uid()
    set((state) => {
      const next = [...state.toasts, { id, kind, message }]
      if (next.length <= 4) return { toasts: next }
      // Routine confirmations leave first; a failure stays until it is dismissed.
      const oldest = next.findIndex((toast) => toast.kind !== 'error')
      next.splice(oldest === -1 ? 0 : oldest, 1)
      return { toasts: next }
    })
    // Success and information confirmations are low-stakes; a failure is not
    // something to hide on a timer.
    if (kind !== 'error') window.setTimeout(() => get().dismissToast(id), 3500)
  },
  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
  }
}))

export interface ModelOption {
  ref: ModelRef
  provider: ProviderConfig
  model: ModelInfo
}

export function listModelOptions(providers: ProviderConfig[]): ModelOption[] {
  const options: ModelOption[] = []
  for (const provider of providers) {
    if (!provider.enabled) continue
    for (const model of provider.models) {
      options.push({ ref: { providerId: provider.id, modelId: model.id }, provider, model })
    }
  }
  return options
}

export function findModel(providers: ProviderConfig[], ref: ModelRef | null): ModelOption | null {
  if (!ref) return null
  const provider = providers.find((item) => item.id === ref.providerId && item.enabled)
  const model = provider?.models.find((item) => item.id === ref.modelId)
  return provider && model ? { ref, provider, model } : null
}

export function modelDisplayName(model: ModelInfo): string {
  return model.name ?? model.id
}

export function activeProject(state: { projects: Project[]; activeProjectId: string | null }): Project | null {
  return state.projects.find((project) => project.id === state.activeProjectId) ?? null
}

export function projectById(state: { projects: Project[] }, id: string | null): Project | null {
  return id === null ? null : (state.projects.find((project) => project.id === id) ?? null)
}
