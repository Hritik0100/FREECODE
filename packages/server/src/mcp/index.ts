import { rm } from "node:fs/promises";
import { loadConfig, saveConfig, configPath, storeToken, tokenFilePath, validateServerConfig, type McpServerConfig } from "./config";
import { McpClient, ServerStatus, McpTool } from "./client";

export class McpManager {
  private clients = new Map<string, McpClient>();
  private configs = new Map<string, McpServerConfig>();
  private errors = new Map<string, string>();
  private lastAttemptAt = new Map<string, number>();

  constructor(_configPath?: string) {}

  private statusOf(name: string): ServerStatus {
    const cfg = this.configs.get(name) ?? {};
    const client = this.clients.get(name);
    return {
      name,
      config: cfg,
      connected: client?.connected ?? false,
      error: this.errors.get(name) ?? null,
      tools: client?.tools ?? [],
      transport: cfg.url ? "http" : "stdio",
      url: cfg.url ?? null,
      enabled: cfg.enabled !== false,
      serverInfo: client?.serverInfo ?? undefined,
    };
  }

  private async connectOne(name: string, cfg: McpServerConfig, timeoutMs = 20_000): Promise<ServerStatus> {
    const old = this.clients.get(name);
    if (old) {
      old.close();
      this.clients.delete(name);
    }
    const client = new McpClient(name, cfg);
    this.lastAttemptAt.set(name, Date.now());
    try {
      await client.connect(timeoutMs);
      this.clients.set(name, client);
      this.errors.delete(name);
      return this.statusOf(name);
    } catch (err) {
      this.errors.set(name, (err as Error).message);
      try {
        client.close();
      } catch {}
      throw err;
    }
  }

  async connectAll(): Promise<void> {
    const cfg = await loadConfig();
    const entries = Object.entries(cfg.mcpServers ?? {});
    await Promise.all(
      entries.map(async ([name, c]) => {
        this.configs.set(name, c);
        if (c.enabled === false) return;
        try {
          await this.connectOne(name, c);
        } catch {
          // error recorded in this.errors; server stays listed as not connected
        }
      }),
    );
  }

  /**
   * Re-read the config file(s) and reconcile in-memory state: connect servers
   * added/changed on disk (e.g. edited by hand or another tool), drop removed
   * ones, close replaced clients. Safe to call on every list/state request.
   */
  async syncFromDisk(options: { connectNew?: boolean; timeoutMs?: number } = {}): Promise<ServerStatus[]> {
    const connectNew = options.connectNew ?? false;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const cfg = await loadConfig();
    const disk = cfg.mcpServers ?? {};
    for (const name of [...this.configs.keys()]) {
      if (!(name in disk)) {
        this.clients.get(name)?.close();
        this.clients.delete(name);
        this.configs.delete(name);
        this.errors.delete(name);
      }
    }
    const toConnect: [string, McpServerConfig][] = [];
    for (const [name, c] of Object.entries(disk)) {
      const prev = this.configs.get(name);
      const changed = !prev || JSON.stringify(prev) !== JSON.stringify(c);
      this.configs.set(name, c);
      if (changed) {
        if (connectNew && c.enabled !== false) {
          toConnect.push([name, c]);
        } else {
          this.clients.get(name)?.close();
          this.clients.delete(name);
          this.errors.delete(name);
        }
      }
    }
    if (toConnect.length) {
      await Promise.allSettled(toConnect.map(([name, c]) => this.connectOne(name, c, timeoutMs)));
    }
    return this.listServers();
  }

  async refreshFromDisk(): Promise<ServerStatus[]> {
    return this.syncFromDisk({ connectNew: true });
  }

  /**
   * Retry configured-but-disconnected servers (startup race, transient npx
   * failure). Attempts are throttled to once per 30s per server so listing
   * /mcps never hammers a dead endpoint.
   */
  async retryDisconnected(timeoutMs = 10_000): Promise<ServerStatus[]> {
    const now = Date.now();
    const jobs: Promise<unknown>[] = [];
    for (const [name, cfg] of this.configs) {
      if (cfg.enabled === false) continue;
      if (this.clients.get(name)?.connected) continue;
      if (now - (this.lastAttemptAt.get(name) ?? 0) < 30_000) continue;
      jobs.push(this.connectOne(name, cfg, timeoutMs).catch(() => undefined));
    }
    if (jobs.length) await Promise.allSettled(jobs);
    return this.listServers();
  }

