import { loadConfig, saveConfig, configPath } from "./config";
import type { McpServerConfig } from "./config";
import { McpClient, ServerStatus, McpTool } from "./client";

export class McpManager {
  private clients = new Map<string, McpClient>();

  constructor(_configPath?: string) {}
  private configs = new Map<string, McpServerConfig>();
  private errors = new Map<string, string>();

  async connectAll(): Promise<void> {
    const cfg = await loadConfig();
    const entries = Object.entries(cfg.mcpServers ?? {});
    await Promise.all(entries.map(async ([name, c]) => {
      this.configs.set(name, c);
      const client = new McpClient(name, c);
      try {
        await client.connect();
        this.clients.set(name, client);
      } catch (err) {
        this.errors.set(name, (err as Error).message);
      }
    }));
  }

  async addServer(name: string, c: McpServerConfig): Promise<void> {
    const cfg = await loadConfig();
    cfg.mcpServers = cfg.mcpServers ?? {};
    cfg.mcpServers[name] = c;
    await saveConfig(cfg);
    this.configs.set(name, c);
    const client = new McpClient(name, c);
    try {
      await client.connect();
      this.clients.set(name, client);
      this.errors.delete(name);
    } catch (err) {
      this.errors.set(name, (err as Error).message);
      throw err;
    }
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
  }

  async testServer(name: string): Promise<{ ok: boolean; error?: string; tools?: number }> {
    const c = this.configs.get(name);
    if (!c) return { ok: false, error: "not configured" };
    const client = new McpClient(name + "-test", c);
    try {
      await client.connect(15000);
      const n = client.tools.length;
      client.close();
      return { ok: true, tools: n };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  listServers(): ServerStatus[] {
    const names = new Set([...this.configs.keys()]);
    // also include from config file in case not loaded
    return Array.from(names).map((name) => {
      const client = this.clients.get(name);
      const cfg = this.configs.get(name)!;
      return {
        name,
        config: cfg,
        connected: client?.connected ?? false,
        error: this.errors.get(name) ?? null,
        tools: client?.tools ?? [],
      };
    });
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

  getPath(): string { return configPath(); }
}

export const mcpManager = new McpManager("");
// config path resolved lazily via config module; store not needed here

export async function initMcp(): Promise<void> {
  await mcpManager.connectAll();
}
