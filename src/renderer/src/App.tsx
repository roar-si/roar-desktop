import { useEffect, useState } from 'react'
import { AgentsWorkbench } from './components/agents/AgentsWorkbench'
import { BrowserDock } from './components/browser/BrowserDock'
import { NetworkDock } from './components/network/NetworkDock'
import { ApprovalDialog } from './components/ApprovalDialog'
import { CommandPalette } from './components/CommandPalette'
import { EditorWorkbench } from './components/editor/EditorWorkbench'
import { Onboarding } from './components/onboarding/Onboarding'
import { PreviewPanel } from './components/PreviewPanel'
import { ProjectDialog } from './components/ProjectDialog'
import { SettingsView } from './components/settings/SettingsView'
import { navigateSettings, runSettingsNavigation } from './components/settings/unsaved'
import { Sidebar } from './components/Sidebar'
import { TitleBar } from './components/TitleBar'
import { BrandSymbol, ConfirmDialog, Toasts } from './components/ui'
import { EditApprovalModal } from './components/workspace/EditApprovalModal'
import { api, errorMessage, logError } from './lib/utils'
import { findModel, flushLayout, listModelOptions, useApp } from './store/app'
import { useChat } from './store/chat'
import { useWorkspace } from './store/workspace'
import { browserPane, onBrowserKey, useBrowser } from './store/browser'
import { networkPane, useNetwork } from './store/network'
import { startWorkbench, workbench } from './store/workbench'

function useTheme(): void {
  const theme = useApp((state) => state.settings.theme)
  const accent = useApp((state) => state.settings.accent)
  const fontScale = useApp((state) => state.settings.fontScale)

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const resolved = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme
      document.documentElement.dataset.theme = resolved
      void api.app.setTheme(resolved, theme).catch((error) => logError('setTheme', error))
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])

  useEffect(() => {
    document.documentElement.dataset.accent = accent
  }, [accent])

  useEffect(() => {
    document.documentElement.style.setProperty('--font-scale', String(fontScale))
  }, [fontScale])
}

/** A modal dialog owns the keyboard; workbench shortcuts wait until it closes. */
function dialogOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null
}

/**
 * The keyboard map. Shortcuts follow the workbench in front: in Agents they act
 * on tiles, in the Editor on groups and tabs. Text inputs keep their own keys;
 * only chords with Ctrl (Cmd on macOS) are taken here.
 */
function handleShortcut(event: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'key'>): boolean {
  const mod = event.ctrlKey || event.metaKey
  if (!mod || event.altKey) return false
  const app = useApp.getState()
  // Onboarding owns the window until it is finished or skipped; nothing behind it may change.
  if (app.onboardingPending) return false
  const key = event.key.toLowerCase()
  const shift = event.shiftKey
  const mode = app.settings.layout.workbench

  if (key === 'k' && !shift) {
    app.setPalette(!app.paletteOpen)
    return true
  }
  // A modal owns the keyboard: Ctrl+, must not toggle Settings behind it.
  if (dialogOpen()) return false
  if (key === ',' && !shift) {
    if (app.settingsTab) runSettingsNavigation(() => app.closeSettings())
    else app.openSettings('general')
    return true
  }
  // A full-page Settings view owns the workspace shortcuts; its own controls
  // still handle keys, and Ctrl+K / Ctrl+, stay available above.
  if (app.settingsTab) return false
  if (key === 'b' && !shift) {
    void app.updateSettings({ sidebarOpen: !app.settings.sidebarOpen })
    return true
  }
  if (key === 'e' && !shift) {
    workbench.toggle()
    return true
  }
  if (key === 'n' && !shift) {
    useChat.getState().newChat()
    if (mode === 'editor') workbench.showAgent()
    return true
  }
  if (key === 'b' && shift) {
    browserPane.toggle()
    return true
  }
  if (key === 'n' && shift) {
    networkPane.toggle()
    return true
  }
  if (key === 'r' && shift) {
    workbench.toggleReviewVisible()
    if (mode !== 'agents') workbench.set('agents')
    return true
  }
  if (key === 'l' && !shift && mode === 'editor') {
    // A selection in the editor was already quoted by the editor's own Ctrl+L.
    workbench.toggleAgentVisible()
    return true
  }
  if (key === '\\' && !shift) {
    if (mode === 'agents') workbench.split()
    else useWorkspace.getState().splitEditor()
    return true
  }
  if (/^[1-4]$/.test(event.key) && !shift) {
    const index = Number(event.key) - 1
    if (mode === 'agents') workbench.focusTile(index)
    else useWorkspace.getState().focusGroup(index)
    return true
  }
  if (key === 'enter' && shift && mode === 'agents') {
    workbench.toggleMaximize()
    return true
  }
  if (key === 'w' && !shift) {
    if (mode === 'agents') workbench.closeTile(app.settings.layout.agents.focused)
    else {
      const { groups, focusedGroup, closeTab } = useWorkspace.getState()
      const group = groups[focusedGroup]
      if (group && group.tabs.length > 0) closeTab(focusedGroup, group.active)
    }
    return true
  }
  if (key === 'tab') {
    const step = shift ? -1 : 1
    if (mode === 'agents') {
      const { tiles, focused } = app.settings.layout.agents
      workbench.focusTile((focused + step + tiles.length) % tiles.length)
    } else {
      const { groups, focusedGroup, activateTab } = useWorkspace.getState()
      const group = groups[focusedGroup]
      if (group && group.tabs.length > 0) activateTab(focusedGroup, (group.active + step + group.tabs.length) % group.tabs.length)
    }
    return true
  }
  return false
}

