export type DiffLine = { type: "add" | "del" | "ctx"; text: string; oldLine?: number; newLine?: number };
export type FileDiff = { path: string; additions: number; deletions: number; truncated: boolean; lines: DiffLine[] };

export type CodingEvent =
  | { type: "session"; sessionId: string; title: string; workspace: string }
  | { type: "user"; messageId: string }
  | { type: "delta"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_start"; name: string; args: string; target: string }
  | { type: "tool_delta"; name: string; target: string; chunk: string }
  | { type: "tool"; name: string; args: string; target: string; result: string; diffs?: FileDiff[] }
  | { type: "approval_request"; id: string; tool: string; target: string; description: string; kind?: "permission" | "handoff" | "question"; title?: string; confirmLabel?: string; cancelLabel?: string; question?: { question: string; header?: string; options?: { label?: string; description?: string }[]; multiSelect?: boolean } }
  | { type: "approval_cancelled"; id: string }
  | { type: "todo"; todos: Todo[] }
  | { type: "compact" }
  | { type: "auto_continue"; remaining: number; round: number }
  | { type: "mcp_changed" }
  | { type: "retry"; attempt: number; delayMs: number; message: string }
  | { type: "verify_nudge" }
  | { type: "doom_loop"; tool: string; count: number; stopped: boolean }
  | { type: "model"; model: string }
  | { type: "usage"; usage: { prompt_tokens: number; completion_tokens: number; elapsedMs?: number; contextTokens?: number } }
  | { type: "done"; messageId: string; text: string; model?: string; elapsedMs?: number }
  | { type: "error"; message: string; model?: string }
  // Sent every few seconds while a turn runs, so the UI can tell a slow step
  // apart from a dead connection instead of spinning forever.
  | { type: "heartbeat" }
  // Client-synthetic: the socket dropped or came back.
  | { type: "connection"; state: "open" | "closed" };

export type ActiveModel = {
  provider: string;
  providerName: string;
  model: string;
  configured: boolean;
  vision: boolean;
};

export type ApprovalRequest = Extract<CodingEvent, { type: "approval_request" }>;

export type Todo = { content: string; status: "pending" | "in_progress" | "completed" };

export type PermissionMode = "default" | "acceptAll" | "plan" | "pentest";

export type PermissionConfig = {
  version: 1;
  mode: PermissionMode;
  allow: string[];
  deny: string[];
  ask: string[];
  bashTimeoutMs: number;
  maxOutputChars: number;
  workspaceOnly: boolean;
};

export type SessionSummary = {
  id: string;
  workspace: string;
  title: string;
  updatedAt: string;
  messageCount: number;
};

export type StoredMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: unknown[];
};

export type StoredSession = {
  id: string;
  workspace: string;
  title: string;
  updatedAt: string;
  messages: StoredMessage[];
  todos: Todo[];
};

export type CustomCommand = { name: string; description: string; template: string; source: string };

export type McpServerInfo = {
  name: string;
  command: string;
  args: string[];
  url?: string | null;
  transport?: string;
  enabled?: boolean;
  hasAuth?: boolean;
  connected: boolean;
  error?: string;
  toolCount: number;
  tools: string[];
};

export type DiffResult = {
  isGit: boolean;
  stat: string;
  diff: string;
  untracked: string[];
};

export type CodingState = {
  workspace: string;
  branch?: string | null;
  permissions: PermissionConfig;
  permissionsPath: string;
  providers?: { groq: boolean; freeLlm: boolean; defaultModel: string; active?: string; configured?: Record<string, unknown> };
  model?: ActiveModel;
  effort?: string;
  tools?: string[];
  mcpServers?: number;
  sessions?: number;
};

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

export function apiBase(): string {
  return (process.env.FREECODE_API_URL || process.env.TUISEARCH_API_URL || "http://localhost:4876").replace(/\/$/, "");
}

export function websocketUrl(): string {
  return `${apiBase().replace(/^http/, "ws")}/ws`;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBase()}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    signal: init?.signal ?? AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text.slice(0, 300) || `HTTP ${response.status}` };
  }
  if (!response.ok) {
    const payload = data as { error?: string; reason?: string } | null;
    const message = payload?.error || payload?.reason || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data as T;
}

export function apiGet<T>(path: string): Promise<T> {
  return api<T>(path);
}

export function apiPost<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: "POST", body: JSON.stringify(body) });
}

export function apiPut<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: "PUT", body: JSON.stringify(body) });
}

type Listener = (event: CodingEvent) => void;

export class CodingClient {
  private socket: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private queue: string[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  // A connection that never opened must not be announced as lost.
  private everOpen = false;

  constructor(private readonly url: string) {}

  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  connect(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.closing) return Promise.reject(new Error("client closed"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(this.url);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("API connection timed out"));
      }, 8_000);
      socket.onopen = () => {
        clearTimeout(timer);
        this.socket = socket;
        this.everOpen = true;
        for (const message of this.queue.splice(0)) socket.send(message);
        settled = true;
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(new Error(`cannot connect to ${this.url}`));
        }
      };
      socket.onclose = () => {
        if (this.socket === socket) this.socket = null;
        if (this.closing) return;
        // A dropped socket used to leave the UI on "working" forever, with
        // later messages queued into nothing. Reconnect and say so.
        if (this.everOpen) this.emit({ type: "connection", state: "closed" });
        this.scheduleReconnect();
      };
      socket.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as CodingEvent;
          if (!parsed?.type) return;
          this.emit(parsed);
        } catch {
          return;
        }
      };
    });
  }

  send(message: Record<string, unknown>): void {
    const json = JSON.stringify(message);
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(json);
      return;
    }
    this.queue.push(json);
  }

  close(): void {
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socket?.close();
    this.socket = null;
  }

  private emit(event: CodingEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closing) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect()
        .then(() => this.emit({ type: "connection", state: "open" }))
        .catch(() => this.scheduleReconnect());
    }, 2_000);
  }
}
