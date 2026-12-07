/** Prior conversational turns only; instructions and runtime tools never belong here. */
export interface ConversationTurn { role: "user" | "assistant"; content: string }

export interface LLMImagePart {
  dataUrl: string;
  mimeType: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface ToolMessageTurn {
  role: "assistant" | "tool";
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface LLMRequest {
  prompt: string;
  systemPrompt?: string;
  jsonMode?: boolean;
  history?: ConversationTurn[];
  images?: LLMImagePart[];
  /** Dynamically injected ONLY for verified admins in opt-in NL-moderation groups; omitted otherwise. */
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  toolMessages?: ToolMessageTurn[];
}

export interface StreamHooks {
  onDelta: (delta: string) => Promise<void> | void;
  signal?: AbortSignal;
}

export interface StreamResult {
  emittedChars: number;
  streamed: boolean;
  ttftMs?: number;
  reasoningPresent?: boolean;
  attempts?: number;
  toolCalls?: ToolCall[];
  finishReason?: string;
}

export interface ToolCompletionResult {
  text: string;
  toolCalls: ToolCall[];
  finishReason?: string;
}

export interface LLMProvider {
  complete(request: LLMRequest): Promise<string>;
  completeWithTools?(request: LLMRequest, signal?: AbortSignal): Promise<ToolCompletionResult>;
  stream?(request: LLMRequest, hooks: StreamHooks): Promise<StreamResult>;
}
export type APIFormat = "chat/completions" | "responses" | "messages";

export interface ProviderConfig {
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  LLM_BASE_URL?: string;
  LLM_API_FORMAT?: string;
  /** Required technical output ceiling for the messages API, not a token-saving budget. */
  LLM_MESSAGES_MAX_TOKENS?: string;
  /** Optional pre-first-byte timeout (ms) on early streaming attempts to fail over stalled upstream slots fast. */
  LLM_FIRST_BYTE_TIMEOUT_MS?: string;
  /** Optional OpenAI-compatible reasoning_effort ('none' | 'minimal' | 'low' | 'medium' | 'high'). */
  LLM_REASONING_EFFORT?: string;
}