  async addServer(name: string, c: McpServerConfig, timeoutMs = 20_000): Promise<ServerStatus> {
    const clean = validateServerConfig(name, c);
    const cfg = await loadConfig();
    cfg.mcpServers = cfg.mcpServers ?? {};
    cfg.mcpServers[name] = clean;
    await saveConfig(cfg);
    this.configs.set(name, clean);
    if (clean.enabled === false) {
      this.clients.get(name)?.close();
      this.clients.delete(name);
      this.errors.delete(name);
      return this.statusOf(name);
    }
    return this.connectOne(name, clean, timeoutMs);
  }

  /**
   * Add a remote (Streamable HTTP) MCP server. When a token is given it is
   * written to its own 0600 file and referenced from the config as
   * `Bearer {file:~/.config/freecode/coding/.<name>-token}` — the raw secret
   * never lands in mcp.json and is never printed by status output.
   */
  async addRemoteServer(
    name: string,
    url: string,
    token?: string,
    headers?: Record<string, string>,
    timeoutMs = 20_000,
  ): Promise<ServerStatus> {
    const finalHeaders: Record<string, string> = { ...(headers ?? {}) };
    const hasAuth = Object.keys(finalHeaders).some((k) => k.toLowerCase() === "authorization");
    if (token?.trim() && !hasAuth) {
      finalHeaders.Authorization = await storeToken(name, token.trim());
    }
    return this.addServer(name, { url, headers: Object.keys(finalHeaders).length ? finalHeaders : undefined, transport: "http" }, timeoutMs);
  }

  async removeServer(name: string): Promise<void> {
    const cfg = await loadConfig();
    if (cfg.mcpServers) delete cfg.mcpServers[name];
    await saveConfig(cfg);
    const client = this.clients.get(name);
    if (client) client.close();
    this.clients.delete(name);
    this.configs.delete(name);
    this.errors.delete(name);
    await rm(tokenFilePath(name), { force: true }).catch(() => undefined);
  }

  async testServer(name: string): Promise<{ ok: boolean; error?: string; tools?: number; toolNames?: string[] }> {
    let c = this.configs.get(name);
    if (!c) {
      await this.syncFromDisk({ connectNew: false }).catch(() => undefined);
      c = this.configs.get(name);
    }
    if (!c) return { ok: false, error: "not configured" };
    if (c.enabled === false) return { ok: false, error: "disabled" };
    const client = new McpClient(name + "-test", c);
    try {
      await client.connect(20_000);
      const toolNames = client.tools.map((t) => t.name);
      client.close();
      if (!this.clients.get(name)?.connected) {
        try {
          await this.connectOne(name, c);
        } catch {
          // test proved the endpoint works; main connect error stays visible in /mcps
        }
      }
      return { ok: true, tools: toolNames.length, toolNames };
    } catch (err) {
      client.close();
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Connect on demand (e.g. first tool call after a restart race). */
  async ensureConnected(name: string): Promise<boolean> {
    if (this.clients.get(name)?.connected) return true;
    const c = this.configs.get(name);
    if (!c || c.enabled === false) return false;
    try {
      await this.connectOne(name, c);
      return true;
    } catch {
      return false;
    }
  }

  getServer(name: string): ServerStatus | undefined {
    return this.configs.has(name) ? this.statusOf(name) : undefined;
  }

  listServers(): ServerStatus[] {
    return Array.from(this.configs.keys()).map((name) => this.statusOf(name));
  }

  getTools(): { server: string; tool: McpTool }[] {
    const out: { server: string; tool: McpTool }[] = [];
    for (const [name, client] of this.clients) {
      if (!client.connected) continue;
      for (const t of client.tools) out.push({ server: name, tool: t });
    }
    return out;
  }

  async callTool(server: string, tool: string, args: any): Promise<any> {
    const client = this.clients.get(server);
    if (!client || !client.connected) throw new Error(`MCP server "${server}" is not connected`);
    return client.callTool(tool, args);
  }

  closeAll(): void {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
  }

  getPath(): string {
    return configPath();
  }
}

export const mcpManager = new McpManager("");

export async function initMcp(): Promise<void> {
  await mcpManager.connectAll();
}
