import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PermissionMode } from "./client";

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../../../package.json"), "utf8")) as { version?: string };
    return pkg.version || "1.0.0";
  } catch {
    return "1.0.0";
  }
}

export const VERSION = readPackageVersion();

export type Palette = {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  borderFocus: string;
  text: string;
  dim: string;
  faint: string;
  green: string;
  red: string;
  yellow: string;
  blue: string;
  purple: string;
  cyan: string;
  orange: string;
};

export type Theme = {
  name: string;
  palette: Palette;
};

const tokyoNight: Palette = {
  bg: "#0B0D12",
  surface: "#11131A",
  surfaceAlt: "#171A24",
  border: "#232838",
  borderFocus: "#3B82F6",
  text: "#C8D0E8",
  dim: "#5C647E",
  faint: "#39405A",
  green: "#9ECE6A",
  red: "#F7768E",
  yellow: "#E0AF68",
  blue: "#7AA2F7",
  purple: "#BB9AF7",
  cyan: "#7DCFFF",
  orange: "#FF9E64",
};

export const THEMES: Theme[] = [
  { name: "opencode", palette: tokyoNight },
  {
    name: "lucent-orng",
    palette: {
      bg: "#1A1410",
      surface: "#221A14",
      surfaceAlt: "#2C2118",
      border: "#4A3626",
      borderFocus: "#FF9E64",
      text: "#F2DFD0",
      dim: "#9B7F6B",
      faint: "#5A4333",
      green: "#A8C97F",
      red: "#F7768E",
      yellow: "#FFC777",
      blue: "#7AA2F7",
      purple: "#C099FF",
      cyan: "#86E1FC",
      orange: "#FF9E64",
    },
  },
  {
    name: "material",
    palette: {
      bg: "#263238",
      surface: "#1E272C",
      surfaceAlt: "#2E3C43",
      border: "#37474F",
      borderFocus: "#80CBC4",
      text: "#EEFFFF",
      dim: "#7D9199",
      faint: "#465A61",
      green: "#C3E88D",
      red: "#FF5370",
      yellow: "#FFCB6B",
      blue: "#82AAFF",
      purple: "#C792EA",
      cyan: "#89DDFF",
      orange: "#F78C6C",
    },
  },
  {
    name: "matrix",
    palette: {
      bg: "#0B0F0B",
      surface: "#0F160F",
      surfaceAlt: "#142014",
      border: "#1F3A1F",
      borderFocus: "#00FF41",
      text: "#B8FFB8",
      dim: "#4D8F4D",
      faint: "#264D26",
      green: "#00FF41",
      red: "#FF5F5F",
      yellow: "#B3FF66",
      blue: "#33FF88",
      purple: "#66FFAA",
      cyan: "#00FFAA",
      orange: "#CCFF66",
    },
  },
  {
    name: "mercury",
    palette: {
      bg: "#101418",
      surface: "#161B21",
      surfaceAlt: "#1D242C",
      border: "#2A333D",
      borderFocus: "#8AB4F8",
      text: "#D7DDE5",
      dim: "#7C8794",
      faint: "#3A444F",
      green: "#8BC98B",
      red: "#E06C75",
      yellow: "#E5C07B",
      blue: "#8AB4F8",
      purple: "#B48EAD",
      cyan: "#7FD1C1",
      orange: "#D8A06A",
    },
  },
  {
    name: "monokai",
    palette: {
      bg: "#272822",
      surface: "#2E2F28",
      surfaceAlt: "#3E3D32",
      border: "#49483E",
      borderFocus: "#A6E22E",
      text: "#F8F8F2",
      dim: "#90908A",
      faint: "#5B5A52",
      green: "#A6E22E",
      red: "#F92672",
      yellow: "#E6DB74",
      blue: "#66D9EF",
      purple: "#AE81FF",
      cyan: "#66D9EF",
      orange: "#FD971F",
    },
  },
  {
    name: "nightowl",
    palette: {
      bg: "#011627",
      surface: "#0B2942",
      surfaceAlt: "#0F3552",
      border: "#1D3B53",
      borderFocus: "#82AAFF",
      text: "#D6DEEB",
      dim: "#637777",
      faint: "#324A5E",
      green: "#ADDB67",
      red: "#EF5350",
      yellow: "#ECC48D",
      blue: "#82AAFF",
      purple: "#C792EA",
      cyan: "#7FDBCA",
      orange: "#F78C6C",
    },
  },
  {
    name: "nord",
    palette: {
      bg: "#2E3440",
      surface: "#3B4252",
      surfaceAlt: "#434C5E",
      border: "#4C566A",
      borderFocus: "#88C0D0",
      text: "#D8DEE9",
      dim: "#7B88A1",
      faint: "#4C566A",
      green: "#A3BE8C",
      red: "#BF616A",
      yellow: "#EBCB8B",
      blue: "#81A1C1",
      purple: "#B48EAD",
      cyan: "#88C0D0",
      orange: "#D08770",
    },
  },
  {
    name: "one-dark",
    palette: {
      bg: "#282C34",
      surface: "#21252B",
      surfaceAlt: "#2C313A",
      border: "#3A3F4B",
      borderFocus: "#61AFEF",
      text: "#ABB2BF",
      dim: "#7F848E",
      faint: "#4B5263",
      green: "#98C379",
      red: "#E06C75",
      yellow: "#E5C07B",
      blue: "#61AFEF",
      purple: "#C678DD",
      cyan: "#56B6C2",
      orange: "#D19A66",
    },
  },
  {
    name: "orng",
    palette: {
      bg: "#141010",
      surface: "#1C1515",
      surfaceAlt: "#261B1B",
      border: "#3D2828",
      borderFocus: "#FF7A45",
      text: "#F5DED6",
      dim: "#A17B71",
      faint: "#5A3B35",
      green: "#B8D97F",
      red: "#FF6B6B",
      yellow: "#FFB86B",
      blue: "#7AA2F7",
      purple: "#C099FF",
      cyan: "#7FDBCA",
      orange: "#FF7A45",
    },
  },
  {
    name: "osaka-jade",
    palette: {
      bg: "#0F1A17",
      surface: "#132320",
      surfaceAlt: "#1A2E29",
      border: "#25453D",
      borderFocus: "#4EC9A0",
      text: "#D2E7DF",
      dim: "#6F9188",
      faint: "#345048",
      green: "#4EC9A0",
      red: "#E06C75",
      yellow: "#D9C97C",
      blue: "#6CB6FF",
      purple: "#B48EAD",
      cyan: "#7FD1C1",
      orange: "#E0A76A",
    },
  },
  {
    name: "palenight",
    palette: {
      bg: "#292D3E",
      surface: "#1E2132",
      surfaceAlt: "#34324A",
      border: "#3A3F58",
      borderFocus: "#82AAFF",
      text: "#A6ACCD",
      dim: "#676E95",
      faint: "#444267",
      green: "#C3E88D",
      red: "#F07178",
      yellow: "#FFCB6B",
      blue: "#82AAFF",
      purple: "#C792EA",
      cyan: "#89DDFF",
      orange: "#F78C6C",
    },
  },
  {
    name: "rosepine",
    palette: {
      bg: "#191724",
      surface: "#1F1D2E",
      surfaceAlt: "#26233A",
      border: "#403D52",
      borderFocus: "#C4A7E7",
      text: "#E0DEF4",
      dim: "#908CAA",
      faint: "#524F67",
      green: "#9CCFD8",
      red: "#EB6F92",
      yellow: "#F6C177",
      blue: "#31748F",
      purple: "#C4A7E7",
      cyan: "#9CCFD8",
      orange: "#EBBCBA",
    },
  },
  {
    name: "solarized",
    palette: {
      bg: "#002B36",
      surface: "#073642",
      surfaceAlt: "#0B3F4C",
      border: "#15505F",
      borderFocus: "#268BD2",
      text: "#93A1A1",
      dim: "#657B83",
      faint: "#3F5A5F",
      green: "#859900",
      red: "#DC322F",
      yellow: "#B58900",
      blue: "#268BD2",
      purple: "#6C71C4",
      cyan: "#2AA198",
      orange: "#CB4B16",
    },
  },
  {
    name: "synthwave84",
    palette: {
      bg: "#262335",
      surface: "#1E1C2B",
      surfaceAlt: "#342F4D",
      border: "#463A63",
      borderFocus: "#F97E72",
      text: "#F0EAFF",
      dim: "#848BBD",
      faint: "#4C4266",
      green: "#72F1B8",
      red: "#FE4450",
      yellow: "#FEDE5D",
      blue: "#36F9F6",
      purple: "#B893CE",
      cyan: "#36F9F6",
      orange: "#FF8B39",
    },
  },
  {
    name: "system",
    palette: {
      bg: "#000000",
      surface: "#0A0A0A",
      surfaceAlt: "#141414",
      border: "#2A2A2A",
      borderFocus: "#8A8A8A",
      text: "#E6E6E6",
      dim: "#8A8A8A",
      faint: "#4A4A4A",
      green: "#7EC699",
      red: "#E06C75",
      yellow: "#E5C07B",
      blue: "#61AFEF",
      purple: "#C678DD",
      cyan: "#56B6C2",
      orange: "#D19A66",
    },
  },
];

