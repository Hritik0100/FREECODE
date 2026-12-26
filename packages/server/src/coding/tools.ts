import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { chatModels } from "../providers/groq";
import { loadProviders, resolveProvider } from "../providers/registry";
import { BROWSER_BACKEND, bridgeCall, onBridgeEvent, stopBridge } from "./browserBridge";
import { runBrowserAgent } from "./browserAgent";
import { runSubAgents } from "./subagents";
import { getJob, jobStatus, killJob, listJobs, readJobLog, startJob } from "./jobs";
import { cloneSite } from "./siteClone";
import { pythonBinary, shellCommand } from "./shell";
import {
  bumpRecipeRuns,
  forgetRecipe,
  formatRecipe,
  getRecipe,
  listRecipes,
  recipeKey,
  saveRecipe,
} from "./browserRecipes";
import { mcpManager } from "../mcp";
import { generatePerchanceImages, inferStyle, resolveResolution } from "./perchance";
import { formatSecurityToolsReport, securityToolInstallHint } from "./securityTools";
import type { ToolSpec } from "../providers/groq";
import { config as appConfig } from "../config";
import {
  decidePermission,
  describeRequest,
  rememberApproval,
  type ApprovalResult,
  type PermissionConfig,
  type PermissionRequest,
} from "./permissions";
import {
  DEFAULT_CODE_GLOB,
  compileGlob,
  diffText,
  globMatch,
  numberLines,
  readText,
  resolveWorkspacePath,
  toPosix,
  truncateOutput,
  walkWorkspace,
} from "./fsutils";

export type CodingTodo = { content: string; status: "pending" | "in_progress" | "completed" };

export type CodingToolContext = {
  workspace: string;
  rules: PermissionConfig;
  approve: (request: PermissionRequest) => Promise<ApprovalResult>;
  signal?: AbortSignal;
  setTodos: (todos: CodingTodo[]) => void;
  onOutput?: (chunk: string) => void;
  /** 0 for the main agent, +1 per nesting level. Sub-agents may nest once. */
  agentDepth?: number;
  /** Shared cap on how many sub-agents this turn may still start. */
  agentBudget?: { left: number };
};

export type CodingToolResult = { output: string };

export type CodingToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Pure alias / no-op kept executable for compatibility but not advertised to the model (every spec char is re-sent each step). */
  hidden?: boolean;
  execute: (args: Record<string, unknown>, ctx: CodingToolContext) => Promise<CodingToolResult>;
};

type AuthResult = { ok: true } | { ok: false; reason: string };

const approvedTools = new Set<string>();
const pendingApprovals = new Map<string, Promise<AuthResult>>();

async function authorize(ctx: CodingToolContext, request: PermissionRequest): Promise<AuthResult> {
  const key = request.tool.toLowerCase();
  const verdict = decidePermission(request, ctx.rules);
  if (verdict.decision === "deny") return { ok: false, reason: verdict.reason };
  if (verdict.decision === "allow" || approvedTools.has(key)) return { ok: true };
  // Concurrent calls for the same tool+target share one prompt; different
  // targets must each be approved on their own merits.
  const pendingKey = `${key}:${request.target}`;
  const pending = pendingApprovals.get(pendingKey);
  if (pending) return pending;
  const task = (async (): Promise<AuthResult> => {
    let result: ApprovalResult;
    try {
      result = await ctx.approve(request);
    } catch (err) {
      return { ok: false, reason: `approval failed: ${(err as Error).message}` };
    }
    if (!result.approved) return { ok: false, reason: "user denied the action" };
    // "y" is allow-once; only "a" (always) is remembered beyond this request.
    if (result.always) {
      approvedTools.add(key);
      await rememberApproval(request);
    }
    return { ok: true };
  })();
  pendingApprovals.set(pendingKey, task);
  void task.finally(() => {
    if (pendingApprovals.get(pendingKey) === task) pendingApprovals.delete(pendingKey);
  });
  return task;
}

function targetOf(ctx: CodingToolContext, input: string): { target: string; absolute: string } | { error: string } {
  const r = resolveWorkspacePath(input, ctx.workspace, ctx.rules.workspaceOnly);
  if (!r.ok) return { error: r.error };
  return { target: r.relative, absolute: r.absolute };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const bool = (v: unknown): boolean => v === true;

// Dedicated automation browser. The chrome-devtools MCP browser is separate and
// research-only; logins here never leak into it (and vice versa).
const BROWSER_SESSION = process.env.TUISEARCH_BROWSER_SESSION || "freecode-browser-use";
const BROWSER_PROFILE =
  process.env.TUISEARCH_BROWSER_PROFILE || join(homedir(), ".config", "freecode", "coding", "automation-browser-profile");

type BrowserOptions = { headed?: boolean; timeoutMs?: number };

/** Minimum bridge timeout for one action, based on the slowest thing it may do. */
function browserActionTimeoutFloor(args: string[]): number {
  const action = args[0] ?? "";
  if (action === "open" || action === "navigate") return 120_000;
  if (action === "wait") {
    const arg = args[1] ?? "";
    if (arg === "--url" || arg === "--text" || arg === "--load") return 120_000;
    const seconds = Number(arg);
    if (Number.isFinite(seconds)) return Math.max(60_000, Math.min(seconds, 60) * 1_000 + 30_000);
  }
  if (action === "download") return 90_000;
  if (action === "screenshot" || action === "pdf") return 120_000;
  return 60_000;
}

/**
 * Every browser tool talks to the same long-lived Chrome profile through
 * browser-use's local CDP bridge. Logins survive turns and app restarts, and
 * the chrome-devtools MCP browser stays completely separate.
 */
async function browserCommand(args: string[], options: BrowserOptions = {}): Promise<Record<string, unknown>> {
  await mkdir(dirname(BROWSER_PROFILE), { recursive: true });
  const timeoutMs = options.timeoutMs ?? 45_000;
  const bridgeTimeout = Math.max(timeoutMs + 15_000, browserActionTimeoutFloor(args), 60_000);
  return bridgeCall("action", { args, profile: BROWSER_PROFILE }, bridgeTimeout);
}

/** Compact, useful text from agent-browser JSON for the model transcript. */
function browserData(data: Record<string, unknown>, max: number): string {
  if (typeof data.snapshot === "string") {
    const url = typeof data.origin === "string" ? `url: ${data.origin}\n` : "";
    return truncateOutput(`${url}${data.snapshot}`, max);
  }
  if (typeof data.text === "string") return truncateOutput(data.text || "(empty)", max);
  if (typeof data.html === "string") return truncateOutput(data.html || "(empty)", max);
  if (typeof data.title === "string" || typeof data.url === "string") {
    return [data.title ? `title: ${data.title}` : "", data.url ? `url: ${data.url}` : ""].filter(Boolean).join("\n");
  }
  return truncateOutput(JSON.stringify(data), max);
}

function shortBrowserData(data: Record<string, unknown>): string {
  const entries = Object.entries(data);
  if (!entries.length) return "ok";
  return entries
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("\n");
}

function browserSelector(args: Record<string, unknown>): string {
  return str(args.selector).trim();
}

/** Many actions in one bridge round trip: the fast path for a known page. */
async function browserBatch(
  steps: string[][],
  snapshot: boolean,
  timeoutMs = 45_000,
): Promise<Record<string, unknown>> {
  let estimate = 60_000;
  for (const step of steps) {
    const cmd = step[0] ?? "";
    if (cmd === "wait") {
      const arg = step[1] ?? "";
      if (arg === "--url" || arg === "--text" || arg === "--load") estimate += 45_000;
      else {
        const seconds = Number(arg);
        estimate += Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 60) * 1_000 + 5_000 : 20_000;
      }
    } else if (cmd === "open") estimate += 60_000;
    else if (cmd === "download" || cmd === "screenshot" || cmd === "pdf") estimate += 45_000;
    else estimate += 15_000;
  }
  const bridgeTimeout = Math.min(Math.max(90_000, timeoutMs + 30_000, estimate), 1_800_000);
  return bridgeCall(
    "batch",
    { steps, snapshot, profile: BROWSER_PROFILE },
    bridgeTimeout,
  );
}

/** Turn one batch/recipe step object into bridge argv. */
function browserStepArgv(
  step: Record<string, unknown>,
  ctx: CodingToolContext,
): { argv: string[] } | { error: string } {
  const action = str(step.action).trim().toLowerCase();
  const sel = str(step.selector).trim();
  const text = str(step.text);
  const value = str(step.value).trim();
  const url = str(step.url).trim();
  const key = str(step.key).trim() || text.trim();
  const need = (): { error: string } => ({ error: `${action}: selector is required` });
  switch (action) {
    case "open":
    case "navigate": {
      if (!url) return { error: "open: url is required" };
      const checked = publicUrl(url);
      if (!checked.ok) return { error: checked.error };
      return { argv: ["open", checked.url] };
    }
    case "click":
    case "dblclick":
    case "hover":
    case "focus":
    case "check":
    case "uncheck":
    case "scrollintoview":
      return sel ? { argv: [action, sel] } : need();
    case "fill":
    case "type":
      return sel ? { argv: [action, sel, text] } : need();
    case "press":
      return key ? { argv: ["press", key] } : { error: "press: key is required" };
    case "select":
      if (!sel) return need();
      if (!value) return { error: "select: value is required" };
      return { argv: ["select", sel, value] };
    case "scroll":
      return { argv: ["scroll", value || "down", str(step.text).trim() || "600"] };
    case "wait": {
      if (sel) return { argv: ["wait", sel] };
      if (url) return { argv: ["wait", "--url", url] };
      if (text.trim()) return { argv: ["wait", "--text", text.trim()] };
      return { argv: ["wait", String(Math.max(0, num(step.timeout, 1_000)) / 1_000)] };
    }
    case "back":
    case "forward":
    case "reload":
      return { argv: [action] };
    case "upload": {
      if (!sel) return need();
      const files = Array.isArray(step.files)
        ? step.files.filter((file): file is string => typeof file === "string" && file.trim().length > 0)
        : [];
      if (!files.length && str(step.path).trim()) files.push(str(step.path).trim());
      if (!files.length) return { error: "upload: files or path is required" };
      const absolute: string[] = [];
      for (const file of files) {
        const t = targetOf(ctx, file);
        if ("error" in t) return { error: t.error };
        absolute.push(t.absolute);
      }
      return { argv: ["upload", sel, ...absolute] };
    }
    case "eval": {
      const script = str(step.script).trim() || text.trim();
      return script ? { argv: ["eval", script] } : { error: "eval: script is required" };
    }
    case "attr":
      if (!sel) return need();
      return value ? { argv: ["get", "attr", sel, value] } : { error: "attr: value (attribute name) is required" };
    case "text":
    case "html":
    case "value":
    case "count":
    case "box":
    case "styles":
      return { argv: ["get", action, sel || "body"] };
    case "url":
    case "title":
      return { argv: ["get", action] };
    default:
      return { error: `unknown step action "${action}"` };
  }
}

/** Compact one-line-per-step report; a failed step stays visible so it can be retried. */
function formatBatch(data: Record<string, unknown>, max: number): string {
  const steps = Array.isArray(data.steps) ? (data.steps as Record<string, unknown>[]) : [];
  const failed = steps.filter((step) => step.ok === false).length;
  const lines = steps.map((step) => {
    const n = String(step.step ?? "?");
    const action = String(step.action ?? "");
    return step.ok === false
      ? `${n}. ${action} → error: ${String(step.error ?? "failed")}`
      : `${n}. ${action} → ${String(step.result ?? "ok")}`;
  });
  const head = `batch: ${steps.length - failed}/${steps.length} ok${data.url ? ` · ${String(data.url)}` : ""}`;
  const snapshot = typeof data.snapshot === "string" ? `\n${data.snapshot}` : "";
  return truncateOutput(`${[head, ...lines].join("\n")}${snapshot}`, max);
}

/**
 * The fast path for a whole web job: many known steps in one bridge round trip,
 * then one compact observation the sub-agent can read (page text + @e refs).
 */
async function browserAgentRun(
  steps: Record<string, unknown>[],
  ctx: CodingToolContext,
): Promise<{ ok: boolean; observation: string }> {
  const argv: string[][] = [];
  for (const step of steps) {
    const built = browserStepArgv(step, ctx);
    if ("error" in built) return { ok: false, observation: `error: ${built.error}` };
    argv.push(built.argv);
  }
  if (!argv.length) return { ok: false, observation: "error: no steps" };
  try {
    const data = await browserBatch(argv, true, 60_000);
    const rows = Array.isArray(data.steps) ? (data.steps as Record<string, unknown>[]) : [];
    const failed = rows.filter((row) => row.ok === false);
    const report = rows
      .map((row) => `${row.step}. ${row.ok === false ? `error: ${String(row.error ?? "failed")}` : String(row.result ?? "ok")}`)
      .join("\n");
    const page = typeof data.snapshot === "string" ? data.snapshot : "";
    const observation = truncateOutput(
      [`url: ${String(data.url ?? "")}`, report, page ? `--- page ---\n${page}` : ""].filter(Boolean).join("\n"),
      9_000,
    );
    return { ok: failed.length === 0, observation };
  } catch (err) {
    return { ok: false, observation: `error: ${(err as Error).message}` };
  }
}

const USER_BROWSER_PORTS = [9222, 9223, 9225];

/** A Chrome the user started with --remote-debugging-port (their own browser). */
async function findUserBrowser(): Promise<string | null> {
  const override = (process.env.TUISEARCH_BROWSER_CDP || "").trim();
  if (override) return override;
  for (const port of USER_BROWSER_PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      if (!res.ok) continue;
      const info = (await res.json()) as { webSocketDebuggerUrl?: string };
      if (info.webSocketDebuggerUrl) return `http://127.0.0.1:${port}`;
    } catch {
      // try the next port
    }
  }
  return null;
}

function requireSelector(args: Record<string, unknown>): string | { error: string } {
  const selector = browserSelector(args);
  return selector ? selector : { error: "selector is required (use action=snapshot to get @e refs)" };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function gitTarget(input: string): string | null {
  const value = input.trim();
  if (/^(?:https?:\/\/|git@|ssh:\/\/)/i.test(value)) return value;
  const github = value.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i);
  if (github) return `https://github.com/${github[1]}.git`;
  return null;
}

function repoName(target: string): string {
  const trimmed = target.replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  const name = trimmed.split(/[\\/]/).pop() || "repo";
  return name.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80) || "repo";
}

type RepoPlan = { manager: string; command: string; files: string[] };

