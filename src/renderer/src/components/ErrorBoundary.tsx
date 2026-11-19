import { Component, type ErrorInfo, type ReactNode } from 'react'
import { api } from '@/lib/utils'

interface State {
  error: Error | null
}

/** Keeps a rendering bug from leaving the user with a blank window. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    api.app.log('error', `Render crash: ${error.stack ?? error.message}\n${info.componentStack ?? ''}`)
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="max-w-md text-center">
          <h1 className="text-[17px] font-semibold">Something went wrong</h1>
          <p className="mt-2 text-[13px] leading-relaxed text-muted">
            The window hit an unexpected error. Your chats are saved. Reloading usually fixes this; details are in the log file.
          </p>
          <pre className="selectable mt-4 max-h-40 overflow-auto rounded-lg border border-line bg-surface p-3 text-left font-mono text-[11.5px] text-subtle">
            {this.state.error.message}
          </pre>
          <div className="mt-5 flex justify-center gap-2">
            <button type="button" onClick={() => void api.app.openLogs()} className="h-8.5 rounded-lg border border-line px-3.5 text-[13px] hover:bg-hover">
              Open logs
            </button>
            <button type="button" onClick={() => window.location.reload()} className="h-8.5 rounded-lg bg-accent px-3.5 text-[13px] font-medium text-accent-fg">
              Reload
            </button>
          </div>
        </div>
      </div>
    )
  }
}