/** The active palette. Mutated in place by `applyTheme` so every view picks up the change on re-render. */
export const colors: Palette = { ...THEMES[0].palette };

let activeTheme = THEMES[0].name;

export function themeName(): string {
  return activeTheme;
}

/** Apply a palette by name. Returns false for unknown themes. */
export function applyTheme(name: string): boolean {
  const theme = THEMES.find((item) => item.name === name);
  if (!theme) return false;
  Object.assign(colors, theme.palette);
  activeTheme = theme.name;
  return true;
}

function uiConfigPath(): string {
  return join(homedir(), ".config", "freecode", "coding", "tui.json");
}

type UiConfig = { theme?: string; lastModel?: string };

function readUiConfig(): UiConfig {
  try {
    const path = uiConfigPath();
    if (!existsSync(path)) return {};
    return JSON.parse(readFileSync(path, "utf8")) as UiConfig;
  } catch {
    return {};
  }
}

function writeUiConfig(patch: UiConfig): void {
  try {
    const path = uiConfigPath();
    const next = { ...readUiConfig(), ...patch };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  } catch {
    // A read-only home directory must not break the UI.
  }
}

/** Restore the saved theme at startup. */
export function loadSavedTheme(): string {
  const saved = readUiConfig().theme;
  if (saved && applyTheme(saved)) return saved;
  return activeTheme;
}

