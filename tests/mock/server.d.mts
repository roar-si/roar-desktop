export declare const KEYS: { openai: string; anthropic: string; gemini: string }

export interface LoggedRequest {
  protocol: 'openai' | 'anthropic' | 'gemini'
  body: Record<string, any>
  headers: Record<string, string | string[] | undefined>
  model?: string
}

export interface MockServer {
  log: LoggedRequest[]
  urls: { openai: string; anthropic: string; gemini: string; web: string }
  close(): Promise<void>
}

export declare function startMockServer(): Promise<MockServer>
