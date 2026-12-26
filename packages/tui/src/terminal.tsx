/** @jsxImportSource @opentui/react */
import {
  addDefaultParsers,
  createCliRenderer,
  decodePasteBytes,
  getTreeSitterClient,
  SyntaxStyle,
  type CliRenderer,
  type PasteEvent,
  type ScrollBoxRenderable,
  type TextareaRenderable,
} from "@opentui/core";
import { createRoot, useKeyboard, usePaste, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { randomUUID } from "node:crypto";
import { statSync, readdirSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiBase,
  apiGet,
  apiPost,
  apiPut,
  CodingClient,
  websocketUrl,
  type ActiveModel,
  type ApprovalRequest,
  type CodingEvent,
  type CodingState,
  type CustomCommand,
  type DiffResult,
  type McpServerInfo,
  type PermissionConfig,
  type PermissionMode,
  type SessionSummary,
  type StoredSession,
  type Todo,
} from "./terminal/client";

type ProviderInfo = {
  id: string;
  name: string;
  custom?: boolean;
  free: boolean;
  local: boolean;
  vision?: boolean;
  keyRequired: boolean;
  api: string;
  docs: string;
  hint: string;
  defaultBaseUrl: string;
  configured: boolean;
  key: string;
  baseUrl: string;
  model: string;
  active: boolean;
};
import {
  ApprovalBox,
  CommandPalette,
  ComposerMeta,
  SessionSidebar,
  SessionTabs,
  QuestionBox,
  InputBox,
  LoadingLine,
  Logo,
  MessageView,
  OverlayView,
  SkillChip,
  StatusBar,
  Tip,
  Toast,
  TurnStatsBar,
  WorkingLine,
  filterOverlayOptions,
  visibleOverlayOptions,
  type ActivityItem,
  type Overlay,
  type UiMessage,
} from "./terminal/views";
import { useElapsed, useSpinner } from "./terminal/activity";
import { copyText, readText } from "./terminal/clipboard";
import { BrowserPane, type BrowserMode } from "./terminal/browserPane";
import type { BrowserSession } from "./terminal/browser";
import { ensureBundledSkills, installBundledSkill, loadSkills, readSkill, type Skill } from "./terminal/skills";
import { runFreecodeUpdate } from "./terminal/update";
import {
  AGENTS,
  COMMAND_GROUPS,
  COMMANDS,
  DEFAULT_EFFORT,
  EFFORTS,
  KEYS_HELP,
  TIPS,
  THEMES,
  VERSION,
  agentColor,
  agentForMode,
  applyTheme,
  colors,
  commandArgument,
  filterCommands,
  formatElapsed,
  formatTokens,
  loadSavedTheme,
  modelInputTags,
  saveTheme,
  shortModel,
  themeName,
  type ReasoningEffort,
} from "./terminal/theme";

type Attachment = {
  name: string;
  kind: "image" | "file";
  size: number;
  dataUrl?: string;
  text?: string;
  path?: string;
};

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_ATTACHMENT_BYTES = 8_000_000;
const MAX_TEXT_ATTACHMENT_CHARS = 200_000;
// Secrets stay path-only: the model can read them itself if the task really
// needs a key, but they are never pasted into the transcript by accident.
const SECRET_FILE = /(^|\/)(\.env(\..*)?|\.npmrc|\.pypirc|id_rsa|id_ed25519|[^/]+\.(pem|key|p12|pfx))$/i;
const TEXT_FILE = /(\.(txt|md|markdown|mdx|json|jsonl|csv|tsv|ya?ml|toml|ini|conf|cfg|log|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|rb|php|lua|sh|bash|zsh|fish|sql|html?|css|scss|sass|less|vue|svelte|xml|graphql|gql|proto|tf|dockerfile|gitignore)|Dockerfile|Makefile)$/i;

function mimeType(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "";
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `freellmapi:qwen3.8-27b` → { provider: "freellmapi", model: "qwen3.8-27b" }.
 *  Only known provider ids are split, so Ollama tags like `llama3.2:latest`
 *  keep their tag instead of being read as a provider prefix. */
function splitModelId(id: string, known?: Set<string>): { provider?: string; model: string } {
  const match = /^([a-z0-9_-]+):(.+)$/i.exec(id.trim());
  if (!match) return { model: id };
  const provider = match[1].toLowerCase();
  const normalized = provider === "free" ? "freellmapi" : provider;
  if (known && !known.has(normalized)) return { model: id };
  return { provider: normalized, model: match[2] };
}

/** Undo the escaping a terminal adds when you drag a file into it. */
function cleanDroppedPath(raw: string): string {
  let path = raw.trim();
  if (path.startsWith("file://")) {
    try {
      path = decodeURIComponent(new URL(path).pathname);
    } catch {
      path = path.slice("file://".length);
    }
  }
  path = path.replace(/^["']|["']$/g, "");
  // macOS/Linux terminals escape spaces as `\ `; Windows backslashes are real.
  if (!/^[A-Za-z]:\\/.test(path)) path = path.replace(/\\([ ()[\]{}'"&;!$`])/g, "$1");
  return path;
}

type ToolMessage = Extract<UiMessage, { kind: "tool" }>;

const COMMAND_TOOL = /^(bash|run_terminal_command|run_shell|git|jobs)$/i;
const EDIT_TOOL = /^(write_file|edit_file|multi_edit|str_replace|propose_str_replace|propose_write_file|apply_patch)$/i;
const THOUGHT_TOOL = /^think_deeply$/i;
const READ_TOOL = /^(read_file|read_files|read_subtree|list_directory|code_search|find_files|glob|grep|read_url|read_docs|search_documents|keyword_search|vector_search|get_document|list_documents|list_all_matches|search_metadata|get_document_page)$/i;

/** Tool calls made since the last user message (the current/last turn). */
function currentTurnTools(messages: UiMessage[]): ToolMessage[] {
  let start = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].kind === "user") {
      start = index;
      break;
    }
  }
  return messages.slice(start + 1).filter((message): message is ToolMessage => message.kind === "tool");
}

/** Real counts from the actual tool calls in this turn — no placeholders. */
function summarizeTools(tools: ToolMessage[]): string {
  let commands = 0;
  let edits = 0;
  let thoughts = 0;
  let reads = 0;
  let other = 0;
  for (const tool of tools) {
    if (COMMAND_TOOL.test(tool.name)) commands++;
    else if (EDIT_TOOL.test(tool.name)) edits++;
    else if (THOUGHT_TOOL.test(tool.name)) thoughts++;
    else if (READ_TOOL.test(tool.name)) reads++;
    else other++;
  }
  const parts: string[] = [];
  const add = (count: number, noun: string) => {
    if (count > 0) parts.push(`${count} ${noun}${count === 1 ? "" : "s"}`);
  };
  add(commands, "command");
  add(edits, "edit");
  add(thoughts, "thought");
  add(reads, "read");
  add(other, "tool");
  return parts.join(" · ");
}

function toActivityItems(tools: ToolMessage[]): ActivityItem[] {
  return tools.map((tool) => ({
    name: tool.name,
    target: tool.target,
    args: tool.args,
    output: tool.output,
    status: tool.status,
    diffs: tool.diffs,
  }));
}

/** Filesystem errors from paste/drag must never escape as unhandled rejections. */
function attachmentError(error: unknown, path: string): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ETIMEDOUT" || code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "ECONNRESET") {
    return `cannot read ${basename(path)} — the volume is unreachable or stalled (${code})`;
  }
  if (code === "EACCES" || code === "EPERM") return `permission denied: ${path}`;
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");
  return `${basename(path)}: ${message}`;
}

/** Turn a pasted/dragged path into an image or a text file attachment. */
async function readAttachment(path: string, workspace: string): Promise<{ attachment?: Attachment; error?: string }> {
  const trimmed = path.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return { error: "empty path" };
  const expanded = trimmed.startsWith("~") ? homedir() + trimmed.slice(1) : trimmed;
  const absolute = resolve(workspace, expanded);
  try {
    const info = await stat(absolute).catch(() => null);
    if (!info) return { error: `file not found: ${absolute}` };
    if (!info.isFile()) return { error: `not a file: ${absolute}` };
    if (info.size > MAX_ATTACHMENT_BYTES) {
      return { error: `${basename(absolute)} is ${humanSize(info.size)} (max ${humanSize(MAX_ATTACHMENT_BYTES)})` };
    }
    const type = mimeType(absolute);
    if (type) {
      const data = await readFile(absolute);
      return {
        attachment: {
          name: basename(absolute),
          kind: "image",
          size: info.size,
          dataUrl: `data:${type};base64,${data.toString("base64")}`,
        },
      };
    }
    if (TEXT_FILE.test(absolute) && !SECRET_FILE.test(absolute)) {
      const text = (await readFile(absolute, "utf8")).slice(0, MAX_TEXT_ATTACHMENT_CHARS);
      return {
        attachment: { name: basename(absolute), kind: "file", size: info.size, text, path: absolute },
      };
    }
    // Binary/other files are attached by absolute path; the agent can read them
    // with its own tools instead of loading megabytes into the chat.
    return { attachment: { name: basename(absolute), kind: "file", size: info.size, path: absolute } };
  } catch (error) {
    return { error: attachmentError(error, absolute) };
  }
}

const CUSTOM_MODEL_PICKER = "Pick model · custom provider";

function clip(value: string, max = 180): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function lastIndex(messages: UiMessage[], predicate: (message: UiMessage) => boolean): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (predicate(messages[index])) return index;
  }
  return -1;
}

function makeSyntaxStyle(renderer: CliRenderer): SyntaxStyle {
  return SyntaxStyle.fromStyles(
    {
      default: { fg: colors.text },
      // Code blocks: opencode-ish palette — keywords purple, strings green,
      // numbers/operators orange, functions blue, types cyan.
      keyword: { fg: colors.purple, bold: true },
      "keyword.function": { fg: colors.purple, bold: true },
      "keyword.control": { fg: colors.purple, bold: true },
      "keyword.import": { fg: colors.purple },
      "keyword.operator": { fg: colors.orange },
      string: { fg: colors.green },
      "string.escape": { fg: colors.cyan },
      "string.special": { fg: colors.yellow },
      "string.regexp": { fg: colors.yellow },
      comment: { fg: colors.dim, italic: true },
      "comment.documentation": { fg: colors.dim, italic: true },
      number: { fg: colors.orange },
      boolean: { fg: colors.orange },
      constant: { fg: colors.orange },
      "constant.builtin": { fg: colors.orange },
      function: { fg: colors.blue },
      "function.call": { fg: colors.blue },
      "function.method": { fg: colors.blue },
      "function.builtin": { fg: colors.green },
      "function.macro": { fg: colors.cyan },
      type: { fg: colors.cyan },
      "type.builtin": { fg: colors.cyan },
      constructor: { fg: colors.cyan },
      variable: { fg: colors.text },
      "variable.parameter": { fg: colors.text },
      "variable.builtin": { fg: colors.orange },
      property: { fg: colors.blue },
      "property.builtin": { fg: colors.cyan },
      operator: { fg: colors.orange },
      punctuation: { fg: colors.dim },
      "punctuation.bracket": { fg: colors.dim },
      "punctuation.delimiter": { fg: colors.dim },
      label: { fg: colors.orange },
      tag: { fg: colors.red },
      attribute: { fg: colors.yellow },
      namespace: { fg: colors.cyan },
      // Markdown: colored text, not filled chips (matches opencode).
      conceal: { fg: colors.faint },
      "markup.heading": { fg: colors.purple, bold: true },
      "markup.heading.1": { fg: colors.purple, bold: true },
      "markup.heading.2": { fg: colors.purple, bold: true },
      "markup.heading.3": { fg: colors.purple, bold: true },
      "markup.heading.4": { fg: colors.purple, bold: true },
      "markup.heading.5": { fg: colors.purple, bold: true },
      "markup.heading.6": { fg: colors.purple, bold: true },
      "markup.strong": { fg: colors.orange, bold: true },
      "markup.bold": { fg: colors.orange, bold: true },
      "markup.emphasis": { fg: colors.dim, italic: true },
      "markup.italic": { fg: colors.dim, italic: true },
      "markup.strikethrough": { fg: colors.dim, strikethrough: true },
      "markup.link": { fg: colors.cyan, underline: true },
      "markup.link.label": { fg: colors.cyan, underline: true },
      "markup.link.url": { fg: colors.cyan, underline: true },
      "markup.raw": { fg: colors.green },
      "markup.raw.inline": { fg: colors.green },
      "markup.list": { fg: colors.orange },
      "markup.quote": { fg: colors.dim, italic: true },
      "markup.math": { fg: colors.cyan },
    },
    renderer.nativeScene,
  );
}

/**
 * @opentui/core ships only a handful of parser assets, but opencode (and other
 * opentui apps) keep the rest under the shared data dir. Register whatever is
 * already installed so bash/python/json code blocks highlight too.
 */
let parsersRegistered = false;
function registerInstalledParsers(): void {
  if (parsersRegistered) return;
  parsersRegistered = true;
  try {
    const base = join(homedir(), ".local", "share", "opentui", "tree-sitter");
    const languages = readdirSync(join(base, "languages"));
    const queries = readdirSync(join(base, "queries"));
    const parsers = [];
    for (const file of languages) {
      const match = /^tree-sitter-(.+)\.wasm$/.exec(file);
      if (!match) continue;
      const filetype = match[1];
      const highlight = queries.find(
        (name) => name.startsWith(`${filetype}-`) || name.startsWith(`${filetype}.`),
      );
      if (!highlight) continue;
      parsers.push({
        filetype,
        wasm: join(base, "languages", file),
        queries: { highlights: [join(base, "queries", highlight)] },
      });
    }
    if (parsers.length) addDefaultParsers(parsers);
  } catch {
    // No shared parser dir — the bundled language set still works.
  }
}

