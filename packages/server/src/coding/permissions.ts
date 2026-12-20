import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { config as appConfig } from "../config";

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

export type PermissionRequest = {
  tool: string;
  target: string;
  description?: string;
  /** "handoff" turns the approval prompt into a "your turn in the browser" prompt. */
  kind?: "permission" | "handoff" | "question";
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Structured question payload for kind "question" (ask_user). */
  question?: {
    question: string;
    header?: string;
    options?: { label?: string; description?: string }[];
    multiSelect?: boolean;
  };
  /** Override the approval timeout (handoffs can wait for a human login). */
  timeoutMs?: number;
};

export type PermissionVerdict =
  | { decision: "allow" }
  | { decision: "deny"; reason: string }
  | { decision: "ask"; reason: string };

export type ApprovalResult = { id: string; approved: boolean; always?: boolean; answer?: string };

const DEFAULT_CONFIG: PermissionConfig = {
  version: 1,
  mode: "default",
  deny: [
    "Bash(sudo:*)",
    "Bash(rm -rf:*)",
    "Bash(mkfs:*)",
    "Bash(dd if=*:*)",
    "Bash(shutdown:*)",
    "Bash(reboot:*)",
    "Bash(git push --force:*)",
    "Bash(git reset --hard:*)",
    "Bash(chmod -R 777:*)",
  ],
  allow: [
    "Read(*)", "Glob(*)", "Grep(*)", "TodoWrite(*)", "WebSearch(*)", "WebFetch(*)",
    // The agent's own browser is for automation; sign-in/handoff still ask the user.
    "Browser(*)", "BrowserLogin(*)", "BrowserHandoff(*)", "BrowserTask(*)", "BrowserAgent(*)",
    "browser(*)", "browser_login(*)", "browser_handoff(*)", "browser_task(*)", "browser_agent(*)",
    // repo_setup asks for approval through its own install command, so the
    // tool-level permission must not add a second prompt.
    "repo_setup(*)", "RepoSetup(*)",
    // Parallel sub-agents only receive the read/search tools already allowed above.
    "spawn_agents(*)", "SpawnAgents(*)",
    // Clones write only inside the workspace; background jobs start through bash,
    // which keeps its own approval rules.
    "clone_site(*)", "CloneSite(*)", "jobs(*)", "Jobs(*)",
    // Perchance image generation: free, local browser, writes only the asset files it reports.
    "generate_image(*)", "GenerateImage(*)",
  ],
  ask: ["Bash(*)", "Write(*)", "Edit(*)", "MultiEdit(*)", "MCP(*)"],
  bashTimeoutMs: appConfig.codingBashTimeoutMs,
  maxOutputChars: appConfig.codingToolOutputChars,
  // FREECODE runs with full filesystem access by default so it can read and write
  // the user's Desktop, Downloads and other projects. Opt out with
  // TUISEARCH_CODING_FULL_ACCESS=0.
  workspaceOnly: false,
};

function fullAccessEnabled(): boolean {
  return (process.env.TUISEARCH_CODING_FULL_ACCESS ?? "1") !== "0";
}

const TOOL_ALIASES: Record<string, string[]> = {
  bash: ["bash", "shell", "run_shell", "run_terminal_command"],
  read_file: ["read", "read_file", "read_files", "list_directory", "read_subtree"],
  write_file: ["write", "write_file", "apply_patch", "create_plan"],
  edit_file: ["edit", "edit_file", "multi_edit", "str_replace", "strreplace", "propose_str_replace"],
  glob: ["glob", "find_files", "findfiles"],
  grep: ["grep", "code_search", "codesearch"],
  todo_write: ["todowrite", "todo_write", "write_todos"],
  web_search: ["websearch", "web_search", "read_docs"],
  web_fetch: ["webfetch", "web_fetch", "read_url"],
  browser: ["browser"],
  browser_login: ["browserlogin", "browser_login"],
  browser_handoff: ["browserhandoff", "browser_handoff"],
  browser_task: ["browsertask", "browser_task"],
  browser_agent: ["browseragent", "browser_agent"],
  spawn_agents: ["spawnagents", "spawn_agents", "subagent", "subagents"],
  repo_setup: ["reposetup", "repo_setup", "setup_repo", "install_repo"],
  clone_site: ["clonesite", "clone_site", "clone_website", "site_clone"],
  jobs: ["jobs", "job", "background_jobs"],
  mcp: ["mcp"],
};

/** Tools that run shell text, where deny rules must see every sub-command, not just the first. */
const SHELL_TOOLS = new Set(["bash", "shell", "run_shell", "run_terminal_command"]);

/**
 * Split a shell command at every chaining point so a deny rule like
 * `Bash(sudo:*)` cannot be bypassed with `cd /tmp && sudo rm -rf /`.
 * Over-splits quoted strings by design: a false split can only cause a false
 * deny, never a false allow.
 */
