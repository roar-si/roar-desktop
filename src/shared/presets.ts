import type { ProviderProtocol } from './schemas'

export interface ProviderPreset {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl: string
  description: string
  keyUrl?: string
  /** Local servers usually need no key. */
  keyOptional?: boolean
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens'
  includeUsage?: boolean
}

/**
 * Starting points only: every field stays editable after a provider is added,
 * and the three "custom" entries accept any endpoint that speaks the protocol.
 */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    description: 'Claude models via the Messages API',
    keyUrl: 'https://platform.claude.com/settings/keys'
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    description: 'GPT and o-series models',
    keyUrl: 'https://platform.openai.com/api-keys',
    maxTokensParam: 'max_completion_tokens'
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    description: 'Gemini models via the Generative Language API',
    keyUrl: 'https://aistudio.google.com/apikey'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    description: 'Hundreds of models behind one key',
    keyUrl: 'https://openrouter.ai/keys'
  },
  {
    id: 'groq',
    name: 'Groq',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    description: 'Very fast open-model inference',
    keyUrl: 'https://console.groq.com/keys'
  },
  {
    id: 'mistral',
    name: 'Mistral',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    description: 'Mistral and Codestral models',
    keyUrl: 'https://console.mistral.ai/api-keys',
    includeUsage: false
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    description: 'DeepSeek chat and reasoner',
    keyUrl: 'https://platform.deepseek.com/api_keys'
  },
  {
    id: 'xai',
    name: 'xAI',
    protocol: 'openai',
    baseUrl: 'https://api.x.ai/v1',
    description: 'Grok models',
    keyUrl: 'https://console.x.ai'
  },
  {
    id: 'together',
    name: 'Together AI',
    protocol: 'openai',
    baseUrl: 'https://api.together.xyz/v1',
    description: 'Open models, serverless',
    keyUrl: 'https://api.together.ai/settings/api-keys'
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    protocol: 'openai',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    description: 'Open models, serverless',
    keyUrl: 'https://fireworks.ai/account/api-keys'
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    protocol: 'openai',
    baseUrl: 'https://api.cerebras.ai/v1',
    description: 'Wafer-scale fast inference',
    keyUrl: 'https://cloud.cerebras.ai'
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    protocol: 'openai',
    baseUrl: 'https://api.perplexity.ai',
    description: 'Sonar search-grounded models',
    keyUrl: 'https://www.perplexity.ai/settings/api',
    includeUsage: false
  },
  {
    id: 'ollama',
    name: 'Ollama',
    protocol: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    description: 'Local models on this machine',
    keyOptional: true
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    protocol: 'openai',
    baseUrl: 'http://localhost:1234/v1',
    description: 'Local models on this machine',
    keyOptional: true
  },
  {
    id: 'custom-openai',
    name: 'Custom (OpenAI-compatible)',
    protocol: 'openai',
    baseUrl: 'https://',
    description: 'Any endpoint exposing /chat/completions — vLLM, LiteLLM, Azure, llama.cpp, gateways…',
    keyOptional: true
  },
  {
    id: 'custom-anthropic',
    name: 'Custom (Anthropic-compatible)',
    protocol: 'anthropic',
    baseUrl: 'https://',
    description: 'Any endpoint exposing /v1/messages',
    keyOptional: true
  },
  {
    id: 'custom-gemini',
    name: 'Custom (Gemini-compatible)',
    protocol: 'gemini',
    baseUrl: 'https://',
    description: 'Any endpoint exposing :streamGenerateContent',
    keyOptional: true
  }
]

export const PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  openai: 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages',
  gemini: 'Google Gemini'
}
