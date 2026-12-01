import type { AppSettings, Persona, ProviderConfig } from '@shared/schemas'
import type { SettingsTab } from '@/store/app'

/**
 * One searchable setting. `title` must match the row's `data-setting-title`
 * unless `target` names a different row to reveal.
 */
export interface SettingsSearchEntry {
  tab: SettingsTab
  title: string
  description: string
  /** The row to reveal, when the result title is not the row's own title. */
  target?: string
  /** Rows that exist only in some modes; hidden when they cannot be shown. */
  available?: (state: SettingsSearchState) => boolean
}

export interface SettingsSearchState {
  settings: AppSettings
  providers: ProviderConfig[]
  personas: Persona[]
}

/** Section names, shared by the sidebar and the search index. */
export const SETTINGS_SECTION_LABELS: Record<SettingsTab, string> = {
  general: 'General',
  codebase: 'Codebase',
  browser: 'Browser',
  network: 'Network',
  providers: 'Providers & models',
  personas: 'Personas',
  data: 'Data',
  about: 'About'
}

const hasProviderEditor = (state: SettingsSearchState): boolean => state.providers.length > 0
const hasPersonaEditor = (state: SettingsSearchState): boolean => state.personas.length > 0
const builtinSearch = (state: SettingsSearchState): boolean => state.settings.searchBackend === 'builtin'
const customSearch = (state: SettingsSearchState): boolean => state.settings.searchBackend === 'custom'
const providerEmbeddings = (state: SettingsSearchState): boolean => state.settings.embeddingSource === 'provider'
const embeddingProvider = (state: SettingsSearchState): boolean =>
  providerEmbeddings(state) && state.providers.some((provider) => provider.enabled && provider.protocol === 'openai')
const chromeProfile = (state: SettingsSearchState): boolean => state.settings.browserProfile === 'chrome'
const chromeRoarProfile = (state: SettingsSearchState): boolean => state.settings.browserProfile === 'chrome-roar'
const semanticSearchEnabled = (state: SettingsSearchState): boolean => state.settings.embeddingSource !== 'off'

