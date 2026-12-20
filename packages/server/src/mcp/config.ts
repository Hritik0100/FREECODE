import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";

export type McpServerConfig = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
};

export type McpConfig = {
  mcpServers: Record<string, McpServerConfig>;
};

const LEGACY_CONFIG_DIR = join(homedir(), ".tuisearch");
const CONFIG_DIR =
  existsSync(join(homedir(), ".freecode")) || !existsSync(LEGACY_CONFIG_DIR)
    ? join(homedir(), ".freecode")
    : LEGACY_CONFIG_DIR;
const CONFIG_FILE = join(CONFIG_DIR, "mcp.json");

export function configPath(): string {
  return CONFIG_FILE;
}

const DEFAULT_CONFIG: McpConfig = {
  mcpServers: {
    "chrome-devtools": {
      command: "npx",
      args: ["chrome-devtools-mcp@latest"],
    },
  },
};

export async function loadConfig(): Promise<McpConfig> {
  try {
    const raw = await readFile(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw) as McpConfig;
    if (!parsed || typeof parsed !== "object" || !parsed.mcpServers) {
      return { mcpServers: {} };
    }
    return parsed;
  } catch {
    await mkdir(CONFIG_DIR, { recursive: true });
    await writeFile(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
    return DEFAULT_CONFIG;
  }
}

export async function saveConfig(cfg: McpConfig): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
}