function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (handleShortcut(event)) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    // A change made just before the window closes is written straight away.
    // A reply still streaming is saved too, so a quit or a reload keeps the
    // last of its progress instead of losing it to the save interval.
    const flushBeforeClose = (): void => {
      flushLayout()
      useChat.getState().flushProgress()
    }
    window.addEventListener('pagehide', flushBeforeClose)
    // Keys pressed while a browser page has the keyboard: the app's own chords and the browser's.
    onBrowserKey((key) => {
      if (key.startsWith('app:')) {
        const chord = key.slice(4)
        const shiftKey = chord.startsWith('shift+')
        handleShortcut({ ctrlKey: true, metaKey: false, altKey: false, shiftKey, key: shiftKey ? chord.slice(6) : chord })
        return
      }
      const tab = useBrowser.getState().state?.activeTab ?? null
      if (key === 'new-tab') void api.browser.newTab().catch((error) => logError('browser.newTab', error))
      else if (key === 'close-tab' && tab) void api.browser.closeTab(tab).catch((error) => logError('browser.closeTab', error))
    })
    const unsubscribe = api.onMenuCommand((command) => {
      // The menu's shortcuts wait for onboarding, as the app's own do.
      if (useApp.getState().onboardingPending) return
      if (command === 'new-chat') {
        runSettingsNavigation(() => {
          useApp.getState().closeSettings()
          useChat.getState().newChat()
          if (useApp.getState().settings.layout.workbench === 'editor') workbench.showAgent()
        })
      } else if (command === 'settings') {
        navigateSettings(useApp.getState().settingsTab, 'general', () => useApp.getState().openSettings('general'))
      }
    })
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pagehide', flushBeforeClose)
      unsubscribe()
    }
  }, [])
}

/** Keeps the index status of every workspace current, wherever it is shown. */
function useCodebaseStatus(): void {
  useEffect(() => api.codebase.onStatus((status) => useWorkspace.getState().setIndexStatus(status)), [])
}

/** When the chosen model disappears (or the first provider is added), pick a usable one. */
function useDraftModelSync(): void {
  const providers = useApp((state) => state.providers)
  useEffect(() => {
    const chat = useChat.getState()
    if (findModel(providers, chat.draft.model)) return
    const preferred = findModel(providers, useApp.getState().settings.defaultModel)
    const fallback = preferred ?? listModelOptions(providers)[0]
    if (fallback) useChat.setState((state) => ({ draft: { ...state.draft, model: fallback.ref } }))
  }, [providers])
}

export function App() {
  const ready = useApp((state) => state.ready)
  const onboardingPending = useApp((state) => state.onboardingPending)
  const sidebarOpen = useApp((state) => state.settings.sidebarOpen)
  const settingsOpen = useApp((state) => state.settingsTab !== null)
  const mode = useApp((state) => state.settings.layout.workbench)
  const projectDialog = useApp((state) => state.projectDialog)
  const closeProjectDialog = useApp((state) => state.closeProjectDialog)
  const [started, setStarted] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useTheme()
  useShortcuts()
  useDraftModelSync()
  useCodebaseStatus()

  useEffect(() => {
    void (async () => {
      try {
        await useApp.getState().init()
        await useChat.getState().init()
        // The arrangement of the last launch: tiles, then folders and tabs.
        await startWorkbench()
        await useWorkspace.getState().restore()
        setStarted(true)
      } catch (error) {
        logError('init', error)
        setFailure(errorMessage(error))
      }
    })()
  }, [])

  // The panel's state is kept current from launch, so a paused exchange is
  // visible in the title bar even before the panel is first opened.
  useEffect(() => {
    useNetwork.getState().start()
  }, [])

  if (failure) {
    return (
      <div className="drag flex h-full items-center justify-center p-8 text-center">
        <div>
          <p className="text-title font-semibold">Roar could not start</p>
          <p className="selectable mt-2 text-ui text-muted">{failure}</p>
        </div>
      </div>
    )
  }

  if (!ready || !started) {
    return (
      <div className="drag flex h-full items-center justify-center" aria-busy="true" aria-label="Starting Roar">
        <BrandSymbol className="size-10 animate-pulse text-fg" />
      </div>
    )
  }

  // A first install opens on onboarding; the app appears once it is finished or skipped.
  if (onboardingPending) {
    return (
      <>
        <Onboarding />
        <Toasts />
      </>
    )
  }

  return (
    <div className="flex h-full animate-fade-in flex-col">
      <TitleBar />
      <div className="relative flex min-h-0 flex-1">
        <div
          className="flex min-h-0 min-w-0 flex-1"
          inert={settingsOpen || undefined}
          aria-hidden={settingsOpen || undefined}
        >
          {sidebarOpen ? <Sidebar /> : null}
          <main className="flex min-w-0 flex-1" aria-label={mode === 'agents' ? 'Agents' : 'Editor'}>
            <BrowserDock>
              <div key={mode} className="flex min-h-0 min-w-0 flex-1 animate-fade-in">
                {mode === 'agents' ? <AgentsWorkbench /> : <EditorWorkbench />}
              </div>
            </BrowserDock>
            <NetworkDock />
          </main>
          <PreviewPanel />
        </div>
        <SettingsView />
      </div>
      <CommandPalette />
      <ApprovalDialog />
      <EditApprovalModal />
      {projectDialog ? <ProjectDialog project={projectDialog.project} onClose={closeProjectDialog} /> : null}
      <ConfirmDialog />
      <Toasts />
    </div>
  )
}
