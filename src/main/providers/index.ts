import type { ProviderProtocol } from '@shared/schemas'
import { anthropicAdapter } from './anthropic'
import { geminiAdapter } from './gemini'
import { openAiAdapter } from './openai'
import type { ProviderAdapter } from './types'

const ADAPTERS: Record<ProviderProtocol, ProviderAdapter> = {
  openai: openAiAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter
}

export function adapterFor(protocol: ProviderProtocol): ProviderAdapter {
  return ADAPTERS[protocol]
}