export function saveTheme(name: string): void {
  writeUiConfig({ theme: name });
}

export function paletteOf(name: string): Palette {
  return THEMES.find((theme) => theme.name === name)?.palette ?? THEMES[0].palette;
}

export type Agent = {
  name: string;
  description: string;
  mode: PermissionMode;
  tone: "blue" | "yellow" | "red" | "green";
};

/** Build = normal approvals, Plan = read-only, Auto = accept every tool call, Pentest = authorised security testing. */
export const AGENTS: Agent[] = [
  { name: "Build", description: "Autonomous coding with permission prompts", mode: "default", tone: "blue" },
  { name: "Plan", description: "Read-only analysis and planning", mode: "plan", tone: "yellow" },
  { name: "Auto", description: "Accept every tool call automatically", mode: "acceptAll", tone: "red" },
  { name: "Pentest", description: "Authorised security testing · Parrot/OSINT tools", mode: "pentest", tone: "green" },
];

export function agentForMode(mode: PermissionMode): Agent {
  return AGENTS.find((agent) => agent.mode === mode) ?? AGENTS[0];
}

export function agentColor(agent: Agent): string {
  return colors[agent.tone];
}

export type Command = {
  name: string;
  description: string;
  hint?: string;
  needsArg?: boolean;
  /** Help category; /help groups commands by this. */
  group?: string;
};

export const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;
export type ReasoningEffort = (typeof EFFORTS)[number];
export const DEFAULT_EFFORT: ReasoningEffort = "medium";

