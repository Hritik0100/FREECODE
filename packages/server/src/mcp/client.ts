import { spawn, ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { expandConfigSecrets, type McpServerConfig } from "./config";

export type McpTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type McpTransport = "stdio" | "http";

export type ServerStatus = {
  name: string;
  config: McpServerConfig;
  connected: boolean;
  error: string | null;
  tools: McpTool[];
  transport: McpTransport;
  url: string | null;
  enabled: boolean;
  serverInfo?: unknown;
};

type Pending = {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];
const CLIENT_INFO = { name: "freecode", version: "1.0.6" };
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

function summarizeBody(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (/^(<!doctype|<html[\s>])/i.test(clean)) return "gateway HTML error page (provider overloaded or slow)";
  return clean.slice(0, 240);
}

function parseSseMessage(text: string, expectId: number): any {
  const events: string[] = [];
  let current: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      current.push(line.slice(5).trim());
    } else if (line.trim() === "" && current.length) {
      events.push(current.join("\n"));
      current = [];
    }
  }
  if (current.length) events.push(current.join("\n"));
  let fallback: any = null;
  for (const raw of events) {
    try {
      const msg = JSON.parse(raw);
      if (msg?.id === expectId) return msg;
      if (msg?.id == null && !fallback) fallback = msg;
    } catch {
      // not JSON — ignore the event
    }
  }
  if (fallback) return fallback;
  throw new Error(`MCP stream ended without a reply (id ${expectId})`);
}

export class McpClient {
  private proc: ChildProcess | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private httpSessionId: string | null = null;
  private stderrTail = "";
  public tools: McpTool[] = [];
  public serverInfo: any = null;
  public error: string | null = null;
  public connected = false;
  /** Secrets expanded once at construction (file/env templates). */
  public readonly config: McpServerConfig;

  constructor(
    public name: string,
    config: McpServerConfig,
  ) {
    this.config = expandConfigSecrets(config);
  }

  get transport(): McpTransport {
    return this.config.url ? "http" : "stdio";
  }

  async connect(timeoutMs = 20_000): Promise<void> {
    if (this.config.url) return this.connectHttp(timeoutMs);
    return this.connectStdio(timeoutMs);
  }

  // ---------- stdio transport ----------

  private connectStdio(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let proc: ChildProcess;
      try {
        proc = spawn(this.config.command as string, this.config.args ?? [], {
          env: { ...process.env, ...(this.config.env ?? {}) },
          stdio: ["pipe", "pipe", "pipe"],
          // npx/uvx are .cmd shims on Windows; spawning them needs a shell.
          shell: process.platform === "win32",
          windowsHide: true,
        });
      } catch (err) {
        this.error = (err as Error).message;
        reject(err as Error);
        return;
      }
      this.proc = proc;
      this.stderrTail = "";

      const rl = createInterface({ input: proc.stdout as any }) as any;
      this.rl = rl;
      rl.on("line", (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg && msg.id != null && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      });

      (proc.stderr as any)?.on("data", (d: unknown) => {
        this.stderrTail = (this.stderrTail + String(d)).slice(-2000);
      });

      let settled = false;
      (proc as any).on("error", (err: Error) => {
        this.error = err.message;
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      (proc as any).on("exit", (code: number | null) => {
        this.connected = false;
        const detail = this.stderrTail.trim().split("\n").slice(-2).join(" | ");
        const message = `MCP process exited (${code})${detail ? `: ${detail}` : ""}`;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error(message));
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          this.error = message;
          reject(new Error(message));
        }
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.error = "connect timeout";
        try {
          proc.kill();
        } catch {}
        reject(new Error(`connect timeout after ${Math.round(timeoutMs / 1000)}s${this.stderrTail.trim() ? `: ${this.stderrTail.trim().split("\n").slice(-2).join(" | ")}` : ""}`));
      }, timeoutMs);

      const finish = (err?: Error) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (err) {
          this.error = err.message;
          try {
            proc.kill();
          } catch {}
          reject(err);
        } else {
          resolve();
        }
      };

