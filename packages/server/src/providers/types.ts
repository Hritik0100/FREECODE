export type ToolSpec = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type ToolCall = { id: string; name: string; arguments: string };

export type ImageAttachment = { name: string; dataUrl: string };

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  name?: string;
  images?: ImageAttachment[];
};

export type StreamEvent =
  | { type: "text"; text: string }
  /** Live reasoning/thinking text — display only, never stored in history (token cost). */
  | { type: "reasoning"; text: string }
  | { type: "tool_calls"; tool_calls: ToolCall[] }
  | { type: "usage"; usage: { prompt_tokens?: number; completion_tokens?: number } }
  | { type: "model"; model: string }
  /** Transient gateway/provider failure — automatically retrying after delayMs. */
  | { type: "retry"; attempt: number; delayMs: number; message: string };

/** How much reasoning a model should spend, when the provider supports it. */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

export type ChatOptions = {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  signal?: AbortSignal;
  model?: string;
  maxCompletionTokens?: number;
  effort?: ReasoningEffort;
};

export type ProviderApi = "openai" | "anthropic";

export type ProviderBackend = {
  id: string;
  api: ProviderApi;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxCompletionTokens: number;
  effort?: ReasoningEffort;
};
