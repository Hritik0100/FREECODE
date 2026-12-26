import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { access, mkdir, readFile, writeFile, readdir, stat } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { config as appConfig } from "../config";
import type { ChatMessage } from "../providers/groq";
import type { CodingTodo } from "./tools";

export type TurnFile = { path: string; before: string | null; after: string | null };

export type TurnSnapshot = {
  at: string;
  startIndex: number;
  messages: ChatMessage[];
  files: TurnFile[];
};

export type CodingSession = {
  id: string;
  workspace: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  todos: CodingTodo[];
  undo?: TurnSnapshot[];
  redo?: TurnSnapshot[];
};

export type SessionSummary = {
  id: string;
  workspace: string;
  title: string;
  updatedAt: string;
  messageCount: number;
};

function sessionsRoot(): string {
  return appConfig.codingSessionsDir || join(homedir(), ".config", "freecode", "coding", "sessions");
}

function bucket(workspace: string): string {
  const hash = createHash("sha256").update(resolve(workspace)).digest("hex").slice(0, 16);
  return join(sessionsRoot(), hash);
}

// --- SQLite session store (bun:sqlite, WAL) ---------------------------------
// One sessions.db under the sessions root replaces the old per-session JSON
// files (OpenCode-style). Legacy JSON buckets are imported once, on first
// open, when the table is empty; the old files are left untouched on disk.

let db: Database | null = null;
let migrated = false;

function openDb(): Database {
  if (db) return db;
  const root = sessionsRoot();
  mkdirSync(root, { recursive: true });
  db = new Database(join(root, "sessions.db"), { create: true });
  db.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sessions(workspace TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(workspace, id)); CREATE INDEX IF NOT EXISTS idx_sessions_ws ON sessions(workspace, updated_at DESC);",
  );
  return db;
}

/** One-time cleanup: strip embedded image payloads from legacy stored sessions (pre-strip era rows can be tens of MB each). */
async function stripStoredImagesOnce(database: Database): Promise<void> {
  try {
    database.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)");
    if (database.query("SELECT v FROM meta WHERE k = 'images_stripped'").get()) return;
    const rows = database
      .query("SELECT workspace, id, data FROM sessions WHERE data LIKE '%data:image%'")
      .all() as { workspace: string; id: string; data: string }[];
    const update = database.prepare("UPDATE sessions SET data = ? WHERE workspace = ? AND id = ?");
    for (const row of rows) {
      try {
        const session = JSON.parse(row.data) as CodingSession;
        update.run(stripImagesForStorage(session), row.workspace, row.id);
      } catch {
        // skip corrupt row
      }
    }
    database.query("INSERT OR REPLACE INTO meta(k, v) VALUES('images_stripped', '1')").run();
  } catch {
    // cleanup is best-effort; storage keeps working regardless
  }
}

async function migrateJsonSessions(): Promise<void> {
  if (migrated) return;
  migrated = true;
  const database = openDb();
  await stripStoredImagesOnce(database);
  const count = database.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
  if (count.n > 0) return;
  const root = sessionsRoot();
  const insert = database.prepare("INSERT OR IGNORE INTO sessions(workspace, id, data, updated_at) VALUES (?, ?, ?, ?)");
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const dir = join(root, name);
    const st = await stat(dir).catch(() => null);
    if (!st?.isDirectory()) continue;
    for (const file of await readdir(dir).catch(() => [] as string[])) {
      if (!file.endsWith(".json")) continue;
      try {
        const data = JSON.parse(await readFile(join(dir, file), "utf8")) as CodingSession;
        if (data?.id && data?.workspace && Array.isArray(data.messages)) {
          insert.run(resolve(data.workspace), String(data.id), JSON.stringify(data), String(data.updatedAt ?? ""));
        }
      } catch {
        // skip unparseable legacy file
      }
    }
  }
}

export function newSessionId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 16);
}

/** Redact obvious secrets (bearer tokens, API keys) from a session title. */
export function sanitizeSessionTitle(title: string): string {
  return title
    .replace(/\bBearer\s+\S+/gi, "Bearer •••")
    .replace(/\b(?:fgmc|fgp|sk|pk|ghp|gho|AKIA)[-_A-Za-z0-9]{8,}\b/g, "•••")
    .replace(/\b(?:token|api[_-]?key|secret|password)\s*[:=]\s*\S+/gi, (_m, k: string) => `${k} •••`)
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "•••");
}