/** Every visible setting, so the search field can find a row and open its section. */
export const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  { tab: 'general', title: 'Theme', description: 'System, light or dark appearance.' },
  { tab: 'general', title: 'Accent colour', description: 'The accent used by controls and links.' },
  { tab: 'general', title: 'Message text size', description: 'Scales the text of chat messages.' },
  { tab: 'general', title: 'Send with Enter', description: 'Choose whether Enter or Ctrl+Enter sends.' },
  { tab: 'general', title: 'Agent mode for new chats', description: 'Let new chats use file tools and shells.' },
  { tab: 'general', title: 'Agent workspace', description: 'Limit changes to the project folder or allow anywhere.' },
  { tab: 'general', title: 'Name chats automatically', description: 'Write a short title after the first reply.' },
  { tab: 'general', title: 'Compact long chats', description: 'Fold earlier turns into a summary when the context grows.' },
  { tab: 'general', title: 'Session recap', description: 'Show a one-line recap above the message box.' },
  { tab: 'general', title: 'Confirm destructive commands', description: 'Ask before a command could delete or overwrite data.' },
  { tab: 'general', title: 'Verify agent changes', description: 'Run checks after an agent reply changes code.' },
  { tab: 'general', title: 'Web search results', description: 'Use the built-in service or an external SearXNG server.' },
  {
    tab: 'general',
    title: 'Built-in search service',
    description: 'Status, restart and test the local search service.',
    available: builtinSearch
  },
  {
    tab: 'general',
    title: 'SearXNG address',
    description: 'The external search server Roar should use.',
    available: customSearch
  },
  { tab: 'general', title: 'Default system prompt', description: 'Instructions applied to new chats without a persona.' },
  { tab: 'codebase', title: 'Index workspaces', description: 'Build a semantic index of this project.' },
  { tab: 'codebase', title: 'Semantic search', description: 'Choose where embeddings are computed.' },
  { tab: 'codebase', title: 'Provider', description: 'The embedding provider used for semantic search.', available: providerEmbeddings },
  { tab: 'codebase', title: 'Embedding model', description: 'The model used to build embeddings.', available: embeddingProvider },
  {
    tab: 'codebase',
    title: 'Check semantic search',
    description: 'Test the embedding provider and model.',
    available: semanticSearchEnabled
  },
  { tab: 'codebase', title: 'Exclusions', description: 'Paths that are never indexed.' },
  { tab: 'codebase', title: 'Stored indexes', description: 'Indexes stored on this computer.' },
  { tab: 'codebase', title: 'Project instructions', description: 'Where Roar reads project guidance.' },
  { tab: 'browser', title: 'Browser profile', description: 'Choose Chrome, a dedicated browser or a program.' },
  { tab: 'browser', title: 'Browser address', description: 'The Chrome debugging address Roar connects to.', available: chromeProfile },
  { tab: 'browser', title: 'Browser program', description: 'The browser executable Roar launches.', available: chromeRoarProfile },
  { tab: 'browser', title: 'Connection', description: 'Connect the browser pane to Chrome.' },
  { tab: 'browser', title: 'The agent can use the browser', description: 'Allow browser tools in agent sessions.' },
  { tab: 'browser', title: 'Approve every browser action', description: 'Ask before the agent acts in the browser.' },
  { tab: 'browser', title: 'New tab page', description: 'The address opened in a new browser tab.' },
  { tab: 'browser', title: 'Clear browsing data', description: 'Remove browsing history and cookies.' },
  { tab: 'browser', title: 'Pages are treated as untrusted', description: 'How the agent handles page content.' },
  { tab: 'network', title: 'Capture network traffic', description: 'Run the network engine and record the traffic it intercepts.' },
  { tab: 'network', title: 'Capture mode', description: 'Transparent interception through the helper, or a proxy.' },
  { tab: 'network', title: 'Proxy port', description: 'The loopback port apps and the system proxy use.' },
  { tab: 'network', title: 'Decrypt HTTPS', description: 'Inspect TLS with certificates from the local authority.' },
  { tab: 'network', title: "Proxy Roar's browser", description: 'Send the embedded browser through the proxy.' },
  { tab: 'network', title: 'Set the system proxy', description: 'Route the operating system through the proxy while capture runs.' },
  { tab: 'network', title: 'Let the agent use network tools', description: 'Allow network tools in agent sessions.' },
  { tab: 'network', title: 'Trusted', description: 'Install or remove the certificate authority trust.' },
  { tab: 'network', title: 'Fingerprint', description: 'The certificate authority fingerprint and its certificate file.' },
  { tab: 'network', title: 'Body limit', description: 'Bytes kept of each captured body.' },
  { tab: 'network', title: 'Flows kept', description: 'How much flow history is stored.' },
  { tab: 'network', title: 'Body storage', description: 'Disk space kept for captured bodies.' },
  { tab: 'network', title: 'Sessions kept', description: 'How many capture sessions are stored.' },
  { tab: 'network', title: 'Hidden headers', description: 'Header values replaced before a flow is shown or exported.' },
  { tab: 'network', title: 'Hide credential values in bodies', description: 'Redact token-shaped values in captured bodies.' },
  { tab: 'providers', title: 'Providers', description: 'Choose a provider to edit or add one.' },
  { tab: 'providers', title: 'Add a provider', description: 'Connect a model provider from a preset.', target: 'Providers' },
  { tab: 'providers', title: 'Enabled', description: 'Turn a provider on or off.', available: hasProviderEditor },
  { tab: 'providers', title: 'Name', description: 'The provider name shown in the app.', available: hasProviderEditor },
  { tab: 'providers', title: 'API protocol', description: 'The wire protocol the provider speaks.', available: hasProviderEditor },
  { tab: 'providers', title: 'Base URL', description: 'The provider endpoint.', available: hasProviderEditor },
  { tab: 'providers', title: 'API key', description: 'The credential used for requests.', available: hasProviderEditor },
  { tab: 'providers', title: 'Models', description: 'The models this provider offers.', available: hasProviderEditor },
  { tab: 'providers', title: 'Advanced', description: 'Custom headers and request options.', available: hasProviderEditor },
  { tab: 'personas', title: 'Saved personas', description: 'Reusable system prompts.' },
  { tab: 'personas', title: 'Name', description: 'The persona name.', available: hasPersonaEditor },
  { tab: 'personas', title: 'Description', description: 'A short persona description.', available: hasPersonaEditor },
  { tab: 'personas', title: 'System prompt', description: 'The instructions this persona applies.', available: hasPersonaEditor },
  { tab: 'data', title: 'Export all chats', description: 'Save every chat to one JSON file.' },
  { tab: 'data', title: 'Import chats', description: 'Restore chats from a Roar export.' },
  { tab: 'data', title: 'Session backups', description: 'Automatic, integrity-checked copies of your chats, used to restore a damaged session.' },
  { tab: 'data', title: 'Logs', description: 'Open the diagnostic log folder.' },
  { tab: 'data', title: 'Delete all chats', description: 'Permanently remove every chat and attachment.' },
  { tab: 'data', title: 'Data folder', description: 'Where Roar stores its data.' },
  { tab: 'about', title: 'Credential storage', description: 'How API keys are stored.' },
  { tab: 'about', title: 'Keyboard shortcuts', description: 'Keys for common actions.' }
]

/** Rows matching every word of `query`, in the mode currently configured. */
export function filterSettingsSearch(state: SettingsSearchState, query: string): SettingsSearchEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []
  return SETTINGS_SEARCH_INDEX.filter((entry) => {
    if (entry.available && !entry.available(state)) return false
    const section = SETTINGS_SECTION_LABELS[entry.tab]
    const haystack = `${entry.title} ${entry.description} ${section}`.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}
