import { useEffect, useState } from 'react'
import { ApprovalDialog } from './components/ApprovalDialog'
import { ChatView } from './components/ChatView'
import { CommandPalette } from './components/CommandPalette'
import { PreviewPanel } from './components/PreviewPanel'
import { SettingsModal } from './components/settings/SettingsModal'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { ProjectDialog } from './components/ProjectDialog'
import { ConfirmDialog, Logo, Toasts } from './components/ui'
import { EditApprovalModal } from './components/workspace/EditApprovalModal'
import { FilesPanel } from './components/workspace/FilesPanel'
import { api, errorMessage, logError } from './lib/utils'
import { findModel, listModelOptions, useApp } from './store/app'
import { useChat } from './store/chat'
import { useWorkspace } from './store/workspace'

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

function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const mod = event.ctrlKey || event.metaKey
      if (!mod || event.altKey) return
      const key = event.key.toLowerCase()
      const app = useApp.getState()
      if (key === 'k') {
        event.preventDefault()
        app.setPalette(!app.paletteOpen)
      } else if (key === 'n' && !event.shiftKey) {
        event.preventDefault()
        app.closeSettings()
        useChat.getState().newChat()
      } else if (key === ',') {
        event.preventDefault()
        app.openSettings('general')
      } else if (key === 'b' && !event.shiftKey) {
        event.preventDefault()
        void app.updateSettings({ sidebarOpen: !app.settings.sidebarOpen })
      }
    }
    window.addEventListener('keydown', onKey)
    const unsubscribe = api.onMenuCommand((command) => {
      if (command === 'new-chat') {
        useApp.getState().closeSettings()
        useChat.getState().newChat()
      } else if (command === 'settings') {
        useApp.getState().openSettings('general')
      }
    })
    return () => {
      window.removeEventListener('keydown', onKey)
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
    if (chat.activeId !== null) return
    if (findModel(providers, chat.draft.model)) return
    const preferred = findModel(providers, useApp.getState().settings.defaultModel)
    const fallback = preferred ?? listModelOptions(providers)[0]
    if (fallback) useChat.setState((state) => ({ draft: { ...state.draft, model: fallback.ref } }))
  }, [providers])
}

export function App() {
  const ready = useApp((state) => state.ready)
  const sidebarOpen = useApp((state) => state.settings.sidebarOpen)
  const projectDialog = useApp((state) => state.projectDialog)
  const closeProjectDialog = useApp((state) => state.closeProjectDialog)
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
      } catch (error) {
        logError('init', error)
        setFailure(errorMessage(error))
      }
    })()
  }, [])

  if (failure) {
    return (
      <div className="drag flex h-full items-center justify-center p-8 text-center">
        <div>
          <p className="text-[15px] font-semibold">Roar could not start</p>
          <p className="selectable mt-2 text-[13px] text-muted">{failure}</p>
        </div>
      </div>
    )
  }

  if (!ready) {
    return (
      <div className="drag flex h-full items-center justify-center">
        <Logo className="size-10 animate-pulse" />
      </div>
    )
  }

  return (
    <div className="flex h-full">
      {sidebarOpen ? <Sidebar /> : null}
      <main className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <ChatView />
      </main>
      <PreviewPanel />
      <FilesPanel />
      <SettingsModal />
      <CommandPalette />
      <ApprovalDialog />
      <EditApprovalModal />
      {projectDialog ? <ProjectDialog project={projectDialog.project} onClose={closeProjectDialog} /> : null}
      <ConfirmDialog />
      <Toasts />
    </div>
  )
}