export async function createSession(workspace: string, title: string): Promise<CodingSession> {
  const now = new Date().toISOString();
  return { id: newSessionId(), workspace: resolve(workspace), title: sanitizeSessionTitle(title).slice(0, 80), createdAt: now, updatedAt: now, messages: [], todos: [] };
}

export async function loadSession(workspace: string, id: string): Promise<CodingSession | null> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  try {
    await migrateJsonSessions();
    const row = openDb()
      .query("SELECT data FROM sessions WHERE workspace = ? AND id = ?")
      .get(resolve(workspace), id) as { data: string } | null;
    if (!row) return null;
    const data = JSON.parse(row.data) as CodingSession;
    if (!data?.id || !Array.isArray(data.messages)) return null;
    data.todos = Array.isArray(data.todos) ? data.todos : [];
    data.undo = Array.isArray(data.undo) ? data.undo : [];
    data.redo = Array.isArray(data.redo) ? data.redo : [];
    return data;
  } catch {
    return null;
  }
}

/**
 * Serialize a session for storage WITHOUT attached-image payloads: the user's
 * message already carries an "[Attached images: names]" note, and the base64
 * dataUrls would bloat every save/load/context pass for zero ongoing value
 * (the image was seen in its own turn; files live on disk).
 */
export function stripImagesForStorage(session: CodingSession): string {
  const hasImages = session.messages.some((m) => m.images?.length);
  if (!hasImages) return JSON.stringify(session);
  return JSON.stringify({
    ...session,
    messages: session.messages.map(({ images, ...m }) => (images?.length ? m : { ...m, images })),
  });
}

export async function saveSession(session: CodingSession): Promise<void> {
  await migrateJsonSessions();
  session.updatedAt = new Date().toISOString();
  openDb()
    .prepare(
      "INSERT INTO sessions(workspace, id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(workspace, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
    )
    .run(resolve(session.workspace), session.id, stripImagesForStorage(session), session.updatedAt);
}

export async function listSessions(workspace: string): Promise<SessionSummary[]> {
  try {
    await migrateJsonSessions();
    const rows = openDb()
      .query("SELECT data, updated_at FROM sessions WHERE workspace = ? ORDER BY updated_at DESC LIMIT 30")
      .all(resolve(workspace)) as { data: string; updated_at: string }[];
    const summaries: SessionSummary[] = [];
    for (const row of rows) {
      try {
        const s = JSON.parse(row.data) as CodingSession;
        if (!s?.id || !Array.isArray(s.messages)) continue;
        summaries.push({ id: s.id, workspace: s.workspace, title: s.title, updatedAt: s.updatedAt || row.updated_at, messageCount: s.messages.length });
      } catch {
        // skip corrupt row
      }
    }
    return summaries;
  } catch {
    return [];
  }
}

/** Copy a session (optionally truncated at a message index) into a new branch session. */
export async function forkSession(workspace: string, id: string, upToIndex?: number): Promise<CodingSession | null> {
  const src = await loadSession(workspace, id);
  if (!src) return null;
  const end =
    typeof upToIndex === "number" && Number.isFinite(upToIndex)
      ? Math.max(0, Math.min(Math.floor(upToIndex), src.messages.length))
      : src.messages.length;
  const now = new Date().toISOString();
  const fork: CodingSession = {
    ...src,
    id: newSessionId(),
    title: `${src.title || "session"} (fork)`,
    messages: src.messages.slice(0, end),
    todos: [...src.todos],
    undo: [],
    redo: [],
    createdAt: now,
    updatedAt: now,
  };
  await saveSession(fork);
  return fork;
}

export type CustomCommand = { name: string; description: string; template: string; source: string };

/**
 * User-defined slash commands (OpenCode-style): markdown files in
 * <workspace>/.freecode/commands/*.md (legacy .tuisearch/commands also read)
 * and ~/.config/freecode/coding/commands/*.md.
 * Filename is the command name; optional `description:` frontmatter; body is the
 * prompt template ($ARGUMENTS / $1..$9 substituted client-side).
 */
