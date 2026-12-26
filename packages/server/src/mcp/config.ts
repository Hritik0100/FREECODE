import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";

/**
 * MCP server config. Two transports:
 *  - stdio:  { command, args[], env? }              (local process, JSON-RPC over stdin/stdout)
 *  - http:   { url, headers? }                      (remote Streamable HTTP MCP endpoint)
 *
 * Canonical file: ~/.config/freecode/coding/mcp.json (same folder as providers.json).
 * Legacy files (~/.freecode/mcp.json, ~/.tuisearch/mcp.json,
 * ~/.config/tuisearch/mcp.json, ~/.config/tuisearch/coding/mcp.json) are merged
 * underneath it so existing setups keep working. Override with
 * FREECODE_MCP_CONFIG / TUISEARCH_MCP_CONFIG.
 *
 * Secrets: never store raw tokens in mcp.json when possible. Header values may
 * contain templates expanded at connect time:
 *   "Bearer {file:~/.config/freecode/coding/.forge-mcp-token}"
 *   "Bearer {env:MY_MCP_TOKEN}"
 */
export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  transport?: "stdio" | "http" | "streamable-http";
  enabled?: boolean;
};

export type McpConfig = {
  mcpServers: Record<string, McpServerConfig>;
};

export function canonicalConfigDir(): string {
  return join(homedir(), ".config", "freecode", "coding");
}

export function configPath(): string {
  const override = process.env.FREECODE_MCP_CONFIG || process.env.TUISEARCH_MCP_CONFIG || "";
  if (override.trim()) return override.trim();
  return join(canonicalConfigDir(), "mcp.json");
}

function candidatePaths(): string[] {
  const home = homedir();
  const all = [
    join(home, ".config", "tuisearch", "coding", "mcp.json"),
    join(home, ".config", "tuisearch", "mcp.json"),
    join(home, ".tuisearch", "mcp.json"),
    join(home, ".freecode", "mcp.json"),
    configPath(),
  ];
  return [...new Set(all)];
}

const DEFAULT_CONFIG: McpConfig = {
  mcpServers: {
    "chrome-devtools": {
      command: "npx",
      args: ["chrome-devtools-mcp@latest"],
    },
  },
};

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function validateServerConfig(name: string, cfg: McpServerConfig): McpServerConfig {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || name.includes("__")) {
    throw new Error(`invalid MCP server name "${name}" — use letters, numbers, hyphens, underscores (no "__")`);
  }
  const clean: McpServerConfig = {};
  const url = typeof cfg.url === "string" ? cfg.url.trim() : "";
  const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`MCP server "${name}": invalid url "${url}"`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`MCP server "${name}": url must start with http:// or https://`);
    }
    clean.url = parsed.toString();
    clean.transport = "http";
    const headers = stringRecord(cfg.headers);
    if (headers) clean.headers = headers;
  } else if (command) {
    clean.command = command;
    clean.transport = "stdio";
    if (Array.isArray(cfg.args)) clean.args = cfg.args.map((a) => String(a));
    const env = stringRecord(cfg.env);
    if (env) clean.env = env;
  } else {
    throw new Error(`MCP server "${name}" needs either a url (remote HTTP MCP) or a command (local stdio MCP)`);
  }
  if (typeof cfg.enabled === "boolean") clean.enabled = cfg.enabled;
  return clean;
}

export async function loadConfig(): Promise<McpConfig> {
  const paths = candidatePaths();
  const existing = paths.filter((p) => existsSync(p));
  if (!existing.length) {
    const file = configPath();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8").catch(() => undefined);
    return structuredClone(DEFAULT_CONFIG);
  }
  const merged: Record<string, McpServerConfig> = {};
  for (const path of existing) {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as McpConfig;
      for (const [name, cfg] of Object.entries(parsed?.mcpServers ?? {})) {
        if (cfg && typeof cfg === "object") {
          try {
            merged[name] = validateServerConfig(name, cfg as McpServerConfig);
          } catch {
            // skip malformed entries instead of breaking every other server
          }
        }
      }
    } catch {
      // unreadable/invalid file: ignore it, other candidates may still load
    }
  }
  return { mcpServers: merged };
}

export async function saveConfig(cfg: McpConfig): Promise<void> {
  const file = configPath();
  await mkdir(dirname(file), { recursive: true });
  const text = JSON.stringify(cfg, null, 2) + "\n";
  try {
    await writeFile(file, text, { encoding: "utf8", mode: 0o600 });
  } catch {
    await writeFile(file, text, "utf8");
  }
}

/** Expand `{file:path}` and `{env:NAME}` templates in a header/env value. */
export function expandSecretRefs(value: string): string {
  let out = value;
  out = out.replace(/\{file:([^}]+)\}/g, (_match, raw: string) => {
    try {
      const path = raw.trim();
      const abs = path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
      return readFileSync(abs, "utf8").trim();
    } catch {
      return "";
    }
  });
  out = out.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? "");
  return out;
}

export function expandConfigSecrets(cfg: McpServerConfig): McpServerConfig {
  const out: McpServerConfig = { ...cfg };
  if (cfg.headers) {
    out.headers = Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, expandSecretRefs(v)]));
  }
  if (cfg.env) {
    out.env = Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, expandSecretRefs(v)]));
  }
  return out;
}

export function tokenFilePath(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9_-]/g, "-");
  return join(canonicalConfigDir(), `.${safe}-token`);
}

/** Store a bearer token in its own 0600 file; returns an Authorization header template. */
export async function storeToken(name: string, token: string): Promise<string> {
  const dir = canonicalConfigDir();
  await mkdir(dir, { recursive: true });
  const file = tokenFilePath(name);
  try {
    await writeFile(file, token.trim() + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    await writeFile(file, token.trim() + "\n", "utf8");
  }
  const safe = name.replace(/[^A-Za-z0-9_-]/g, "-");
  return `Bearer {file:~/.config/freecode/coding/.${safe}-token}`;
}