export function App({ renderer }: { renderer: CliRenderer }) {
  const initialWorkspace =
    process.env.FREECODE_CODING_WORKSPACE || process.env.TUISEARCH_CODING_WORKSPACE || process.env.PWD || process.cwd();
  const [theme, setTheme] = useState(() => loadSavedTheme());
  const syntaxStyle = useMemo(() => makeSyntaxStyle(renderer), [renderer, theme]);
  // MarkdownRenderable only highlights fenced code blocks when it receives a
  // TreeSitterClient; without one `syntaxStyle` applies to prose markup only.
  const treeSitterClient = useMemo(() => getTreeSitterClient(), []);
  const themeBeforeRef = useRef(theme);
  const clientRef = useRef<CodingClient | null>(null);
  const textareaRef = useRef<TextareaRenderable | null>(null);
  const overlayScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const assistantIdRef = useRef<string | null>(null);
  const thoughtIdRef = useRef<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState("");
  const [sessionTabs, setSessionTabs] = useState<SessionSummary[]>([]);
  const sessionIdRef = useRef<string | null>(null);
  const workspaceRef = useRef(initialWorkspace);
  // Empty means "let the server use its active provider's model". The TUI
  // adopts the real model from /api/models once the server answers, so it never
  // displays a hardcoded Groq name while another provider is active.
  const modelRef = useRef(
    process.env.FREECODE_CODING_MODEL ||
      process.env.TUISEARCH_CODING_MODEL ||
      process.env.FREECODE_FREE_LLM_MODEL ||
      process.env.TUISEARCH_FREE_LLM_MODEL ||
      process.env.FREECODE_GROQ_MODEL ||
      process.env.TUISEARCH_GROQ_MODEL ||
      "",
  );
  const busyRef = useRef(false);
  const permissionsRef = useRef<PermissionConfig | null>(null);
  const historyRef = useRef<string[]>([]);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const providersRef = useRef<ProviderInfo[]>([]);
  const mcpCacheRef = useRef<McpServerInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  // User custom slash commands (.freecode/commands/*.md + legacy .tuisearch + global), reloaded per workspace.
  const [customCommands, setCustomCommands] = useState<CustomCommand[]>([]);
  const customPaletteCommands = useMemo(
    () => customCommands.map((c) => ({ name: `/${c.name}`, description: c.description || c.template.split("\n")[0]?.slice(0, 80) || "", group: "Custom" })),
    [customCommands],
  );
  // Sidebar MCP list is live from mount (not only after opening /mcps once).
  const [mcpCount, setMcpCount] = useState(0);

  /** Re-read MCP servers + tool count from the server (sidebar, /mcps, status). */
  const refreshMcpList = useCallback(async () => {
    try {
      const d = await apiGet<{ servers: McpServerInfo[] }>("/api/mcp");
      mcpCacheRef.current = d.servers;
      setMcpServers(d.servers);
      setMcpCount(d.servers.length);
    } catch {
      // server offline — keep the last known list
    }
    try {
      const s = await apiGet<CodingState>(`/api/coding/state?workspace=${encodeURIComponent(workspaceRef.current)}`);
      setToolCount(s.tools?.length ?? 0);
      setMcpCount(s.mcpServers ?? 0);
    } catch {
      // ignore — next refresh retries
    }
  }, []);

  useEffect(() => {
    void refreshMcpList();
  }, [refreshMcpList]);
  const initialEffort = (process.env.FREECODE_EFFORT || process.env.TUISEARCH_EFFORT) as ReasoningEffort;
  const effortRef = useRef<ReasoningEffort>(initialEffort || DEFAULT_EFFORT);

  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [approval, setApproval] = useState<ApprovalRequest | null>(null);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [questionTyping, setQuestionTyping] = useState(false);
  const [questionDraft, setQuestionDraft] = useState("");
  const [formIndex, setFormIndex] = useState(0);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [model, setModel] = useState(modelRef.current);
  const [modelInfo, setModelInfo] = useState<ActiveModel | null>(null);
  const [modelState, setModelState] = useState<"idle" | "pending" | "ready" | "error">("idle");
  const [modelError, setModelError] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>([]);
  // Input modalities per model id, as reported by /api/models.
  const [modelCaps, setModelCaps] = useState<Record<string, string[]>>({});
  const [contextLimits, setContextLimits] = useState<Record<string, number>>({});
  const [effort, setEffortState] = useState<ReasoningEffort>(initialEffort || DEFAULT_EFFORT);
  // Effort levels the ACTIVE provider actually accepts (server-reported).
  // null = unknown yet (use the conservative built-in set).
  const effortOptionsRef = useRef<ReasoningEffort[] | null>(null);
  const [workspace, setWorkspace] = useState(initialWorkspace);
  useEffect(() => {
    let live = true;
    void apiGet<{ commands?: CustomCommand[] }>(`/api/coding/commands?workspace=${encodeURIComponent(workspaceRef.current)}`)
      .then((d) => {
        if (live) setCustomCommands(d.commands ?? []);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [workspace]);
  const [branch, setBranch] = useState<string | null>(null);
  const [sessionId, setSessionIdState] = useState<string | null>(null);
  const [mode, setMode] = useState<PermissionMode>("default");
  const [permissions, setPermissions] = useState<PermissionConfig | null>(null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [tokens, setTokens] = useState(0);
  const [lastUsage, setLastUsage] = useState<{ prompt: number; completion: number; elapsedMs?: number; contextTokens?: number } | null>(null);
  const [toolCount, setToolCount] = useState(0);
  const [inputValue, setInputValue] = useState("");
  const [inputKey, setInputKey] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [overlayIndex, setOverlayIndex] = useState(0);
  const [modalQuery, setModalQuery] = useState("");
  // Multi-select: values ticked with space in a model list, deleted together on ctrl+d.
  const [overlayChecked, setOverlayChecked] = useState<Set<string>>(new Set());
  // The global /models picker only lists free models by default; ctrl+f reveals all.
  const [modelFreeOnly, setModelFreeOnly] = useState(true);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [pendingSkill, setPendingSkill] = useState<{ skill: Skill; body: string } | null>(null);
  const [toast, setToastState] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserFocused, setBrowserFocused] = useState(false);
  const [browserCdp, setBrowserCdp] = useState<string | null>(null);
  const [browserAttached, setBrowserAttached] = useState(false);
  // Cut folds the pane into a strip; width and zoom keep it close to the
  // user's own browser instead of always taking half the screen.
  const [browserCut, setBrowserCut] = useState(false);
  const [browserSize, setBrowserSize] = useState<"half" | "wide" | "full">("half");
  const [browserZoom, setBrowserZoom] = useState<"auto" | "fit" | "natural">("auto");
  // Typed while the agent is working: sent as soon as the current turn ends.
  const [queuedMessage, setQueuedMessage] = useState<string | null>(null);
  const [browserModeSetting, setBrowserModeSetting] = useState<"auto" | BrowserMode>("auto");
  const [tip] = useState(() => TIPS[Math.floor(Math.random() * TIPS.length)]);
  // Wall-clock time of the last event from the server, heartbeats included.
  const lastEventAtRef = useRef(Date.now());
  const spinner = useSpinner(busy);
  const elapsed = useElapsed(busy);
  const dimensions = useTerminalDimensions();
  const browserSessionRef = useRef<BrowserSession | null>(null);
  const browserFraction = browserSize === "full" ? 1 : browserSize === "wide" ? 0.72 : 0.56;
  const browserWidth =
    browserSize === "full"
      ? Math.max(36, (dimensions.width || 120) - 1)
      : Math.max(36, Math.floor((dimensions.width || 120) * browserFraction));
  // Cells the page is drawn into: pane border, header and footer are not part of it.
  const browserCells = {
    cols: Math.max(24, browserWidth - 2),
    rows: Math.max(8, (dimensions.height || 40) - 5),
  };
  // The user's own Chrome keeps its real window size unless they ask to fit it.
  const browserNatural = browserZoom === "natural" || (browserZoom === "auto" && browserAttached);
  const browserGraphics = Boolean(renderer.capabilities?.kitty_graphics || renderer.capabilities?.sixel);
  // Browsh-style grid by default: the page keeps its layout and colours but is
  // drawn with real characters, so text is sharp in every terminal. `text` is
  // the plain reader view, `image` the pixel preview for kitty/sixel.
  const browserMode: BrowserMode = browserModeSetting === "auto" ? "browse" : browserModeSetting;
  let runningTool: Extract<UiMessage, { kind: "tool" }> | null = null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.kind === "tool" && message.status === "running") {
      runningTool = message;
      break;
    }
  }
  const turnTools = currentTurnTools(messages);
  const turnSummary = summarizeTools(turnTools);

  const setSession = useCallback((id: string | null) => {
    sessionIdRef.current = id;
    setSessionIdState(id);
  }, []);

  /** Reload the session tab list for the current workspace (tab bar on top). */
  const refreshSessionTabs = useCallback(async () => {
    try {
      const data = await apiGet<{ sessions: SessionSummary[] }>(
        `/api/coding/sessions?workspace=${encodeURIComponent(workspaceRef.current)}`,
      );
      setSessionTabs(data.sessions ?? []);
    } catch {
      // offline — keep the last known tabs
    }
  }, []);

  /** The "+" tab / /new: blank conversation, fresh session on next message. */
  const startNewSession = useCallback(() => {
    if (busyRef.current) return;
    setMessages([]);
    setSession(null);
    setSessionTitle("");
    setTodos([]);
    setTokens(0);
    setLastUsage(null);
    assistantIdRef.current = null;
    thoughtIdRef.current = null;
  }, [setSession]);

  useEffect(() => {
    void refreshSessionTabs();
  }, [workspace, refreshSessionTabs]);

  const setWorkspaceSafe = useCallback((next: string) => {
    workspaceRef.current = next;
    setWorkspace(next);
  }, []);

  const setModelSafe = useCallback((next: string) => {
    modelRef.current = next;
    setModel(next);
  }, []);

  const toggleMessageExpanded = useCallback((id: string) => {
    setMessages((previous) =>
      previous.map((m) => {
        if (m.id !== id) return m;
        if (m.kind === "tool") return { ...m, expanded: !m.expanded };
        if (m.kind === "thought") return { ...m, expanded: !m.expanded };
        return m;
      }),
    );
  }, []);

  const setEffortSafe = useCallback((next: ReasoningEffort) => {
    effortRef.current = next;
    setEffortState(next);
  }, []);

  const setBusySafe = useCallback((next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  }, []);

  const setInput = useCallback((value: string) => {
    const textarea = textareaRef.current;
    textarea?.setText(value);
    // setText leaves the caret where it was; programmatic prefills must put it
    // at the end so pasted keys append instead of landing before the command.
    if (textarea) textarea.cursorOffset = value.length;
    setInputValue(value);
    setPaletteOpen(false);
    setPaletteIndex(0);
    textarea?.focus();
  }, []);

  const addNotice = useCallback((text: string) => {
    setMessages((previous) => [...previous, { id: randomUUID(), kind: "notice", text }]);
  }, []);

  const showToast = useCallback((text: string) => {
    setToastState(text);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastState(null), 2400);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useSelectionHandler((selection) => {
    const text = selection.getSelectedText();
    if (!text.trim()) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      void copyText(renderer, text).then((ok) => {
        if (ok) showToast(`copied ${text.length} chars to the clipboard`);
      });
    }, 220);
  });

  const changeTheme = useCallback((name: string, persist: boolean) => {
    if (!applyTheme(name)) return false;
    setTheme(name);
    if (persist) saveTheme(name);
    return true;
  }, []);

  const openOverlay = useCallback((next: Overlay, index = 0) => {
    setOverlay(next);
    setOverlayIndex(index);
    setModalQuery("");
    setOverlayChecked(new Set());
  }, []);

  const openActivity = useCallback(() => {
    const tools = currentTurnTools(messages);
    if (!tools.length) {
      addNotice("no tool calls in this turn yet");
      return;
    }
    openOverlay({ kind: "activity", title: "Turn activity", items: toActivityItems(tools) });
  }, [addNotice, messages, openOverlay]);

  const applyEffort = useCallback(
    async (next: ReasoningEffort) => {
      setOverlay(null);
      setEffortSafe(next);
      try {
        await apiPost<{ effort: ReasoningEffort }>("/api/effort", { effort: next });
        showToast(`effort: ${next}`);
      } catch (error) {
        addNotice(`effort change failed: ${(error as Error).message}`);
      }
    },
    [addNotice, setEffortSafe, showToast],
  );

  const refreshEffortOptions = useCallback(async (): Promise<ReasoningEffort[]> => {
    try {
      const data = await apiGet<{ efforts?: ReasoningEffort[]; effort?: ReasoningEffort }>("/api/models");
      if (Array.isArray(data.efforts)) {
        effortOptionsRef.current = data.efforts;
        if (data.effort && (EFFORTS as readonly string[]).includes(data.effort)) setEffortSafe(data.effort);
        return data.efforts;
      }
    } catch {
      // offline — fall through to last known / conservative list
    }
    return effortOptionsRef.current ?? EFFORTS.filter((e) => e !== "minimal") as ReasoningEffort[];
  }, [setEffortSafe]);

  const openEffort = useCallback(async () => {
    const descriptions: Record<ReasoningEffort, string> = {
      minimal: "fastest, almost no reasoning",
      low: "quick answers",
      medium: "balanced (default)",
      high: "more reasoning for hard tasks",
      xhigh: "maximum reasoning, slowest",
    };
    const offered = await refreshEffortOptions();
    if (!offered.length) {
      addNotice("this provider does not support reasoning effort levels");
      return;
    }
    const current = offered.includes(effortRef.current) ? effortRef.current : offered[Math.min(1, offered.length - 1)] ?? offered[0];
    const index = Math.max(0, offered.indexOf(current));
    openOverlay(
      {
        kind: "select",
        title: "Reasoning effort",
        footer: "enter select · applies to the next message · only levels this provider accepts",
        options: offered.map((value) => ({ name: value, description: descriptions[value], value })),
      },
      index,
    );
  }, [addNotice, openOverlay, refreshEffortOptions]);

  const openHelp = useCallback(() => {
    openOverlay({
      kind: "select",
      title: "Help",
      footer: "enter open category · esc close",
      options: [
        ...COMMAND_GROUPS.map((group) => ({
          name: group,
          description: `${COMMANDS.filter((command) => command.group === group).length} commands`,
          value: `group:${group}`,
        })),
        { name: "Keyboard shortcuts", description: "keys and gestures", value: "keys" },
      ],
    });
  }, [openOverlay]);

  const openWorkspaceMenu = useCallback(() => {
    openOverlay({
      kind: "select",
      title: "Working directory",
      footer: "enter select · esc close",
      options: [
        { name: "Copy path", description: workspaceRef.current, value: "copy" },
        { name: "Open folder", description: "in the system file manager", value: "reveal" },
        { name: "Workspaces", description: "switch to another working directory", value: "workspaces" },
        { name: "Change path", description: "type a new working directory", value: "change" },
      ],
    });
  }, [openOverlay]);

  // Keep an open activity panel in sync with the live tool stream.
  useEffect(() => {
    setOverlay((current) => {
      if (!current || current.kind !== "activity" || current.title !== "Turn activity") return current;
      return { ...current, items: toActivityItems(currentTurnTools(messages)) };
    });
  }, [messages]);

  // Keep the theme preview on the highlighted row, including while searching.
  useEffect(() => {
    if (!overlay || overlay.kind !== "theme") return;
    const filtered = filterOverlayOptions(overlay.options, modalQuery);
    const clamped = Math.max(0, Math.min(overlayIndex, filtered.length - 1));
    if (clamped !== overlayIndex) setOverlayIndex(clamped);
    const value = filtered[clamped]?.value;
    if (value && value !== themeName()) changeTheme(value, false);
  }, [overlay, modalQuery, overlayIndex, changeTheme]);

  const handleEvent = useCallback(
    (event: CodingEvent) => {
      try {
        if (event.type === "session") {
          setSession(event.sessionId);
          setSessionTitle(event.title);
          void refreshSessionTabs();
          return;
        }
        if (event.type === "user") return;
        if (event.type === "reasoning") {
          // Live thinking stream (display only; server never stores it).
          const tid = thoughtIdRef.current;
          if (!tid) {
            const newId = randomUUID();
            thoughtIdRef.current = newId;
            // Seal any open assistant block: reasoning belongs above later text.
            const openAssistant = assistantIdRef.current;
            assistantIdRef.current = null;
            setMessages((previous) => [
              ...previous.map((m) => (openAssistant && m.id === openAssistant && m.kind === "assistant" ? { ...m, streaming: false } : m)),
              { id: newId, kind: "thought" as const, text: event.text, streaming: true },
            ]);
            return;
          }
          setMessages((previous) =>
            previous.map((message) =>
              message.id === tid && message.kind === "thought" ? { ...message, text: message.text + event.text } : message,
            ),
          );
          return;
        }
        if (event.type === "delta") {
          // Seal an open thought block before visible text resumes.
          if (thoughtIdRef.current) {
            const tid = thoughtIdRef.current;
            thoughtIdRef.current = null;
            setMessages((previous) =>
              previous.map((m) => (m.id === tid && m.kind === "thought" ? { ...m, streaming: false } : m)),
            );
          }
          const assistantId = assistantIdRef.current;
          if (!assistantId) {
            // Text after tool blocks starts a new message so the final
            // summary renders below the commands (opencode-style ordering).
            const newId = randomUUID();
            assistantIdRef.current = newId;
            setMessages((previous) => [
              ...previous,
              { id: newId, kind: "assistant" as const, text: event.text, streaming: true },
            ]);
            return;
          }
          setMessages((previous) =>
            previous.map((message) =>
              message.id === assistantId && message.kind === "assistant"
                ? { ...message, text: message.text + event.text }
                : message,
            ),
          );
          return;
        }
        if (event.type === "tool_start") {
          // Browser work shows the pane automatically so logins and page state
          // are visible while the agent acts.
          if (event.name.startsWith("browser")) setBrowserOpen(true);
          // Seal the streaming text block: any later text belongs to a new
          // message appended after this tool block, not above it.
          const openId = assistantIdRef.current;
          if (openId) {
            setMessages((previous) =>
              previous.map((message) =>
                message.id === openId && message.kind === "assistant" ? { ...message, streaming: false } : message,
              ),
            );
            assistantIdRef.current = null;
          }
          if (thoughtIdRef.current) {
            const tid = thoughtIdRef.current;
            thoughtIdRef.current = null;
            setMessages((previous) =>
              previous.map((m) => (m.id === tid && m.kind === "thought" ? { ...m, streaming: false } : m)),
            );
          }
          setMessages((previous) => [
            ...previous,
            {
              id: randomUUID(),
              kind: "tool" as const,
              name: event.name,
              target: event.target,
              args: event.args,
              output: "",
              status: "running" as const,
            },
          ]);
          return;
        }
        if (event.type === "tool_delta") {
          setMessages((previous) => {
            const index = lastIndex(
              previous,
              (message) =>
                message.kind === "tool" &&
                message.status === "running" &&
                message.name === event.name &&
                message.target === event.target,
            );
            if (index < 0) return previous;
            return previous.map((message, i) =>
              i === index && message.kind === "tool" ? { ...message, output: message.output + event.chunk } : message,
            );
          });
          return;
        }
        if (event.type === "tool") {
          // A skill is just files on disk: when the agent writes one, surface it
          // in the extensions list without asking the user to restart.
          if (
            /^(write_file|edit_file|multi_edit|str_replace|apply_patch)$/.test(event.name) &&
            /(SKILL\.md|\.agents[\\/]skills|\.(freecode|tuisearch)[\\/]skills)/.test(event.args)
          ) {
            void loadSkills(workspaceRef.current).then(setSkills).catch(() => undefined);
          }
          setMessages((previous) => {
            const index = lastIndex(
              previous,
              (message) =>
                message.kind === "tool" &&
                message.name === event.name &&
                message.target === event.target,
            );
            if (index < 0) {
              return [
                ...previous,
                { id: randomUUID(), kind: "tool" as const, name: event.name, target: event.target, args: event.args, output: event.result, status: "done" as const, diffs: event.diffs },
              ];
            }
            return previous.map((message, i) =>
              i === index && message.kind === "tool"
                ? { ...message, output: event.result, status: "done" as const, diffs: event.diffs }
                : message,
            );
          });
          return;
        }
        if (event.type === "approval_request") {
          setApproval(event);
          setQuestionIndex(0);
          setQuestionTyping(false);
          setQuestionDraft("");
          return;
        }
        if (event.type === "approval_cancelled") {
          setApproval((current) => (current?.id === event.id ? null : current));
          return;
        }
        if (event.type === "todo") {
          setTodos(event.todos);
          setMessages((previous) => {
            const index = lastIndex(previous, (message) => message.kind === "todos");
            const next: UiMessage = { id: index >= 0 ? previous[index].id : randomUUID(), kind: "todos", todos: event.todos };
            if (index < 0) return [...previous, next];
            return previous.map((message, i) => (i === index ? next : message));
          });
          return;
        }
        if (event.type === "compact") {
          addNotice("context compacted automatically");
          return;
        }
        if (event.type === "auto_continue") {
          addNotice(`auto-continue ${event.round}: ${event.remaining} todo(s) still open`);
          return;
        }
        if (event.type === "mcp_changed") {
          void refreshMcpList();
          addNotice("MCP servers updated — tools refreshed");
          return;
        }
        if (event.type === "retry") {
          setModelState("pending");
          setModelError(null);
          // Stream retries are frequent during a gateway outage; keep the
          // transcript readable while still showing that work is not stuck.
          if (event.attempt === 1 || event.attempt % 5 === 0) {
            addNotice(
              `gateway busy — auto-retry #${event.attempt} in ${Math.max(1, Math.round(event.delayMs / 1_000))}s (esc cancels)`,
            );
          }
          return;
        }
        if (event.type === "verify_nudge") {
          addNotice("verify: code changed — asking agent to run checks before finishing");
          return;
        }
        if (event.type === "doom_loop") {
          addNotice(event.stopped ? `doom loop: stopped after ${event.count} identical ${event.tool} calls` : `doom loop warning: ${event.tool} repeated ${event.count}x — agent told to change approach`);
          return;
        }
        if (event.type === "model") {
          // This is the model that actually answered, after any provider fallback.
          setModelSafe(event.model);
          setModelInfo((current) => (current ? { ...current, model: event.model } : current));
          setModelState("ready");
          setModelError(null);
          return;
        }
        if (event.type === "usage") {
          const prompt = event.usage.prompt_tokens ?? 0;
          const completion = event.usage.completion_tokens ?? 0;
          setLastUsage({ prompt, completion, elapsedMs: event.usage.elapsedMs, contextTokens: event.usage.contextTokens });
          setTokens((total) => total + prompt + completion);
          setModelState("ready");
          if (prompt || completion) {
            const took = event.usage.elapsedMs ? ` · ⏱ ${formatElapsed(event.usage.elapsedMs)}` : "";
            addNotice(`tokens: ${formatTokens(prompt)} in · ${formatTokens(completion)} out · ${formatTokens(prompt + completion)} this turn${took}`);
          }
          return;
        }
        if (event.type === "error") {
          const failedId = assistantIdRef.current;
          if (failedId) {
            setMessages((previous) =>
              previous.map((message) =>
                message.id === failedId && message.kind === "assistant" ? { ...message, streaming: false } : message,
              ),
            );
          }
          if (event.model) {
            setModelSafe(event.model);
            setModelInfo((current) => (current ? { ...current, model: event.model! } : current));
          }
          setModelState("error");
          setModelError(event.message);
          addNotice(`error${event.model ? ` (${shortModel(event.model)})` : ""}: ${event.message}`);
          setBusySafe(false);
          assistantIdRef.current = null;
          return;
        }
        if (event.type === "done") {
          if (event.model) {
            setModelSafe(event.model);
            setModelInfo((current) => (current ? { ...current, model: event.model! } : current));
          }
          setModelState((current) => (current === "error" ? current : "ready"));
          const assistantId = assistantIdRef.current;
          if (assistantId) {
            setMessages((previous) =>
              previous.map((message) =>
                message.id === assistantId && message.kind === "assistant"
                  ? { ...message, text: message.text.trim() ? message.text : event.text, streaming: false }
                  : message,
              ),
            );
          } else if (event.text.trim()) {
            // The model ended after tool calls without trailing text — the
            // runtime's composed summary still deserves a message of its own.
            setMessages((previous) => [
              ...previous,
              { id: randomUUID(), kind: "assistant" as const, text: event.text, streaming: false },
            ]);
          }
          assistantIdRef.current = null;
          setBusySafe(false);
          void refreshSessionTabs();
        }
      } catch {
        // A malformed event must never take the UI down.
      }
    },
    [addNotice, refreshMcpList, refreshSessionTabs, setBusySafe, setModelSafe, setSession],
  );

  useEffect(() => {
    const client = new CodingClient(websocketUrl());
    clientRef.current = client;
    const off = client.onEvent(handleEvent);
    // Liveness is tracked separately from rendering: every server event, the
    // 10s heartbeat included, proves the turn is still alive.
    const offTick = client.onEvent((event) => {
      lastEventAtRef.current = Date.now();
      if (event.type === "connection") {
        setConnected(event.state === "open");
        addNotice(
          event.state === "open"
            ? "reconnected to the agent"
            : "connection to the agent lost — reconnecting…",
        );
      }
    });
    // Safety net: if the agent goes completely silent (half-open socket, a
    // wedged provider call), clear the spinner instead of hanging on
    // "agent is working" forever.
    const watchdog = setInterval(() => {
      if (!busyRef.current) return;
      if (Date.now() - lastEventAtRef.current < 45_000) return;
      lastEventAtRef.current = Date.now();
      const assistantId = assistantIdRef.current;
      if (assistantId) {
        setMessages((previous) =>
          previous.map((message) =>
            message.id === assistantId && message.kind === "assistant" ? { ...message, streaming: false } : message,
          ),
        );
      }
      assistantIdRef.current = null;
      setBusySafe(false);
      addNotice("no response from the agent for 45s — cleared the stuck turn (enter to retry)");
    }, 5_000);
    void client
      .connect()
      .then(() => setConnected(true))
      .catch((error: Error) => addNotice(`API offline: ${error.message}. Run "bun run dev" in another terminal.`));

    void apiGet<CodingState>(`/api/coding/state?workspace=${encodeURIComponent(initialWorkspace)}`)
      .then((state) => {
        permissionsRef.current = state.permissions;
        setPermissions(state.permissions);
        setMode(state.permissions.mode);
        setMcpCount(state.mcpServers ?? 0);
        setToolCount(state.tools?.length ?? 0);
        setBranch(state.branch ?? null);
        if (state.effort && (EFFORTS as readonly string[]).includes(state.effort)) {
          setEffortSafe(state.effort as ReasoningEffort);
        }
        if (state.model) {
          setModelInfo(state.model);
          if (state.model.model) setModelSafe(state.model.model);
          setModelState(state.model.configured ? "ready" : "error");
          if (!state.model.configured) setModelError("no provider connected — type /connect");
        }
      })
      .catch(() => undefined);

    void apiGet<{ models?: string[]; capabilities?: Record<string, string[]>; contextLimits?: Record<string, number>; active?: ActiveModel; effort?: ReasoningEffort; efforts?: ReasoningEffort[] }>("/api/models")
      .then((data) => {
        setModels(data.models ?? []);
        setModelCaps(data.capabilities ?? {}); setContextLimits(data.contextLimits ?? {});
        if (Array.isArray(data.efforts)) {
          effortOptionsRef.current = data.efforts;
          }
        if (data.effort && (EFFORTS as readonly string[]).includes(data.effort)) setEffortSafe(data.effort);
        if (!data.active) return;
        setModelInfo(data.active);
        // The server persists the last choice; adopt it instead of a hardcoded
        // provider default so the status bar always shows the real model.
        if (data.active.model) setModelSafe(data.active.model);
        setModelState(data.active.configured ? "ready" : "error");
        setModelError(data.active.configured ? null : "no provider connected — type /connect");
      })
      .catch(() => undefined);

    return () => {
      off();
      offTick();
      clearInterval(watchdog);
      client.close();
      clientRef.current = null;
    };
  }, [addNotice, handleEvent, initialWorkspace, setBusySafe]);

  // Keep the skills count in the status bar current, including skills the agent
  // installs while the session is running.
  useEffect(() => {
    void loadSkills(workspace).then(setSkills).catch(() => undefined);
  }, [workspace]);

  // Follow the git branch whenever the working directory changes.
  useEffect(() => {
    let cancelled = false;
    void apiGet<{ branch?: string | null }>(`/api/coding/state?workspace=${encodeURIComponent(workspace)}`)
      .then((state) => {
        if (!cancelled) setBranch(state.branch ?? null);
      })
      .catch(() => {
        if (!cancelled) setBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace]);

  // Follow the agent's Chrome while the pane is visible: the server reports the
  // DevTools endpoint of the same profile the browser tools drive.
  useEffect(() => {
    if (!browserOpen) {
      setBrowserCdp(null);
      setBrowserAttached(false);
      setBrowserFocused(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const state = await apiPost<{ open?: boolean; cdp?: string; attached?: boolean }>("/api/coding/browser", {
          action: "status",
        });
        if (cancelled) return;
        setBrowserCdp(state.cdp || null);
        setBrowserAttached(state.attached === true);
      } catch {
        if (!cancelled) setBrowserCdp(null);
      }
      if (!cancelled) timer = setTimeout(() => void poll(), 3_000);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [browserOpen]);

  useEffect(() => {
    setPaletteIndex(0);
  }, [inputValue]);

  const answerApproval = useCallback(
    (approved: boolean, always = false, answer?: string) => {
      if (!approval) return;
      clientRef.current?.send({ type: "approval", id: approval.id, approved, always, answer });
      setApproval(null);
    },
    [approval],
  );

  const applyMode = useCallback(
    async (nextMode: PermissionMode) => {
      setOverlay(null);
      if (nextMode === mode) {
        showToast(`agent: ${agentForMode(nextMode).name} · already active`);
        return;
      }
      const base = permissionsRef.current ?? permissions;
      setMode(nextMode);
      if (!base) return;
      try {
        const saved = await apiPut<{ permissions: PermissionConfig }>("/api/coding/permissions", {
          permissions: { ...base, mode: nextMode },
        });
        permissionsRef.current = saved.permissions;
        setPermissions(saved.permissions);
        addNotice(`agent: ${agentForMode(nextMode).name} · mode ${nextMode}`);
      } catch (error) {
        addNotice(`could not change agent: ${(error as Error).message}`);
      }
    },
    [addNotice, mode, permissions, showToast],
  );

  const sendChat = useCallback(
    (content: string) => {
      const images = attachments.filter((attachment) => attachment.kind === "image" && attachment.dataUrl);
      const files = attachments.filter((attachment) => attachment.kind === "file");
      const skill = pendingSkill;
      const fileBlocks = files
        .map((file) =>
          file.text
            ? `<attached_file name="${file.name}" path="${file.path ?? file.name}">\n${file.text}\n</attached_file>`
            : `<attached_file name="${file.name}" path="${file.path ?? file.name}" />`,
        )
        .join("\n\n");
      const payload = [
        skill ? `${content}\n\n<skill name="${skill.skill.name}">\n${skill.body}\n</skill>` : content,
        fileBlocks,
      ]
        .filter(Boolean)
        .join("\n\n");
      const label = attachments.length
        ? `${content}\n[attached: ${attachments.map((attachment) => attachment.name).join(", ")}]`
        : content;
      const assistantId = randomUUID();
      assistantIdRef.current = assistantId;
      lastEventAtRef.current = Date.now();
      setBusySafe(true);
      setModelState("pending");
      setModelError(null);
      setAttachments([]);
      setPendingSkill(null);
      setMessages((previous) => [
        ...previous,
        { id: randomUUID(), kind: "user", text: label },
        { id: assistantId, kind: "assistant", text: "", streaming: true },
      ]);
      const send = () => {
        clientRef.current?.send({
          type: "coding_chat",
          workspace: workspaceRef.current,
          sessionId: sessionIdRef.current,
          content: payload,
          model: modelRef.current,
          images: images.length ? images.map(({ name, dataUrl }) => ({ name, dataUrl: dataUrl! })) : undefined,
        });
      };
      if (!clientRef.current?.open) {
        void clientRef.current
          ?.connect()
          .then(() => {
            setConnected(true);
            send();
          })
          .catch((error: Error) => {
            addNotice(`API offline: ${error.message}`);
            setBusySafe(false);
          });
      } else {
        send();
      }
    },
    [addNotice, attachments, pendingSkill, setBusySafe],
  );

  const selectModel = useCallback(
    async (value: string, pickEffort = false) => {
      if (!value.trim()) return;
      setOverlay(null);
      setModelState("pending");
      setModelError(null);
      setLoading(`Switching to ${shortModel(value)}`);
      try {
        const result = await apiPost<ActiveModel & { ok: boolean; effort?: ReasoningEffort }>("/api/models/select", { model: value });
        setModelSafe(result.model || value);
        setModelInfo(result);
        setModelState(result.configured ? "ready" : "error");
        if (!result.configured) setModelError("provider is not connected");
        if (result.effort) setEffortSafe(result.effort);
        if (Array.isArray((result as { efforts?: ReasoningEffort[] }).efforts)) {
          const offered = (result as { efforts?: ReasoningEffort[] }).efforts as ReasoningEffort[];
          effortOptionsRef.current = offered;
        }
        setModels((previous) => [result.model, ...previous.filter((item) => item !== result.model && item !== value)]);
        // Old model failures are stale after a successful switch; keeping them
        // in the transcript made the next turn look broken too.
        setMessages((previous) =>
          previous.filter((message) => message.kind !== "notice" || !/^(error|model switch failed|model:)/.test(message.text)),
        );
        addNotice(`model: ${result.providerName}/${result.model} · ready`);
        // Picking a model from the list is also the moment to pick its effort.
        if (pickEffort) openEffort();
      } catch (error) {
        const message = (error as Error).message;
        setModelState("error");
        setModelError(message);
        addNotice(`model switch failed: ${message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, openEffort, setEffortSafe],
  );

  const fetchProviders = useCallback(async (): Promise<{ active: string; path: string; providers: ProviderInfo[] }> => {
    return apiGet<{ active: string; path: string; providers: ProviderInfo[] }>("/api/providers");
  }, []);

  const removeModels = useCallback(
    async (values: string[]) => {
      const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
      if (!unique.length) return;
      setOverlay(null);
      setOverlayChecked(new Set());
      setLoading(unique.length > 1 ? `Removing ${unique.length} models` : "Removing model");
      try {
        await Promise.all(
          unique.map((value) => apiPost<{ ok: boolean; provider: string; model: string }>("/api/models/remove", { model: value })),
        );
        // A hidden model is hidden by its core name across every provider, so a
        // refresh is the only reliable way to reflect the new list.
        const data = await apiGet<{ models?: string[]; capabilities?: Record<string, string[]>; contextLimits?: Record<string, number> }>("/api/models?refresh=1").catch(() => ({ models: undefined, capabilities: undefined, contextLimits: undefined }));
        if (data.models) setModels(data.models);
        else setModels((previous) => previous.filter((item) => !unique.includes(item)));
        if (data.capabilities) setModelCaps(data.capabilities); if (data.contextLimits) setContextLimits(data.contextLimits);
        addNotice(unique.length > 1 ? `${unique.length} models removed from list` : `model ${shortModel(unique[0])} removed from list`);
      } catch (error) {
        addNotice(`remove model failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, setModels],
  );

  const restoreHiddenModels = useCallback(
    async (names: string[]) => {
      const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
      if (!unique.length) return;
      setLoading(unique.length > 1 ? `Restoring ${unique.length} models` : "Restoring model");
      try {
        await Promise.all(
          unique.map((name) => apiPost<{ ok: boolean; core: string }>("/api/models/unhide", { model: name })),
        );
        const [modelsData, hiddenData] = await Promise.all([
          apiGet<{ models?: string[]; capabilities?: Record<string, string[]>; contextLimits?: Record<string, number> }>("/api/models?refresh=1").catch(() => ({ models: undefined, capabilities: undefined, contextLimits: undefined })),
          apiGet<{ hidden?: string[] }>("/api/models/hidden").catch(() => ({ hidden: [] as string[] })),
        ]);
        if (modelsData.models) setModels(modelsData.models);
        if (modelsData.capabilities) setModelCaps(modelsData.capabilities); if (modelsData.contextLimits) setContextLimits(modelsData.contextLimits);
        addNotice(unique.length > 1 ? `${unique.length} models restored to the list` : `${shortModel(unique[0])} restored to the list`);
        // Keep the restore list open while entries remain so several can be
        // brought back without retyping the command.
        const remaining = hiddenData.hidden ?? [];
        if (remaining.length) {
          openOverlay({
            kind: "select",
            title: "Restore hidden model",
            multi: true,
            options: remaining.map((name) => ({ name, description: "hidden from every picker", value: name })),
            footer: "space tick · enter restore · ctrl+r restore ticked · esc close",
          });
        } else {
          setOverlay(null);
        }
      } catch (error) {
        addNotice(`restore failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, openOverlay, setModels],
  );

  const openHiddenModels = useCallback(async () => {
    setLoading("Loading hidden models");
    try {
      const data = await apiGet<{ hidden?: string[] }>("/api/models/hidden");
      const hidden = data.hidden ?? [];
      if (!hidden.length) {
        addNotice("no hidden models — nothing to restore");
        return;
      }
      openOverlay({
        kind: "select",
        title: "Restore hidden model",
        multi: true,
        options: hidden.map((name) => ({ name, description: "hidden from every picker", value: name })),
        footer: "space tick · enter restore · ctrl+r restore ticked · esc close",
      });
    } catch (error) {
      addNotice(`cannot list hidden models: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, openOverlay]);

  const removeProvider = useCallback(
    async (id: string) => {
      setOverlay(null);
      setLoading("Removing provider");
      try {
        await apiPost<{ ok: boolean }>("/api/providers/remove", { id });
        const data = await fetchProviders();
        providersRef.current = data.providers;
        addNotice(`provider ${id} removed`);
      } catch (error) {
        addNotice(`remove provider failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, fetchProviders],
  );

  const customProviderOverlay = useCallback(
    (): Extract<Overlay, { kind: "form" }> => ({
      kind: "form",
      title: "Custom provider",
      description: "Configure a custom provider. Any OpenAI-compatible endpoint works.",
      fields: [
        {
          key: "id",
          label: "Provider ID",
          placeholder: "nums",
          hint: "Lowercase letters, numbers, hyphens, or underscores",
        },
        { key: "name", label: "Display name", placeholder: "Numes" },
        { key: "api", label: "Provider API", kind: "select", options: ["OpenAI Compatible", "Anthropic"] },
        { key: "baseUrl", label: "Base URL", placeholder: "https://api.example.com/v1" },
        {
          key: "apiKey",
          label: "API key",
          secret: true,
          hint: "Optional. Leave empty if auth is handled by a gateway.",
        },
        { key: "reasoning", label: "Reasoning", kind: "toggle", hint: "Advertise this provider as reasoning-capable" },
        { key: "image", label: "Image input", kind: "toggle", hint: "Advertise this provider as vision-capable" },
        { key: "model", label: "Model", placeholder: "model id (optional — ctrl+f picks from a list)" },
      ],
      footer: "tab next · enter next/save · ctrl+f pick model · esc cancel",
    }),
    [],
  );

  // The form is re-opened after picking a model, so its values live in a ref
  // that survives the trip through the picker overlay. Every keystroke/paste
  // must update the ref too, otherwise returning from the picker resets the
  // other fields to their initial values.
  const formValuesRef = useRef<Record<string, string>>({});

  const updateFormValues = useCallback(
    (next: Record<string, string> | ((values: Record<string, string>) => Record<string, string>)) => {
      const value = typeof next === "function" ? next(formValuesRef.current) : next;
      formValuesRef.current = value;
      setFormValues(value);
    },
    [],
  );

  const showCustomProviderForm = useCallback(
    (values: Record<string, string>, index = 0) => {
      formValuesRef.current = values;
      setFormValues(values);
      setFormIndex(index);
      openOverlay(customProviderOverlay());
    },
    [customProviderOverlay, openOverlay],
  );

  const openCustomProvider = useCallback(() => {
    showCustomProviderForm({
      id: "",
      name: "",
      api: "OpenAI Compatible",
      baseUrl: "",
      apiKey: "",
      model: "",
      reasoning: "false",
      image: "false",
    });
  }, [showCustomProviderForm]);

  const openCustomModelPicker = useCallback(
    (list: string[], selected: string) => {
      const options = list.map((model) => ({
        name: shortModel(model),
        description: "",
        suffix: modelInputTags(undefined, model).join(" "),
        value: model,
      }));
      openOverlay(
        {
          kind: "select",
          title: CUSTOM_MODEL_PICKER,
          footer: "type to search · enter pick · esc back to form",
          options,
        },
        Math.max(0, list.indexOf(selected)),
      );
    },
    [openOverlay],
  );

  const applyCustomModelPick = useCallback(
    (value: string) => {
      // Re-open the custom provider form on the Model field with every value
      // the user already typed still intact.
      const fields = customProviderOverlay().fields;
      const index = Math.max(0, fields.findIndex((field) => field.key === "model"));
      showCustomProviderForm({ ...formValuesRef.current, model: value }, index);
    },
    [customProviderOverlay, showCustomProviderForm],
  );

  const backToCustomProviderForm = useCallback(() => {
    const fields = customProviderOverlay().fields;
    const index = Math.max(0, fields.findIndex((field) => field.key === "model"));
    showCustomProviderForm(formValuesRef.current, index);
  }, [customProviderOverlay, showCustomProviderForm]);

  const submitCustomProvider = useCallback(
    async (values: Record<string, string>) => {
      setOverlay(null);
      const id = (values.id ?? "").trim().toLowerCase();
      const baseUrl = (values.baseUrl ?? "").trim();
      if (!id) {
        addNotice("custom provider: provider id is required");
        return;
      }
      if (!baseUrl) {
        addNotice("custom provider: base URL is required");
        return;
      }
      setLoading("Adding custom provider");
      try {
        const result = await apiPost<{
          ok?: boolean;
          id?: string;
          name?: string;
          key?: string;
          error?: string;
        }>("/api/providers/custom", {
          id,
          name: (values.name ?? "").trim() || id,
          api: (values.api ?? "").toLowerCase().includes("anthropic") ? "anthropic" : "openai",
          baseUrl,
          apiKey: (values.apiKey ?? "").trim(),
          model: (values.model ?? "").trim(),
          reasoning: values.reasoning === "true",
          vision: values.image === "true",
        });
        if (result.error || !result.id) {
          addNotice(`custom provider failed: ${result.error ?? "unknown error"}`);
          return;
        }
        addNotice(`${result.name} added${result.key ? ` · ${result.key}` : ""} · active provider`);
        const data = await fetchProviders();
        providersRef.current = data.providers;
        void apiGet<{ models?: string[]; capabilities?: Record<string, string[]>; contextLimits?: Record<string, number> }>("/api/models?refresh=1")
          .then((all) => {
            setModels(all.models ?? []);
            if (all.capabilities) setModelCaps(all.capabilities); if (all.contextLimits) setContextLimits(all.contextLimits);
          })
          .catch(() => undefined);
        const own = await apiGet<{ models: string[] }>(
          `/api/providers/models?id=${encodeURIComponent(result.id)}`,
        ).catch(() => ({ models: [] as string[] }));
        const list = own.models ?? [];
        if (list.length) {
          openOverlay({
            kind: "select",
            title: `Models · ${result.name}`,
            multi: true,
            options: list.map((model) => ({
              name: shortModel(model),
              description: "",
              suffix: modelInputTags(modelCaps[`${result.id}:${model}`], model).join(" "),
              value: `${result.id}:${model}`,
              removable: true,
            })),
          });
        } else {
          addNotice(`no models listed yet — check the base URL with /provider test ${result.id}`);
        }
      } catch (error) {
        addNotice(`custom provider failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, fetchProviders, openOverlay],
  );

  const previewCustomModels = useCallback(async () => {
    const baseUrl = (formValues.baseUrl ?? "").trim();
    if (!baseUrl) {
      addNotice("enter a base URL first");
      return;
    }
    setLoading("Fetching models");
    try {
      const result = await apiPost<{ models?: string[]; error?: string }>("/api/providers/preview", {
        baseUrl,
        apiKey: formValues.apiKey ?? "",
        api: (formValues.api ?? "").toLowerCase().includes("anthropic") ? "anthropic" : "openai",
      });
      if (result.error) {
        addNotice(`fetch models failed: ${result.error}`);
        return;
      }
      const list = result.models ?? [];
      if (!list.length) {
        addNotice("no models returned — check the base URL and key");
        return;
      }
      addNotice(`found ${list.length} model${list.length === 1 ? "" : "s"} — pick one from the list`);
      openCustomModelPicker(list, formValues.model ?? "");
    } catch (error) {
      addNotice(`fetch models failed: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, formValues.api, formValues.apiKey, formValues.baseUrl, formValues.model, openCustomModelPicker]);

  const openModels = useCallback(async () => {
    let list = models;
    let activeId = "";
    let providerNames: Record<string, string> = {};
    // Provider names are only used for the right-hand column; a failed lookup
    // must never stop the model list from opening.
    try {
      const data = await fetchProviders();
      providersRef.current = data.providers;
      activeId = data.active;
      providerNames = Object.fromEntries(data.providers.map((provider) => [provider.id, provider.name]));
    } catch {
      // keep the ids as labels
    }
    if (!list.length || !Object.keys(modelCaps).length) {
      setLoading("Loading models");
      try {
        const data = await apiGet<{ models?: string[]; capabilities?: Record<string, string[]>; contextLimits?: Record<string, number> }>("/api/models");
        list = data.models ?? list;
        setModels(list);
        setModelCaps(data.capabilities ?? {}); setContextLimits(data.contextLimits ?? {});
      } catch (error) {
        addNotice(`cannot load models: ${(error as Error).message}`);
        return;
      } finally {
        setLoading(null);
      }
    }
    const knownProviders = new Set(Object.keys(providerNames));
    knownProviders.add("free");
    const providerInfo = new Map(providersRef.current.map((provider) => [provider.id, provider]));
    // A model counts as free when its provider is free/local, is a custom
    // endpoint the user configured themselves, or the model id is qualifier-tagged
    // (`:free`, `/free`) — the custom free routers use that.
    const isFreeModel = (id: string, provider: string) => {
      const info = providerInfo.get(provider);
      if (info?.free || info?.local || info?.custom) return true;
      return /(^|[:/])free$/i.test(shortModel(id));
    };
    // The same model can arrive prefixed (`freellmapi:x`), free-prefixed
    // (`free:x`) and unprefixed for the active provider. One row per
    // model+provider keeps the list readable.
    const byLabel = new Map<string, { name: string; description: string; suffix: string; value: string; free: boolean }>();
    for (const id of list) {
      const parsed = splitModelId(id, knownProviders);
      const provider = parsed.provider ?? activeId;
      const providerName = provider ? providerNames[provider] ?? provider : "";
      const name = shortModel(parsed.model);
      // Input tags come from provider metadata when available, else the model id.
      const inputs = modelInputTags(modelCaps[id], parsed.model).join(" ");
      const suffix = [providerName, inputs].filter(Boolean).join(" · ");
      const free = isFreeModel(id, provider);
      const label = `${name}|${suffix}`;
      const existing = byLabel.get(label);
      if (!existing) {
        byLabel.set(label, { name, description: "", suffix, value: id, free });
      } else if (id.includes(":") && !existing.value.includes(":")) {
        // Prefer the explicit `<provider>:<model>` ref over an unprefixed alias
        // so selecting a row always targets the provider shown in the list.
        existing.value = id;
      } else if (id === modelRef.current) {
        // Keep the exact id the user is on so the ● marker lands correctly.
        existing.value = id;
      }
    }
    const options = [...byLabel.values()].map((option) => ({ ...option, removable: true }));
    if (!options.length) {
      addNotice("no models found — connect a provider with /connect, then run /models again");
      return;
    }
    const currentModel = modelRef.current;
    const currentBare = splitModelId(currentModel, knownProviders).model;
    const index = Math.max(
      0,
      options.findIndex((option) =>
        option.value === currentModel || splitModelId(option.value, knownProviders).model === currentBare,
      ),
    );
    openOverlay(
      {
        kind: "select",
        title: "Switch model",
        options,
        multi: true,
      },
      index,
    );
  }, [addNotice, fetchProviders, modelCaps, models, openOverlay]);

  const openAgents = useCallback(() => {
    const index = Math.max(0, AGENTS.findIndex((agent) => agent.mode === mode));
    openOverlay(
      {
        kind: "select",
        title: "Switch agent",
        footer: `tab cycles · current: ${agentForMode(mode).name}`,
        options: AGENTS.map((agent) => ({ name: agent.name, description: agent.description, value: agent.mode })),
      },
      index,
    );
  }, [mode, openOverlay]);

  const resumeSession = useCallback(
    async (id: string) => {
      setOverlay(null);
      setLoading("Loading session");
      try {
        const data = await apiGet<{ session: StoredSession }>(
          `/api/coding/session/${encodeURIComponent(id)}?workspace=${encodeURIComponent(workspaceRef.current)}`,
        );
        const restored: UiMessage[] = [];
        const errorKeyOf = (value: string): string => value.split("\n")[0].replace(/ \(×\d+\)$/, "");
        for (const [index, message] of data.session.messages.entries()) {
          const text = typeof message.content === "string" ? message.content : "";
          if (!text.trim()) continue;
          if (message.role === "user") restored.push({ id: `restore-${index}`, kind: "user", text });
          else if (message.role === "assistant") {
            // Collapse repeated identical failure blocks (flaky-gateway "continue"
            // spam from older sessions) into one entry with a ×N count.
            if (text.startsWith("I hit an error:")) {
              let mergedInto = false;
              for (let j = restored.length - 1; j >= 0; j--) {
                const prev = restored[j];
                if (prev.kind === "user" && prev.text.trim().length <= 24) continue;
                if (prev.kind === "assistant" && prev.text.startsWith("I hit an error:") && errorKeyOf(prev.text) === errorKeyOf(text)) {
                  const prevCount = Number(/ \(×(\d+)\)$/.exec(prev.text.split("\n")[0])?.[1] ?? 1);
                  const footer = text.slice(text.indexOf("\n\n---\n"));
                  restored[j] = { ...prev, text: `${errorKeyOf(text)} (×${prevCount + 1})${footer}` };
                  mergedInto = true;
                }
                break;
              }
              if (mergedInto) continue;
            }
            restored.push({ id: `restore-${index}`, kind: "assistant", text });
          }
        }
        setSession(data.session.id);
        setWorkspaceSafe(data.session.workspace);
        setMessages(restored);
        setTodos(data.session.todos ?? []);
        setTokens(0);
        setLastUsage(null);
        addNotice(`resumed: ${data.session.title || data.session.id} (${restored.length} messages)`);
      } catch (error) {
        addNotice(`resume failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, setSession, setWorkspaceSafe],
  );

  const openSessions = useCallback(async () => {
    setLoading("Loading sessions");
    try {
      const data = await apiGet<{ sessions: SessionSummary[] }>(
        `/api/coding/sessions?workspace=${encodeURIComponent(workspaceRef.current)}`,
      );
      if (!data.sessions.length) {
        addNotice("no saved sessions in this workspace yet");
        return;
      }
      openOverlay({
        kind: "select",
        title: "Sessions",
        footer: "type to search · enter resume",
        options: data.sessions.map((session) => ({
          name: session.title || session.id,
          description: `${new Date(session.updatedAt).toLocaleDateString()} · ${session.messageCount} msgs · ${session.id}`,
          value: session.id,
        })),
      });
    } catch (error) {
      addNotice(`cannot load sessions: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, openOverlay]);

  const openMcps = useCallback(async () => {
    setLoading("Loading extensions");
    try {
      // MCP servers and skills are one list now: both extend the agent, and a
      // skill the agent installed must show up here without a restart.
      const [data, list] = await Promise.all([
        apiGet<{ servers: McpServerInfo[]; configPath: string }>("/api/mcp"),
        loadSkills(workspaceRef.current).catch(() => [] as Skill[]),
      ]);
      mcpCacheRef.current = data.servers;
      setMcpServers(data.servers);
      setSkills(list);
      const options = [
        ...data.servers.map((server) => ({
          group: "MCP servers",
          name: `${server.connected ? "●" : "○"} ${server.name}`,
          description: server.connected
            ? `${server.toolCount} tools · ${server.tools.slice(0, 6).join(", ") || "no tools"}`
            : server.error || "not connected",
          value: `mcp:${server.name}`,
        })),
        ...list.map((skill) => ({
          group: "Skills",
          name: `◆ ${skill.name}`,
          description: `${skill.source} · ${skill.description}`,
          value: `skill:${skill.name}`,
        })),
      ];
      if (!options.length) {
        openOverlay({
          kind: "text",
          title: "Extensions",
          lines: [
            "# MCP servers",
            "(none configured)",
            "",
            "# Skills",
            "(none installed)",
            "",
            "# Commands",
            "/mcp add <name> <url> [token]   add a remote MCP (e.g. https://forgegui.com/mcp)",
            "/mcp add <name> <command> [args...]   add a local stdio MCP",
            "/mcp test <name>   verify + connect",
            "/mcp rm <name>     remove",
            "/skill install <name>   install a bundled playbook",
            "",
            `config: ${data.configPath}`,
          ],
        });
        return;
      }
      openOverlay({
        kind: "select",
        title: "Extensions",
        footer: "enter details/load · /mcp add|test|rm · type to search",
        options,
      });
    } catch (error) {
      addNotice(`cannot load extensions: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, openOverlay]);

  const showProviderList = useCallback(async () => {
    setLoading("Loading providers");
    try {
      const data = await fetchProviders();
      const lines = ["# AI providers", `active: ${data.active}`, ""];
      for (const provider of data.providers) {
        const mark = provider.active ? "●" : provider.configured ? "○" : " ";
        const tag = `${provider.free ? " [free]" : provider.local ? " [local]" : ""}${provider.vision ? " [vision]" : ""}`;
        lines.push(`${mark} ${provider.id.padEnd(12)} ${provider.name}${tag}`);
        lines.push(`    ${provider.configured ? `key ${provider.key || "none"} · ` : ""}${provider.model || provider.defaultBaseUrl || provider.hint}`);
      }
      lines.push("", "# Commands", "/provider add            pick a provider and paste your key", "/provider custom         add any OpenAI-compatible endpoint", "/provider add <id> <key> [model] [--base=<url>]", "/provider use <id>       set active provider", "/provider test <id>      verify the key", "/provider models <id>    list models", "/provider remove <id>", "", `config: ${data.path}`);
      openOverlay({ kind: "text", title: "AI providers", lines });
    } catch (error) {
      addNotice(`cannot load providers: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, fetchProviders, openOverlay]);

  const connectProvider = useCallback(
    async (id: string, apiKey: string) => {
      setOverlay(null);
      setLoading(`Connecting ${id}`);
      try {
        const known = providersRef.current.length ? providersRef.current : (await fetchProviders()).providers;
        const info = known.find((provider) => provider.id === id);
        let name = info?.name ?? id;
        // An already-connected provider only needs a model pick unless the user
        // explicitly pasted a replacement key.
        if (apiKey.trim() || !info?.configured) {
          const result = await apiPost<{ ok: boolean; id: string; name: string; active: string; key: string; error?: string }>(
            "/api/providers/add",
            { id, apiKey: apiKey.trim() },
          );
          if (result.error) {
            addNotice(`provider add failed: ${result.error}`);
            return;
          }
          name = result.name;
          addNotice(`${result.name} connected${result.key ? ` · ${result.key}` : ""} · active provider`);
        } else if (!info?.active) {
          // Keyless and already-stored providers only need activating; calling
          // add again with an empty key would erase the saved key.
          const result = await apiPost<{ ok: boolean; active: string; error?: string }>("/api/providers/use", { id });
          if (result.error) {
            addNotice(`provider use failed: ${result.error}`);
            return;
          }
          addNotice(`${name} is now the active provider`);
        } else {
          addNotice(`${name} is already connected — choose a model`);
        }
        const [all, own] = await Promise.all([
          apiGet<{ models?: string[]; capabilities?: Record<string, string[]>; contextLimits?: Record<string, number> }>("/api/models?refresh=1").catch(() => ({ models: [] as string[], capabilities: undefined, contextLimits: undefined })),
          apiGet<{ models: string[] }>(`/api/providers/models?id=${encodeURIComponent(id)}`).catch(() => ({ models: [] as string[] })),
        ]);
        setModels(all.models ?? []);
        if (all.capabilities) setModelCaps(all.capabilities); if (all.contextLimits) setContextLimits(all.contextLimits);
        const list = own.models ?? [];
        if (list.length) {
          openOverlay({
            kind: "select",
            title: `Models · ${name}`,
            multi: true,
            options: list.map((model) => ({
              name: shortModel(model),
              description: "",
              suffix: modelInputTags(modelCaps[`${id}:${model}`], model).join(" "),
              value: `${id}:${model}`,
              removable: true,
            })),
          });
        } else {
          addNotice(`connected ${name} but it listed no models — check the key with /provider test ${id}`);
        }
      } catch (error) {
        addNotice(`connect failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice, fetchProviders, openOverlay, setModels],
  );

  const openConnect = useCallback(async (title = "Connect an integration") => {
    setLoading("Loading integrations");
    try {
      const data = await fetchProviders();
      providersRef.current = data.providers;
      const popular = new Set(["opencode", "freemodel", "openai", "anthropic", "gemini", "groq", "openrouter", "deepseek", "ollama"]);
      const rank = (provider: ProviderInfo) => (popular.has(provider.id) ? 0 : 1);
      const options: { group: string; name: string; description: string; value: string }[] = [
        {
          group: "Popular",
          name: "＋ Custom provider…",
          description: "Add any OpenAI-compatible endpoint · ID, base URL and key",
          value: "__custom__",
        },
        ...[...data.providers]
          // The built-in "custom" placeholder is superseded by the full form.
          .filter((provider) => provider.id !== "custom")
          .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
          .map((provider) => ({
            group: popular.has(provider.id) ? "Popular" : "Services",
            name: `${provider.active ? "● " : provider.configured ? "✓ " : "  "}${provider.name}`,
            description: provider.configured
              ? `${provider.key || "no key"} · ${provider.model ? shortModel(provider.model) : "pick a model"}`
              : provider.keyRequired
                ? `API key${provider.free ? " · free" : ""}${provider.vision ? " · vision" : ""}`
                : provider.local
                  ? "local · no key"
                  : "no key needed",
            value: provider.id,
            removable: !provider.active,
          })),
      ];
      openOverlay({
        kind: "select",
        title,
        footer: "enter connect · type to search · ctrl+d remove (not active) · esc close",
        options,
      });
      return;
    } catch (error) {
      addNotice(`cannot load providers: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, fetchProviders, openOverlay]);

  const showProviderModels = useCallback(async (id: string) => {
    setLoading("Loading provider models");
    try {
      const data = await apiGet<{ id: string; models: string[] }>(`/api/providers/models?id=${encodeURIComponent(id)}`);
      openOverlay({
        kind: "text",
        title: `${id} models`,
        lines: data.models.length ? data.models : ["(no models returned — check the key with /provider test)"],
      });
    } catch (error) {
      addNotice(`cannot list models: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, openOverlay]);

  const showDiff = useCallback(async () => {
    setLoading("Loading diff");
    try {
      const data = await apiGet<DiffResult>(`/api/coding/diff?workspace=${encodeURIComponent(workspaceRef.current)}`);
      if (!data.isGit) {
        addNotice("workspace is not a git repository — nothing to diff");
        return;
      }
      openOverlay({
        kind: "diff",
        title: "Diff viewer",
        stat: data.stat,
        diff: data.diff,
        untracked: data.untracked,
      });
    } catch (error) {
      addNotice(`diff failed: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, openOverlay]);

  const showPermissions = useCallback(async () => {
    setLoading("Loading permissions");
    try {
      const data = await apiGet<{ permissions: PermissionConfig; path: string }>("/api/coding/permissions");
      permissionsRef.current = data.permissions;
      setPermissions(data.permissions);
      setMode(data.permissions.mode);
      const lines = [
        `# Permission rules (${agentForMode(data.permissions.mode).name} agent)`,
        `mode: ${data.permissions.mode}`,
        `workspace only: ${data.permissions.workspaceOnly}`,
        `file: ${data.path}`,
        "",
        "# allow",
        ...(data.permissions.allow.length ? data.permissions.allow.map((rule) => `  ${rule}`) : ["  (none)"]),
        "",
        "# ask",
        ...(data.permissions.ask.length ? data.permissions.ask.map((rule) => `  ${rule}`) : ["  (none)"]),
        "",
        "# deny",
        ...(data.permissions.deny.length ? data.permissions.deny.map((rule) => `  ${rule}`) : ["  (none)"]),
        "",
        "Use /agents to switch to Build, Plan, Auto or Pentest. Use /pentest tools to inventory security tooling.",
      ];
      openOverlay({ kind: "text", title: "Permissions", lines });
    } catch (error) {
      addNotice(`cannot load permissions: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice]);

  const openThemes = useCallback(() => {
    themeBeforeRef.current = themeName();
    const index = Math.max(0, THEMES.findIndex((item) => item.name === themeName()));
    openOverlay(
      {
        kind: "theme",
        title: "Themes",
        current: themeName(),
        options: THEMES.map((item) => ({ name: item.name, description: "", value: item.name })),
      },
      index,
    );
  }, [openOverlay]);

  const openSkills = useCallback(async () => {
    setLoading("Loading skills");
    try {
      const list = await loadSkills(workspaceRef.current);
      setSkills(list);
      if (!list.length) {
        addNotice("no skills found — bundled skills install automatically on startup; add .agents/skills/<name>/SKILL.md to add your own");
        return;
      }
      openOverlay({
        kind: "select",
        title: "Skills",
        footer: "enter load · /skill install <name> installs bundled · type to search",
        options: list.map((skill) => ({
          group: "Skills",
          name: `◆ ${skill.name}`,
          description: `${skill.source} · ${skill.description}`,
          value: skill.name,
        })),
      });
    } catch (error) {
      addNotice(`cannot load skills: ${(error as Error).message}`);
    } finally {
      setLoading(null);
    }
  }, [addNotice, openOverlay]);

  const installSkill = useCallback(
    async (name: string) => {
      setLoading(`Installing ${name}`);
      try {
        const result = await installBundledSkill(name, workspaceRef.current);
        const list = await loadSkills(workspaceRef.current);
        setSkills(list);
        addNotice(`installed skill ${result.name} → ${result.path}`);
        addNotice("open /skills or /mcps to see it · it now works in every workspace");
      } catch (error) {
        addNotice(`skill install failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice],
  );

  const activateSkill = useCallback(
    async (name: string) => {
      try {
        const list = skills.length ? skills : await loadSkills(workspaceRef.current);
        setSkills(list);
        const skill = list.find((item) => item.name === name || item.name.startsWith(name));
        if (!skill) {
          addNotice(`unknown skill: ${name} — use /skills to browse`);
          return;
        }
        const body = await readSkill(skill);
        setPendingSkill({ skill, body });
        addNotice(`skill loaded: ${skill.name} · applies to the next message`);
      } catch (error) {
        addNotice(`cannot load skill: ${(error as Error).message}`);
      }
    },
    [addNotice, skills],
  );

  const handleMcpCommand = useCallback(
    async (argument: string) => {
      const [sub, name, ...rest] = argument.split(/\s+/).filter(Boolean);
      if (!sub) {
        await openMcps();
        return;
      }
      const USAGE =
        "usage: /mcp add <name> <url> [token] (remote) · /mcp add <name> --url <url> --token <token> · /mcp add <name> <command> [args...] (local)";
      try {
        if (sub === "add") {
          if (!name || !rest.length) {
            addNotice(USAGE);
            return;
          }
          const flagValue = (flag: string): string | undefined => {
            const eq = rest.find((t) => t.startsWith(`${flag}=`));
            if (eq) return eq.slice(flag.length + 1);
            const i = rest.indexOf(flag);
            return i >= 0 && rest[i + 1] ? rest[i + 1] : undefined;
          };
          const url = flagValue("--url") ?? rest.find((t) => /^https?:\/\//i.test(t));
          const token = flagValue("--token");
          setLoading(`Adding MCP ${name}`);
          try {
            if (url) {
              const bareToken = token ?? (rest[0] === url && rest[1] && !rest[1].startsWith("--") ? rest[1] : undefined);
              const result = await apiPost<{ tools?: string[] }>("/api/mcp", { name, url, token: bareToken });
              addNotice(`MCP ${name} connected · ${result.tools?.length ?? 0} tools`);
            } else {
              const [command, ...args] = rest;
              const result = await apiPost<{ tools?: string[] }>("/api/mcp", { name, command, args });
              addNotice(`MCP ${name} connected · ${result.tools?.length ?? 0} tools`);
            }
          } finally {
            setLoading(null);
            await refreshMcpList();
          }
          return;
        }
        if (sub === "test") {
          if (!name) {
            addNotice("usage: /mcp test <name>");
            return;
          }
          setLoading(`Testing MCP ${name}`);
          try {
            const result = await apiPost<{ ok: boolean; error?: string; tools?: number }>(`/api/mcp/${encodeURIComponent(name)}/test`, {});
            addNotice(result.ok ? `MCP ${name}: connected · ${result.tools ?? 0} tools` : `MCP ${name}: ${result.error || "failed"}`);
          } finally {
            setLoading(null);
            await refreshMcpList();
          }
          return;
        }
        if (sub === "rm" || sub === "remove") {
          if (!name) {
            addNotice("usage: /mcp rm <name>");
            return;
          }
          const res = await fetch(`${apiBase()}/api/mcp/${encodeURIComponent(name)}`, { method: "DELETE" });
          if (!res.ok) throw new Error(`DELETE failed (${res.status})`);
          addNotice(`MCP server removed: ${name}`);
          await refreshMcpList();
          return;
        }
        addNotice(`unknown /mcp subcommand: ${sub} — ${USAGE}`);
      } catch (error) {
        addNotice(`mcp failed: ${(error as Error).message}`);
        await refreshMcpList();
      }
    },
    [addNotice, openMcps, refreshMcpList],
  );

  const showBrowser = useCallback(
    async (url?: string) => {
      setLoading("Opening browser");
      try {
        const result = await apiPost<{
          open?: boolean;
          cdp?: string;
          url?: string;
          attached?: boolean;
          message?: string;
          error?: string;
        }>("/api/coding/browser", { action: "open", url: url?.trim() || undefined });
        if (result.error) {
          addNotice(`browser: ${result.error}`);
          return;
        }
        setBrowserOpen(true);
        setBrowserCut(false);
        if (result.cdp) setBrowserCdp(result.cdp);
        setBrowserAttached(result.attached === true);
        addNotice(result.message || `browser open${result.url ? ` · ${result.url}` : ""}`);
      } catch (error) {
        addNotice(`browser failed: ${(error as Error).message}`);
      } finally {
        setLoading(null);
      }
    },
    [addNotice],
  );

  const toggleBrowser = useCallback(() => {
    if (browserOpen) {
      setBrowserOpen(false);
      setBrowserFocused(false);
      addNotice("browser pane hidden · /agent-browser to show it again");
      return;
    }
    void showBrowser();
  }, [addNotice, browserOpen, showBrowser]);

  const runCommand = useCallback(
    async (raw: string) => {
      const [command] = raw.trim().split(/\s+/);
      const argument = commandArgument(raw);
      switch (command) {
        case "/help":
          openHelp();
          return;
        case "/effort":
        case "/efforts": {
          const next = argument.toLowerCase().trim();
          if (!next) {
            await openEffort();
          } else if ((EFFORTS as readonly string[]).includes(next)) {
            const offered = await refreshEffortOptions();
            if (offered.length && !offered.includes(next as ReasoningEffort)) {
              addNotice(`effort "${next}" is not available for this provider — available: ${offered.join(", ")}`);
            } else if (!offered.length) {
              addNotice("this provider does not support reasoning effort levels");
            } else {
              await applyEffort(next as ReasoningEffort);
            }
          } else {
            addNotice(`unknown effort: ${next} (${EFFORTS.join(", ")})`);
          }
          return;
        }
        case "/exit":
          clientRef.current?.close();
          process.exit(0);
          return;
        case "/agents":
          if (argument) {
            const agent = AGENTS.find((item) => item.name.toLowerCase() === argument.toLowerCase() || item.mode === argument);
            if (agent) await applyMode(agent.mode);
            else addNotice(`unknown agent: ${argument} (Build, Plan, Auto, Pentest)`);
          } else {
            openAgents();
          }
          return;
        case "/pentest": {
          const arg = argument.trim();
          if (arg.toLowerCase() === "tools") {
            setLoading("Scanning pentest tools");
            try {
              const data = await apiGet<{ report?: string }>("/api/coding/security-tools");
              openOverlay({
                kind: "text",
                title: "Pentest toolchain",
                lines: (data.report ?? "no security tool inventory available").split("\n"),
                footer: "↑↓ scroll · /pentest to enter Pentest agent · esc close",
              });
            } catch (error) {
              addNotice(`pentest tools scan failed: ${(error as Error).message}`);
            } finally {
              setLoading(null);
            }
            return;
          }
          await applyMode("pentest");
          const installed = await loadSkills(workspaceRef.current).catch(() => []);
          const pentestSkill = installed.find((item) => item.name === "pentest");
          if (pentestSkill) {
            const body = await readSkill(pentestSkill).catch(() => "");
            if (body) setPendingSkill({ skill: pentestSkill, body });
          }
          addNotice("Pentest agent active · pentest skill loaded — describe the authorised target and scope");
          if (arg) setInput(arg);
          return;
        }
        case "/models":
        case "/model": {
          const sub = argument.trim().toLowerCase();
          if (!argument.trim()) {
            await openModels();
          } else if (sub === "hidden") {
            await openHiddenModels();
          } else if (sub === "unhide" || sub.startsWith("unhide ")) {
            const name = argument.trim().slice("unhide".length).trim();
            if (!name) addNotice("usage: /model unhide <model name>  (see /model hidden)");
            else await restoreHiddenModels([name]);
          } else {
            await selectModel(argument);
          }
          return;
        }
        case "/provider": {
          const parts = argument.split(/\s+/).filter(Boolean);
          const sub = (parts[0] || "").toLowerCase();
          try {
            if (!sub) {
              // Bare /provider is the searchable provider picker (select a
              // provider, then paste its key). `/provider list` keeps the
              // detailed text view.
              await openConnect("AI providers");
            } else if (sub === "list") {
              await showProviderList();
            } else if (sub === "add" && !parts[1]) {
              await openConnect();
            } else if (sub === "custom") {
              openCustomProvider();
            } else if (sub === "add") {
              const id = parts[1];
              const baseToken = parts.find((part) => part.toLowerCase().startsWith("--base="));
              const baseUrl = baseToken?.slice(baseToken.indexOf("=") + 1);
              const remaining = parts.slice(2).filter((part) => part !== baseToken);
              const apiKey = remaining[0] || "";
              const model = remaining[1] || "";
              const result = await apiPost<{ ok: boolean; name: string; active: string; key: string; error?: string }>("/api/providers/add", {
                id, apiKey, model, baseUrl,
              });
              if (result.error) addNotice(`provider add failed: ${result.error}`);
              else addNotice(`${result.name} added (${result.key || "no key"}) · active: ${result.active} — /models to pick a model`);
            } else if (sub === "use" && parts[1]) {
              const result = await apiPost<{ ok: boolean; active: string; error?: string }>("/api/providers/use", { id: parts[1] });
              if (result.error) addNotice(result.error);
              else addNotice(`active provider: ${result.active}`);
            } else if (sub === "remove" && parts[1]) {
              const result = await apiPost<{ ok: boolean; active: string; error?: string }>("/api/providers/remove", { id: parts[1] });
              if (result.error) addNotice(result.error);
              else addNotice(`removed ${parts[1]} · active: ${result.active}`);
            } else if (sub === "test" && parts[1]) {
              const result = await apiPost<{ ok: boolean; id: string; models: string[]; error?: string }>("/api/providers/test", { id: parts[1] });
              if (result.error) addNotice(result.error);
              else addNotice(result.ok ? `${parts[1]} OK · ${result.models.slice(0, 3).join(", ")}` : `${parts[1]} returned no models — check key/base URL`);
            } else if (sub === "models" && parts[1]) {
              await showProviderModels(parts[1]);
            } else {
              addNotice("usage: /provider [list|add|use|test|models|remove] [id] [key] [model] [--base=url]");
            }
          } catch (error) {
            addNotice(`provider command failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/connect":
          await openConnect();
          return;
        case "/debug": {
          openOverlay({
            kind: "text",
            title: "Debug",
            lines: [
              `FREECODE: ${VERSION}`,
              `api: ${apiBase()}`,
              `ws: ${websocketUrl()}`,
              `connected: ${clientRef.current?.open ?? false}`,
              `workspace: ${workspaceRef.current}`,
              `session: ${sessionIdRef.current ?? "(new on next message)"}`,
              `model: ${modelRef.current}`,
              `theme: ${themeName()}`,
              `agent: ${agentForMode(mode).name} (${mode})`,
              `messages: ${messages.length}`,
              `tokens: ${tokens}`,
              `server tools: ${toolCount}`,
              `mcp servers: ${mcpCount}`,
              `commands: ${COMMANDS.length}`,
            ],
          });
          return;
        }
        case "/diff":
          await showDiff();
          return;
        case "/editor": {
          try {
            const result = await apiPost<{ command: string }>("/api/coding/editor", { workspace: workspaceRef.current });
            addNotice(`opened editor: ${result.command}`);
          } catch (error) {
            addNotice(`editor failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/agent-browser":
        case "/agent-browser-pane": {
          const argumentText = argument.trim();
          if (!argumentText) {
            toggleBrowser();
            return;
          }
          const sub = argumentText.toLowerCase();
          if (sub === "hide") {
            setBrowserOpen(false);
            setBrowserFocused(false);
            addNotice("browser pane hidden");
            return;
          }
          if (sub === "focus") {
            setBrowserOpen(true);
            setBrowserFocused(true);
            return;
          }
          if (sub === "cut" || sub === "minimize") {
            setBrowserOpen(true);
            setBrowserFocused(false);
            setBrowserCut(true);
            addNotice("browser cut to a strip · it keeps running · /agent-browser restore");
            return;
          }
          if (sub === "restore" || sub === "uncut" || sub === "expand") {
            setBrowserCut(false);
            setBrowserOpen(true);
            addNotice("browser pane restored");
            return;
          }
          if (sub.startsWith("width ")) {
            const size = sub.slice(6).trim();
            if (size === "half" || size === "wide" || size === "full") {
              setBrowserSize(size);
              setBrowserCut(false);
              setBrowserOpen(true);
              addNotice(size === "full" ? "browser: full screen (chat hidden)" : `browser: ${size} width`);
            } else {
              addNotice("usage: /agent-browser width half|wide|full");
            }
            return;
          }
          if (sub.startsWith("zoom ")) {
            const zoom = sub.slice(5).trim();
            if (zoom === "auto" || zoom === "fit" || zoom === "natural") {
              setBrowserZoom(zoom);
              addNotice(
                zoom === "natural"
                  ? "browser: natural — the page keeps the browser's own window size"
                  : zoom === "fit"
                    ? "browser: fit — the page is sized to the pane's grid"
                    : "browser: auto — natural for your own Chrome, fit for the agent's",
              );
            } else {
              addNotice("usage: /agent-browser zoom auto|fit|natural");
            }
            return;
          }
          if (sub === "browse" || sub === "text" || sub === "image" || sub === "auto") {
            setBrowserModeSetting(sub);
            setBrowserOpen(true);
            addNotice(
              sub === "auto"
                ? "browser view: browse (the page as a live text grid; \"text\" is the reader, \"image\" the pixel preview)"
                : sub === "browse"
                  ? `browser view: browse${browserGraphics ? "" : " — sharp text, no graphics needed"}`
                  : `browser view: ${sub}`,
            );
            return;
          }
          if (sub === "reload") {
            setBrowserFocused(true);
            const session = browserSessionRef.current;
            if (!session) addNotice("browser pane is not connected yet");
            else void session.reload().catch(() => undefined);
            return;
          }
          if (sub === "close") {
            try {
              await apiPost("/api/coding/browser", { action: "close" });
            } catch (error) {
              addNotice(`browser close failed: ${(error as Error).message}`);
            }
            setBrowserOpen(false);
            setBrowserFocused(false);
            addNotice("browser closed · cookies stay in the profile");
            return;
          }
          await showBrowser(argumentText);
          return;
        }
        case "/browser": {
          const parts = raw.trim().split(/\s+/).slice(1);
          const action = (parts[0] || "status").toLowerCase();
          const url = parts.slice(1).join(" ");
          try {
            const result = await apiPost<{
              open: boolean;
              url?: string;
              title?: string;
              session: string;
              profile: string;
              message?: string;
              error?: string;
            }>("/api/coding/browser", { action, url });
            if (result.error) {
              addNotice(`browser: ${result.error}`);
            } else if (action === "status") {
              addNotice(result.open ? `browser open · ${result.title || result.url || "about:blank"}` : "browser is not open");
            } else {
              addNotice(result.message || (action === "close" ? "browser closed" : `browser ${result.url || "opened"}`));
            }
          } catch (error) {
            addNotice(`browser failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/init": {
          try {
            const result = await apiPost<{ path: string; created: boolean; content: string }>("/api/coding/init", {
              workspace: workspaceRef.current,
            });
            addNotice(result.created ? `created ${result.path}` : `${result.path} already exists`);
            openOverlay({ kind: "text", title: result.path, lines: result.content.split("\n") });
          } catch (error) {
            addNotice(`init failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/mcps":
          await openMcps();
          return;
        case "/mcp":
          await handleMcpCommand(argument);
          return;
        case "/sessions":
          await openSessions();
          return;
        case "/theme": {
          if (argument) {
            themeBeforeRef.current = themeName();
            if (changeTheme(argument.trim().toLowerCase(), true)) addNotice(`theme: ${argument.trim().toLowerCase()}`);
            else addNotice(`unknown theme: ${argument} — type /theme to preview them all`);
          } else {
            openThemes();
          }
          return;
        }
        case "/skills":
          await openSkills();
          return;
        case "/skill": {
          if (!argument) {
            await openSkills();
            return;
          }
          const [sub, ...rest] = argument.trim().split(/\s+/);
          if (sub.toLowerCase() === "clear") {
            setPendingSkill(null);
            addNotice("skill cleared");
            return;
          }
          if (sub.toLowerCase() === "install" || sub.toLowerCase() === "add") {
            if (!rest.length) {
              addNotice("usage: /skill install <name> — bundled skills (image-generation, reverse-engineering, ctf, web-clone, …) are already pre-installed");
              return;
            }
            await installSkill(rest.join("-"));
            return;
          }
          await activateSkill(argument.trim().toLowerCase());
          return;
        }
        case "/attach": {
          if (!argument) {
            addNotice("usage: /attach <path> — or drag/paste a file path into the terminal");
            return;
          }
          const result = await readAttachment(argument.replace(/^["']|["']$/g, ""), workspaceRef.current);
          if (!result.attachment) {
            addNotice(`attach failed: ${result.error ?? "unknown error"}`);
            return;
          }
          setAttachments((previous) => [...previous, result.attachment!]);
          addNotice(`attached ${result.attachment.kind}: ${result.attachment.name} · ${humanSize(result.attachment.size)}`);
          return;
        }
        case "/image": {
          const prompt = argument.trim();
          if (!prompt) {
            addNotice("usage: /image <prompt> — e.g. /image minimal fox logo, square");
            return;
          }
          sendChat(`Generate an image with the generate_image tool and save it in the workspace. Prompt: ${prompt}`);
          return;
        }
        case "/detach":
          setAttachments([]);
          addNotice("attachments cleared");
          return;
        case "/resume":
          if (argument) await resumeSession(argument);
          else await openSessions();
          return;
        case "/undo": {
          if (!sessionIdRef.current) {
            addNotice("nothing to undo in this session");
            return;
          }
          try {
            const result = await apiPost<{ ok: boolean; files: number; reason?: string }>("/api/coding/undo", {
              workspace: workspaceRef.current,
              sessionId: sessionIdRef.current,
            });
            assistantIdRef.current = null;
            addNotice(`undone${result.files ? ` · ${result.files} file${result.files === 1 ? "" : "s"} restored` : ""}`);
            // Resync from the server session (per-step undo pops one step, not the
            // whole turn — local slicing would over-delete the display).
            if (result.ok) await resumeSession(sessionIdRef.current);
          } catch (error) {
            addNotice(`undo failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/redo": {
          if (!sessionIdRef.current) {
            addNotice("nothing to redo in this session");
            return;
          }
          try {
            const result = await apiPost<{ ok: boolean; files: number }>("/api/coding/redo", {
              workspace: workspaceRef.current,
              sessionId: sessionIdRef.current,
            });
            addNotice(`redone${result.files ? ` · ${result.files} file${result.files === 1 ? "" : "s"} re-applied` : ""}`);
            await resumeSession(sessionIdRef.current);
          } catch (error) {
            addNotice(`redo failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/fork": {
          if (!sessionIdRef.current) {
            addNotice("fork needs an active session — send a message first");
            return;
          }
          try {
            const result = await apiPost<{ ok: boolean; session?: StoredSession }>(`/api/coding/session/${encodeURIComponent(sessionIdRef.current)}/fork`, {
              workspace: workspaceRef.current,
              sessionId: sessionIdRef.current,
            });
            const forkId = result.session?.id;
            if (!forkId) throw new Error("fork failed");
            addNotice(`forked session → ${result.session?.title || forkId}`);
            await resumeSession(forkId);
          } catch (error) {
            addNotice(`fork failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/export": {
          if (!sessionIdRef.current) {
            addNotice("export needs an active session — send a message first");
            return;
          }
          try {
            const result = await apiPost<{ ok: boolean; path?: string; error?: string }>(`/api/coding/session/${encodeURIComponent(sessionIdRef.current)}/export`, {
              workspace: workspaceRef.current,
              sessionId: sessionIdRef.current,
              ...(argument ? { path: argument } : {}),
            });
            addNotice(result.path ? `exported transcript → ${result.path}` : `export failed: ${result.error || "unknown error"}`);
          } catch (error) {
            addNotice(`export failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/clear":
        case "/new":
          startNewSession();
          return;
        case "/compact":
          addNotice("Context is compacted automatically as the session grows. Nothing else to do.");
          return;
        case "/context": {
          setLoading("Loading project context");
          try {
            const data = await apiGet<{ context: string }>(
              `/api/coding/context?workspace=${encodeURIComponent(workspaceRef.current)}`,
            );
            openOverlay({ kind: "text", title: "Project context", lines: data.context.split("\n") });
          } catch (error) {
            addNotice(`cannot load context: ${(error as Error).message}`);
          } finally {
            setLoading(null);
          }
          return;
        }
        case "/permissions":
          await showPermissions();
          return;
        case "/status": {
          const currentLabel = shortModel(modelRef.current) || "auto";
          const lines = [
            `api: ${apiBase()} (${clientRef.current?.open ? "websocket connected" : "offline"})`,
            `workspace: ${workspaceRef.current}`,
            `session: ${sessionIdRef.current ?? "(new)"}`,
            `agent: ${agentForMode(mode).name} (${mode})`,
            `provider: ${modelInfo ? `${modelInfo.providerName} (${modelInfo.provider})` : "(not loaded)"}`,
            `model: ${currentLabel}${modelState === "error" ? ` · ERROR: ${modelError ?? "unknown"}` : modelState === "pending" ? " · switching…" : modelInfo?.configured === false ? " · not connected" : " · ready"}`,
            `theme: ${themeName()}`,
            `skills pending: ${pendingSkill?.skill.name ?? "(none)"}`,
            `tokens: ${formatTokens(tokens)} this session${lastUsage ? ` · last turn ${formatTokens(lastUsage.prompt)} in / ${formatTokens(lastUsage.completion)} out` : ""}`,
            busy ? `turn: working ${elapsed}s` : "turn: idle",
            `tools available: ${toolCount}`,
            `MCP servers: ${mcpCount}`,
            `history messages: ${messages.length}`,
          ];
          try {
            await apiGet<{ ok: boolean }>("/api/health");
            lines.unshift("server: healthy");
          } catch (error) {
            lines.unshift(`server: unreachable (${(error as Error).message})`);
          }
          openOverlay({ kind: "text", title: "Status", lines });
          return;
        }
        case "/todos":
          openOverlay({
            kind: "text",
            title: "Plan",
            lines: todos.length
              ? todos.map((todo) => `${todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[>]" : "[ ]"} ${todo.content}`)
              : ["(no plan yet)"],
          });
          return;
        case "/tools": {
          setLoading("Loading tools");
          try {
            const state = await apiGet<CodingState>(`/api/coding/state?workspace=${encodeURIComponent(workspaceRef.current)}`);
            setToolCount(state.tools?.length ?? 0);
            openOverlay({
              kind: "text",
              title: `Tools (${state.tools?.length ?? 0})`,
              lines: (state.tools ?? []).map((name) => `  ${name}`),
            });
          } catch (error) {
            addNotice(`cannot load tools: ${(error as Error).message}`);
          } finally {
            setLoading(null);
          }
          return;
        }
        case "/update": {
          const mode = argument.trim().toLowerCase();
          const checkOnly = mode === "--check" || mode === "check";
          setLoading(checkOnly ? "Checking for FREECODE updates" : "Updating FREECODE");
          try {
            const result = await runFreecodeUpdate(checkOnly);
            const lines = result.output.split(/\r?\n/).filter((line) => line.trim().length > 0);
            if (result.ok && !checkOnly) {
              try {
                await ensureBundledSkills();
                setSkills(await loadSkills(workspaceRef.current));
              } catch {
                // a restart re-syncs bundled skills anyway
              }
              lines.push("", "Restart FREECODE to use the new version.");
            }
            setLoading(null);
            openOverlay({
              kind: "text",
              title: checkOnly ? "FREECODE update check" : "FREECODE update",
              lines: lines.length ? lines : [result.ok ? "done" : "update failed"],
            });
          } catch (error) {
            setLoading(null);
            addNotice(`update failed: ${(error as Error).message}`);
          }
          return;
        }
        case "/workspace":
          if (!argument) {
            addNotice(`workspace: ${workspaceRef.current}`);
            return;
          }
          try {
            const result = await apiPost<{ workspace: string }>("/api/coding/workspace", { path: argument });
            setWorkspaceSafe(result.workspace);
            setMessages([]);
            setSession(null);
            setTodos([]);
            addNotice(`workspace: ${result.workspace}`);
          } catch (error) {
            addNotice(`workspace failed: ${(error as Error).message}`);
          }
          return;
        default: {
          // User custom commands (.tuisearch/commands/*.md): expand the template
          // ($ARGUMENTS, $1..$9) and send it as a normal message.
          const custom = customCommands.find((c) => `/${c.name}` === command);
          if (custom) {
            const parts = argument.split(/\s+/).filter(Boolean);
            const expanded = custom.template
              .replace(/\$ARGUMENTS/g, argument)
              .replace(/\$(\d+)/g, (_, n: string) => parts[Number(n) - 1] ?? "");
            if (expanded.trim()) sendChat(expanded);
            return;
          }
          addNotice(`unknown command: ${command} — type /help`);
        }
      }
    },
    [
      activateSkill,
      addNotice,
      applyEffort,
      customCommands,
      sendChat,
      applyMode,
      changeTheme,
      elapsed,
      lastUsage,
      modelError,
      modelInfo,
      modelState,
      handleMcpCommand,
      installSkill,
      messages.length,
      mode,
      mcpCount,
      openAgents,
      openConnect,
      openCustomProvider,
      openEffort,
      openHelp,
      openMcps,
      openModels,
      openSessions,
      openSkills,
      openThemes,
      pendingSkill,
      resumeSession,
      selectModel,
      setInput,
      setSession,
      setWorkspaceSafe,
      showBrowser,
      showDiff,
      showPermissions,
      startNewSession,
      todos,
      toggleBrowser,
      toolCount,
      tokens,
    ],
  );

  const submit = useCallback(
    (override?: string) => {
      const content = (override ?? textareaRef.current?.plainText ?? "").trim();
      if (!content) return;
      if (content.startsWith("/")) {
        if (busyRef.current) {
          addNotice("the agent is still working — press esc to interrupt, then run the command");
          return;
        }
        setInput("");
        void runCommand(content);
        return;
      }
      if (busyRef.current) {
        // Queue instead of swallowing the message: the composer stayed usable
        // while the agent (often a long browser task) is still running.
        setQueuedMessage(content);
        setInput("");
        addNotice("agent is still working — message queued; it sends when this turn ends");
        return;
      }
      const history = historyRef.current;
      if (history[history.length - 1] !== content) history.push(content);
      if (history.length > 50) history.splice(0, history.length - 50);
      setHistoryIndex(-1);
      setInput("");
      sendChat(content);
    },
    [addNotice, runCommand, sendChat, setInput],
  );

  // Flush a queued message as soon as the turn is over.
  useEffect(() => {
    if (busy || !queuedMessage) return;
    const text = queuedMessage;
    setQueuedMessage(null);
    sendChat(text);
  }, [busy, queuedMessage, sendChat]);

  const submitPalette = useCallback(() => {
    const options = filterCommands(inputValue, customPaletteCommands);
    if (!options.length) return;
    const option = options[Math.max(0, Math.min(paletteIndex, options.length - 1))];
    const argument = commandArgument(inputValue);
    const selected = argument ? inputValue.trim() : option.name;
    setInput("");
    void runCommand(selected);
  }, [inputValue, paletteIndex, runCommand, setInput]);

  const interrupt = useCallback(() => {
    clientRef.current?.send({ type: "coding_interrupt" });
    const assistantId = assistantIdRef.current;
    if (assistantId) {
      setMessages((previous) =>
        previous.map((message) =>
          message.id === assistantId && message.kind === "assistant" ? { ...message, streaming: false } : message,
        ),
      );
    }
    addNotice("interrupted");
    setApproval(null);
    setQueuedMessage(null);
    setBusySafe(false);
    assistantIdRef.current = null;
  }, [addNotice, setBusySafe]);

  const overlaySelect = useCallback(
    (value: string) => {
      if (!overlay) return;
      if (overlay.kind === "select" && overlay.title === "Restore hidden model") {
        void restoreHiddenModels([value]);
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Switch model") {
        void selectModel(value, true);
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Reasoning effort") {
        void applyEffort(value as ReasoningEffort);
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Help") {
        if (value === "keys") {
          openOverlay({ kind: "text", title: "Keyboard shortcuts", lines: KEYS_HELP });
          return;
        }
        if (value.startsWith("group:")) {
          const group = value.slice(6);
          const commands = COMMANDS.filter((command) => command.group === group);
          openOverlay({
            kind: "select",
            title: `Help · ${group}`,
            footer: "enter use command · esc back",
            options: commands.map((command) => ({
              name: command.name,
              description: command.hint ? `${command.description} · ${command.hint}` : command.description,
              value: `cmd:${command.name}`,
            })),
          });
          return;
        }
        return;
      }
      if (overlay.kind === "select" && overlay.title.startsWith("Help · ")) {
        if (value.startsWith("cmd:")) {
          setOverlay(null);
          setInput(`${value.slice(4)} `);
          addNotice(`help: ${value.slice(4)} — add arguments and press Enter`);
        }
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Working directory") {
        if (value === "copy") {
          setOverlay(null);
          void copyText(renderer, workspaceRef.current).then((ok) => {
            if (ok) showToast(`copied ${workspaceRef.current}`);
            else addNotice("could not copy the path");
          });
          return;
        }
        if (value === "reveal") {
          setOverlay(null);
          void apiPost<{ command?: string }>("/api/coding/reveal", { workspace: workspaceRef.current })
            .then((result) => showToast(result.command ? `opened ${result.command}` : "opened the folder"))
            .catch((error: Error) => addNotice(`could not open the folder: ${error.message}`));
          return;
        }
        if (value === "workspaces") {
          setOverlay(null);
          setLoading("Loading workspaces");
          void apiGet<{ workspaces: { path: string; name: string; sessions: number }[] }>("/api/coding/workspaces")
            .then((data) => {
              if (!data.workspaces.length) {
                addNotice("no saved workspaces yet — use Change path");
                return;
              }
              openOverlay({
                kind: "select",
                title: "Workspaces",
                footer: "enter switch · esc close",
                options: data.workspaces.map((workspace) => ({
                  name: workspace.name,
                  description: workspace.path,
                  suffix: `${workspace.sessions} session${workspace.sessions === 1 ? "" : "s"}`,
                  value: workspace.path,
                })),
              });
            })
            .catch((error: Error) => addNotice(`cannot load workspaces: ${error.message}`))
            .finally(() => setLoading(null));
          return;
        }
        if (value === "change") {
          openOverlay({
            kind: "prompt",
            title: "Change working directory",
            label: "Type a folder path (relative paths resolve from the current workspace)",
            action: "workspace-path",
            footer: "enter switch · esc cancel",
          });
          return;
        }
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Workspaces") {
        setOverlay(null);
        setLoading("Switching workspace");
        void apiPost<{ workspace: string }>("/api/coding/workspace", { path: value })
          .then((result) => {
            setWorkspaceSafe(result.workspace);
            setMessages([]);
            setSession(null);
            setTodos([]);
            addNotice(`workspace: ${result.workspace}`);
          })
          .catch((error: Error) => addNotice(`workspace failed: ${error.message}`))
          .finally(() => setLoading(null));
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Switch agent") {
        void applyMode(value as PermissionMode);
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Sessions") {
        void resumeSession(value);
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Skills") {
        setOverlay(null);
        void activateSkill(value);
        return;
      }
      if (overlay.kind === "select" && (overlay.title === "Connect an integration" || overlay.title === "AI providers")) {
        if (value === "__custom__") {
          openCustomProvider();
          return;
        }
        const provider = providersRef.current.find((item) => item.id === value);
        setOverlay(null);
        if (provider && !provider.defaultBaseUrl && !provider.configured) {
          // Custom/Cloudflare-style providers need a base URL too; the prompt
          // only has room for one line, so prefill the full command instead.
          setInput(`/provider add ${provider.id} `);
          addNotice(`paste the ${provider.name} key (add --base=<url> if needed), then press Enter`);
          return;
        }
        if (provider && (provider.keyRequired || provider.custom) && !provider.configured) {
          openOverlay({
            kind: "prompt",
            title: `Connect ${provider.name}`,
            label: `Paste the ${provider.name} API key`,
            masked: true,
            hint: provider.vision ? "this provider can read images (vision)" : provider.docs,
            footer: "enter connect · esc cancel",
            action: "provider-key",
            meta: provider.id,
          });
          return;
        }
        // No key needed, or already connected: go straight to the model list.
        void connectProvider(value, "");
        return;
      }
      if (overlay.kind === "select" && overlay.title === CUSTOM_MODEL_PICKER) {
        applyCustomModelPick(value);
        return;
      }
      if (overlay.kind === "select" && overlay.title.startsWith("Models · ")) {
        void selectModel(value, true);
        return;
      }
      if (overlay.kind === "select" && overlay.title === "Extensions") {
        setOverlay(null);
        if (value.startsWith("skill:")) {
          void activateSkill(value.slice(6));
          return;
        }
        if (value.startsWith("mcp:")) {
          const name = value.slice(4);
          const server = mcpCacheRef.current.find((item) => item.name === name);
          if (!server) {
            addNotice(`MCP server not found: ${name}`);
            return;
          }
          openOverlay({
            kind: "text",
            title: `MCP · ${server.name}`,
            lines: [
              `status: ${server.connected ? "connected" : server.error || "not connected"}`,
              `transport: ${server.transport ?? (server.url ? "http" : "stdio")}${server.hasAuth ? " · auth via token file" : ""}`,
              ...(server.url ? [`url: ${server.url}`] : [`command: ${server.command} ${server.args.join(" ")}`.trim()]),
              `tools: ${server.toolCount}`,
              "",
              "# Tools",
              ...(server.tools.length ? server.tools : ["(no tools exposed)"]),
              "",
              "# Commands",
              `/mcp test ${server.name}`,
              `/mcp rm ${server.name}`,
              "/mcp add <name> <url> [token]   remote MCP",
              "/mcp add <name> <command> [args...]   local MCP",
            ],
          });
          return;
        }
        return;
      }
      setOverlay(null);
    },
    [
      activateSkill,
      addNotice,
      applyCustomModelPick,
      applyEffort,
      applyMode,
      connectProvider,
      openCustomProvider,
      openOverlay,
      overlay,
      showCustomProviderForm,
      resumeSession,
      restoreHiddenModels,
      selectModel,
      setInput,
      setSession,
      setWorkspaceSafe,
      showToast,
    ],
  );

  const submitPrompt = useCallback(
    async (value: string) => {
      if (!overlay || overlay.kind !== "prompt") return;
      const action = overlay.action;
      const meta = overlay.meta;
      setOverlay(null);
      setModalQuery("");
      if (action === "provider-key" && meta) {
        await connectProvider(meta, value.trim());
      }
      if (action === "workspace-path") {
        const path = value.trim();
        if (!path) return;
        try {
          const result = await apiPost<{ workspace: string }>("/api/coding/workspace", { path });
          setWorkspaceSafe(result.workspace);
          setMessages([]);
          setSession(null);
          setTodos([]);
          addNotice(`workspace: ${result.workspace}`);
        } catch (error) {
          addNotice(`workspace failed: ${(error as Error).message}`);
        }
      }
    },
    [addNotice, connectProvider, overlay, setSession, setWorkspaceSafe],
  );

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      clientRef.current?.close();
      process.exit(0);
    }

    // While the browser pane has focus every keystroke belongs to Chrome, so
    // sign-in forms, OTPs and CAPTCHAs work exactly like a real browser.
    if (browserFocused) {
      if (key.name === "escape" || (key.ctrl && key.name === "o")) {
        key.preventDefault();
        setBrowserFocused(false);
        textareaRef.current?.focus();
        return;
      }
      const session = browserSessionRef.current;
      if (!session) {
        setBrowserFocused(false);
        return;
      }
      key.preventDefault();
      const name = key.name ?? "";
      // alt+1..9 focuses that numbered form field (text mode shows the list).
      if ((key.option || key.meta) && /^[1-9]$/.test(name)) {
        void session.focusField(Number(name)).catch(() => undefined);
        return;
      }
      const modifiers = {
        ctrl: key.ctrl,
        alt: key.option || key.meta,
        shift: key.shift,
        meta: key.meta,
      };
      // In text mode Enter activates a focused link/button; otherwise it is a
      // normal Enter (submit the form the cursor is in).
      if (browserMode === "text" && (name === "return" || name === "kpenter" || name === "linefeed")) {
        void session
          .activateFocused()
          .then((clicked) => (clicked ? undefined : session.press("enter").then(() => undefined)))
          .catch(() => undefined);
        return;
      }
      void session
        .press(name, modifiers)
        .then((handled) => {
          if (handled) return;
          const text = key.sequence ?? "";
          if (text) return session.typeText(text).catch(() => undefined);
        })
        .catch(() => undefined);
      return;
    }

    if (key.ctrl && key.name === "o") {
      key.preventDefault();
      if (!browserOpen) {
        void showBrowser();
        return;
      }
      setBrowserFocused(true);
      return;
    }

    // ctrl+b cuts the browser pane to a strip (and brings it back).
    if (key.ctrl && key.name === "b") {
      key.preventDefault();
      if (!browserOpen) {
        void showBrowser();
        return;
      }
      setBrowserFocused(false);
      setBrowserCut((cut) => !cut);
      return;
    }

    if (approval) {
      if (approval.kind === "question") {
        const options = approval.question?.options ?? [];
        const rowCount = options.length + 1; // + "Type your own answer"
        if (questionTyping) {
          if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
            key.preventDefault();
            const answer = questionDraft.trim();
            if (answer) answerApproval(true, false, answer);
            return;
          }
          if (key.name === "escape") {
            key.preventDefault();
            setQuestionTyping(false);
            setQuestionDraft("");
            return;
          }
          if (key.name === "backspace") {
            key.preventDefault();
            setQuestionDraft((draft) => draft.slice(0, -1));
            return;
          }
          if (!key.ctrl && !key.meta && /^[ -~]$/.test(key.sequence ?? "")) {
            key.preventDefault();
            setQuestionDraft((draft) => `${draft}${key.sequence}`);
            return;
          }
          return;
        }
        if (key.name === "up" || key.name === "down") {
          key.preventDefault();
          const step = key.name === "up" ? -1 : 1;
          setQuestionIndex((index) => (index + step + rowCount) % rowCount);
          return;
        }
        if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
          key.preventDefault();
          if (questionIndex >= options.length) {
            setQuestionTyping(true);
            setQuestionDraft("");
            return;
          }
          answerApproval(true, false, options[questionIndex]?.label ?? "");
          return;
        }
        const digit = /^([1-9])$/.exec(key.name ?? "") ?? /^([1-9])$/.exec(key.sequence ?? "");
        if (digit && options[Number(digit[1]) - 1]) {
          key.preventDefault();
          answerApproval(true, false, options[Number(digit[1]) - 1]?.label ?? "");
        } else if (key.name === "escape" || key.name === "n") {
          key.preventDefault();
          answerApproval(false);
        }
        return;
      }
      if (approval.kind === "handoff") {
        if (key.name === "y" || key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
          key.preventDefault();
          answerApproval(true);
        } else if (key.name === "n" || key.name === "escape") {
          key.preventDefault();
          answerApproval(false);
        }
        return;
      }
      if (key.name === "y") {
        key.preventDefault();
        answerApproval(true);
      } else if (key.name === "a") {
        key.preventDefault();
        answerApproval(true, true);
      } else if (key.name === "n" || key.name === "escape") {
        key.preventDefault();
        answerApproval(false);
      }
      return;
    }

    // Windows Terminal sends plain Ctrl+V to the app (its paste shortcut is
    // Ctrl+Shift+V), so read the OS clipboard ourselves for prompt/form/composer.
    if (
      process.platform !== "darwin" &&
      key.ctrl &&
      !key.shift &&
      !key.option &&
      !key.meta &&
      key.name === "v"
    ) {
      if (overlay && overlay.kind !== "prompt" && overlay.kind !== "form" && overlay.kind !== "select" && overlay.kind !== "theme") {
        return;
      }
      key.preventDefault();
      void readText().then((clip) => {
        if (clip === null) return;
        if (overlay?.kind === "prompt" || overlay?.kind === "select" || overlay?.kind === "theme") {
          const clean = clip.replace(/[\r\n]+/g, "").trim();
          if (clean) setModalQuery((query) => `${query}${clean}`);
          return;
        }
        if (overlay?.kind === "form") {
          const field = overlay.fields[Math.max(0, Math.min(formIndex, overlay.fields.length - 1))];
          if (!field || field.kind === "toggle" || field.kind === "select") return;
          const clean = clip.replace(/[\r\n]+/g, "").trim();
          if (clean) updateFormValues((values) => ({ ...values, [field.key]: `${values[field.key] ?? ""}${clean}` }));
          return;
        }
        if (!approval && !paletteVisible && textareaRef.current && !browserFocused) {
          const clean = clip.replace(/\r\n/g, "\n");
          if (clean) textareaRef.current.insertText(clean);
        }
      });
      return;
    }

    if (overlay) {
      const isList = overlay.kind === "select" || overlay.kind === "theme";
      const freeOnly = overlay.kind === "select" && overlay.title === "Switch model" && modelFreeOnly;
      const filtered = isList ? visibleOverlayOptions(overlay, modalQuery, freeOnly) : [];

      if (key.name === "escape") {
        key.preventDefault();
        if (overlay.kind === "select" && overlay.title.startsWith("Help · ")) {
          openHelp();
          return;
        }
        if (overlay.kind === "select" && overlay.title === CUSTOM_MODEL_PICKER) {
          backToCustomProviderForm();
          return;
        }
        if (overlay.kind === "theme") changeTheme(themeBeforeRef.current, false);
        setOverlay(null);
        return;
      }

      // ctrl+a in the model picker jumps straight to "connect integration":
      // pick a provider, paste the key, and the model list opens after that.
      if (
        key.ctrl &&
        key.name === "a" &&
        overlay.kind === "select" &&
        (overlay.title === "Switch model" || overlay.title.startsWith("Models · "))
      ) {
        key.preventDefault();
        setOverlay(null);
        void openConnect();
        return;
      }

      // ctrl+f toggles the free-only filter on the global /models list.
      if (key.ctrl && key.name === "f" && overlay.kind === "select" && overlay.title === "Switch model") {
        key.preventDefault();
        setModelFreeOnly((value) => !value);
        setOverlayIndex(0);
        return;
      }

      // ctrl+u opens the hidden-model restore list from any model picker.
      if (
        key.ctrl &&
        key.name === "u" &&
        overlay.kind === "select" &&
        (overlay.title === "Switch model" || overlay.title.startsWith("Models · "))
      ) {
        key.preventDefault();
        void openHiddenModels();
        return;
      }

      // ctrl+r restores every space-ticked hidden model.
      if (key.ctrl && key.name === "r" && overlay.kind === "select" && overlay.title === "Restore hidden model") {
        key.preventDefault();
        const ticked = [...overlayChecked].filter((value) => overlay.options.some((option) => option.value === value));
        const focused = filtered[Math.max(0, Math.min(overlayIndex, filtered.length - 1))]?.value;
        const target = ticked.length ? ticked : focused ? [focused] : [];
        if (target.length) void restoreHiddenModels(target);
        else addNotice("nothing selected to restore");
        return;
      }

      if (key.ctrl && key.name === "d" && overlay.kind === "select") {
        key.preventDefault();
        // Space-ticked rows delete together; with nothing ticked ctrl+d removes
        // the row under the cursor, exactly as before.
        const checkedValues = [...overlayChecked].filter((value) =>
          overlay.options.some((option) => option.value === value),
        );
        if (overlay.multi && checkedValues.length) {
          if (overlay.title === "Switch model" || overlay.title.startsWith("Models · ")) {
            void removeModels(checkedValues);
          } else {
            addNotice("this list doesn't support removal");
          }
          return;
        }
        const idx = Math.max(0, Math.min(overlayIndex, filtered.length - 1));
        const option = filtered[idx];
        if (!option?.removable) {
          addNotice("this item can't be removed");
          return;
        }
        if (overlay.title === "Switch model" || overlay.title.startsWith("Models · ")) {
          void removeModels([option.value]);
        } else if (overlay.title === "Connect an integration") {
          void removeProvider(option.value);
        } else {
          addNotice("this list doesn't support removal");
        }
        return;
      }

      // Space ticks a row in a multi-select list (model pickers).
      if (key.name === "space" && overlay.kind === "select" && overlay.multi) {
        key.preventDefault();
        const option = filtered[Math.max(0, Math.min(overlayIndex, filtered.length - 1))];
        if (!option) return;
        setOverlayChecked((previous) => {
          const next = new Set(previous);
          if (next.has(option.value)) next.delete(option.value);
          else next.add(option.value);
          return next;
        });
        return;
      }

      if (overlay.kind === "form") {
        const fields = overlay.fields;
        const index = Math.max(0, Math.min(formIndex, fields.length - 1));
        const field = fields[index];
        if (!field) return;
        const update = (value: string) => updateFormValues((values) => ({ ...values, [field.key]: value }));
        const move = (step: number) => setFormIndex((current) => (current + step + fields.length) % fields.length);
        if (key.ctrl && key.name === "s") {
          key.preventDefault();
          void submitCustomProvider(formValues);
          return;
        }
        if ((key.name === "tab" && key.shift) || key.name === "backtab") {
          key.preventDefault();
          move(-1);
          return;
        }
        if (key.name === "tab" || key.name === "down") {
          key.preventDefault();
          move(1);
          return;
        }
        if (key.name === "up") {
          key.preventDefault();
          move(-1);
          return;
        }
        if (key.ctrl && key.name === "f") {
          key.preventDefault();
          void previewCustomModels();
          return;
        }
        if (key.name === "backspace") {
          key.preventDefault();
          update((formValues[field.key] ?? "").slice(0, -1));
          return;
        }
        if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
          key.preventDefault();
          if (field.kind === "toggle") {
            update(formValues[field.key] === "true" ? "false" : "true");
            return;
          }
          if (field.kind === "select") {
            const choices = field.options ?? [];
            if (choices.length) {
              const current = formValues[field.key] ?? choices[0];
              update(choices[(Math.max(0, choices.indexOf(current)) + 1) % choices.length]);
              return;
            }
          }
          if (index === fields.length - 1) {
            void submitCustomProvider(formValues);
            return;
          }
          move(1);
          return;
        }
        if (key.name === "space" && field.kind === "toggle") {
          key.preventDefault();
          update(formValues[field.key] === "true" ? "false" : "true");
          return;
        }
        if (!key.ctrl && !key.meta && /^[ -~]$/.test(key.sequence ?? "")) {
          key.preventDefault();
          update(`${formValues[field.key] ?? ""}${key.sequence}`);
          return;
        }
        return;
      }

      if (overlay.kind === "prompt") {
        if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
          key.preventDefault();
          void submitPrompt(modalQuery);
          return;
        }
        if (key.name === "backspace") {
          key.preventDefault();
          setModalQuery((query) => query.slice(0, -1));
          return;
        }
        if (!key.ctrl && !key.meta && /^[ -~]$/.test(key.sequence ?? "")) {
          key.preventDefault();
          setModalQuery((query) => `${query}${key.sequence}`);
          return;
        }
        return;
      }

      if (isList) {
        if (key.name === "up" || key.name === "down") {
          key.preventDefault();
          if (!filtered.length) return;
          const step = key.name === "up" ? -1 : 1;
          const next = Math.max(0, Math.min(overlayIndex + step, filtered.length - 1));
          setOverlayIndex(next);
          if (overlay.kind === "theme") changeTheme(filtered[next].value, false);
          return;
        }
        if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
          key.preventDefault();
          if (!filtered.length) return;
          const option = filtered[Math.max(0, Math.min(overlayIndex, filtered.length - 1))];
          if (overlay.kind === "theme") {
            changeTheme(option.value, true);
            setOverlay(null);
            addNotice(`theme: ${option.value}`);
          } else {
            overlaySelect(option.value);
          }
          return;
        }
        if (key.name === "backspace") {
          key.preventDefault();
          setModalQuery((query) => query.slice(0, -1));
          setOverlayIndex(0);
          return;
        }
        if (!key.ctrl && !key.meta && /^[ -~]$/.test(key.sequence ?? "")) {
          key.preventDefault();
          setModalQuery((query) => `${query}${key.sequence}`);
          setOverlayIndex(0);
          return;
        }
        return;
      }

      const scroll = overlayScrollRef.current;
      if (scroll) {
        if (key.name === "up") {
          key.preventDefault();
          scroll.scrollBy({ x: 0, y: -1 });
        } else if (key.name === "down") {
          key.preventDefault();
          scroll.scrollBy({ x: 0, y: 1 });
        } else if (key.name === "pageup" || key.name === "home") {
          key.preventDefault();
          scroll.scrollTo(0);
        } else if (key.name === "pagedown" || key.name === "end") {
          key.preventDefault();
          scroll.scrollTo(Infinity);
        }
      }
      return;
    }

    const paletteOptions = filterCommands(inputValue, customPaletteCommands);
    const paletteVisible = paletteOpen || inputValue.trimStart().startsWith("/");

    if (paletteVisible) {
      if (key.name === "up") {
        key.preventDefault();
        setPaletteIndex((index) => (index <= 0 ? Math.max(0, paletteOptions.length - 1) : index - 1));
        return;
      }
      if (key.name === "down") {
        key.preventDefault();
        setPaletteIndex((index) => (paletteOptions.length ? (index + 1) % paletteOptions.length : 0));
        return;
      }
      if (key.name === "return" || key.name === "kpenter" || key.name === "linefeed") {
        key.preventDefault();
        submitPalette();
        return;
      }
      if (key.name === "escape") {
        key.preventDefault();
        // Esc must always interrupt a running turn, even with a "/" typed in the input.
        if (busyRef.current) {
          interrupt();
          return;
        }
        setPaletteOpen(false);
        setInput("");
        return;
      }
      if (key.name === "tab") {
        key.preventDefault();
        openAgents();
        return;
      }
      return;
    }

    if (key.name === "up" && (inputValue.trim() === "" || historyIndex >= 0)) {
      const history = historyRef.current;
      if (history.length) {
        key.preventDefault();
        const next = historyIndex < 0 ? history.length - 1 : Math.max(0, historyIndex - 1);
        setHistoryIndex(next);
        setInput(history[next]);
      }
      return;
    }
    if (key.name === "down" && historyIndex >= 0) {
      key.preventDefault();
      const history = historyRef.current;
      const next = historyIndex + 1;
      if (next >= history.length) {
        setHistoryIndex(-1);
        setInput("");
      } else {
        setHistoryIndex(next);
        setInput(history[next]);
      }
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      openAgents();
      return;
    }
    if (key.ctrl && key.name === "p") {
      key.preventDefault();
      setInput("/");
      setPaletteOpen(true);
      return;
    }
    if (key.ctrl && key.name === "l") {
      key.preventDefault();
      setMessages([]);
      setSession(null);
      setTodos([]);
      return;
    }
    if (key.ctrl && key.name === "x" && attachments.length) {
      key.preventDefault();
      const removed = attachments[attachments.length - 1];
      setAttachments((previous) => previous.slice(0, -1));
      addNotice(`removed attachment: ${removed.name}`);
      return;
    }
    if (key.name === "escape") {
      if (busyRef.current) {
        key.preventDefault();
        interrupt();
      } else if (attachments.length) {
        key.preventDefault();
        setAttachments([]);
        addNotice("attachments cleared");
      }
    }
  });

  usePaste(async (event: PasteEvent) => {
    if (browserFocused && browserSessionRef.current) {
      event.preventDefault();
      event.stopPropagation();
      void browserSessionRef.current.typeText(decodePasteBytes(event.bytes)).catch(() => undefined);
      return;
    }
    const text = decodePasteBytes(event.bytes);
    if (overlay?.kind === "prompt") {
      event.preventDefault();
      event.stopPropagation();
      setModalQuery((query) => `${query}${text.replace(/[\r\n]+/g, "").trim()}`);
      return;
    }
    // Form fields are plain text renderables: they never take focus, so paste
    // events never reach them. Route the paste to the active field instead.
    if (overlay?.kind === "form") {
      event.preventDefault();
      event.stopPropagation();
      const field = overlay.fields[Math.max(0, Math.min(formIndex, overlay.fields.length - 1))];
      if (!field || field.kind === "toggle" || field.kind === "select") return;
      const inserted = text.replace(/[\r\n]+/g, "").trim();
      if (!inserted) return;
      updateFormValues((values) => ({ ...values, [field.key]: `${values[field.key] ?? ""}${inserted}` }));
      return;
    }
    const bytes = Buffer.from(event.bytes);
    const isPng = bytes.length > 8 && bytes.subarray(0, 8).equals(PNG_MAGIC);
    const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (isPng || isJpeg) {
      event.preventDefault();
      event.stopPropagation();
      const attachment: Attachment = isPng
        ? { name: `clipboard-${Date.now()}.png`, kind: "image", size: bytes.length, dataUrl: `data:image/png;base64,${bytes.toString("base64")}` }
        : { name: `clipboard-${Date.now()}.jpg`, kind: "image", size: bytes.length, dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}` };
      setAttachments((previous) => [...previous, attachment]);
      addNotice(`attached image: ${attachment.name} · ${humanSize(attachment.size)}`);
      return;
    }
    const raw = text.trim();
    // A dragged file arrives as one or more (escaped) paths, sometimes as
    // file:// URIs. Attach them before the composer inserts the text.
    if (!raw) return;
    const candidates = raw
      .split(/\r?\n/)
      .map((line) => cleanDroppedPath(line))
      .filter(Boolean);
    if (!candidates.length) return;
    const looksLikePath = (value: string) =>
      /^([~.]|[A-Za-z]:[\\/]|\/)/.test(value) || /\.[A-Za-z0-9]{1,8}$/.test(value);
    if (!candidates.every(looksLikePath)) return;
    // Check synchronously: the paste default must be prevented before the first
    // await, otherwise the path is also inserted into the composer.
    const files = candidates.map((path) => {
      const expanded = path.startsWith("~") ? homedir() + path.slice(1) : path;
      const absolute = resolve(workspaceRef.current, expanded);
      let isFile = false;
      try {
        isFile = !!statSync(absolute, { throwIfNoEntry: false })?.isFile();
      } catch {
        isFile = false;
      }
      return { path, isFile };
    });
    if (!files.every((file) => file.isFile)) return;
    event.preventDefault();
    event.stopPropagation();
    for (const file of files) {
      const result = await readAttachment(file.path, workspaceRef.current);
      if (!result.attachment) {
        addNotice(`attach failed: ${result.error ?? "unknown error"}`);
        continue;
      }
      const attachment = result.attachment;
      setAttachments((previous) => [...previous, attachment]);
      addNotice(`attached ${attachment.kind}: ${attachment.name} · ${humanSize(attachment.size)}`);
    }
  });

  const paletteOptions = filterCommands(inputValue, customPaletteCommands);
  // The list must appear wherever the composer is usable — in a running session
  // and even while the agent works (picking then warns instead of going silent).
  const paletteVisible = !overlay && !approval && (paletteOpen || inputValue.trimStart().startsWith("/"));
  // Notices (agent switches, errors, …) are status updates, not conversation content:
  // they must not replace the splash screen while the transcript is still empty.
  const homeNotices = messages.filter((message) => message.kind === "notice").slice(-3);
  const hasConversation = messages.some((message) => message.kind !== "notice");
  const home = !hasConversation && !busy && !loading;
  const agent = agentForMode(mode);
  const modelName = shortModel(model) || "auto";
  const modelLabel = modelInfo?.provider ? `${modelInfo.provider}/${modelName}` : modelName;
  // Context footprint vs the model's advertised window (last step's prompt size).
  const contextLimitNow = (() => {
    const id = modelRef.current;
    if (!id) return undefined;
    if (contextLimits[id]) return contextLimits[id];
    const bare = splitModelId(id).model;
    for (const [k, v] of Object.entries(contextLimits)) if (splitModelId(k).model === bare) return v;
    return undefined;
  })();
  const contextPct = lastUsage?.contextTokens && contextLimitNow ? Math.round((lastUsage.contextTokens / contextLimitNow) * 100) : undefined;
  // Session tabs for the top bar: saved sessions for this workspace, with the
  // current (possibly unsaved) session pinned first under its live title.
  const sessionTabList = useMemo(() => {
    const list = sessionTabs.map((s) => ({ id: s.id, title: s.title || "Session" }));
    const active = sessionId;
    if (!active || !list.some((t) => t.id === active)) {
      list.unshift({ id: active ?? "__new__", title: sessionTitle || "New session" });
    } else if (sessionTitle) {
      const current = list.find((t) => t.id === active);
      if (current) current.title = sessionTitle;
    }
    return list;
  }, [sessionTabs, sessionId, sessionTitle]);
  // The composer stays focusable while the agent works (typing queues), so
  // leaving the browser pane always lands the keyboard back in the input.
  const inputFocused = !approval && !overlay && !browserFocused;

  const chatColumn = home ? (
        <box style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, flexDirection: "column", alignItems: "center", justifyContent: "center", paddingLeft: 1, paddingRight: 1 }}>
          {paletteVisible ? null : (
            <>
              <Logo />
              <box style={{ height: 1 }} />
            </>
          )}
          <box style={{ width: "84%", flexDirection: "column" }}>
            {paletteVisible ? (
              <CommandPalette options={paletteOptions} selected={paletteIndex} />
            ) : null}
            {homeNotices.length ? (
              <box style={{ flexDirection: "column", marginBottom: 1 }}>
                {homeNotices.map((message) => (
                  <MessageView key={message.id} message={message} syntaxStyle={syntaxStyle} treeSitterClient={treeSitterClient} onToggle={toggleMessageExpanded} />
                ))}
              </box>
            ) : null}
            {pendingSkill ? <SkillChip name={pendingSkill.skill.name} /> : null}
            {toast ? <Toast text={toast} /> : null}
            <InputBox
              textareaRef={textareaRef}
              inputKey={inputKey}
              focused={inputFocused}
              placeholder={'Ask anything… "Fix broken tests"'}
              attachments={attachments}
              footer={
                <ComposerMeta
                  agent={agent.name}
                  model={modelLabel}
                  effort={effort}
                  accent={agentColor(agent)}
                  state={modelState}
                  tokens={lastUsage?.contextTokens ?? tokens}
                />
              }
              onSubmit={() => submit()}
              onContentChange={setInputValue}
              onActivate={() => {
                setBrowserFocused(false);
                textareaRef.current?.focus();
              }}
            />
          </box>
          <box style={{ height: 2 }} />
          <Tip text={tip} />
        </box>
      ) : (
        <box style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, flexDirection: "column", paddingLeft: 1, paddingRight: 1, paddingTop: 1 }}>
          {loading ? (
            <box style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, alignItems: "center", justifyContent: "center" }}>
              <LoadingLine spinner={spinner} label={loading} />
            </box>
          ) : (
            <scrollbox style={{ flexGrow: 1, flexShrink: 1, minHeight: 0 }} focused={false} stickyScroll stickyStart="bottom">
              <box style={{ flexDirection: "column" }}>
                {messages.map((message) => (
                  <MessageView key={`${message.id}-${theme}`} message={message} syntaxStyle={syntaxStyle} treeSitterClient={treeSitterClient} onToggle={toggleMessageExpanded} />
                ))}
              </box>
            </scrollbox>
          )}

          {turnSummary ? <TurnStatsBar label={turnSummary} onClick={openActivity} /> : null}

          {paletteVisible ? <CommandPalette options={paletteOptions} selected={paletteIndex} /> : null}
          {approval ? (
            approval.kind === "question" ? (
              <QuestionBox
                approval={approval}
                selected={questionIndex}
                typing={questionTyping}
                draft={questionDraft}
              />
            ) : (
              <ApprovalBox approval={approval} onAnswer={answerApproval} />
            )
          ) : null}

          {!overlay && !loading && busy ? (
            <WorkingLine
              spinner={spinner}
              label={runningTool ? `${runningTool.name}${runningTool.target ? ` · ${runningTool.target}` : ""}` : `${modelLabel} thinking`}
              elapsed={elapsed}
              hint={approval?.kind === "handoff" ? "y when done in the browser" : undefined}
            />
          ) : null}

          {!loading ? (
            <>
              {pendingSkill ? <SkillChip name={pendingSkill.skill.name} /> : null}
              {toast ? <Toast text={toast} /> : null}
              <InputBox
                textareaRef={textareaRef}
                inputKey={inputKey}
                focused={inputFocused}
                placeholder={
                  approval?.kind === "handoff"
                    ? "your turn in the browser — press y when done, n to cancel"
                    : busy
                      ? `${spinner} agent is working… esc to interrupt`
                      : "Describe the task… (/ for commands)"
                }
                attachments={attachments}
                footer={
                  <ComposerMeta
                    agent={agent.name}
                    model={modelLabel}
                    effort={effort}
                    accent={agentColor(agent)}
                    state={modelState}
                    tokens={lastUsage?.contextTokens ?? tokens}
                  />
                }
                onSubmit={() => submit()}
                onContentChange={setInputValue}
                onActivate={() => {
                  setBrowserFocused(false);
                  textareaRef.current?.focus();
                }}
              />
            </>
          ) : null}
        </box>
      );

  return (
    <box style={{ flexDirection: "column", height: "100%", backgroundColor: colors.bg }}>
      <box style={{ flexDirection: "row", flexGrow: 1, flexShrink: 1, minHeight: 0 }}>
        {browserOpen && browserSize === "full" ? null : (
          <box style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, flexDirection: "column" }}>
            <SessionTabs
              tabs={sessionTabList}
              activeId={sessionId}
              onSelect={(id) => {
                if (id !== sessionIdRef.current) void resumeSession(id);
              }}
              onNew={startNewSession}
            />
            {chatColumn}
          </box>
        )}
        {!browserOpen && (hasConversation || busy) ? (
          <SessionSidebar
            title={sessionTitle || workspace.split("/").filter(Boolean).pop() || "FREECODE session"}
            contextTokens={lastUsage?.contextTokens}
            contextPct={contextPct}
            sessionTokens={tokens || undefined}
            mcpServers={mcpServers.map((srv) => ({ name: srv.name, connected: srv.connected }))}
          />
        ) : null}
        {browserOpen ? (
          <BrowserPane
            cdp={browserCdp}
            sessionRef={browserSessionRef}
            cells={browserCells}
            focused={browserFocused}
            width={browserWidth}
            attached={browserAttached}
            natural={browserNatural}
            cut={browserCut}
            onFocus={() => setBrowserFocused(true)}
            onWheel={(rx, ry, delta) => void browserSessionRef.current?.scroll(rx, ry, delta).catch(() => undefined)}
            onCut={() => {
              setBrowserFocused(false);
              setBrowserCut(true);
            }}
            onRestore={() => {
              setBrowserCut(false);
              setBrowserOpen(true);
            }}
            mode={browserMode}
          />
        ) : null}
      </box>

      <StatusBar
        workspace={workspace}
        branch={branch}
        connected={connected}
        mcpCount={mcpServers.length || mcpCount}
        mcpConnected={mcpServers.filter((s) => s.connected).length}
        busy={busy}
        spinner={spinner}
        model={modelLabel}
        modelState={modelState}
        tokens={tokens}
        contextTokens={lastUsage?.contextTokens}
        contextPct={contextPct}
        elapsed={elapsed}
        lastTurnMs={lastUsage?.elapsedMs}
        onOpenWorkspace={openWorkspaceMenu}
      />

      {overlay ? (
        <OverlayView
          overlay={overlay}
          selected={overlayIndex}
          query={modalQuery}
          scrollRef={overlayScrollRef}
          formIndex={formIndex}
          formValues={formValues}
          freeOnly={overlay.kind === "select" && overlay.title === "Switch model" && modelFreeOnly}
          checked={overlayChecked}
          onPaste={(text) => {
            if (overlay.kind !== "form") return;
            const field = overlay.fields[Math.max(0, Math.min(formIndex, overlay.fields.length - 1))];
            if (!field) return;
            updateFormValues((values) => ({ ...values, [field.key]: (values[field.key] ?? "") + text }));
          }}
        />
      ) : null}
    </box>
  );
}

if (import.meta.main) {
  const shellCwd =
    process.env.FREECODE_LAUNCH_CWD || process.env.TUISEARCH_LAUNCH_CWD || process.env.PWD || process.cwd();
  // Like opencode: the directory you ran the command in IS the workspace.
  // FREECODE_CODING_WORKSPACE / legacy TUISEARCH_CODING_WORKSPACE still overrides it.
  const configuredWorkspace = (process.env.FREECODE_CODING_WORKSPACE || process.env.TUISEARCH_CODING_WORKSPACE || "").trim();
  const terminalWorkspace = configuredWorkspace ? resolve(shellCwd, configuredWorkspace) : shellCwd;
  process.env.FREECODE_CODING_WORKSPACE ||= terminalWorkspace;
  process.env.TUISEARCH_CODING_WORKSPACE ||= terminalWorkspace;
  await mkdir(terminalWorkspace, { recursive: true });
  // Install every bundled skill (image generation, ctf, reverse engineering, …)
  // into the global skills folder so users never have to install them by hand.
  await ensureBundledSkills().catch(() => undefined);
  registerInstalledParsers();
  const renderer = await createCliRenderer();
  // OpenTUI components each subscribe to renderer "resize" (via
  // useTerminalDimensions); with a dozen mounted components Node's default
  // limit of 10 prints MaxListenersExceededWarning into the transcript.
  // Raise it — these are long-lived UI subscriptions, not a leak.
  const anyRenderer = renderer as unknown as {
    setMaxListeners?: (n: number) => void;
    emitter?: { setMaxListeners?: (n: number) => void };
  };
  if (typeof anyRenderer.setMaxListeners === "function") anyRenderer.setMaxListeners(0);
  else if (typeof anyRenderer.emitter?.setMaxListeners === "function") anyRenderer.emitter.setMaxListeners(0);
  createRoot(renderer).render(<App renderer={renderer} />);
}