export async function loadCustomCommands(workspace: string): Promise<CustomCommand[]> {
  const dirs = [
    { dir: join(resolve(workspace), ".freecode", "commands"), source: "workspace" },
    { dir: join(resolve(workspace), ".tuisearch", "commands"), source: "workspace" },
    { dir: join(homedir(), ".config", "freecode", "coding", "commands"), source: "global" },
  ];
  const out: CustomCommand[] = [];
  const seen = new Set<string>();
  for (const { dir, source } of dirs) {
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const file of files.filter((f) => f.toLowerCase().endsWith(".md")).sort()) {
      const name = file.replace(/\.md$/i, "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const raw = await readFile(join(dir, file), "utf8").catch(() => "");
      if (!raw.trim()) continue;
      let description = "";
      let template = raw.trim();
      const fm = template.match(/^---\n([\s\S]*?)\n---\n?/);
      if (fm) {
        const descLine = fm[1].split("\n").find((l) => /^description\s*:/i.test(l));
        if (descLine) description = descLine.slice(descLine.indexOf(":") + 1).trim();
        template = template.slice(fm[0].length).trim();
      }
      if (!description) {
        const heading = template.split("\n").find((l) => l.trim()) ?? "";
        description = heading.replace(/^#+\s*/, "").slice(0, 80);
      }
      out.push({ name, description, template: template.slice(0, 8000), source });
    }
  }
  return out;
}

export async function deleteSession(workspace: string, id: string): Promise<void> {
  try {
    await migrateJsonSessions();
    openDb().query("DELETE FROM sessions WHERE workspace = ? AND id = ?").run(resolve(workspace), id);
  } catch {
    // best-effort: nothing else to clean up in the SQL store
  }
}

export type WorkspaceSummary = { path: string; name: string; sessions: number; updatedAt: string };

/** Workspaces that have at least one saved session, newest first. */
export async function listWorkspaces(): Promise<WorkspaceSummary[]> {
  try {
    await migrateJsonSessions();
    const rows = openDb()
      .query("SELECT workspace, COUNT(*) AS sessions, MAX(updated_at) AS updated_at FROM sessions GROUP BY workspace ORDER BY updated_at DESC")
      .all() as { workspace: string; sessions: number; updated_at: string }[];
    const out: WorkspaceSummary[] = [];
    for (const row of rows) {
      const path = resolve(row.workspace);
      // Test runs and one-off sandboxes live under the OS temp dir; they are
      // not real workspaces a user wants to switch back to.
      if (path.startsWith(tmpdir()) || path.startsWith("/tmp/")) continue;
      out.push({ path, name: basename(path) || path, sessions: Number(row.sessions) || 0, updatedAt: row.updated_at || "" });
      if (out.length >= 20) break;
    }
    return out;
  } catch {
    return [];
  }
}

export type ProjectContext = {
  workspace: string;
  projectName: string;
  instructions: { file: string; content: string }[];
  tree: string;
  scripts: string;
  dependencies: string;
  readme: string;
  gitStatus: string;
};

const cache = new Map<string, { at: number; value: ProjectContext }>();
// 120s: model thinking gaps routinely exceed 15s, and rebuilding (walk + reads +
// git spawn) on every step was pure latency. A ≤2min-stale tree/git status is
// harmless — the model reads the actual files it edits.
const CACHE_TTL_MS = 120_000;

async function maybeRead(path: string, maxChars: number): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    return text.length > maxChars ? text.slice(0, maxChars) + "\n…[truncated]" : text;
  } catch {
    return "";
  }
}

async function treeOf(workspace: string): Promise<string> {
  const { walkWorkspace } = await import("./fsutils");
  const files = await walkWorkspace(workspace, { maxFiles: 200 });
  // Lean: this tree is re-sent on EVERY model step, so keep it small.
  const selected = files.filter((f) => f.split("/").length <= 3).slice(0, 70);
  return selected.join("\n") + (files.length > selected.length ? `\n…[${files.length - selected.length} more files]` : "");
}