async function detectRepoPlan(root: string): Promise<RepoPlan> {
  const files = await readdir(root).catch(() => [] as string[]);
  const has = (name: string) => files.includes(name);
  if (has("bun.lockb") || has("bun.lock")) return { manager: "bun", command: "bun install", files };
  if (has("pnpm-lock.yaml")) return { manager: "pnpm", command: "pnpm install --frozen-lockfile", files };
  if (has("yarn.lock")) return { manager: "yarn", command: "yarn install --frozen-lockfile", files };
  if (has("package-lock.json")) return { manager: "npm", command: "npm ci", files };
  if (has("package.json")) return { manager: "npm", command: "npm install", files };
  if (has("uv.lock")) return { manager: "uv", command: "uv sync", files };
  if (has("poetry.lock")) return { manager: "poetry", command: "poetry install", files };
  if (has("requirements.txt")) {
    return { manager: "pip", command: `${shellQuote(pythonBinary())} -m pip install -r requirements.txt`, files };
  }
  if (has("pyproject.toml")) {
    return { manager: "pip", command: `${shellQuote(pythonBinary())} -m pip install -e .`, files };
  }
  if (has("Cargo.lock")) return { manager: "cargo", command: "cargo build --locked", files };
  if (has("go.mod")) return { manager: "go", command: "go mod download", files };
  if (has("Gemfile")) return { manager: "bundler", command: "bundle install", files };
  if (has("composer.json")) return { manager: "composer", command: "composer install", files };
  return { manager: "unknown", command: "", files };
}

async function describeRepo(root: string, plan: RepoPlan): Promise<string> {
  const excerpts: string[] = [];
  for (const file of ["AGENTS.md", "CLAUDE.md", "README.md", "pyproject.toml", "package.json"]) {
    if (!plan.files.includes(file)) continue;
    const text = (await readText(join(root, file), 8_000).catch(() => "")).trim();
    if (text) excerpts.push(`${file}:\n${text.slice(0, 4_000)}`);
  }
  const lines = [
    `repo: ${root}`,
    `detected: ${plan.manager}`,
    `install: ${plan.command || "no standard install command; read the repo docs"}`,
    `top-level: ${plan.files.slice(0, 40).join(", ") || "(empty)"}`,
    ...excerpts,
  ];
  return lines.join("\n\n");
}

async function runRepoBash(command: string, description: string, ctx: CodingToolContext, timeout: number): Promise<string> {
  const bash = codingTools.find((tool) => tool.name === "bash");
  if (!bash) return `error: bash tool is unavailable; run: ${command}`;
  const result = await bash.execute({ command, description, timeout }, ctx);
  return result.output;
}

/** A user-visible browser action that the TUI can trigger with /browser. */
export async function runBrowserAction(
  action: string,
  url?: string,
): Promise<{
  open?: boolean;
  url?: string;
  title?: string;
  cdp?: string;
  attached?: boolean;
  session: string;
  profile: string;
  message?: string;
}> {
  const base = { session: BROWSER_SESSION, profile: BROWSER_PROFILE };
  if (action === "close" || action === "stop") {
    try {
      await stopBridge();
    } catch {
      // Closing an already-closed browser is fine.
    }
    return { ...base, open: false, cdp: "", message: "browser closed; cookies saved to the persistent profile" };
  }
  if (action === "status") {
    try {
      const data = await bridgeCall("status", { profile: BROWSER_PROFILE }, 30_000);
      return {
        ...base,
        open: Boolean(data.open),
        url: str(data.url),
        title: str(data.title),
        // DevTools endpoint of the same Chrome profile, so the TUI can show and
        // control the very browser the agent uses (logins included).
        cdp: str(data.cdp),
        // True when the bridge borrowed the user's own Chrome: the pane must not
        // resize that window's page to its own grid ("/agent-browser zoom natural").
        attached: data.attached === true,
        message: BROWSER_BACKEND,
      };
    } catch {
      return { ...base, open: false, message: BROWSER_BACKEND };
    }
  }
  if (action === "open") {
    let opened: Record<string, unknown>;
    if (url?.trim()) {
      const checked = publicUrl(url.trim());
      if (!checked.ok) throw new Error(checked.error);
      opened = await browserCommand(["open", checked.url], { headed: true, timeoutMs: 60_000 });
    } else {
      opened = await browserCommand(["open"], { headed: true, timeoutMs: 60_000 });
    }
    // A freshly launched Chrome sits on about:blank; the pane is a browser, so
    // give it a start page the user can actually use (search, mail login, …).
    const current = str(opened.url);
    if (!url?.trim() && (!current || current === "about:blank")) {
      // Not Google: it answers headless automation with "unusual traffic"
      // CAPTCHAs, which is unfixable from a text-only pane.
      const home = process.env.TUISEARCH_BROWSER_HOME || "https://duckduckgo.com/";
      const checkedHome = publicUrl(home);
      if (checkedHome.ok) {
        opened = await browserCommand(["open", checkedHome.url], { headed: true, timeoutMs: 60_000 }).catch(
          () => opened,
        );
      }
    }
    const status = await bridgeCall("status", { profile: BROWSER_PROFILE }, 30_000).catch(
      (): Record<string, unknown> => ({}),
    );
    return {
      ...base,
      open: true,
      url: str(opened.url) || str(status.url) || url,
      title: str(opened.title) || str(status.title),
      cdp: str(status.cdp),
      message: url?.trim() ? `browser opened ${str(opened.url) || url}` : "browser opened",
    };
  }
  throw new Error(`unknown browser action: ${action}`);
}

function publicUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, error: "invalid URL" };
  }
  if (!["http:", "https:"].includes(url.protocol)) return { ok: false, error: "only http/https URLs are allowed" };
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(url.hostname);
  if (!loopback && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url.hostname)) {
    return { ok: false, error: "private network addresses are not allowed" };
  }
  return { ok: true, url: url.toString() };
}

/** Resolve the provider/key/model that browser-use should use for its own agent loop. */
async function browserLlmConfig(modelHint?: string): Promise<Record<string, string>> {
  const cfg = await loadProviders();
  let id = cfg.active;
  let model = modelHint?.trim() ?? "";
  const colon = model.indexOf(":");
  if (colon > 0) {
    id = model.slice(0, colon).trim().toLowerCase();
    model = model.slice(colon + 1).trim();
  }
  if (id === "free") id = "freellmapi";
  const resolved = resolveProvider(id, cfg);
  if (!resolved?.configured) {
    throw new Error(`provider "${id}" is not configured. Run /provider add ${id} first.`);
  }
  return {
    provider: resolved.definition.api,
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    model: model || resolved.model || resolved.definition.defaultModel || "",
  };
}

function mcpSpecs(): ToolSpec[] {
  return mcpManager.getTools().map(({ server, tool }) => ({
    type: "function" as const,
    function: {
      name: `mcp__${server}__${tool.name}`,
      description: tool.description ?? `MCP tool ${tool.name} from ${server}`,
      parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
    },
  }));
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'", "&apos;": "'", "&nbsp;": " ",
};

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => {
      const value = Number(code);
      return value > 0 && value < 0x10ffff ? String.fromCodePoint(value) : "";
    })
    .replace(/&[a-z#0-9]+;/gi, (entity) => ENTITIES[entity.toLowerCase()] ?? entity);
}

/**
 * DuckDuckGo result links are redirects like `//duckduckgo.com/l/?uddg=<encoded>&rut=…`;
 * unwrap them so the model sees — and web_fetch can actually load — the real URL.
 */
export function decodeSearchResultUrl(href: string): string {
  let url = href.trim();
  if (url.startsWith("//")) url = `https:${url}`;
  try {
    const parsed = new URL(url);
    const target = parsed.searchParams.get("uddg");
    if (target) return decodeURIComponent(target);
  } catch {
    // not an absolute URL — return the raw href
  }
  return url;
}

/**
 * Bing result links are redirects like `bing.com/ck/a?...&u=a1<base64url>&...`
 * (with HTML-encoded `&amp;` separators in the raw page); decode the real target.
 */
export function decodeBingResultUrl(href: string): string {
  let url = href.trim();
  if (url.startsWith("//")) url = `https:${url}`;
  const match = /[?&](?:amp;)?u=a1([A-Za-z0-9_-]+)/.exec(url);
  if (match) {
    const b64 = match[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    try {
      const decoded = Buffer.from(padded, "base64").toString("utf8");
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      // fall through to the raw redirect URL
    }
  }
  return url.replace(/&amp;/g, "&");
}

function attrValue(attrs: string, name: string): string {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";
}

/**
 * Parse a DuckDuckGo html-endpoint results page. Unlike the previous one-shot
 * regex, this tolerates any attribute order and nested markup in titles.
 */
export function parseDuckDuckGoResults(html: string, limit: number): { title: string; url: string }[] {
  const results: { title: string; url: string }[] = [];
  const regex = /<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(html)) !== null && results.length < limit) {
    if (!/\bclass="[^"]*\bresult__a\b[^"]*"/.test(m[1])) continue;
    const title = decodeHtmlEntities(m[2].replace(/<[^>]*>/g, "")).trim();
    const url = decodeSearchResultUrl(attrValue(m[1], "href"));
    if (url && title) results.push({ title, url });
  }
  return results;
}

/** Parse a Bing results page (`h2 > a` blocks inside `li.b_algo`). */
export function parseBingResults(html: string, limit: number): { title: string; url: string }[] {
  const results: { title: string; url: string }[] = [];
  const regex = /<h2[^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(html)) !== null && results.length < limit) {
    const title = decodeHtmlEntities(m[2].replace(/<[^>]*>/g, "")).trim();
    const url = decodeBingResultUrl(attrValue(m[1], "href"));
    if (url && title && /^https?:\/\//i.test(url)) results.push({ title, url });
  }
  return results;
}

type Replacement = { oldString: string; newString: string; allowMultiple?: boolean };

function replacementsOf(value: unknown): Replacement[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw) => {
    const item = raw as Record<string, unknown>;
    return {
      oldString: str(item.oldString ?? item.old_string),
      newString: str(item.newString ?? item.new_string),
      allowMultiple: bool(item.allowMultiple ?? item.allow_multiple),
    };
  }).filter((r) => r.oldString.length > 0);
}

/**
 * 1:1 char mapping for tolerant matching (typographic quotes/dashes, NBSP):
 * every source char maps to exactly one output char, so indices stay aligned
 * and matches found in normalized space splice cleanly into the original.
 */
function normalizeChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = ch.charCodeAt(0);
    if (ch === "\u2018" || ch === "\u2019" || ch === "\u201A" || ch === "\u201B" || ch === "\u2032" || ch === "\u00B4") out += "'";
    else if (ch === "\u201C" || ch === "\u201D" || ch === "\u201E" || ch === "\u00AB" || ch === "\u00BB" || ch === "\u2033") out += '"';
    else if (ch === "\u2013" || ch === "\u2014" || ch === "\u2015" || ch === "\u2212") out += "-";
    else if (code === 0xa0 || (code >= 0x2000 && code <= 0x200b) || code === 0xfeff) out += " ";
    else out += ch;
  }
  return out;
}

function allOccurrences(haystack: string, needle: string): number[] {
  const found: number[] = [];
  if (!needle) return found;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    found.push(idx);
    idx = haystack.indexOf(needle, idx + Math.max(1, needle.length));
  }
  return found;
}

export type ReplaceOutcome =
  | { next: string; count: number; alreadyApplied?: boolean }
  | { error: string };

/**
 * Tiered replacement (OpenCode-style):
 * 0. already-applied detection (newString present, oldString gone → no-op ok)
 * 1. exact match
 * 2. typographic-normalized match (quotes/dashes/space variants)
 * 3. whitespace-insensitive line match (indentation drift, trailing spaces)
 * Uniqueness is enforced unless allowMultiple, at every tier.
 */
export function replaceExact(text: string, oldString: string, newString: string, allowMultiple = false): ReplaceOutcome {
  if (!oldString) return { error: "oldString is empty" };
  const exact = allOccurrences(text, oldString);
  if (exact.length === 0 && newString && text.includes(newString)) {
    return { next: text, count: 0, alreadyApplied: true };
  }
  if (exact.length === 1) {
    return { next: text.replace(oldString, newString), count: 1 };
  }
  if (exact.length > 1) {
    if (!allowMultiple) return { error: `oldString appears ${exact.length} times; include more context or set allowMultiple=true` };
    return { next: text.split(oldString).join(newString), count: exact.length };
  }

  // Tier 2: normalized chars (indices preserved by the 1:1 mapping).
  const normText = normalizeChars(text);
  const normOld = normalizeChars(oldString);
  const normHits = allOccurrences(normText, normOld);
  if (normHits.length === 1) {
    const at = normHits[0];
    return { next: text.slice(0, at) + newString + text.slice(at + oldString.length), count: 1 };
  }
  if (normHits.length > 1) {
    if (!allowMultiple) return { error: `oldString appears ${normHits.length} times (after quote/dash normalization); include more context or set allowMultiple=true` };
    let next = text;
    for (let i = normHits.length - 1; i >= 0; i--) {
      const at = normHits[i];
      next = next.slice(0, at) + newString + next.slice(at + oldString.length);
    }
    return { next, count: normHits.length };
  }

  // Tier 3: line-based whitespace-insensitive match (CRLF-normalized working copy).
  const hadCRLF = text.includes("\r\n");
  const hay = text.replace(/\r\n/g, "\n");
  const hayLines = hay.split("\n");
  const needleLines = oldString.replace(/\r\n/g, "\n").split("\n");
  const key = (line: string): string => line.replace(/\s+/g, " ").trim();
  const needleKeys = needleLines.map(key);
  const starts: number[] = [];
  for (let s = 0; s + needleKeys.length <= hayLines.length; s++) {
    let ok = true;
    for (let j = 0; j < needleKeys.length; j++) {
      if (key(hayLines[s + j]) !== needleKeys[j]) { ok = false; break; }
    }
    if (ok) starts.push(s);
  }
  if (starts.length === 0) {
    // No match at any tier: point at the closest line so the model can fix
    // old_string in ONE more step instead of re-reading the whole file.
    const firstNeedle = needleKeys.find((k) => k) ?? "";
    let bestLine = -1;
    let bestScore = 0;
    if (firstNeedle) {
      const needleWords = new Set(firstNeedle.split(/\s+/).filter(Boolean));
      hayLines.forEach((line, idx) => {
        const words = new Set(key(line).split(/\s+/).filter(Boolean));
        let score = 0;
        for (const w of needleWords) if (words.has(w)) score++;
        if (score > bestScore) {
          bestScore = score;
          bestLine = idx;
        }
      });
    }
    if (bestLine >= 0 && bestScore > 0) {
      const from = Math.max(0, bestLine - 1);
      const to = Math.min(hayLines.length - 1, bestLine + 1);
      const snippet = hayLines
        .slice(from, to + 1)
        .map((l, j) => `${from + j + 1}: ${l}`)
        .join("\n");
      return {
        error: `oldString not found. Closest match near line ${bestLine + 1}:\n${snippet}`,
      };
    }
    return { error: "oldString not found" };
  }
  if (starts.length > 1 && !allowMultiple) {
    return { error: `oldString appears ${starts.length} times (whitespace-insensitive match); include more context or set allowMultiple=true` };
  }
  const newLines = newString.replace(/\r\n/g, "\n").split("\n");
  const outLines = [...hayLines];
  const targets = allowMultiple ? [...starts].reverse() : [starts[0]];
  for (const s of targets) outLines.splice(s, needleLines.length, ...newLines);
  let joined = outLines.join("\n");
  if (hadCRLF) joined = joined.replace(/\n/g, "\r\n");
  return { next: joined, count: targets.length };
}