      this.requestStdio(
        "initialize",
        { protocolVersion: PROTOCOL_VERSIONS[1], capabilities: {}, clientInfo: CLIENT_INFO },
        timeoutMs,
      )
        .then((res) => {
          this.serverInfo = res;
          this.notifyStdio("notifications/initialized", {});
          return this.listToolsStdio(timeoutMs);
        })
        .then((tools) => {
          this.tools = tools;
          this.connected = true;
          finish();
        })
        .catch((err) => finish(err as Error));
    });
  }

  private requestStdio(method: string, params: any, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<any> {
    const id = this.nextId++;
    const msg = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin) {
        reject(new Error("not connected"));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify(msg) + "\n");
    });
  }

  private notifyStdio(method: string, params: any): void {
    if (!this.proc || !this.proc.stdin) return;
    const msg = { jsonrpc: "2.0", method, params };
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  private async listToolsStdio(timeoutMs: number): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res: any = await this.requestStdio("tools/list", cursor ? { cursor } : {}, timeoutMs);
      if (Array.isArray(res?.tools)) tools.push(...res.tools);
      cursor = typeof res?.nextCursor === "string" ? res.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  // ---------- Streamable HTTP transport ----------

  private async httpPost(payload: Record<string, unknown>, expectId: number | null, timeoutMs: number): Promise<any> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.config.headers ?? {}),
    };
    if (this.httpSessionId) headers["Mcp-Session-Id"] = this.httpSessionId;
    let res: Response;
    try {
      res = await fetch(this.config.url as string, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.max(timeoutMs, 1_000)),
      });
    } catch (err) {
      throw new Error(`MCP HTTP request failed: ${(err as Error).message}`);
    }
    const session = res.headers.get("mcp-session-id");
    if (session) this.httpSessionId = session;
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      throw new Error(`MCP HTTP ${res.status} from ${this.config.url}: ${summarizeBody(text) || res.statusText}`);
    }
    if (expectId === null) return null;
    const contentType = res.headers.get("content-type") ?? "";
    let msg: any;
    if (contentType.includes("text/event-stream")) {
      msg = parseSseMessage(text, expectId);
    } else {
      msg = JSON.parse(text || "{}");
      if (Array.isArray(msg)) msg = msg.find((m) => m?.id === expectId) ?? msg[0];
    }
    if (msg?.error) throw new Error(msg.error.message ?? JSON.stringify(msg.error));
    return msg?.result;
  }

  private httpRequest(method: string, params: any, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<any> {
    const id = this.nextId++;
    return this.httpPost({ jsonrpc: "2.0", id, method, params }, id, timeoutMs);
  }

  private httpNotify(method: string, params: any): void {
    void this.httpPost({ jsonrpc: "2.0", method, params }, null, 10_000).catch(() => undefined);
  }

  private async listToolsHttp(timeoutMs: number): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res: any = await this.httpRequest("tools/list", cursor ? { cursor } : {}, timeoutMs);
      if (Array.isArray(res?.tools)) tools.push(...res.tools);
      cursor = typeof res?.nextCursor === "string" ? res.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  private async connectHttp(timeoutMs: number): Promise<void> {
    let lastErr: Error | null = null;
    for (const version of PROTOCOL_VERSIONS) {
      try {
        const res = await this.httpRequest(
          "initialize",
          { protocolVersion: version, capabilities: {}, clientInfo: CLIENT_INFO },
          timeoutMs,
        );
        this.serverInfo = res;
        this.httpNotify("notifications/initialized", {});
        this.tools = await this.listToolsHttp(timeoutMs);
        this.connected = true;
        this.error = null;
        return;
      } catch (err) {
        lastErr = err as Error;
        this.httpSessionId = null;
      }
    }
    this.error = lastErr?.message ?? "connect failed";
    throw lastErr ?? new Error("connect failed");
  }

  // ---------- shared API ----------

  async callTool(name: string, args: any): Promise<any> {
    if (!this.connected) throw new Error(`MCP server "${this.name}" is not connected`);
    if (this.transport === "http") {
      return this.httpRequest("tools/call", { name, arguments: args ?? {} });
    }
    return this.requestStdio("tools/call", { name, arguments: args ?? {} });
  }

  close(): void {
    if (this.transport === "stdio") {
      try {
        this.proc?.kill();
      } catch {}
    }
    this.proc = null;
    this.connected = false;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}