async function gitStatus(workspace: string): Promise<string> {
  try {
    const proc = Bun.spawn(["git", "status", "--short", "--branch"], {
      cwd: workspace,
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 3_000);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    clearTimeout(timer);
    return (out || err).trim().slice(0, 1_500) || "(clean / not a git repo)";
  } catch {
    return "(unavailable)";
  }
}

export async function buildProjectContext(workspace: string): Promise<ProjectContext> {
  const root = resolve(workspace);
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const instructionFiles: string[] = ["AGENTS.md", "CLAUDE.md", ".cursorrules", join(".github", "copilot-instructions.md")];
  const instructions: { file: string; content: string }[] = [];
  for (const name of instructionFiles) {
    const text = await maybeRead(join(root, name), 8_000);
    if (text.trim()) instructions.push({ file: name, content: text.trim() });
  }

  let scripts = "";
  let dependencies = "";
  let projectName = basename(root);
  const pkgText = await maybeRead(join(root, "package.json"), 40_000);
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText) as {
        name?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      projectName = pkg.name || projectName;
      scripts = Object.entries(pkg.scripts ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n");
      dependencies = [
        ...Object.entries(pkg.dependencies ?? {}).map(([k, v]) => `${k}@${v}`),
        ...Object.entries(pkg.devDependencies ?? {}).map(([k, v]) => `${k}@${v} (dev)`),
      ].join("\n").slice(0, 3_000);
    } catch { /* malformed package.json: ignore */ }
  }

  const value: ProjectContext = {
    workspace: root,
    projectName,
    instructions,
    tree: await treeOf(root),
    scripts,
    dependencies,
    readme: (await maybeRead(join(root, "README.md"), 2_500)).trim(),
    gitStatus: await gitStatus(root),
  };
  cache.set(root, { at: Date.now(), value });
  return value;
}

const AGENTS_TEMPLATE = (ctx: ProjectContext): string => {
  const scriptLines = ctx.scripts
    ? ctx.scripts.split("\n").map((line) => `- \`${line.replace(/: /, "` — ")}`).join("\n")
    : "- (no package.json scripts detected)";
  return `# AGENTS.md

Guidance for coding agents working in **${ctx.projectName}** (\`${ctx.workspace}\`).
Keep this file short, accurate and specific.

## Commands
${scriptLines}

## Conventions
- Match the existing style, types and framework conventions in the repository.
- Read the files you are about to change before editing them.
- Make the smallest correct change; do not refactor unrelated code.
- Run the relevant typecheck / test / build before reporting work as complete.
- Never commit, push, reset --hard or force-push unless explicitly asked.

## Structure
\`\`\`text
${ctx.tree || "(empty workspace)"}
\`\`\`
`;
};

/** Create AGENTS.md when missing. Returns the existing file untouched when present. */
export async function initAgentsFile(workspace: string): Promise<{ path: string; created: boolean; content: string }> {
  const root = resolve(workspace);
  const path = join(root, "AGENTS.md");
  const existing = await access(path).then(() => true).catch(() => false);
  if (existing) {
    return { path, created: false, content: await readFile(path, "utf8") };
  }
  const content = AGENTS_TEMPLATE(await buildProjectContext(root));
  await writeFile(path, content, "utf8");
  cache.delete(root);
  return { path, created: true, content };
}

export function formatProjectContext(ctx: ProjectContext): string {
  const parts: string[] = [
    `Workspace: ${ctx.workspace}`,
    `Project: ${ctx.projectName}`,
    `Platform: ${process.platform}`,
    "",
    "Repository files (first levels):",
    ctx.tree || "(empty)",
  ];
  if (ctx.scripts) parts.push("", "package.json scripts:", ctx.scripts);
  if (ctx.dependencies) parts.push("", "Dependencies:", ctx.dependencies);
  if (ctx.readme) parts.push("", "README.md (excerpt):", ctx.readme);
  if (ctx.gitStatus) parts.push("", "git status:", ctx.gitStatus);
  for (const instruction of ctx.instructions) {
    parts.push("", `Project instructions from ${instruction.file} (authoritative, follow them):`, instruction.content);
  }
  return parts.join("\n");
}
