import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings, type Persona, type ProviderConfig } from '../../src/shared/schemas'
import {
  filterSettingsSearch,
  SETTINGS_SECTION_LABELS,
  SETTINGS_SEARCH_INDEX,
  type SettingsSearchState
} from '../../src/renderer/src/components/settings/search'

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'provider-1',
    name: 'Mock OpenAI',
    protocol: 'openai',
    presetId: 'custom-openai',
    baseUrl: 'http://127.0.0.1:4010/v1',
    enabled: true,
    headers: {},
    extraBody: '',
    maxTokensParam: 'max_tokens',
    includeUsage: true,
    models: [{ id: 'mock-gpt' }],
    createdAt: 1,
    hasApiKey: true,
    ...overrides
  }
}

function persona(overrides: Partial<Persona> = {}): Persona {
  return { id: 'persona-1', name: 'Reviewer', description: 'Reviews code', systemPrompt: 'Be precise.', ...overrides }
}

function state(overrides: Partial<AppSettings> = {}, providers: ProviderConfig[] = [], personas: Persona[] = []): SettingsSearchState {
  return { settings: { ...DEFAULT_SETTINGS, ...overrides }, providers, personas }
}

function titles(search: SettingsSearchState, query: string): string[] {
  return filterSettingsSearch(search, query).map((entry) => entry.title)
}

describe('settings search', () => {
  it('returns nothing for an empty or whitespace-only query', () => {
    expect(filterSettingsSearch(state(), '')).toEqual([])
    expect(filterSettingsSearch(state(), '   ')).toEqual([])
  })

  it('matches titles, descriptions and section names case-insensitively', () => {
    expect(titles(state(), 'THEME')).toContain('Theme')
    expect(titles(state(), 'appearance')).toContain('Theme')
    expect(titles(state(), 'personas')).toContain('Saved personas')
    expect(titles(state({}, [], [persona()]), 'personas')).toContain('System prompt')
    expect(titles(state(), 'theme dark')).toEqual(['Theme'])
    expect(titles(state(), 'theme zebra')).toEqual([])
  })

  it('keeps result titles aligned with the rows they reveal', () => {
    const titles = SETTINGS_SEARCH_INDEX.map((entry) => entry.title)
    // The visible rows add "(optional)" suffixes and a different Advanced label;
    // the index uses the stable `setting` targets instead.
    expect(titles).toContain('API key')
    expect(titles).not.toContain('API key (optional)')
    expect(titles).toContain('Browser address')
    expect(titles).toContain('Browser program')
    expect(titles).toContain('Advanced')
    expect(SETTINGS_SEARCH_INDEX.find((entry) => entry.title === 'Add a provider')?.target).toBe('Providers')
    for (const entry of SETTINGS_SEARCH_INDEX) expect(SETTINGS_SECTION_LABELS[entry.tab]).toBeTruthy()
  })

  it('hides the search row that belongs to the other search mode', () => {
    expect(titles(state(), 'built-in')).toContain('Built-in search service')
    // Other rows mention SearXNG in their descriptions; the row itself is hidden.
    expect(titles(state(), 'searxng')).not.toContain('SearXNG address')
    expect(titles(state({ searchBackend: 'custom' }), 'searxng')).toContain('SearXNG address')
    expect(titles(state({ searchBackend: 'custom' }), 'built-in')).not.toContain('Built-in search service')
  })

  it('hides embedding rows that the current source does not render', () => {
    expect(titles(state({ embeddingSource: 'off' }), 'check semantic search')).toEqual([])
    expect(titles(state({ embeddingSource: 'local' }), 'check semantic search')).toEqual(['Check semantic search'])
    expect(titles(state({ embeddingSource: 'local' }), 'embedding model')).not.toContain('Embedding model')
    expect(titles(state({ embeddingSource: 'provider' }), 'embedding model')).not.toContain('Embedding model')
    expect(titles(state({ embeddingSource: 'provider' }), 'provider')).toContain('Provider')
    expect(titles(state({ embeddingSource: 'provider' }, [provider()]), 'embedding model')).toContain('Embedding model')
    expect(titles(state({ embeddingSource: 'provider' }, [provider({ protocol: 'anthropic' })]), 'embedding model')).not.toContain('Embedding model')
    expect(titles(state({ embeddingSource: 'provider' }, [provider({ enabled: false })]), 'embedding model')).not.toContain('Embedding model')
  })

  it('hides browser rows for profiles that do not render them', () => {
    expect(titles(state(), 'browser address')).not.toContain('Browser address')
    expect(titles(state(), 'browser program')).not.toContain('Browser program')
    expect(titles(state({ browserProfile: 'chrome' }), 'browser address')).toContain('Browser address')
    expect(titles(state({ browserProfile: 'chrome' }), 'browser program')).not.toContain('Browser program')
    expect(titles(state({ browserProfile: 'chrome-roar' }), 'browser program')).toContain('Browser program')
    expect(titles(state({ browserProfile: 'chrome-roar' }), 'browser address')).not.toContain('Browser address')
  })

  it('hides provider editor rows until a provider exists', () => {
    expect(titles(state(), 'api key')).not.toContain('API key')
    expect(titles(state(), 'advanced')).not.toContain('Advanced')
    const withProvider = state({}, [provider()])
    expect(titles(withProvider, 'api key')).toContain('API key')
    expect(titles(withProvider, 'advanced')).toContain('Advanced')
    expect(titles(withProvider, 'models')).toContain('Models')
  })

  it('hides persona fields until a persona exists', () => {
    expect(titles(state(), 'system prompt')).not.toContain('System prompt')
    const withPersona = state({}, [], [persona()])
    expect(titles(withPersona, 'system prompt')).toContain('System prompt')
    expect(titles(withPersona, 'description')).toContain('Description')
  })
})
