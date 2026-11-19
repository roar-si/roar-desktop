import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import 'katex/dist/katex.min.css'
import './styles.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { api } from './lib/utils'

window.addEventListener('error', (event) => {
  api.app.log('error', `Uncaught error: ${event.error instanceof Error ? (event.error.stack ?? event.error.message) : event.message}`)
})
window.addEventListener('unhandledrejection', (event) => {
  const reason: unknown = event.reason
  api.app.log('error', `Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`)
})

const root = document.getElementById('root')
if (!root) throw new Error('Root element missing')

createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)
