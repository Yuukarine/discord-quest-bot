export interface LLMRequest { prompt: string; systemPrompt?: string; jsonMode?: boolean; maxTokens?: number; timeoutMs?: number }
export interface LLMResponse { content: string }
export interface LLMProvider { complete(request: LLMRequest): Promise<LLMResponse> }
