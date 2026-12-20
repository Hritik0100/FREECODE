import { spawn, ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { McpServerConfig } from "./config";

export type McpTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type ServerStatus = {
  name: string;
  config: McpServerConfig;
  connected: boolean;
  error: string | null;
  tools: McpTool[];
};

export class McpClient {
  private proc: ChildProcess | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  public tools: McpTool[] = [];
  public serverInfo: any = null;
  public error: string | null = null;
  public connected = false;

  constructor(public name: string, public config: McpServerConfig) {}

  async connect(timeoutMs = 20000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let proc: ChildProcess;
      try {
        proc = spawn(this.config.command, this.config.args ?? [], {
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

      const rl = createInterface({ input: proc.stdout as any }) as any;
      this.rl = rl;
      rl.on("line", (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: any;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (msg && msg.id != null && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      });

      let stderrBuf = "";
      (proc.stderr as any)?.on("data", (d: unknown) => { stderrBuf += String(d); });

      (proc as any).on("error", (err: Error) => {
        this.error = err.message;
        reject(err);
      });
      (proc as any).on("exit", (code: number | null) => {
        this.connected = false;
        for (const p of this.pending.values()) p.reject(new Error(`process exited (${code})`));
        this.pending.clear();
      });

      const timer = setTimeout(() => {
        this.error = "connect timeout";
        try { proc.kill(); } catch {}
        reject(new Error("connect timeout"));
      }, timeoutMs);

      const finish = (err?: Error) => {
        clearTimeout(timer);
        if (err) {
          this.error = err.message;
          try { proc.kill(); } catch {}
          reject(err);
        } else {
          resolve();
        }
      };

      this.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "freecode", version: "1.0.0" },
      })
        .then((res) => {
          this.serverInfo = res;
          this.notify("notifications/initialized", {});
          return this.request("tools/list", {});
        })
        .then((res: any) => {
          this.tools = Array.isArray(res?.tools) ? res.tools : [];
          this.connected = true;
          finish();
        })
        .catch((err) => finish(err as Error));
    });
  }

  private request(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    const msg = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin) {
        reject(new Error("not connected"));
        return;
      }
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify(msg) + "\n");
    });
  }

  private notify(method: string, params: any): void {
    if (!this.proc || !this.proc.stdin) return;
    const msg = { jsonrpc: "2.0", method, params };
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  async callTool(name: string, args: any): Promise<any> {
    if (!this.connected) throw new Error(`MCP server "${this.name}" is not connected`);
    return this.request("tools/call", { name, arguments: args ?? {} });
  }

  close(): void {
    try { this.proc?.kill(); } catch {}
    this.proc = null;
    this.connected = false;
  }
}