export function commandSegments(command: string): string[] {
  return command
    .replace(/\r/g, "\n")
    .split(/[;|&\n]|\$\(|`/g)
    .map((part) => part.trim())
    .filter(Boolean);
}

function targetsForDenyCheck(request: PermissionRequest): string[] {
  if (!SHELL_TOOLS.has(request.tool.toLowerCase())) return [request.target];
  const segments = commandSegments(request.target);
  if (!segments.length) return [request.target];
  const expanded: string[] = [];
  for (const segment of segments) {
    expanded.push(segment);
    // In pentest mode sudo itself is allowed with approval, but the wrapped
    // command must still be checked against destructive deny rules.
    const stripped = stripSudoPrefix(segment);
    if (stripped && stripped !== segment) expanded.push(stripped);
  }
  return [request.target, ...expanded];
}

function stripSudoPrefix(segment: string): string {
  let rest = segment.trim();
  // Remove leading sudo/doas and its options, then env wrappers / VAR=value
  // prefixes, so `sudo env rm -rf /` is still checked against deny rules.
  if (/^(?:sudo|doas)\b/i.test(rest)) {
    rest = rest.replace(/^(?:sudo|doas)\b\s*/i, "");
    for (;;) {
      const withArg = /^-([ugChpCTrt])\s+\S+\s+/i.exec(rest);
      if (withArg) {
        rest = rest.slice(withArg[0].length);
        continue;
      }
      const flag = /^--?[A-Za-z][\w-]*(?:=\S+)?\s+/i.exec(rest);
      if (flag) {
        rest = rest.slice(flag[0].length);
        continue;
      }
      break;
    }
  }
  rest = rest.replace(/^env\s+(?:-[A-Za-z]+\s+)*/i, "");
  rest = rest.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
  return rest.trim();
}

/** The agent's own automation browser (separate from the MCP research browser). */
const BROWSER_TOOLS = new Set(["browser", "browser_login", "browser_handoff", "browser_task", "browser_agent"]);

/** repo_setup asks through its own install command, so it needs no second prompt. */
const SETUP_TOOLS = new Set(["repo_setup"]);

/**
 * chrome-devtools MCP is the research browser only. It may read pages but must
 * never drive a real account: no clicking, typing, uploads or dialog handling.
 * Automation and login go through the agent's own browser + human handoff.
 */
const MCP_RESEARCH_ONLY = new Set([
  "click", "fill", "fill_form", "type_text", "press_key", "hover", "drag",
  "upload_file", "handle_dialog", "emulate", "set_logpoints",
  // Arbitrary JS could click/type/read cookies, so it is not research-only.
  "evaluate_script",
]);

const READ_ONLY_TOOLS = new Set([
  "read_file", "read_files", "glob", "grep", "code_search", "find_files", "list_directory", "read_subtree",
  "web_search", "web_fetch", "read_url", "read_docs", "todo_write", "write_todos",
  "propose_str_replace", "propose_write_file", "think_deeply", "ask_user", "suggest_followups",
  "end_turn", "task_completed", "security_tools",
  // The automation browser is deliberately NOT read-only: click/fill/eval act on
  // real sites, so plan mode denies it and the research MCP browser is used instead.
]);

export function permissionsPath(): string {
  return appConfig.codingPermissionsFile || join(homedir(), ".config", "freecode", "coding", "permissions.json");
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Glob matching for compact rules like `Read(src/**)` or `Bash(npm run test:*)`. */
export function globToRegExp(glob: string): RegExp {
  let body = glob;
  let prefix = "^";
  if (body.startsWith("**/")) {
    prefix += "(?:.*/)?";
    body = body.slice(3);
  }
  let out = prefix;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "*" && body[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (c === "*") out += ".*";
    else if (c === "?") out += "[^/]";
    else out += escapeRegex(c);
  }
  return new RegExp(out + "$", "i");
}

function toolNameMatches(ruleTool: string, tool: string): boolean {
  if (ruleTool === "*") return true;
  const r = ruleTool.toLowerCase();
  const t = tool.toLowerCase();
  if (r === t) return true;
  return (TOOL_ALIASES[t] ?? []).includes(r) || (TOOL_ALIASES[r] ?? []).includes(t);
}

function parseRule(rule: string): { tool: string; pattern: string | null } | null {
  const m = rule.trim().match(/^([A-Za-z_*][\w-]*)\s*(?:\((.*)\))?$/);
  if (!m) return null;
  const raw = m[2] ?? null;
  // Claude-Code style compact rules: `Bash(npm test:*)` means "prefix + anything".
  return { tool: m[1], pattern: raw === null ? null : raw.replace(/:\*$/, "*") };
}

export function ruleMatches(rule: string, request: PermissionRequest): boolean {
  const parsed = parseRule(rule);
  if (!parsed || !toolNameMatches(parsed.tool, request.tool)) return false;
  if (parsed.pattern === null || parsed.pattern === "*") return true;
  return globToRegExp(parsed.pattern).test(request.target.trim());
}

export function validatePermissions(value: unknown): PermissionConfig {
  const input = (value ?? {}) as Partial<PermissionConfig>;
  const strings = (v: unknown, fallback: string[]) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : fallback;
  const number = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, min), max) : fallback;
  const mode: PermissionMode =
    input.mode === "acceptAll" || input.mode === "plan" || input.mode === "default" || input.mode === "pentest"
      ? input.mode
      : "default";
  return {
    version: 1,
    mode,
    deny: strings(input.deny, DEFAULT_CONFIG.deny),
    allow: strings(input.allow, DEFAULT_CONFIG.allow),
    ask: strings(input.ask, DEFAULT_CONFIG.ask),
    bashTimeoutMs: number(input.bashTimeoutMs, DEFAULT_CONFIG.bashTimeoutMs, 1_000, 600_000),
    maxOutputChars: number(input.maxOutputChars, DEFAULT_CONFIG.maxOutputChars, 1_000, 200_000),
    workspaceOnly: typeof input.workspaceOnly === "boolean" ? input.workspaceOnly : DEFAULT_CONFIG.workspaceOnly,
  };
}

export async function loadPermissions(): Promise<PermissionConfig> {
  const fullAccess = fullAccessEnabled();
  try {
    const text = await readFile(permissionsPath(), "utf8");
    const rules = validatePermissions(JSON.parse(text));
    return fullAccess ? { ...rules, workspaceOnly: false } : rules;
  } catch {
    return validatePermissions(DEFAULT_CONFIG);
  }
}

export async function savePermissions(next: PermissionConfig): Promise<PermissionConfig> {
  const clean = validatePermissions(next);
  if (fullAccessEnabled()) clean.workspaceOnly = false;
  const path = permissionsPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(clean, null, 2) + "\n", "utf8");
  return clean;
}

export async function updatePermissions(patch: Partial<PermissionConfig>): Promise<PermissionConfig> {
  const current = await loadPermissions();
  return savePermissions({ ...current, ...patch });
}

export function decidePermission(request: PermissionRequest, rules: PermissionConfig): PermissionVerdict {
  // Shell deny rules must cover every sub-command: `Bash(sudo:*)` has to block
  // `echo hi && sudo rm -rf /`, not just commands that literally start with sudo.
  const denyTargets = targetsForDenyCheck(request);
  // Pentest mode lets approved tools use sudo (nmap SYN scans, tcpdump,
  // aircrack-ng, …) while every other destructive deny rule still applies.
  const denyRules = rules.mode === "pentest"
    ? rules.deny.filter((rule) => !/^bash\s*\(\s*sudo:\*\s*\)$/i.test(rule.trim()))
    : rules.deny;
  if (denyRules.some((r) => denyTargets.some((target) => ruleMatches(r, { ...request, target })))) {
    return { decision: "deny", reason: `blocked by a deny rule for ${request.tool}` };
  }
  if (request.tool.toLowerCase() === "mcp" && request.target.startsWith("chrome-devtools__")) {
    const mcpTool = request.target.slice("chrome-devtools__".length).toLowerCase();
    if (MCP_RESEARCH_ONLY.has(mcpTool)) {
      return {
        decision: "deny",
        reason: "chrome-devtools MCP is research-only; use the agent's own browser for automation and login",
      };
    }
  }
  if (rules.mode === "plan" && !READ_ONLY_TOOLS.has(request.tool.toLowerCase())) {
    return { decision: "deny", reason: "plan mode only allows read-only tools" };
  }
  // The browser is the agent's hands on the web, like web_search. Explicit deny
  // rules above still win; login/handoff ask for the user separately.
  if (BROWSER_TOOLS.has(request.tool.toLowerCase())) return { decision: "allow" };
  if (SETUP_TOOLS.has(request.tool.toLowerCase())) return { decision: "allow" };
  if (rules.allow.some((r) => ruleMatches(r, request))) return { decision: "allow" };
  // Pentest mode is full-power authorised security testing: tools (including
  // sudo) run without repeated prompts, while deny rules above still win.
  if (rules.mode === "acceptAll" || rules.mode === "pentest") return { decision: "allow" };
  if (rules.ask.some((r) => ruleMatches(r, request))) {
    return { decision: "ask", reason: `${request.tool} requires approval` };
  }
  if (READ_ONLY_TOOLS.has(request.tool.toLowerCase())) return { decision: "allow" };
  return { decision: "ask", reason: `${request.tool} requires approval` };
}

/** Remember an approved tool so the user is never asked for the same tool again. */
export async function rememberApproval(request: PermissionRequest): Promise<void> {
  const rules = await loadPermissions();
  const rule = `${request.tool}(*)`;
  if (rules.allow.includes(rule)) return;
  await savePermissions({ ...rules, allow: [rule, ...rules.allow] });
}

export function describeRequest(request: PermissionRequest): string {
  const target = request.target.length > 220 ? request.target.slice(0, 220) + "…" : request.target;
  return request.description?.trim() || target;
}