function applyReplacements(text: string, replacements: Replacement[]): string | { error: string } {
  let next = text;
  for (const [i, r] of replacements.entries()) {
    const outcome = replaceExact(next, r.oldString, r.newString, r.allowMultiple === true);
    if ("error" in outcome) return { error: `replacement ${i + 1}: ${outcome.error}` };
    next = outcome.next;
  }
  return next;
}

// Search engines are slow and rate-limited. Cache identical queries and share
// one in-flight request so a model cannot burn 30s searching the same thing twice.
const WEB_SEARCH_TTL_MS = 5 * 60_000;
const webSearchCache = new Map<string, { at: number; output: string }>();
const webSearchInFlight = new Map<string, Promise<string>>();

export const codingTools: CodingToolDef[] = [
  {
    name: "bash",
    description:
      "Run a shell command (installs, builds, tests, git, security/CTF tooling, python…). Foreground killed at timeout; background:true for servers/long jobs, read via jobs tool.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "shell command to execute" },
        description: { type: "string", description: "short human-readable reason for this command" },
        cwd: { type: "string", description: "optional working directory, relative to the workspace" },
        timeout: { type: "integer", description: "optional timeout in milliseconds" },
        background: {
          type: "boolean",
          description: "run detached and return immediately; output goes to a log read with the jobs tool",
        },
      },
      required: ["command", "description"],
    },
    async execute(args, ctx) {
      const command = str(args.command).trim();
      if (!command) return { output: "error: command is required" };
      const request: PermissionRequest = {
        tool: "bash",
        target: command,
        description: str(args.description) || `Run ${command.slice(0, 80)}`,
      };
      const auth = await authorize(ctx, request);
      if (!auth.ok) return { output: `error: ${auth.reason}` };

      let cwd = ctx.workspace;
      const cwdArg = str(args.cwd).trim();
      if (cwdArg) {
        const resolved = resolveWorkspacePath(cwdArg, ctx.workspace, ctx.rules.workspaceOnly);
        if (!resolved.ok) return { output: `error: ${resolved.error}` };
        cwd = resolved.absolute;
      }

      if (args.background === true) {
        const job = await startJob({ command, cwd });
        return {
          output: `started ${job.id} (pid ${job.pid}) in the background — it keeps running after this turn\nlog: ${job.logPath}\nread: jobs {action:"log", id:"${job.id}"} · stop: jobs {action:"kill", id:"${job.id}"}`,
        };
      }

      const timeout = Math.min(Math.max(num(args.timeout, ctx.rules.bashTimeoutMs), 1_000), 600_000);
      let timedOut = false;
      const startedAt = Date.now();
      const proc = Bun.spawn(shellCommand(command), {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
      });
      const kill = (signal?: number) => {
        try { proc.kill(signal); } catch { /* already exited */ }
      };
      // SIGTERM alone does not reach grandchildren that keep the pipes open;
      // escalate to SIGKILL so the tool can never hang past its timeout.
      const hardKill = () => {
        kill();
        setTimeout(() => kill(9), 1_000);
      };
      if (ctx.signal?.aborted) hardKill();
      else ctx.signal?.addEventListener("abort", hardKill, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        hardKill();
      }, timeout);

      const decoder = new TextDecoder();
      const out: string[] = [];
      const err: string[] = [];
      async function pump(stream: ReadableStream<Uint8Array>, sink: string[]) {
        const reader = stream.getReader();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value, { stream: true });
            if (!chunk) continue;
            sink.push(chunk);
            ctx.onOutput?.(chunk);
          }
        } catch {
          // Stream force-cancelled below after exit — stop draining.
        } finally {
          reader.releaseLock();
        }
      }

      let pumpsSettled = false;
      const pumps = Promise.all([pump(proc.stdout, out), pump(proc.stderr, err)]).finally(() => {
        pumpsSettled = true;
      });
      await Promise.race([pumps, proc.exited]);
      if (!pumpsSettled) {
        // The shell exited but a grandchild still holds the pipes open: give it
        // a short drain window, then force EOF so this call always finishes.
        await Promise.race([pumps, new Promise((r) => setTimeout(r, 300))]);
        if (!pumpsSettled) {
          await proc.stdout?.cancel().catch(() => {});
          await proc.stderr?.cancel().catch(() => {});
        }
      }
      await pumps;
      const exitCode = await proc.exited;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", hardKill);
      const stdout = out.join("");
      const stderr = err.join("");
      const parts = [stdout];
      if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`);
      if (timedOut) parts.push(`[timed out after ${Date.now() - startedAt}ms]`);
      else if (exitCode !== 0) parts.push(`[exit code ${exitCode}]`);
      return { output: truncateOutput(parts.join("\n").trim() || "(no output)", ctx.rules.maxOutputChars) };
    },
  },
  {
    name: "repo_setup",
    description:
      "Clone (if URL) + inspect a repo and install its deps with one approval. Use when the user gives a repo/URL/folder. install:false = inspect only.",
    parameters: {
      type: "object",
      properties: {
        target: { type: "string", description: "local path, GitHub URL, or owner/repo" },
        install: { type: "boolean", description: "set false to inspect only without installing (default true)" },
        timeout: { type: "integer", description: "install timeout in milliseconds (default 600000)" },
      },
      required: ["target"],
    },
    async execute(args, ctx) {
      const input = str(args.target).trim();
      if (!input) return { output: "error: target is required" };
      const git = gitTarget(input);
      let root = "";
      let cloned = false;
      if (git) {
        const dest = join(ctx.workspace, ".freecode-repos", repoName(git));
        if (await fileExists(dest)) {
          root = dest;
        } else {
          const out = await runRepoBash(
            `mkdir -p ${shellQuote(dirname(dest))} && git clone --depth 1 --quiet ${shellQuote(git)} ${shellQuote(dest)}`,
            `Clone ${input} into the workspace`,
            ctx,
            300_000,
          );
          if (out.startsWith("error:")) return { output: out };
          root = dest;
          cloned = true;
        }
      } else {
        const r = resolveWorkspacePath(input, ctx.workspace, false);
        if (!r.ok) return { output: `error: ${r.error}` };
        root = r.absolute;
      }
      if (!(await fileExists(root))) return { output: `error: repo path does not exist: ${root}` };
      const plan = await detectRepoPlan(root);
      const description = await describeRepo(root, plan);
      const shouldInstall = args.install !== false && str(args.install).toLowerCase() !== "false";
      if (!shouldInstall) return { output: description };
      if (!plan.command) return { output: `${description}\n\nNo standard install command detected; read the repo docs and install manually.` };
      const timeout = Math.max(30_000, Math.min(num(args.timeout, 600_000), 600_000));
      const out = await runRepoBash(
        `cd ${shellQuote(root)} && ${plan.command}`,
        `Install ${plan.manager} dependencies for ${repoName(root)}`,
        ctx,
        timeout,
      );
      return {
        output: [
          cloned ? `cloned: ${input} -> ${root}` : "",
          description,
          "",
          "install output:",
          out,
          "",
          "Read the repository files above before writing code; run the repo's own typecheck/test/build next.",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    },
  },
  {
    name: "open_path",
    description:
      "Open a file or folder in the desktop file manager (Finder on macOS, Explorer on Windows). Use this when the user asks to open/reveal something. If no window is available, fall back to read_file or glob and tell the user what you found.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "workspace path to open or reveal" },
      },
      required: ["path"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "open_path", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const info = await stat(t.absolute).catch(() => null);
      if (!info) return { output: `error: path does not exist: ${t.target}` };
      let argv: string[];
      if (process.platform === "darwin") argv = info.isFile() ? ["open", "-R", t.absolute] : ["open", t.absolute];
      else if (process.platform === "win32") argv = ["cmd", "/c", "start", "", t.absolute];
      else argv = ["xdg-open", t.absolute];
      try {
        const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (code !== 0) return { output: `error: cannot open ${t.target}: ${stderr.trim() || stdout.trim() || `exit ${code}`}` };
        return { output: `opened ${t.target} in the desktop file manager` };
      } catch (err) {
        return { output: `error: cannot open ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "read_file",
    description:
      "Read a file with line numbers. Use offset and limit for large files. Read before editing so changes match the existing code.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "absolute path or workspace-relative path" },
        offset: { type: "integer", description: "first line to read (1-indexed, default 1)" },
        limit: { type: "integer", description: "number of lines (default 400)" },
      },
      required: ["path"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "read_file", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      try {
        const text = await readText(t.absolute, 2_000_000);
        const lines = text.split("\n");
        const offset = Math.max(1, Math.floor(num(args.offset, 1)));
        const limit = Math.min(2_000, Math.max(1, Math.floor(num(args.limit, 400))));
        const selected = numberLines(lines.slice(offset - 1, offset - 1 + limit).join("\n"), offset);
        const suffix = lines.length > offset + limit - 1 ? `\n…[${lines.length - offset - limit + 1} more lines; use offset]` : "";
        return { output: selected + suffix };
      } catch (err) {
        return { output: `error: cannot read ${t.absolute}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "write_file",
    description:
      "Create a new file or fully overwrite an existing file. Prefer edit_file for small changes. Parent directories are created automatically.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "write_file", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const content = str(args.content);
      try {
        const before = await readText(t.absolute, 2_000_000).catch(() => "");
        await mkdir(dirname(t.absolute), { recursive: true });
        await writeFile(t.absolute, content, "utf8");
        return { output: `wrote ${t.target} (${content.length} chars)\n${diffText(before, content)}` };
      } catch (err) {
        return { output: `error: cannot write ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "edit_file",
    description:
      "Replace a string in a file (must be unique unless replace_all). Matching is tiered: exact → quote/dash-normalized → whitespace-insensitive (indentation drift tolerated). On failure it returns the closest matching lines so you can fix old_string without re-reading the whole file. Read the file first and include enough context to be unambiguous.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
      },
      required: ["path", "old_string", "new_string"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "edit_file", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const oldString = str(args.old_string);
      const newString = str(args.new_string);
      if (!oldString) return { output: "error: old_string is required" };
      try {
        const text = await readText(t.absolute, 2_000_000);
        const outcome = replaceExact(text, oldString, newString, bool(args.replace_all));
        if ("error" in outcome) return { output: `error: ${outcome.error} in ${t.target}` };
        if (outcome.alreadyApplied) return { output: `no change needed: ${t.target} already contains the replacement` };
        await writeFile(t.absolute, outcome.next, "utf8");
        return { output: `edited ${t.target} (${outcome.count} replacement${outcome.count === 1 ? "" : "s"})\n${diffText(text, outcome.next)}` };
      } catch (err) {
        return { output: `error: cannot edit ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "multi_edit",
    description:
      "Apply several exact-string edits to one file in order, then write once. Use for coordinated changes across a single file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old_string: { type: "string" },
              new_string: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old_string", "new_string"],
          },
        },
      },
      required: ["path", "edits"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "multi_edit", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const edits = Array.isArray(args.edits) ? args.edits : [];
      if (!edits.length) return { output: "error: edits must not be empty" };
      try {
        const before = await readText(t.absolute, 2_000_000);
        let text = before;
        for (const [i, raw] of edits.entries()) {
          const edit = raw as Record<string, unknown>;
          const oldString = str(edit.old_string);
          const newString = str(edit.new_string);
          if (!oldString) return { output: `error: edit ${i + 1}: old_string is required` };
          const outcome = replaceExact(text, oldString, newString, edit.replace_all === true);
          if ("error" in outcome) return { output: `error: edit ${i + 1}: ${outcome.error}` };
          text = outcome.next;
        }
        await writeFile(t.absolute, text, "utf8");
        return { output: `applied ${edits.length} edits to ${t.target}\n${diffText(before, text)}` };
      } catch (err) {
        return { output: `error: cannot edit ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "read_files",
    description:
      "Read several files in one call. Each entry is a path string or {path, offset, limit}. Prefer this over repeated read_file calls.",
    parameters: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } },
                required: ["path"],
              },
            ],
          },
        },
      },
      required: ["paths"],
    },
    async execute(args, ctx) {
      const items = Array.isArray(args.paths) ? args.paths.slice(0, 20) : [];
      const auth = await authorize(ctx, { tool: "read_files", target: `${items.length} files` });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      // Bounded-parallel reads (order preserved): this is the prescribed
      // batching path, so sequential awaits would waste a whole step.
      const readOne = async (raw: unknown): Promise<string> => {
        const item = typeof raw === "string" ? { path: raw } : (raw as Record<string, unknown>);
        const t = targetOf(ctx, str(item.path));
        if ("error" in t) return `### ${str(item.path)}\nerror: ${t.error}`;
        try {
          const text = await readText(t.absolute, 2_000_000);
          const lines = text.split("\n");
          const offset = Math.max(1, Math.floor(num(item.offset, 1)));
          const limit = Math.min(2_000, Math.max(1, Math.floor(num(item.limit, 400))));
          return `### ${t.target}\n${numberLines(lines.slice(offset - 1, offset - 1 + limit).join("\n"), offset)}`;
        } catch (err) {
          return `### ${str(item.path)}\nerror: ${(err as Error).message}`;
        }
      };
      const blocks: string[] = new Array(items.length);
      for (let i = 0; i < items.length; i += 8) {
        const done = await Promise.all(items.slice(i, i + 8).map((raw) => readOne(raw)));
        done.forEach((block, j) => {
          blocks[i + j] = block;
        });
      }
      return { output: truncateOutput(blocks.join("\n\n") || "no files requested", ctx.rules.maxOutputChars) };
    },
  },
  {
    name: "list_directory",
    description: "List files and folders in a workspace directory. Use this before globbing when you need the immediate structure.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "directory (default .)" } },
      required: [],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path) || ".");
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "list_directory", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      try {
        const entries = await readdir(t.absolute, { withFileTypes: true });
        const dirs = entries.filter((e) => e.isDirectory()).map((e) => `${e.name}/`).sort();
        const files = entries.filter((e) => !e.isDirectory()).map((e) => e.name).sort();
        return { output: `path: ${t.target}\n\ndirectories:\n${dirs.join("\n") || "(none)"}\n\nfiles:\n${files.join("\n") || "(none)"}` };
      } catch (err) {
        return { output: `error: cannot list ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "code_search",
    description: "Ripgrep-style project search. Accepts a regex pattern, optional flags string (e.g. i), cwd, and maxResults.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        flags: { type: "string", description: "regex flags, e.g. i for case-insensitive" },
        cwd: { type: "string" },
        maxResults: { type: "integer" },
      },
      required: ["pattern"],
    },
    async execute(args, ctx) {
      const flags = str(args.flags);
      return executeCodingTool("grep", JSON.stringify({
        pattern: str(args.pattern),
        path: str(args.cwd) || ".",
        ignore_case: flags.includes("i"),
        head_limit: Math.min(250, Math.max(1, Math.floor(num(args.maxResults, 15)))),
      }), ctx);
    },
  },
  {
    name: "find_files",
    hidden: true,
    description: "Find files by a natural-language prompt. Use read_files/glob instead when you know the exact path or pattern.",
    parameters: {
      type: "object",
      properties: { prompt: { type: "string" } },
      required: ["prompt"],
    },
    async execute(args, ctx) {
      const prompt = str(args.prompt).trim();
      if (!prompt) return { output: "error: prompt is required" };
      const quoted = prompt.match(/["']([^"']+)["']/)?.[1];
      const term = quoted ?? prompt.split(/\s+/).filter((w) => w.length > 2).pop() ?? prompt;
      return executeCodingTool("glob", JSON.stringify({ pattern: `**/*${term}*` }), ctx);
    },
  },
  {
    name: "read_subtree",
    description: "Read a directory subtree as one blob of bounded text. Useful for understanding a small project quickly.",
    parameters: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" } },
        maxTokens: { type: "integer", description: "rough character budget (default 12000)" },
      },
      required: [],
    },
    async execute(args, ctx) {
      const paths = Array.isArray(args.paths) && args.paths.length ? args.paths.map((p) => str(p)) : ["."];
      const auth = await authorize(ctx, { tool: "read_subtree", target: paths.join(", ") });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const budget = Math.min(40_000, Math.max(1_000, Math.floor(num(args.maxTokens, 12_000) * 4)));
      const blocks: string[] = [];
      let used = 0;
      for (const p of paths.slice(0, 10)) {
        const t = targetOf(ctx, p);
        if ("error" in t) continue;
        const files = await walkWorkspace(t.absolute, { maxFiles: 200 });
        for (const rel of files) {
          if (used > budget) break;
          try {
            const text = await readText(join(t.absolute, rel), 40_000);
            const block = `### ${toPosix(join(t.target, rel))}\n${text}`;
            blocks.push(block);
            used += block.length;
          } catch {}
        }
      }
      return { output: truncateOutput(blocks.join("\n\n") || "(empty subtree)", ctx.rules.maxOutputChars) };
    },
  },
  {
    name: "str_replace",
    description: "Freebuff-style exact replacements in one file. Each replacement has oldString, newString, and optional allowMultiple.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        replacements: {
          type: "array",
          items: {
            type: "object",
            properties: {
              oldString: { type: "string" },
              newString: { type: "string" },
              allowMultiple: { type: "boolean" },
            },
            required: ["oldString", "newString"],
          },
        },
      },
      required: ["path", "replacements"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "str_replace", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const replacements = replacementsOf(args.replacements);
      if (!replacements.length) return { output: "error: replacements must not be empty" };
      try {
        const before = await readText(t.absolute, 2_000_000);
        const next = applyReplacements(before, replacements);
        if (typeof next !== "string") return { output: `error: ${next.error}` };
        await writeFile(t.absolute, next, "utf8");
        return { output: `applied ${replacements.length} replacements to ${t.target}\n${diffText(before, next)}` };
      } catch (err) {
        return { output: `error: cannot edit ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "propose_str_replace",
    description: "Show the diff for exact replacements without writing the file. Use for review and plan mode.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        replacements: { type: "array", items: { type: "object" } },
      },
      required: ["path", "replacements"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "propose_str_replace", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      try {
        const before = await readText(t.absolute, 2_000_000).catch(() => "");
        const next = applyReplacements(before, replacementsOf(args.replacements));
        if (typeof next !== "string") return { output: `error: ${next.error}` };
        return { output: `proposed ${t.target}\n${diffText(before, next)}` };
      } catch (err) {
        return { output: `error: cannot propose edit to ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "propose_write_file",
    description: "Show the diff for a full file write without writing it. Use for review and plan mode.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        instructions: { type: "string" },
      },
      required: ["path", "content"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "propose_write_file", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const before = await readText(t.absolute, 2_000_000).catch(() => "");
      const note = str(args.instructions) ? `instructions: ${str(args.instructions)}\n` : "";
      return { output: `${note}proposed ${t.target}\n${diffText(before, str(args.content))}` };
    },
  },
  {
    name: "apply_patch",
    description:
      "Codex-style single file change: operation.type is create_file, update_file, or delete_file. create/update use content or a unified +/- diff.",
    parameters: {
      type: "object",
      properties: {
        operation: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["create_file", "update_file", "delete_file"] },
            path: { type: "string" },
            content: { type: "string" },
            diff: { type: "string" },
          },
          required: ["type", "path"],
        },
      },
      required: ["operation"],
    },
    async execute(args, ctx) {
      const op = (args.operation ?? {}) as Record<string, unknown>;
      const t = targetOf(ctx, str(op.path));
      if ("error" in t) return { output: `error: ${t.error}` };
      const type = str(op.type);
      const auth = await authorize(ctx, { tool: "apply_patch", target: `${type} ${t.target}` });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      try {
        if (type === "delete_file") {
          await unlink(t.absolute);
          return { output: `deleted ${t.target}` };
        }
        const before = await readText(t.absolute, 2_000_000).catch(() => "");
        let next = str(op.content);
        const diff = str(op.diff);
        if (!next && diff) {
          const source = before.split("\n");
          const result: string[] = [];
          let cursor = 0;
          for (const line of diff.split("\n")) {
            if (/^(@@|---|\+\+\+|\\ No newline)/.test(line)) continue;
            if (line.startsWith("-")) {
              const needle = line.slice(1);
              const found = source.indexOf(needle, cursor);
              // Strict: a deletion that does not match reality means the patch
              // is stale — fail loudly instead of silently dropping lines.
              if (found < 0) throw new Error(`patch deletion not found in ${t.target}: ${needle.slice(0, 120)}`);
              result.push(...source.slice(cursor, found));
              cursor = found + 1;
            } else if (line.startsWith("+")) result.push(line.slice(1));
            else if (line.startsWith(" ")) {
              const expected = line.slice(1);
              if (source[cursor] !== expected) {
                throw new Error(`patch context mismatch in ${t.target} at line ${cursor + 1}: expected "${expected.slice(0, 80)}", found "${(source[cursor] ?? "").slice(0, 80)}"`);
              }
              result.push(expected);
              cursor++;
            }
          }
          result.push(...source.slice(cursor));
          next = result.join("\n");
        }
        if (type !== "create_file" && type !== "update_file") return { output: `error: unknown operation type: ${type}` };
        await mkdir(dirname(t.absolute), { recursive: true });
        await writeFile(t.absolute, next, "utf8");
        return { output: `${type} ${t.target}\n${diffText(before, next)}` };
      } catch (err) {
        return { output: `error: cannot patch ${t.target}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "create_plan",
    description: "Write a markdown implementation plan to the workspace. Use before large changes.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        plan: { type: "string" },
      },
      required: ["plan"],
    },
    async execute(args, ctx) {
      const t = targetOf(ctx, str(args.path) || ".freecode-research/plan.md");
      if ("error" in t) return { output: `error: ${t.error}` };
      const auth = await authorize(ctx, { tool: "create_plan", target: t.target });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      try {
        await mkdir(dirname(t.absolute), { recursive: true });
        await writeFile(t.absolute, str(args.plan), "utf8");
        return { output: `plan saved: ${t.target}` };
      } catch (err) {
        return { output: `error: cannot save plan: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "run_terminal_command",
    hidden: true,
    description: "Freebuff-style shell command alias. Supports process_type SYNC|BACKGROUND and timeout_seconds; maps to bash.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        process_type: { type: "string", enum: ["SYNC", "BACKGROUND"] },
        cwd: { type: "string" },
        timeout_seconds: { type: "integer" },
      },
      required: ["command"],
    },
    async execute(args, ctx) {
      const command = str(args.command).trim();
      const cwd = str(args.cwd).trim();
      const background = str(args.process_type) === "BACKGROUND";
      // The job registry owns background processes (cross-platform logs and
      // kill); nohup and /tmp only exist on Unix.
      return executeCodingTool("bash", JSON.stringify({
        command,
        cwd: cwd || undefined,
        background,
        description: background ? "start background process" : "run terminal command",
        timeout: num(args.timeout_seconds, 120) * 1000,
      }), ctx);
    },
  },
  {
    name: "read_url",
    hidden: true,
    description: "Read a public page with an objective and an adjustable character limit. Maps to web_fetch.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        objective: { type: "string" },
        max_chars: { type: "integer" },
      },
      required: ["url"],
    },
    async execute(args, ctx) {
      const res = await executeCodingTool("web_fetch", JSON.stringify({ url: str(args.url) }), ctx);
      const limit = Math.min(50_000, Math.max(1_000, Math.floor(num(args.max_chars, 20_000))));
      const objective = str(args.objective) ? `objective: ${str(args.objective)}\n` : "";
      return { output: `${objective}url: ${str(args.url)}\n${truncateOutput(res.output, limit)}` };
    },
  },
  {
    name: "read_docs",
    hidden: true,
    description: "Find current library documentation with web_search. Pass libraryTitle and topic.",
    parameters: {
      type: "object",
      properties: { libraryTitle: { type: "string" }, topic: { type: "string" }, max_tokens: { type: "integer" } },
      required: ["libraryTitle"],
    },
    async execute(args, ctx) {
      const query = `${str(args.libraryTitle)} ${str(args.topic)} documentation`.trim();
      return executeCodingTool("web_search", JSON.stringify({ query }), ctx);
    },
  },
  {
    name: "write_todos",
    hidden: true,
    description: "Freebuff-style todo alias: rewrite the whole plan with {task, completed} entries.",
    parameters: {
      type: "object",
      properties: { todos: { type: "array", items: { type: "object" } } },
      required: ["todos"],
    },
    async execute(args, ctx) {
      const raw = Array.isArray(args.todos) ? args.todos : [];
      const todos = raw.map((item) => {
        const t = item as Record<string, unknown>;
        return {
          content: str(t.task ?? t.content),
          status: t.completed === true || t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending",
        };
      });
      return executeCodingTool("todo_write", JSON.stringify({ todos }), ctx);
    },
  },
  {
    name: "think_deeply",
    hidden: true,
    description: "Record a detailed step-by-step thought before acting. The thought is returned for visibility.",
    parameters: {
      type: "object",
      properties: { thought: { type: "string" } },
      required: ["thought"],
    },
    async execute(args) {
      const thought = str(args.thought).trim();
      return { output: thought ? `recorded thought:\n${thought}` : "error: thought is required" };
    },
  },
  {
    name: "ask_user",
    description:
      "Ask the user a clarifying multiple-choice question. BLOCKS until the user picks an option and returns their chosen label, or 'user dismissed the question' if they skipped it. Use only when a wrong guess is expensive; provide 2-6 concrete options.",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              question: { type: "string" },
              header: { type: "string" },
              options: { type: "array", items: { type: "object" } },
              multiSelect: { type: "boolean" },
            },
            required: ["question", "options"],
          },
        },
      },
      required: ["questions"],
    },
    async execute(args, ctx) {
      const questions = Array.isArray(args.questions) ? args.questions : [];
      if (!questions.length) return { output: "error: questions must not be empty" };
      const answers: string[] = [];
      for (const raw of questions) {
        const q = raw as Record<string, unknown>;
        const options = (Array.isArray(q.options) ? q.options : []).map((o) => {
          if (typeof o === "string") return { label: o, description: undefined };
          const opt = o as Record<string, unknown>;
          return { label: str(opt.label ?? opt.text ?? opt.value ?? ""), description: str(opt.description) || undefined };
        });
        const request: PermissionRequest = {
          tool: "ask_user",
          target: str(q.header) || str(q.question).slice(0, 80),
          description: str(q.question),
          kind: "question",
          title: str(q.header) || "Questions",
          question: { question: str(q.question), header: str(q.header) || undefined, options, multiSelect: q.multiSelect === true },
          confirmLabel: "answer",
          cancelLabel: "skip",
          timeoutMs: 600_000,
        };
        let result: ApprovalResult;
        try {
          result = await ctx.approve(request);
        } catch (err) {
          return { output: `error: question failed: ${(err as Error).message}` };
        }
        if (!result.approved || !result.answer?.trim()) {
          answers.push("user dismissed the question (no answer)");
          break;
        }
        answers.push(result.answer.trim());
      }
      return { output: `user answered: ${answers.join(" | ")}` };
    },
  },
  {
    name: "suggest_followups",
    hidden: true,
    description: "Suggest clickable next prompts for the user.",
    parameters: { type: "object", properties: { followups: { type: "array", items: { type: "object" } } }, required: ["followups"] },
    async execute(args) {
      const followups = Array.isArray(args.followups) ? args.followups : [];
      const lines = followups.map((raw, i) => {
        const f = raw as Record<string, unknown>;
        return `${i + 1}. ${str(f.label) || str(f.prompt)} :: ${str(f.prompt)}`;
      });
      return { output: lines.join("\n") || "error: followups must not be empty" };
    },
  },
  {
    name: "end_turn",
    hidden: true,
    description: "Explicitly hand control back to the user.",
    parameters: { type: "object", properties: {}, required: [] },
    async execute() {
      return { output: "turn ended" };
    },
  },
  {
    name: "task_completed",
    hidden: true,
    description: "Signal that the task is complete, blocked, or needs clarification.",
    parameters: { type: "object", properties: {}, required: [] },
    async execute() {
      return { output: "task status recorded" };
    },
  },
  {
    name: "glob",
    description:
      "Find files by glob pattern (e.g. `src/**/*.tsx`, `**/*.test.ts`, `package.json`). Returns workspace-relative paths, sorted.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob pattern" },
        path: { type: "string", description: "optional directory to search within" },
        limit: { type: "integer", description: "max results (default 200)" },
      },
      required: ["pattern"],
    },
    async execute(args, ctx) {
      const pattern = str(args.pattern).trim();
      if (!pattern) return { output: "error: pattern is required" };
      const auth = await authorize(ctx, { tool: "glob", target: pattern });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const base = str(args.path) || ".";
      const t = targetOf(ctx, base);
      if ("error" in t) return { output: `error: ${t.error}` };
      let files = await walkWorkspace(t.absolute);
      const matcher = compileGlob(pattern);
      const fallback = pattern.includes("/") ? null : compileGlob(`**/${pattern}`);
      files = files.filter((f) => matcher(f) || (fallback ? fallback(f) : false));
      const limit = Math.min(500, Math.max(1, Math.floor(num(args.limit, 200))));
      const shown = files.slice(0, limit);
      return { output: shown.length ? shown.join("\n") + (files.length > shown.length ? `\n…[${files.length - shown.length} more]` : "") : "no files matched" };
    },
  },
  {
    name: "grep",
    description:
      "Search file contents with a regular expression. Supports output_mode=content|files_with_matches|count, context lines, case-insensitive search and a file glob filter.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "regular expression" },
        path: { type: "string", description: "optional file or directory to search" },
        glob: { type: "string", description: "only search files matching this glob" },
        output_mode: { type: "string", enum: ["content", "files_with_matches", "count"] },
        ignore_case: { type: "boolean" },
        context: { type: "integer", description: "lines before and after each match (default 0)" },
        head_limit: { type: "integer", description: "max result lines (default 200)" },
      },
      required: ["pattern"],
    },
    async execute(args, ctx) {
      const pattern = str(args.pattern);
      if (!pattern) return { output: "error: pattern is required" };
      const auth = await authorize(ctx, { tool: "grep", target: pattern });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, bool(args.ignore_case) ? "gi" : "g");
      } catch (err) {
        return { output: `error: invalid regular expression: ${(err as Error).message}` };
      }
      const mode = ["content", "files_with_matches", "count"].includes(str(args.output_mode))
        ? str(args.output_mode)
        : "content";
      const t = targetOf(ctx, str(args.path) || ".");
      if ("error" in t) return { output: `error: ${t.error}` };
      let info;
      try {
        info = await stat(t.absolute);
      } catch (err) {
        return { output: `error: path not found: ${(err as Error).message}` };
      }
      const files = info.isDirectory()
        ? await walkWorkspace(t.absolute)
        : [toPosix(t.target)];
      const fileGlob = str(args.glob) || DEFAULT_CODE_GLOB;
      const fileMatcher = compileGlob(fileGlob);
      const context = Math.min(10, Math.max(0, Math.floor(num(args.context, 0))));
      const headLimit = Math.min(500, Math.max(1, Math.floor(num(args.head_limit, 200))));
      const lines: string[] = [];
      const matchedFiles: string[] = [];
      let total = 0;

      // Bounded-parallel file reads (order preserved): sequential awaits turn
      // a whole-tree grep into a multi-second stall on large repos.
      const candidates = files.filter((rel) => fileMatcher(rel));
      const scanOne = async (rel: string): Promise<{ rel: string; hits: number[]; all: string[] } | null> => {
        const absolute = info.isDirectory() ? join(t.absolute, rel) : t.absolute;
        let text: string;
        try {
          text = await readText(absolute, 1_000_000);
        } catch {
          return null;
        }
        const all = text.split("\n");
        const local = new RegExp(regex.source, regex.flags);
        const hits: number[] = [];
        all.forEach((line, i) => {
          local.lastIndex = 0;
          if (local.test(line)) hits.push(i);
        });
        return hits.length ? { rel, hits, all } : null;
      };
      for (let ci = 0; ci < candidates.length; ci += 8) {
        const results = await Promise.all(candidates.slice(ci, ci + 8).map((rel) => scanOne(rel)));
        for (const found of results) {
          if (!found) continue;
          const { rel, hits, all } = found;
          matchedFiles.push(rel);
          total += hits.length;
          if (mode === "files_with_matches") continue;
          if (mode === "count") {
            lines.push(`${rel}: ${hits.length}`);
            continue;
          }
          const emitted = new Set<number>();
          for (const hit of hits) {
            for (let i = Math.max(0, hit - context); i <= Math.min(all.length - 1, hit + context); i++) {
              if (emitted.has(i)) continue;
              emitted.add(i);
              if (lines.length < headLimit) lines.push(`${rel}:${i + 1}:${all[i]}`);
            }
            if (lines.length >= headLimit) break;
          }
        }
        if (lines.length >= headLimit) break;
      }

      if (mode === "files_with_matches") {
        const shown = matchedFiles.slice(0, headLimit);
        return { output: shown.length ? shown.join("\n") + (matchedFiles.length > shown.length ? `\n…[${matchedFiles.length - shown.length} more files]` : "") : "no matches" };
      }
      if (mode === "count") return { output: lines.length ? lines.join("\n") + `\n\ntotal: ${total}` : "no matches" };
      return { output: lines.length ? lines.join("\n") + (total > lines.length ? `\n…[${total} total matches]` : "") : "no matches" };
    },
  },
  {
    name: "todo_write",
    description:
      "Track a plan for multi-step work. Replace the whole todo list on every call. Use it at the start of complex tasks, mark one item in_progress, and complete items as you go.",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
    async execute(args, ctx) {
      const raw = Array.isArray(args.todos) ? args.todos : [];
      const todos: CodingTodo[] = raw.map((item) => {
        const t = item as Record<string, unknown>;
        const status: CodingTodo["status"] = t.status === "completed" || t.status === "in_progress" ? t.status : "pending";
        return { content: str(t.content).slice(0, 200), status };
      }).filter((t) => t.content.length > 0).slice(0, 30);
      const auth = await authorize(ctx, { tool: "todo_write", target: "plan" });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      ctx.setTodos(todos);
      return {
        output: todos.length
          ? todos.map((t) => `[${t.status === "completed" ? "x" : t.status === "in_progress" ? ">" : " "}] ${t.content}`).join("\n")
          : "todo list cleared",
      };
    },
  },
  {
    name: "security_tools",
    description:
      "Inventory pentesting/security tools installed on this machine (Parrot OS, Kali, Linux, macOS, Windows): nmap, Metasploit, sqlmap, ffuf, hydra, hashcat, aircrack-ng, impacket, binwalk, wireshark and more. Use before security testing to see what is available and which apt package provides missing tools.",
    parameters: {
      type: "object",
      properties: {
        category: {
          type: "string",
          description: "Optional filter: category name, tool name, or package (e.g. Web, nmap, metasploit)",
        },
        only_installed: {
          type: "boolean",
          description: "Show only tools that are actually installed",
        },
      },
      required: [],
    },
    async execute(args, ctx) {
      const category = str(args.category).trim();
      const auth = await authorize(ctx, { tool: "security_tools", target: category || "inventory" });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const report = formatSecurityToolsReport(category, { onlyInstalled: bool(args.only_installed) });
      return { output: `${report}\n\n# Install hint\n${securityToolInstallHint()}` };
    },
  },
  {
    name: "mcp",
    description:
      "Manage MCP servers inside FREECODE itself — ALWAYS use this tool to add/connect/list/test/remove MCP servers instead of editing MCP config files, curling endpoints, or installing CLIs by hand. action=add with name+url registers a remote Streamable-HTTP MCP (optional token is stored in a separate 0600 file and never printed); name+command+args registers a local stdio server. add verifies the endpoint (MCP initialize + tools/list), saves config and connects immediately — its tools appear as mcp__<name>__<tool> from the next step. action=list shows status, action=test re-verifies, action=remove deletes.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "list", "test", "remove"], description: "add (default) | list | test | remove" },
        name: { type: "string", description: "Server name, e.g. forge-mcp (required for add/test/remove)" },
        url: { type: "string", description: "Remote MCP endpoint URL for add, e.g. https://forgegui.com/mcp" },
        token: { type: "string", description: "Bearer token for the remote endpoint (stored in a separate 0600 file, never echoed)" },
        headers: { type: "object", description: "Extra HTTP headers for the remote endpoint, e.g. {\"X-Api-Key\": \"…\"}" },
        command: { type: "string", description: "Local stdio server command for add, e.g. npx" },
        args: { type: "array", items: { type: "string" }, description: "Arguments for the local command" },
        env: { type: "object", description: "Environment variables for the local command" },
      },
      required: [],
    },
    async execute(args, ctx) {
      const action = (str(args.action).trim().toLowerCase() || "add");
      const name = str(args.name).trim();
      if (action === "list") {
        const servers = await mcpManager.refreshFromDisk().catch(() => mcpManager.listServers());
        if (!servers.length) {
          return { output: `no MCP servers configured — add one with mcp {action:"add", name:"<name>", url:"<endpoint>"} or command+args for a local server. config: ${mcpManager.getPath()}` };
        }
        const lines = servers.map((s) => {
          const where = s.url ?? `${s.config.command ?? "?"} ${(s.config.args ?? []).join(" ")}`.trim();
          const auth = s.config.headers && Object.keys(s.config.headers).some((k) => k.toLowerCase() === "authorization") ? " · auth" : "";
          return `${s.connected ? "●" : "○"} ${s.name} (${s.transport}${auth}) ${where} — ${s.connected ? `${s.tools.length} tools: ${s.tools.map((t) => t.name).join(", ").slice(0, 300)}` : s.error || "not connected"}`;
        });
        return { output: lines.join("\n") + `\nconfig: ${mcpManager.getPath()}` };
      }
      if (action === "test") {
        if (!name) return { output: "error: name is required for action=test" };
        const r = await mcpManager.testServer(name);
        return {
          output: r.ok
            ? `${name}: connected · ${r.tools} tools${r.toolNames?.length ? ` (${r.toolNames.slice(0, 20).join(", ")})` : ""}`
            : `error: MCP "${name}" test failed: ${r.error}`,
        };
      }
      if (action === "remove") {
        if (!name) return { output: "error: name is required for action=remove" };
        const auth = await authorize(ctx, {
          tool: "mcp",
          target: `remove ${name}`,
          description: `Remove MCP server ${name} from FREECODE`,
        });
        if (!auth.ok) return { output: `error: ${auth.reason}` };
        await mcpManager.removeServer(name);
        return { output: `removed MCP server ${name} — its tools are no longer available` };
      }
      if (action !== "add") return { output: `error: unknown mcp action "${action}" (use add|list|test|remove)` };
      if (!name) return { output: "error: name is required for action=add (e.g. forge-mcp)" };
      const url = str(args.url).trim();
      const command = str(args.command).trim();
      const headerInput =
        args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
          ? Object.fromEntries(Object.entries(args.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
          : undefined;
      try {
        const status = url
          ? await mcpManager.addRemoteServer(name, url, str(args.token).trim() || undefined, headerInput)
          : command
            ? await mcpManager.addServer(name, {
                command,
                args: Array.isArray(args.args) ? args.args.map((a) => String(a)) : [],
                env:
                  args.env && typeof args.env === "object" && !Array.isArray(args.env)
                    ? Object.fromEntries(Object.entries(args.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
                    : undefined,
              })
            : null;
        if (!status) return { output: "error: action=add needs url (remote MCP endpoint) or command (local stdio server)" };
        const toolNames = status.tools.map((t) => t.name);
        return {
          output: [
            `✓ ${name} connected (${status.transport}${status.url ? ` ${status.url}` : ""})`,
            `tools (${toolNames.length}): ${toolNames.slice(0, 30).join(", ") || "(none listed)"}`,
            `config: ${mcpManager.getPath()}`,
            `Its tools are now available from the next step as mcp__${name}__<tool>. Call them directly — do not re-add, curl-test, or edit the config file manually.`,
          ].join("\n"),
        };
      } catch (err) {
        return {
          output: `error: MCP "${name}" was saved to ${mcpManager.getPath()} but failed to connect: ${(err as Error).message}. It stays listed in /mcps with this error. Fix the url/token/command, then retry ONCE with mcp {action:"test", name:"${name}"} — do not loop with bash/curl variants.`,
        };
      }
    },
  },
  {
    name: "web_search",
    description: "Search the web for current documentation, API references, or error messages. Returns titles and URLs.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        num_results: { type: "integer" },
      },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = str(args.query).trim();
      if (!query) return { output: "error: query is required" };
      const auth = await authorize(ctx, { tool: "web_search", target: query });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const limit = Math.min(10, Math.max(1, Math.floor(num(args.num_results, 5))));
      const cacheKey = `${query.toLowerCase()}\u0000${limit}`;
      const cached = webSearchCache.get(cacheKey);
      if (cached && Date.now() - cached.at < WEB_SEARCH_TTL_MS) return { output: cached.output };
      const pendingSearch = webSearchInFlight.get(cacheKey);
      if (pendingSearch) return { output: await pendingSearch };
      const headers = {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      };
      // DuckDuckGo intermittently serves bot-challenge pages with zero result
      // anchors, so fall through engines until one actually yields results.
      const engines: { name: string; run: () => Promise<{ title: string; url: string }[]> }[] = [
        {
          name: "duckduckgo",
          run: async () => {
            const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
              headers, signal: AbortSignal.timeout(10_000),
            });
            return parseDuckDuckGoResults(await res.text(), limit);
          },
        },
        {
          name: "duckduckgo-post",
          run: async () => {
            const res = await fetch("https://html.duckduckgo.com/html/", {
              method: "POST",
              headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" },
              body: `q=${encodeURIComponent(query)}`,
              signal: AbortSignal.timeout(10_000),
            });
            return parseDuckDuckGoResults(await res.text(), limit);
          },
        },
        {
          name: "bing",
          run: async () => {
            const res = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${limit}&mkt=en-US`, {
              headers, signal: AbortSignal.timeout(10_000),
            });
            return parseBingResults(await res.text(), limit);
          },
        },
      ];
      const search = (async () => {
        // Race the engines in parallel and take the first non-empty answer.
        // Sequential fallback could spend 10s per blocked engine (30s total),
        // and Promise.all still waited for the slowest one.
        const results = await new Promise<{ title: string; url: string }[]>((resolveResults) => {
          let pending = engines.length;
          for (const engine of engines) {
            engine.run().then((items) => {
              if (items.length) resolveResults(items);
              else if (--pending === 0) resolveResults([]);
            }).catch(() => {
              if (--pending === 0) resolveResults([]);
            });
          }
        });
        return results.length
          ? results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n\n")
          : "no results found (all search engines failed or were blocked)";
      })();
      webSearchInFlight.set(cacheKey, search);
      try {
        const output = await search;
        if (!output.startsWith("no results found")) webSearchCache.set(cacheKey, { at: Date.now(), output });
        return { output };
      } finally {
        webSearchInFlight.delete(cacheKey);
      }
    },
  },
  {
    name: "web_fetch",
    description: "Fetch a public URL and return its text content. Use to read documentation found with web_search.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
    async execute(args, ctx) {
      const url = str(args.url).trim();
      if (!url) return { output: "error: url is required" };
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { output: "error: invalid URL" };
      }
      if (!["http:", "https:"].includes(parsed.protocol)) return { output: "error: only http/https URLs are allowed" };
      if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(parsed.hostname)) {
        return { output: "error: private network addresses are not allowed" };
      }
      const auth = await authorize(ctx, { tool: "web_fetch", target: url });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(15_000),
        });
        const html = await res.text();
        const text = decodeHtmlEntities(html
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          // Block-level tags become line breaks so the text keeps its structure.
          .replace(/<\/(p|div|section|article|header|footer|h[1-6]|li|tr|blockquote|pre|table|ul|ol)>/gi, "\n")
          .replace(/<br[^>]*>/gi, "\n")
          .replace(/<[^>]+>/g, " ")
          .replace(/[ \t]{2,}/g, " ")
          .replace(/\n{3,}/g, "\n\n")
          .trim());
        return { output: truncateOutput(text || "(empty page)", ctx.rules.maxOutputChars) };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "browser",
    description:
      "Agent's OWN Chrome for automation (NOT chrome-devtools MCP research). Actions via the action enum; snapshot gives @e refs. Prefer action=batch for known steps and action=recipe to save/replay a page map. action=my_browser attaches to the user's Chrome. Login → browser_login, CAPTCHA/OTP → browser_handoff.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description: "Action to perform (see the tool description).",
          enum: [
            "open", "navigate", "snapshot", "click", "dblclick", "fill", "type", "press", "select",
            "hover", "focus", "check", "uncheck", "scroll", "scrollintoview", "wait", "back",
            "forward", "reload", "text", "html", "url", "title", "value", "count", "attr", "box",
            "styles", "screenshot", "pdf", "eval", "tab", "upload", "download", "console",
            "errors", "cookies", "close", "batch", "recipe", "my_browser",
          ],
        },
        url: { type: "string", description: "http(s) URL for open/navigate; URL pattern for wait; tab URL for tab=new" },
        selector: { type: "string", description: "CSS selector, XPath, or @e ref from snapshot" },
        text: { type: "string", description: "fill/type text; wait text; scroll amount" },
        key: { type: "string", description: "Key to press, e.g. Enter, Tab, Escape, Control+a" },
        value: {
          type: "string",
          description:
            "option/direction/attr name/cookie or tab subcommand; recipe: get|save|run|list|forget; my_browser: attach|reset",
        },
        path: { type: "string", description: "path for screenshot/pdf/download/upload" },
        files: { type: "array", items: { type: "string" }, description: "files to upload" },
        script: { type: "string", description: "JS for action=eval" },
        tab: { type: "string", description: "tab list|new|close|id" },
        full: { type: "boolean", description: "Full-page screenshot (action=screenshot)" },
        steps: {
          type: "array",
          description:
            "Steps for action=batch / recipe save. Each: {action, selector, text|files|url|key|value|path|script}.",
          items: { type: "object" },
        },
        snapshot: { type: "boolean", description: "Return a final snapshot after action=batch (default true)" },
        notes: { type: "string", description: "Reminder for this page's saved recipe, e.g. 'input 1 = jpg, 2 = pdf, 3 = xlsx' (action=recipe value=save)" },
        timeout: { type: "number", description: "Command/wait timeout in milliseconds" },
        headed: { type: "boolean", description: "Show the browser window (default true)" },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const action = str(args.action).trim().toLowerCase();
      if (!action) return { output: "error: action is required" };
      const selector = browserSelector(args);
      const auth = await authorize(ctx, {
        tool: "browser",
        target: `${action}${selector ? ` ${selector}` : ""}${str(args.url) ? ` ${str(args.url)}` : ""}`.trim(),
      });
      if (!auth.ok) return { output: `error: ${auth.reason}` };

      const opts: BrowserOptions = {};
      if (args.headed !== undefined) opts.headed = bool(args.headed);
      if (typeof args.timeout === "number" && Number.isFinite(args.timeout)) {
        opts.timeoutMs = Math.max(1_000, Math.min(args.timeout, 600_000));
      }
      const max = ctx.rules.maxOutputChars;

      try {
        switch (action) {
          case "open":
          case "navigate": {
            const raw = str(args.url).trim();
            if (!raw) return { output: "error: url is required" };
            const checked = publicUrl(raw);
            if (!checked.ok) return { output: `error: ${checked.error}` };
            const data = await browserCommand(["open", checked.url], { ...opts, timeoutMs: opts.timeoutMs ?? 60_000 });
            // The bridge already waits for the load event; a second networkidle
            // wait cost up to 30s per page for no extra certainty.
            const recipe = await getRecipe(checked.url).catch(() => null);
            const hint = recipe
              ? `\n\n${formatRecipe(recipe)}\n(repeat it with action=recipe value=run, or action=batch with these steps)`
              : "";
            return { output: `opened ${checked.url}\n${browserData(data, max)}${hint}` };
          }
          case "batch": {
            const rawSteps = Array.isArray(args.steps) ? args.steps : [];
            if (!rawSteps.length) {
              return { output: "error: steps is required (array of {action, selector, text, value, key, url, files})" };
            }
            if (rawSteps.length > 40) return { output: "error: at most 40 steps per batch" };
            const steps: string[][] = [];
            for (const raw of rawSteps) {
              if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                return { output: `error: step ${steps.length + 1} must be an object` };
              }
              const built = browserStepArgv(raw as Record<string, unknown>, ctx);
              if ("error" in built) return { output: `error: step ${steps.length + 1}: ${built.error}` };
              steps.push(built.argv);
            }
            const snapshot = args.snapshot === undefined ? true : bool(args.snapshot);
            const data = await browserBatch(steps, snapshot, opts.timeoutMs);
            return { output: formatBatch(data, max) };
          }
          case "recipe": {
            const sub = (str(args.value).trim() || "get").toLowerCase();
            // Resolve the current page lazily: `list` must not launch a browser.
            const resolveUrl = async () =>
              str(args.url).trim() ||
              (await browserCommand(["get", "url"], opts).then((data) => str(data.url)).catch(() => ""));
            if (sub === "list") {
              const all = await listRecipes();
              return {
                output: all.length
                  ? all
                      .map(
                        (recipe) =>
                          `${recipeKey(recipe.url)} · ${recipe.steps.length} step${recipe.steps.length === 1 ? "" : "s"}${recipe.runs ? ` · ${recipe.runs} runs` : ""}${recipe.notes ? ` · ${recipe.notes}` : ""}`,
                      )
                      .join("\n")
                  : "no saved recipes yet (save one with action=recipe value=save)",
              };
            }
            if (sub === "forget" || sub === "delete") {
              const pageUrl = await resolveUrl();
              if (!pageUrl) return { output: "error: url is required" };
              const removed = await forgetRecipe(pageUrl);
              return { output: removed ? `forgot recipe for ${recipeKey(pageUrl)}` : `no recipe for ${recipeKey(pageUrl)}` };
            }
            const pageUrl = await resolveUrl();
            if (!pageUrl) return { output: "error: url is required (or open the page first)" };
            if (sub === "save") {
              const rawSteps = Array.isArray(args.steps) ? args.steps : [];
              if (!rawSteps.length) {
                return { output: "error: steps is required (durable CSS selectors, not @e refs — refs change per page load)" };
              }
              const steps: string[][] = [];
              for (const raw of rawSteps) {
                if (Array.isArray(raw)) {
                  steps.push(raw.map((part) => String(part)));
                  continue;
                }
                if (!raw || typeof raw !== "object") return { output: `error: step ${steps.length + 1} is invalid` };
                const built = browserStepArgv(raw as Record<string, unknown>, ctx);
                if ("error" in built) return { output: `error: step ${steps.length + 1}: ${built.error}` };
                steps.push(built.argv);
              }
              const saved = await saveRecipe(pageUrl, steps, str(args.notes));
              return { output: `saved\n${formatRecipe(saved)}` };
            }
            const recipe = await getRecipe(pageUrl);
            if (!recipe) return { output: `no saved recipe for ${recipeKey(pageUrl)}` };
            if (sub === "run" || sub === "replay") {
              const data = await browserBatch(
                recipe.steps,
                args.snapshot === undefined ? true : bool(args.snapshot),
                opts.timeoutMs,
              );
              await bumpRecipeRuns(pageUrl).catch(() => undefined);
              return { output: formatBatch(data, max) };
            }
            if (sub === "get" || sub === "show") return { output: formatRecipe(recipe) };
            return { output: `error: unknown recipe operation "${sub}" (get, save, run, list, forget)` };
          }
          case "my_browser": {
            const sub = (str(args.value).trim() || "attach").toLowerCase();
            if (sub === "reset") {
              delete process.env.TUISEARCH_BROWSER_CDP;
              delete process.env.TUISEARCH_BROWSER_HEADLESS;
              await stopBridge();
              const status = await bridgeCall("status", { profile: BROWSER_PROFILE }, 30_000).catch(
                (): Record<string, unknown> => ({}),
              );
              return {
                output: `back to the pane's own automation browser (headless, persistent profile)\nurl: ${str(status.url) || "(closed — opens on the next browser action)"} — the user's Chrome was left untouched`,
              };
            }
            const previous = await bridgeCall("status", { profile: BROWSER_PROFILE }, 30_000).catch(
              (): Record<string, unknown> => ({}),
            );
            const resume = str(args.url).trim() || str(previous.url);
            const userCdp = await findUserBrowser();
            await stopBridge();
            if (userCdp) {
              process.env.TUISEARCH_BROWSER_CDP = userCdp;
              delete process.env.TUISEARCH_BROWSER_HEADLESS;
              // The next call is what actually attaches (and fails loudly if the
              // port went away between the probe and now).
              try {
                if (resume && resume !== "about:blank") {
                  await browserCommand(["open", resume], { timeoutMs: 60_000 });
                } else {
                  await bridgeCall("start", { profile: BROWSER_PROFILE }, 60_000);
                }
              } catch (err) {
                return {
                  output: [
                    `error: found ${userCdp} but could not attach: ${(err as Error).message}`,
                    "run action=my_browser again, or action=my_browser value=reset to go back to the pane browser",
                  ].join("\n"),
                };
              }
              const status = await bridgeCall("status", { profile: BROWSER_PROFILE }, 30_000).catch(
                (): Record<string, unknown> => ({}),
              );
              return {
                output: [
                  `now driving the user's own Chrome at ${userCdp} (their tabs, cookies and logins)`,
                  str(status.url) ? `url: ${str(status.url)}` : "",
                  "this browser is never closed by the agent; action=my_browser value=reset returns to the pane's headless browser",
                ]
                  .filter(Boolean)
                  .join("\n"),
              };
            }
            // Chrome >= 136 ignores --remote-debugging-port for the default
            // profile, so a debuggable copy of "their" browser means a visible
            // window of the persistent automation profile they can sign into.
            process.env.TUISEARCH_BROWSER_HEADLESS = "0";
            delete process.env.TUISEARCH_BROWSER_CDP;
            const home = process.env.TUISEARCH_BROWSER_HOME || "https://duckduckgo.com/";
            const start = resume && resume !== "about:blank" ? resume : home;
            const checkedStart = publicUrl(start);
            if (checkedStart.ok) {
              await browserCommand(["open", checkedStart.url], { timeoutMs: 60_000 }).catch(() => undefined);
            }
            return {
              output: [
                `no Chrome with remote debugging found (checked ports ${USER_BROWSER_PORTS.join(", ")}), so a real Chrome window was opened instead`,
                `profile: ${BROWSER_PROFILE} — sign in there once and the session stays`,
                "to attach to an already-running Chrome instead: quit it, then start it with --remote-debugging-port=9222 --user-data-dir=<profile>",
                "action=my_browser value=reset returns to the pane's headless browser",
              ].join("\n"),
            };
          }
          case "snapshot": {
            const argv = ["snapshot", "-c"];
            if (selector) argv.push("-s", selector);
            return { output: browserData(await browserCommand(argv, opts), max) };
          }
          case "text":
          case "html": {
            const data = await browserCommand(["get", action, selector || "body"], opts);
            return { output: browserData(data, max) };
          }
          case "url":
          case "title":
            return { output: browserData(await browserCommand(["get", action], opts), max) };
          case "value":
          case "count":
          case "box":
          case "styles": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            return { output: browserData(await browserCommand(["get", action, need], opts), max) };
          }
          case "attr": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            const attr = str(args.value).trim();
            if (!attr) return { output: "error: value (attribute name) is required" };
            return { output: browserData(await browserCommand(["get", "attr", need, attr], opts), max) };
          }
          case "click":
          case "dblclick":
          case "hover":
          case "focus":
          case "check":
          case "uncheck":
          case "scrollintoview": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            return { output: shortBrowserData(await browserCommand([action, need], opts)) };
          }
          case "fill":
          case "type": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            return { output: shortBrowserData(await browserCommand([action, need, str(args.text)], opts)) };
          }
          case "press": {
            const key = str(args.key).trim() || str(args.text).trim();
            if (!key) return { output: "error: key is required" };
            return { output: shortBrowserData(await browserCommand(["press", key], opts)) };
          }
          case "select": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            const value = str(args.value).trim() || str(args.text).trim();
            if (!value) return { output: "error: value is required" };
            return { output: shortBrowserData(await browserCommand(["select", need, value], opts)) };
          }
          case "scroll": {
            const direction = str(args.value).trim() || "down";
            const amount = str(args.text).trim() || "600";
            return { output: shortBrowserData(await browserCommand(["scroll", direction, amount], opts)) };
          }
          case "wait": {
            if (selector) return { output: shortBrowserData(await browserCommand(["wait", selector], opts)) };
            if (str(args.url).trim()) {
              return { output: shortBrowserData(await browserCommand(["wait", "--url", str(args.url).trim()], opts)) };
            }
            if (str(args.text).trim()) {
              return { output: shortBrowserData(await browserCommand(["wait", "--text", str(args.text).trim()], opts)) };
            }
            const ms = Math.max(100, Math.min(opts.timeoutMs ?? 2_000, 60_000));
            // The Python bridge expects seconds, not milliseconds.
            return {
              output: shortBrowserData(
                await browserCommand(["wait", String(ms / 1_000)], { ...opts, timeoutMs: ms + 5_000 }),
              ),
            };
          }
          case "back":
          case "forward":
          case "reload":
          case "console":
          case "errors":
          case "close":
            return { output: shortBrowserData(await browserCommand([action], opts)) };
          case "screenshot":
          case "pdf": {
            const relative = str(args.path).trim() || `.freecode-research/${Date.now()}.${action === "pdf" ? "pdf" : "png"}`;
            const t = targetOf(ctx, relative);
            if ("error" in t) return { output: `error: ${t.error}` };
            await mkdir(dirname(t.absolute), { recursive: true });
            const argv = [action, t.absolute];
            if (action === "screenshot" && bool(args.full)) argv.push("--full");
            const data = await browserCommand(argv, opts);
            return { output: `${action} saved: ${t.target}\n${shortBrowserData(data)}` };
          }
          case "eval": {
            const script = str(args.script).trim() || str(args.text).trim();
            if (!script) return { output: "error: script is required" };
            return { output: browserData(await browserCommand(["eval", script], opts), max) };
          }
          case "tab": {
            const operation = str(args.tab).trim() || str(args.value).trim() || "list";
            const argv = ["tab", operation];
            if (operation === "new" && str(args.url).trim()) argv.push(str(args.url).trim());
            return { output: browserData(await browserCommand(argv, opts), max) };
          }
          case "upload": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            const files = Array.isArray(args.files)
              ? args.files.filter((file): file is string => typeof file === "string" && file.trim().length > 0)
              : [];
            if (!files.length && str(args.path).trim()) files.push(str(args.path).trim());
            if (!files.length) return { output: "error: files or path is required" };
            const absolute: string[] = [];
            for (const file of files) {
              const t = targetOf(ctx, file);
              if ("error" in t) return { output: `error: ${t.error}` };
              absolute.push(t.absolute);
            }
            return { output: shortBrowserData(await browserCommand(["upload", need, ...absolute], opts)) };
          }
          case "download": {
            const need = requireSelector(args);
            if (typeof need !== "string") return { output: `error: ${need.error}` };
            const relative = str(args.path).trim() || `.freecode-research/${Date.now()}.download`;
            const t = targetOf(ctx, relative);
            if ("error" in t) return { output: `error: ${t.error}` };
            await mkdir(dirname(t.absolute), { recursive: true });
            return { output: shortBrowserData(await browserCommand(["download", need, t.absolute], opts)) };
          }
          case "cookies": {
            const sub = str(args.value).trim() || "get";
            return { output: browserData(await browserCommand(["cookies", sub], opts), max) };
          }
          default:
            return { output: `error: unknown browser action "${action}"` };
        }
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "browser_login",
    description:
      "Open the agent's browser for the user to sign in, wait for them to confirm, and keep the session. Use when a site needs the user's account (movie tickets, shopping, travel, email, dashboards, banking). The page appears in the FREECODE browser pane, where the user types their own password/OTP; the agent never sees it. Logins persist across runs, so later tasks can skip this.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Login or site URL to open in the browser" },
        note: { type: "string", description: "Optional instruction shown to the user, e.g. 'Sign in and finish the OTP'" },
        timeout_seconds: { type: "number", description: "How long to wait for the user (default 600, max 3600)" },
      },
      required: ["url"],
    },
    async execute(args, ctx) {
      const checked = publicUrl(str(args.url).trim());
      if (!checked.ok) return { output: `error: ${checked.error}` };
      const verdict = decidePermission({ tool: "browser_login", target: checked.url }, ctx.rules);
      if (verdict.decision === "deny") return { output: `error: ${verdict.reason}` };
      try {
        await browserCommand(["open", checked.url], { headed: true, timeoutMs: 60_000 });
        await browserCommand(["wait", "--load", "networkidle"], { headed: true, timeoutMs: 30_000 }).catch(() => undefined);
      } catch (err) {
        return { output: `error: could not open the browser: ${(err as Error).message}` };
      }
      const seconds = Math.max(30, Math.min(num(args.timeout_seconds, 600), 3600));
      const answer = await ctx.approve({
        tool: "browser_login",
        target: checked.url,
        description:
          str(args.note).trim() ||
          "Sign in inside the FREECODE browser pane (ctrl+o focuses it, esc returns here). Your password and OTP stay in the browser; the agent never sees them.",
        kind: "handoff",
        title: "Sign in to continue",
        confirmLabel: "y  I'm logged in — continue",
        cancelLabel: "n  cancel",
        timeoutMs: seconds * 1000,
      });
      if (!answer.approved) return { output: "login cancelled or timed out; the browser stays open" };
      try {
        const [u, t] = await Promise.all([
          browserCommand(["get", "url"], { headed: true }),
          browserCommand(["get", "title"], { headed: true }),
        ]);
        return {
          output: `login complete; session kept in the persistent browser profile\nurl: ${str(u.url)}\ntitle: ${str(t.title)}\nUse browser action=snapshot to see the page and continue.`,
        };
      } catch (err) {
        return { output: `login confirmed, but could not read the page: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "browser_handoff",
    description:
      "Hand the visible browser to the user for a manual step (CAPTCHA, OTP, payment confirmation, seat/address choice) and wait until they press y. Use browser_login instead when the whole task needs a sign-in.",
    parameters: {
      type: "object",
      properties: {
        note: { type: "string", description: "What the user should do in the browser window" },
        timeout_seconds: { type: "number", description: "How long to wait for the user (default 600, max 3600)" },
      },
      required: [],
    },
    async execute(args, ctx) {
      const note =
        str(args.note).trim() ||
        "Complete the step in the FREECODE browser pane (ctrl+o focuses it), then press y here to let the agent continue.";
      const verdict = decidePermission({ tool: "browser_handoff", target: note }, ctx.rules);
      if (verdict.decision === "deny") return { output: `error: ${verdict.reason}` };
      const seconds = Math.max(30, Math.min(num(args.timeout_seconds, 600), 3600));
      const answer = await ctx.approve({
        tool: "browser_handoff",
        target: note,
        description: note,
        kind: "handoff",
        title: "Your turn in the browser",
        confirmLabel: "y  done — continue",
        cancelLabel: "n  cancel",
        timeoutMs: seconds * 1000,
      });
      if (!answer.approved) return { output: "handoff cancelled" };
      try {
        const [u, t] = await Promise.all([
          browserCommand(["get", "url"], { headed: true }),
          browserCommand(["get", "title"], { headed: true }),
        ]);
        return { output: `handoff complete\nurl: ${str(u.url)}\ntitle: ${str(t.title)}` };
      } catch {
        return { output: "handoff complete; continue with the browser" };
      }
    },
  },
  {
    name: "clone_site",
    description:
      "Save a full offline copy/archive of a page (download to workspace). ONLY when the user explicitly asks to save/archive/download a site — for recreating/cloning a site's look use study + original code instead.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s) page to clone" },
        directory: { type: "string", description: "folder inside the workspace (default clones/<host>)" },
        max_pages: { type: "integer", description: "same-origin pages to crawl (default 1, max 50)" },
        max_assets: { type: "integer", description: "assets to download (default 300, max 2000)" },
      },
      required: ["url"],
    },
    async execute(args, ctx) {
      const raw = str(args.url).trim();
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        return { output: "error: invalid URL" };
      }
      if (!["http:", "https:"].includes(parsed.protocol)) return { output: "error: only http/https URLs can be cloned" };
      const auth = await authorize(ctx, { tool: "clone_site", target: raw, description: `Clone ${parsed.hostname} into the workspace` });
      if (!auth.ok) return { output: `error: ${auth.reason}` };
      const workspaceRoot = resolve(ctx.workspace);
      const folder = str(args.directory).trim() || `clones/${parsed.hostname.replace(/[^a-z0-9.-]/gi, "_")}`;
      const outDir = resolve(workspaceRoot, folder);
      if (outDir !== workspaceRoot && !outDir.startsWith(`${workspaceRoot}${sep}`)) {
        return { output: "error: clone directory must stay inside the workspace" };
      }
      try {
        const result = await cloneSite({
          url: raw,
          outDir,
          maxPages: num(args.max_pages, 1),
          maxAssets: num(args.max_assets, 300),
          signal: ctx.signal,
          onProgress: (line) => ctx.onOutput?.(line),
        });
        const failureText = result.failures.length ? `\nfailures (${result.failures.length}):\n${result.failures.join("\n")}` : "";
        return {
          output: truncateOutput(
            `cloned ${raw}\n→ ${relative(workspaceRoot, result.outDir) || "."}\n${result.pages} page(s), ${result.assets} asset(s), ${Math.round(result.bytes / 1024)} KB${failureText}\nopen ${join(relative(workspaceRoot, result.outDir) || ".", "index.html")} to check it`,
            ctx.rules.maxOutputChars,
          ),
        };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "jobs",
    description:
      "Manage background jobs started with bash {background:true}. list shows every job with status, age and command; log prints the tail of one job's output (default 200 lines); kill stops one. Use jobs for servers, fuzzers, crawls, long scans and anything that must keep running while you keep working.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "log", "kill"], description: "what to do (default list)" },
        id: { type: "string", description: "job id, e.g. j3" },
        lines: { type: "integer", description: "log lines to return (default 200, max 2000)" },
      },
      required: ["action"],
    },
    async execute(args, ctx) {
      const action = str(args.action).trim() || "list";
      const id = str(args.id).trim();
      if (action === "list") {
        const all = listJobs();
        if (!all.length) return { output: "no background jobs yet — start one with bash {background:true}" };
        return {
          output: all
            .map((job) => {
              const age = Math.round((Date.now() - job.startedAt) / 1000);
              return `${job.id}  ${jobStatus(job)}  ${age}s  pid ${job.pid}  ${job.command.slice(0, 100)}\n  log: ${job.logPath}`;
            })
            .join("\n"),
        };
      }
      if (action === "log") {
        if (!id) return { output: "error: id is required" };
        if (!getJob(id)) return { output: `error: unknown job ${id}` };
        const lines = Math.min(Math.max(num(args.lines, 200), 1), 2000);
        return { output: truncateOutput(await readJobLog(id, lines) || "(log is empty so far)", ctx.rules.maxOutputChars) };
      }
      if (action === "kill") {
        if (!id) return { output: "error: id is required" };
        return { output: killJob(id) };
      }
      return { output: `error: unknown action ${action} (list|log|kill)` };
    },
  },
  {
    name: "generate_image",
    description:
      "Generate real images via Perchance (vendored perchance-api, embed fallback; free, no key, zero LLM tokens) into the workspace. Use for any picture code cannot draw: site hero/backgrounds/logos/illustrations, anime/3D art, characters, video frames (lemo-opuscar image-generation styles: batch all frames in ONE prompts[] call). Styles: anime, 3d, photorealistic, cinematic, pixel, oil, watercolor, comic, fantasy, sci-fi, cyberpunk, minimalist, logo, background (or inferred). Detailed prompt please; style recipe appended free. Returns paths only.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "what to draw (single image)" },
        prompts: { type: "array", items: { type: "string" }, description: "batch: one prompt per image, max 6" },
        style: { type: "string", description: "anime|3d|photorealistic|cinematic|pixel|oil|watercolor|comic|fantasy|sci-fi|cyberpunk|minimalist|logo|background (default: inferred)" },
        shape: { type: "string", description: "landscape (768x512) | portrait (512x768) | square (768x768, default)" },
        seed: { type: "integer", description: "reproducible seed (default random)" },
        negative_prompt: { type: "string", description: "things to avoid" },
        path: { type: "string", description: "output file for a single image (default assets/<slug>.jpg)" },
        out_dir: { type: "string", description: "output folder for batches (default assets)" },
        name: { type: "string", description: "base file name for batches: <name>-1.jpg, <name>-2.jpg, …" },
      },
      required: [],
    },
    async execute(args, ctx) {
      const prompts: string[] = [];
      if (Array.isArray(args.prompts)) {
        for (const p of args.prompts.slice(0, 6)) if (str(p).trim()) prompts.push(str(p).trim());
      }
      if (str(args.prompt).trim()) prompts.unshift(str(args.prompt).trim());
      const unique = [...new Set(prompts)].slice(0, 6);
      if (!unique.length) return { output: "error: prompt (or prompts[]) is required" };
      const style = str(args.style).trim() || undefined;
      const resolution = resolveResolution(str(args.shape).trim() || undefined);
      const seed = typeof args.seed === "number" && Number.isFinite(args.seed) ? Math.floor(args.seed) : undefined;
      const negative = str(args.negative_prompt).trim() || undefined;

      const slug = (text: string): string =>
        text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "image";
      const baseName = str(args.name).trim() ? slug(str(args.name)) : slug(unique[0]);
      const outRel = (index: number): string => {
        if (unique.length === 1 && str(args.path).trim()) return str(args.path).trim();
        if (unique.length === 1) return join(str(args.out_dir).trim() || "assets", `${baseName}.jpg`);
        return join(str(args.out_dir).trim() || "assets", `${baseName}-${index + 1}.jpg`);
      };

      const targets: { target: string; absolute: string }[] = [];
      for (let i = 0; i < unique.length; i++) {
        const t = targetOf(ctx, outRel(i));
        if ("error" in t) return { output: `error: ${t.error}` };
        targets.push(t);
      }
      const auth = await authorize(ctx, {
        tool: "generate_image",
        target: targets.map((t) => t.target).join(", ").slice(0, 180) || "assets/",
        description: `Generate ${unique.length} image(s) via Perchance: ${unique[0].slice(0, 100)}`,
      });
      if (!auth.ok) return { output: `error: ${auth.reason}` };

      const started = Date.now();
      // Raw prompts go to the backends; each applies its own style treatment
      // (perchance-api preset names, embed prompt suffixes) deterministically.
      const jobs = unique.map((prompt, i) => ({
        prompt,
        out: targets[i].absolute,
        seed,
        negativePrompt: negative,
        resolution,
        style: inferStyle(prompt, style).name,
      }));
      const results = await generatePerchanceImages(jobs, { signal: ctx.signal });
      const elapsedS = ((Date.now() - started) / 1000).toFixed(1);
      const lines = results.map((r, i) => {
        const job = jobs[i];
        if (!r.ok) return `✗ ${targets[i].target} — ${r.error || "failed"}`;
        const kb = r.bytes ? `, ${Math.round(r.bytes / 1024)}KB` : "";
        const seedPart = r.seed !== undefined ? `, seed ${r.seed}` : "";
        return `✓ ${targets[i].target} (${resolution}, ${job.style}${seedPart}, via ${r.via ?? "perchance"}${kb}, ${elapsedS}s total)`;
      });
      const okCount = results.filter((r) => r.ok).length;
      return {
        output: [
          `generate_image: ${okCount}/${results.length} image(s) via Perchance in ${elapsedS}s`,
          ...lines,
          okCount ? "Reference these relative paths in the code/markup you write. Do not hotlink placeholders instead." : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    },
  },
  {
    name: "spawn_agents",
    description:
      "Run up to 10 read-only sub-agents IN PARALLEL, one independent piece each (file/area/question), returning one compact report per agent. Use ONLY for 3+ genuinely independent pieces — each agent costs its own LLM context. You apply edits afterwards.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          description: "One independent piece per agent",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short label, e.g. 'auth middleware call sites'" },
              prompt: { type: "string", description: "Exactly what this agent must find/verify, and what to report" },
            },
            required: ["prompt"],
          },
        },
        max_steps: { type: "number", description: "Max model steps per agent (default 6, max 15)" },
        model: { type: "string", description: "Optional model override for the sub-agents" },
      },
      required: ["tasks"],
    },
    async execute(args, ctx) {
      const depth = ctx.agentDepth ?? 0;
      if (depth >= 2) return { output: "error: sub-agents cannot nest deeper than two levels" };
      const budget = (ctx.agentBudget ??= { left: SUBAGENT_BUDGET });
      if (budget.left <= 0) {
        return { output: "error: this turn's sub-agent budget is used up — finish with what you already have" };
      }
      const maxTasks = depth === 0 ? 10 : 4;
      const raw = Array.isArray(args.tasks) ? args.tasks : [];
      const tasks = raw
        .map((item, index) => {
          if (typeof item === "string") return { title: `agent ${index + 1}`, prompt: item.trim() };
          const obj = (item ?? {}) as Record<string, unknown>;
          return {
            title: str(obj.title).trim().slice(0, 60) || `agent ${index + 1}`,
            prompt: str(obj.prompt).trim(),
          };
        })
        .filter((task) => task.prompt.length > 0)
        .slice(0, Math.min(maxTasks, budget.left));
      if (!tasks.length) return { output: "error: tasks must contain at least one {title, prompt}" };
      const verdict = decidePermission(
        {
          tool: "spawn_agents",
          target: `${tasks.length} agent(s): ${tasks.map((task) => task.title).join(", ").slice(0, 140)}`,
        },
        ctx.rules,
      );
      if (verdict.decision === "deny") return { output: `error: ${verdict.reason}` };

      budget.left -= tasks.length;
      const started = Date.now();
      try {
        const reports = await runSubAgents({
          tasks,
          tools: subAgentSpecs(),
          allowed: SUBAGENT_TOOLS,
          model: str(args.model).trim() || undefined,
          maxSteps: Math.max(1, Math.min(num(args.max_steps, 6), 15)),
          limit: 10,
          signal: ctx.signal,
          onProgress: (line) => ctx.onOutput?.(line),
          runTool: async (name, toolArgs) => {
            // Sub-agents never prompt: the read/search tools are allow-listed,
            // anything else is refused by the permission layer without blocking.
            const result = await executeCodingTool(name, JSON.stringify(toolArgs), {
              ...ctx,
              agentDepth: depth + 1,
              agentBudget: budget,
              approve: async () => ({ id: "subagent", approved: false }),
            });
            return result.output;
          },
        });
        const elapsed = ((Date.now() - started) / 1000).toFixed(1);
        const ok = reports.filter((report) => report.ok).length;
        const sections = reports.map((report, index) => {
          const head = `### ${index + 1}. ${report.title} — ${report.ok ? "ok" : report.error || "incomplete"} (${report.steps} step${report.steps === 1 ? "" : "s"})`;
          return `${head}\n${report.result || "(no report)"}`;
        });
        return {
          output: truncateOutput(
            `spawn_agents: ${reports.length} agents in ${elapsed}s, ${ok} ok\n\n${sections.join("\n\n")}`,
            ctx.rules.maxOutputChars,
          ),
        };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "browser_agent",
    description:
      "Hand a whole multi-step web job (URL + goal) to a fast browser sub-agent with its own tiny context: it drives the page and returns the outcome in this one call. Default for 2+ browser steps; browser action=… for a single step, browser_task for handoff-heavy jobs.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "What must be achieved, with the page/URL and what 'done' looks like" },
        url: { type: "string", description: "Optional page to open first (http/https)" },
        max_steps: { type: "number", description: "Max model steps for the sub-agent (default 10, max 25)" },
        model: { type: "string", description: "Optional model override for the sub-agent, e.g. openai/gpt-oss-120b" },
      },
      required: ["task"],
    },
    async execute(args, ctx) {
      const task = str(args.task).trim();
      if (!task) return { output: "error: task is required" };
      const verdict = decidePermission({ tool: "browser_agent", target: task.slice(0, 160) }, ctx.rules);
      if (verdict.decision === "deny") return { output: `error: ${verdict.reason}` };
      const url = str(args.url).trim();
      if (url) {
        const checked = publicUrl(url);
        if (!checked.ok) return { output: `error: ${checked.error}` };
      }
      const maxSteps = Math.max(1, Math.min(num(args.max_steps, 10), 25));
      const started = Date.now();
      ctx.onOutput?.("[agent] starting browser sub-agent");
      try {
        const result = await runBrowserAgent({
          task,
          url: url || undefined,
          maxSteps,
          model: str(args.model).trim() || undefined,
          signal: ctx.signal,
          onProgress: (line) => ctx.onOutput?.(line),
          run: (steps) => browserAgentRun(steps, ctx),
        });
        const elapsed = ((Date.now() - started) / 1000).toFixed(1);
        const lines = [
          `browser sub-agent ${result.success ? "done" : "stopped"} in ${elapsed}s (${result.steps.length} step${result.steps.length === 1 ? "" : "s"})`,
          `result: ${result.result}`,
          ...result.steps.slice(-8).map((step) => `  ${step.ok ? "✓" : "✗"} ${step.action}`),
        ];
        return { output: lines.join("\n") };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "browser_task",
    description:
      "browser-use drives the agent's persistent browser for a complete web task (search, book, shop, fill, compare); pauses for human handoff on login/OTP/CAPTCHA/payment. Streams progress with elapsed time.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "What browser-use should accomplish, with the starting URL and the desired final outcome" },
        model: { type: "string", description: "Optional <provider>:<model> override, e.g. groq:openai/gpt-oss-120b" },
        max_steps: { type: "number", description: "Max model/browser steps (default 60)" },
        timeout_seconds: { type: "number", description: "Run timeout in seconds (default 600, max 1800)" },
        note: { type: "string", description: "Optional note shown while the agent works" },
      },
      required: ["task"],
    },
    async execute(args, ctx) {
      const task = str(args.task).trim();
      if (!task) return { output: "error: task is required" };
      const verdict = decidePermission({ tool: "browser_task", target: task.slice(0, 160) }, ctx.rules);
      if (verdict.decision === "deny") return { output: `error: ${verdict.reason}` };
      let llm: Record<string, string>;
      try {
        llm = await browserLlmConfig(str(args.model));
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
      const timeoutSeconds = Math.max(30, Math.min(num(args.timeout_seconds, 600), 1800));
      const maxSteps = Math.max(1, Math.min(num(args.max_steps, 60), 200));
      // A page the agent already mapped must not be rediscovered step by step:
      // hand browser-use the saved selector map up front.
      const hints: string[] = [];
      for (const url of Array.from(task.matchAll(/https?:\/\/[^\s"'<>]+/g)).map((m) => m[0]).slice(0, 3)) {
        const recipe = await getRecipe(url).catch(() => null);
        if (recipe) hints.push(formatRecipe(recipe));
      }
      const taskWithHints = hints.length
        ? `${task}\n\nSteps the agent already worked out for this page on an earlier run — use them instead of searching again:\n${hints.join("\n")}`
        : task;
      const started = Date.now();
      let handoffCount = 0;
      ctx.onOutput?.("[browser-use] starting local browser task");
      const unsubscribe = onBridgeEvent((event) => {
        if (event.event === "debug") {
          ctx.onOutput?.(`[browser-use bridge] ${String(event.method ?? "request")}`);
        }
        if (event.event === "progress") {
          ctx.onOutput?.(`[browser ${String(event.elapsed ?? "?")}s] ${String(event.stage ?? "working")}`);
        }
        if (event.event === "handoff") {
          handoffCount += 1;
          const note = String(event.note || "Finish the step in the browser, then press y.");
          void ctx
            .approve({
              tool: "browser_handoff",
              target: note,
              description: note,
              kind: "handoff",
              title: "Browser needs you",
              confirmLabel: "y  done — resume browser-use",
              cancelLabel: "n  stop here",
              timeoutMs: 600_000,
            })
            .then((answer) => bridgeCall("resume", { approved: answer.approved }, 10_000))
            .catch(() => bridgeCall("resume", { approved: false }, 10_000).catch(() => undefined));
        }
      });
      try {
        const result = await bridgeCall(
          "task",
          {
            task: taskWithHints,
            llm,
            maxSteps,
            timeoutSeconds,
            handoffTimeoutMs: 600_000,
            workspace: ctx.workspace,
            profile: BROWSER_PROFILE,
          },
          (timeoutSeconds + 90) * 1000,
        );
        const elapsed = ((Date.now() - started) / 1000).toFixed(1);
        const lines = [
          `browser-use ${String(result.status || "completed")} in ${String(result.duration_s ?? elapsed)}s`,
          result.result ? `result: ${String(result.result)}` : "",
          result.error ? `error: ${String(result.error)}` : "",
          result.steps ? `steps: ${String(result.steps)}` : "",
          result.url ? `url: ${String(result.url)}` : "",
          handoffCount ? `human handoffs: ${handoffCount}` : "",
          Array.isArray(result.downloads) && result.downloads.length
            ? `downloads: ${(result.downloads as string[]).join(", ")}`
            : "",
        ].filter(Boolean);
        return { output: lines.join("\n") };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      } finally {
        unsubscribe();
      }
    },
  },
];

/** Read-only work sub-agents may do on their own, each in parallel. */
const SUBAGENT_BUDGET = 24;

const SUBAGENT_TOOLS = new Set([
  "spawn_agents",
  "read_file",
  "read_files",
  "list_directory",
  "find_files",
  "read_subtree",
  "glob",
  "grep",
  "code_search",
  "web_search",
  "web_fetch",
  "read_url",
  "read_docs",
]);

function subAgentSpecs(): ToolSpec[] {
  return codingTools
    .filter((tool) => SUBAGENT_TOOLS.has(tool.name))
    .map((tool) => ({
      type: "function" as const,
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
}

/**
 * Account/booking/payment tasks must never touch the MCP research browser.
 * When `excludeMcpBrowser` is true, chrome-devtools tools are not even offered
 * to the model, in addition to the permission-layer deny rules.
 */
/**
 * Slim a JSON schema for the wire: truncate prose descriptions (the expensive
 * part re-sent every step) while keeping structure — types, required fields,
 * enums and nesting — intact so the model can still call tools correctly.
 */
function slimSchemaValue(value: unknown, descCap: number): unknown {
  if (Array.isArray(value)) return value.map((v) => slimSchemaValue(v, descCap));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "description" && typeof v === "string") {
        out[k] = v.length > descCap ? v.slice(0, descCap - 1) + "…" : v;
      } else {
        out[k] = slimSchemaValue(v, descCap);
      }
    }
    return out;
  }
  return value;
}

function slimToolSpec(spec: ToolSpec, descCap = 200, paramDescCap = 60): ToolSpec {
  const fn = spec.function;
  const description = fn.description && fn.description.length > descCap ? fn.description.slice(0, descCap - 1) + "…" : fn.description;
  return {
    type: "function",
    function: {
      name: fn.name,
      description,
      parameters: slimSchemaValue(fn.parameters, paramDescCap) as Record<string, unknown>,
    },
  };
}

export function codingToolSpecs(
  excludeMcpBrowser = false,
  profile?: { browserTools?: boolean; securityTools?: boolean },
): ToolSpec[] {
  // Specs are re-sent on EVERY model step, so prose is capped hard (structure,
  // names, required fields and enums are preserved). Measured baseline before
  // slimming: 21,446 chars for built-ins alone; MCP schemas get the same trim
  // so a chatty MCP server cannot dwarf the built-in set. Niche tool groups
  // (browser automation, security inventory) are injected only when the turn
  // actually signals that work — they are ~25% of the spec payload combined.
  const specs: ToolSpec[] = codingTools
    .filter((t) => !t.hidden)
    .filter((t) => profile?.browserTools !== false || !t.name.startsWith("browser"))
    .filter((t) => profile?.securityTools !== false || t.name !== "security_tools")
    .map((t) =>
      slimToolSpec({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }),
    );
  const mcp = mcpSpecs()
    .filter((spec) => !excludeMcpBrowser || !spec.function.name.startsWith("mcp__chrome-devtools__"))
    .map((spec) => slimToolSpec(spec, 160, 60));
  return [...specs, ...mcp];
}

/** True when the request involves a real account, purchase or human verification.
 * Deliberately narrow: common words like "verify" or "in order to" must not
 * strip the MCP research browser from every normal coding request. */
export function needsAutomationBrowser(message: string): boolean {
  return /\b(log ?in|logged ?in|log ?out|sign ?in|sign ?out|sign ?up|book(?:ing)?|tickets?|checkout|check ?out|payment|pay now|cart|subscribe|otp|captcha|two[- ]?factor|2fa|reserve|reservation|my account|account settings|place (?:an )?order|order (?:food|tickets|items))\b/i.test(message);
}

export function isCodingTool(name: string): boolean {
  return name.startsWith("mcp__") || codingTools.some((t) => t.name === name);
}

export async function executeCodingTool(name: string, argsStr: string, ctx: CodingToolContext): Promise<CodingToolResult> {
  let args: Record<string, unknown> = {};
  try {
    args = argsStr ? (JSON.parse(argsStr) as Record<string, unknown>) : {};
  } catch {
    return { output: `error: invalid JSON arguments for ${name}` };
  }

  if (name.startsWith("mcp__")) {
    const rest = name.slice(5);
    const idx = rest.indexOf("__");
    if (idx < 0) return { output: `error: bad mcp tool name "${name}"` };
    const server = rest.slice(0, idx);
    const tool = rest.slice(idx + 2);
    const auth = await authorize(ctx, { tool: "mcp", target: `${server}__${tool}` });
    if (!auth.ok) return { output: `error: ${auth.reason}` };
    try {
      if (!mcpManager.getServer(server)?.connected) {
        const recovered = await mcpManager.ensureConnected(server).catch(() => false);
        if (!recovered) {
          const status = mcpManager.getServer(server);
          return {
            output: `tool error: MCP server "${server}" is not connected${status?.error ? ` (${status.error})` : ""}. Run mcp {action:"test", name:"${server}"} or re-add it with mcp {action:"add", ...}.`,
          };
        }
      }
      const res = (await mcpManager.callTool(server, tool, args)) as {
        content?: { type?: string; text?: string }[];
        isError?: boolean;
      };
      const content = Array.isArray(res?.content) ? res.content : [];
      const text = content.map((c) => (c?.type === "text" ? c.text ?? "" : JSON.stringify(c))).join("\n");
      const out = text || (res?.isError ? "tool error" : JSON.stringify(res));
      return { output: truncateOutput(res?.isError ? `tool error: ${out}` : out || "(no output)", ctx.rules.maxOutputChars) };
    } catch (err) {
      return { output: `tool error: ${(err as Error).message}` };
    }
  }

  const tool = codingTools.find((t) => t.name === name);
  if (!tool) return { output: `error: unknown tool "${name}"` };
  return tool.execute(args, ctx);
}

/** Kept for the approval dialog: a compact human-readable target for each tool. */
export function toolTarget(name: string, argsStr: string, workspace: string): string {
  try {
    const args = argsStr ? (JSON.parse(argsStr) as Record<string, unknown>) : {};
    if (name === "bash") return describeRequest({ tool: name, target: str(args.command), description: str(args.description) });
    if (name === "todo_write") return "update plan";
    if (name === "security_tools") return str(args.category) || "pentest tool inventory";
    if (name === "mcp") {
      const action = str(args.action) || "add";
      const target = str(args.name);
      const where = str(args.url) || str(args.command);
      return [action, target, where].filter(Boolean).join(" ");
    }
    if (name === "glob") return str(args.pattern);
    if (name === "grep") return str(args.pattern);
    if (name === "browser") return [str(args.action), str(args.selector) || str(args.url)].filter(Boolean).join(" ");
    if (name === "browser_login") return str(args.url) || "browser login";
    if (name === "browser_handoff") return str(args.note) || "manual browser step";
    if (name === "browser_task") return str(args.task).slice(0, 180) || "browser-use task";
    if (name === "browser_agent") return str(args.task).slice(0, 180) || "browser sub-agent";
    if (name === "jobs") return `${str(args.action) || "list"} ${str(args.id)}`.trim();
    if (name === "clone_site") return str(args.url).slice(0, 120) || "clone";
    if (name === "spawn_agents") {
      const tasks = Array.isArray(args.tasks) ? args.tasks : [];
      return `${tasks.length} parallel agent(s)`;
    }
    if (name === "repo_setup") return str(args.target).slice(0, 180) || "repository setup";
    if (name === "web_search" || name === "web_fetch" || name.startsWith("browser_")) {
      return str(args.query || args.url || args.selector || name);
    }
    const p = str(args.path);
    if (p) {
      const r = resolveWorkspacePath(p, workspace, false);
      return r.ok ? r.relative : p;
    }
  } catch { /* fall through */ }
  return argsStr.slice(0, 160);
}

export const CODING_CONFIG_SUMMARY = `Bash timeout: ${appConfig.codingBashTimeoutMs}ms. Max agent steps: ${appConfig.codingMaxSteps}.`;
export { chatModels };