export const COMMANDS: Command[] = [
  { name: "/agents", description: "Switch agent (Build / Plan / Auto / Pentest)", group: "Agents" },
  { name: "/pentest", description: "Pentest agent + skill; tool inventory with 'tools'", hint: "[tools|<target/scope>]", group: "Agents" },
  { name: "/attach", description: "Attach an image or file to the next message", hint: "<path>", group: "Files" },
  { name: "/agent-browser", description: "In-app browser pane: show, cut, resize", hint: "[url|cut|restore|width|zoom|hide|focus|reload|close]", group: "Browser" },
  { name: "/browser", description: "Open/control the agent browser (browser-use)", hint: "[open|status|close] [url]", group: "Browser" },
  { name: "/provider", description: "Add/manage AI providers", hint: "[list|add|use|test|models|remove] ...", group: "Models" },
  { name: "/connect", description: "Connect an AI provider (key + model picker)", group: "Models" },
  { name: "/detach", description: "Clear attached images and files", group: "Files" },
  { name: "/debug", description: "View debug info", group: "System" },
  { name: "/diff", description: "Open diff viewer", group: "Workspace" },
  { name: "/editor", description: "Open editor", group: "Workspace" },
  { name: "/effort", description: "Set reasoning effort (minimal → xhigh)", hint: "[minimal|low|medium|high|xhigh]", group: "Models" },
  { name: "/exit", description: "Exit the app", group: "System" },
  { name: "/help", description: "Browse commands by category", group: "System" },
  { name: "/init", description: "Guided AGENTS.md setup", group: "Workspace" },
  { name: "/image", description: "Generate an image (free, no key)", hint: "<prompt>", group: "Workspace" },
  { name: "/mcps", description: "MCP servers and installed skills", group: "MCP & skills" },
  { name: "/mcp", description: "MCP: add | test | rm", hint: "<add|test|rm> ...", group: "MCP & skills" },
  { name: "/models", description: "Switch model (free-only; ctrl+f all, space tick, ctrl+d delete)", hint: "[model id]", group: "Models" },
  { name: "/model", description: "Switch model · hidden · unhide <name>", hint: "<model id>", group: "Models" },
  { name: "/new", description: "Start a new session", group: "Session" },
  { name: "/redo", description: "Redo the last undone turn", group: "Session" },
  { name: "/resume", description: "Resume a saved session", hint: "[session id]", group: "Session" },
  { name: "/sessions", description: "List saved sessions", group: "Session" },
  { name: "/skills", description: "Browse and load agent skills", hint: "[reload]", group: "MCP & skills" },
  { name: "/skill", description: "Load or install a skill", hint: "<name|install <name>|clear>", group: "MCP & skills" },
  { name: "/theme", description: "Preview and change the color theme", hint: "[name]", group: "System" },
  { name: "/undo", description: "Revert the last message and file changes", group: "Session" },
  { name: "/fork", description: "Fork this session into a branch copy and switch to it", group: "Session" },
  { name: "/export", description: "Export transcript as markdown file", hint: "[path.md]", group: "Session" },
  { name: "/clear", description: "Clear the conversation", group: "Session" },
  { name: "/compact", description: "Compact conversation context", group: "Session" },
  { name: "/context", description: "View the injected project context", group: "Session" },
  { name: "/permissions", description: "Show permission rules", group: "System" },
  { name: "/status", description: "Server and session status", group: "System" },
  { name: "/todos", description: "Show the current plan", group: "Session" },
  { name: "/tools", description: "List the agent's tools", group: "System" },
  { name: "/update", description: "Update FREECODE to the latest version", hint: "[--check]", group: "System" },
  { name: "/workspace", description: "Change the working directory", hint: "[path]", group: "Workspace" },
];

/** Command groups in the order /help shows them. */
export const COMMAND_GROUPS = [
  "Agents",
  "Models",
  "Session",
  "Workspace",
  "MCP & skills",
  "Browser",
  "Files",
  "System",
];

export const KEYS_HELP: string[] = [
  "enter            send message / run command",
  "shift+enter      newline",
  "↑ / ↓            recall older / newer prompts",
  "shift+tab        open agent switcher (tab also works)",
  "ctrl+o           show / focus the browser pane",
  "ctrl+p           open command palette",
  "esc              close overlay / interrupt the agent",
  "/                filter slash commands",
  "drag mouse       select text, copied to the clipboard",
  "y / a / n        approval: allow once / always / deny",
  "y / n            browser handoff: done / cancel",
  "ctrl+l           clear the conversation",
  "ctrl+x           remove the last attachment",
  "ctrl+c           exit",
];

export const TIPS: string[] = [
  "Use /theme to preview and switch color themes",
  "Use /undo to revert the last message and file changes",
  "Use shift+tab to switch between Build, Plan, Auto and Pentest agents",
  "Use /pentest for authorised pentesting — /pentest tools lists installed Parrot/OSINT tools",
  "Type / to browse every command, or ctrl+p from anywhere",
  "Use /connect to add a provider key and pick a model in one dialog",
  "Connect Gemini, Claude, OpenAI or DeepSeek V4 to read screenshots — the picker marks vision providers",
  "Use /skills to load SKILL.md playbooks into your next message — all bundled skills are pre-installed",
  "Use /image <prompt> for free AI images (no key needed)",
  "Use /update to grab the latest FREECODE update",
  "Paste or drag any file path to attach an image or a text file",
  "Drag across any text to copy it to the clipboard",
  "Use /agent-browser to sign in once and let the agent reuse the session",
  "Press ↑ to bring back an earlier prompt",
  "Use /diff to review uncommitted changes before committing",
  "Use /init to generate an AGENTS.md for this project",
  "Use /sessions and /resume to continue earlier work",
  "Use /permissions to see which tools can run without asking",
  "Drag an image into the terminal to attach it",
  "Use /mcps to inspect MCP servers and installed skills together",
];

/** Filter the command palette for the current input, e.g. "/mod". Extra = user custom commands. */
export function filterCommands(input: string, extra: Command[] = []): Command[] {
  const all = extra.length ? [...COMMANDS, ...extra] : COMMANDS;
  const trimmed = input.trimStart();
  if (!trimmed.startsWith("/")) return all;
  const [token, ...rest] = trimmed.split(/\s+/);
  if (rest.length) {
    const exact = all.filter((command) => command.name === token);
    if (exact.length) return exact;
  }
  const query = token.slice(1).toLowerCase();
  if (!query) return all;
  return all.filter((command) => command.name.slice(1).toLowerCase().startsWith(query));
}

export function commandArgument(input: string): string {
  const [, ...rest] = input.trim().split(/\s+/);
  return rest.join(" ").trim();
}

export function shortPath(path: string, max = 60): string {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const display = home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
  return display.length > max ? `…${display.slice(display.length - max + 1)}` : display;
}

export function shortModel(model: string): string {
  return model.replace(/^free:/, "").split("/").pop() || model;
}

/** Model families that accept image input (mirrors the server's VISION_MODEL). */
export const VISION_MODEL = /claude|vl|vision|image|gpt-4o|gemini|llama-4|gemma-3|pixtral|molmo|deepseek-v4|deepseek-vl|mimo|multimodal/i;

export function modelHasVision(model: string): boolean {
  return VISION_MODEL.test(model);
}

export type ModelInput = "text" | "image" | "video" | "audio";

const INPUT_LABEL: Record<ModelInput, string> = { text: "txt", image: "img", video: "vid", audio: "aud" };

/** Non-text input tags for a model: provider metadata unioned with name heuristics.
 *  Text is universal, so it is only shown when the model has no other inputs. */
export function modelInputTags(inputs: string[] | undefined, model: string): string[] {
  const set = new Set((inputs ?? []).map((input) => input.toLowerCase()));
  // Gateways often omit modalities or report text-only for models that still
  // accept images, so name heuristics augment the metadata.
  if (modelHasVision(model)) set.add("image");
  if (/video|veo|sora|mimo|gemini|qwen.*vl/i.test(model)) set.add("video");
  if (/audio|speech|voice|tts|whisper|omni|realtime|voxtral|mimo/i.test(model)) set.add("audio");
  if (!set.size) set.add("text");
  const nonText = (["image", "video", "audio"] as ModelInput[]).filter((input) => set.has(input));
  if (nonText.length) return nonText.map((input) => INPUT_LABEL[input]);
  return set.has("text") ? [INPUT_LABEL.text] : [];
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export const skillsRoot = join(homedir(), ".config", "freecode", "coding", "skills");
