/** @jsxImportSource @opentui/react */
import {
  TextAttributes,
  type PasteEvent,
  type ScrollBoxRenderable,
  type SyntaxStyle,
  type TextareaRenderable,
  type TreeSitterClient,
} from "@opentui/core";
import { decodePasteBytes } from "@opentui/core";
import type { RefObject } from "react";
import { useTerminalDimensions } from "@opentui/react";
import type { ApprovalRequest, FileDiff, Todo } from "./client";
import { AGENTS, agentColor, colors, COMMANDS, KEYS_HELP, VERSION, formatElapsed, formatTokens, shortPath } from "./theme";

export type UiMessage =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string; streaming?: boolean }
  | { id: string; kind: "thought"; text: string; streaming?: boolean; expanded?: boolean }
  | { id: string; kind: "notice"; text: string }
  | { id: string; kind: "tool"; name: string; target: string; args?: string; output: string; status: "running" | "done"; diffs?: FileDiff[]; expanded?: boolean }
  | { id: string; kind: "todos"; todos: Todo[] };

export type OverlayOption = { name: string; description: string; value: string; group?: string; suffix?: string; removable?: boolean; free?: boolean };

/** Options shown for a list overlay, respecting the free-only filter. */
export function visibleOverlayOptions(overlay: Overlay, query: string, freeOnly = false): OverlayOption[] {
  if (overlay.kind !== "select" && overlay.kind !== "theme") return [];
  const options = filterOverlayOptions(overlay.options, query);
  if (!freeOnly) return options;
  return options.filter((option) => option.free);
}

/** Right-align a faint removal hint on rows that support ctrl+d deletion. */
function removableIndicator({ removable }: OverlayOption): React.ReactNode | null {
  if (!removable) return null;
  return (
    <box style={{ flexGrow: 1 }} />
  );
}

export type FormField = {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  secret?: boolean;
  kind?: "text" | "select" | "toggle";
  options?: string[];
};

export type ActivityItem = {
  name: string;
  target: string;
  args?: string;
  output: string;
  status: "running" | "done";
  diffs?: FileDiff[];
};

export type Overlay =
  | { kind: "text"; title: string; lines: string[]; footer?: string }
  | { kind: "diff"; title: string; stat: string; diff: string; untracked: string[] }
  | { kind: "activity"; title: string; items: ActivityItem[] }
  | { kind: "select"; title: string; options: OverlayOption[]; footer?: string; search?: boolean; multi?: boolean }
  | { kind: "theme"; title: string; options: OverlayOption[]; current: string; footer?: string }
  // A one-line value prompt (API keys, endpoints). The typed value lives in the
  // same `query` state the searchable lists use.
  | { kind: "prompt"; title: string; label: string; masked?: boolean; hint?: string; footer?: string; action?: string; meta?: string }
  // A multi-field form (custom provider setup). Values live in the main
  // component so typing survives re-renders; this only describes the fields.
  | { kind: "form"; title: string; description?: string; fields: FormField[]; footer?: string };

const SUBMIT_KEY_BINDINGS = [
  { name: "return", action: "submit" as const },
  { name: "kpenter", action: "submit" as const },
  { name: "linefeed", action: "submit" as const },
  { name: "return", shift: true, action: "newline" as const },
  { name: "kpenter", shift: true, action: "newline" as const },
];

const SELECT_WINDOW = 7;

function lineColor(line: string): string {
  if (line.startsWith("+")) return colors.green;
  if (line.startsWith("-")) return colors.red;
  if (line.startsWith("@@")) return colors.cyan;
  if (/^\[?(stderr|error)/i.test(line)) return colors.red;
  if (/^\[(exit|timed out)/i.test(line)) return colors.yellow;
  return colors.dim;
}


/** Split a line into plain / slash-command / quoted / url segments for inline highlighting. */
function segments(text: string): { text: string; tone: "plain" | "command" | "code" | "link" }[] {
  const pattern = /(\/[a-z][a-z0-9-]*|\b(?:ctrl|shift|alt|cmd|tab|esc|enter|↑|↓)\b(?:\+[a-z]+)?|`[^`]+`|https?:\/\/\S+)/gi;
  const parts: { text: string; tone: "plain" | "command" | "code" | "link" }[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ text: text.slice(last, index), tone: "plain" });
    const value = match[0];
    const tone = value.startsWith("`") ? "code" : value.startsWith("http") ? "link" : "command";
    parts.push({ text: value, tone });
    last = index + value.length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), tone: "plain" });
  return parts.length ? parts : [{ text, tone: "plain" }];
}

function Highlighted({ text }: { text: string }) {
  return (
    <text wrapMode="word" style={{ flexShrink: 1 }}>
      {segments(text).map((part, index) => (
        <span
          key={`${index}-${part.text.slice(0, 8)}`}
          fg={
            part.tone === "command"
              ? colors.orange
              : part.tone === "code"
                ? colors.yellow
                : part.tone === "link"
                  ? colors.cyan
                  : colors.text
          }
          attributes={part.tone === "command" || part.tone === "code" ? TextAttributes.BOLD : TextAttributes.NONE}
        >
          {part.text}
        </span>
      ))}
    </text>
  );
}

function OutputLines({ output, max = 48 }: { output: string; max?: number }) {
  const lines = output.replace(/\r/g, "").split("\n");
  const shown = lines.length > max ? ["…[older output hidden]", ...lines.slice(-max)] : lines;
  return (
    <box style={{ flexDirection: "column" }}>
      {shown.map((line, index) => (
        <text
          key={`${index}-${line.slice(0, 12)}`}
          content={line || " "}
          fg={lineColor(line)}
          wrapMode="word"
        />
      ))}
    </box>
  );
}

/** Collapse ../../ chains and overlong paths for one-line tool summaries. */
function shortDisplayPath(path: string): string {
  let s = path.replace(/^(\.\.\/)+/, "../");
  if (s.length > 56) s = `…${s.slice(-55)}`;
  return s;
}

/** One-line human summary for a tool call, OpenCode-style: "Shell finished · <cmd>". */
function toolSummaryLine(message: Extract<UiMessage, { kind: "tool" }>): { lead: string; rest: string } {
  let args: Record<string, unknown> = {};
  if (message.args) {
    try {
      const parsed = JSON.parse(message.args) as unknown;
      if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
    } catch {
      /* use target only */
    }
  }
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const oneLine = (value: string, max = 110): string => {
    const flat = value.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  };
  const done = message.status === "done";
  const name = message.name;
  if (/^(bash|run_terminal_command|run_shell)$/i.test(name)) {
    return { lead: done ? "Shell finished" : "Shell", rest: oneLine(str(args.command) || message.target, 84) };
  }
  if (/^think_deeply$/i.test(name)) return { lead: done ? "Thought" : "Thinking", rest: oneLine(str(args.thought), 90) };
  if (/^(read_file|read_files|read_subtree|read_url|read_docs)$/i.test(name)) {
    const paths = Array.isArray(args.paths) ? args.paths.length : 0;
    return { lead: done ? "Read" : "Reading", rest: paths > 1 ? `${paths} files` : oneLine(shortDisplayPath(message.target) || str(args.url) || str(args.path)) };
  }
  if (/^(write_file|propose_write_file)$/i.test(name)) return { lead: done ? "Wrote" : "Writing", rest: oneLine(shortDisplayPath(message.target)) };
  if (/^(edit_file|multi_edit|str_replace|propose_str_replace|apply_patch)$/i.test(name)) {
    return { lead: done ? "Edited" : "Editing", rest: oneLine(shortDisplayPath(message.target)) };
  }
  if (/^(grep|code_search)$/i.test(name)) return { lead: done ? "Searched" : "Searching", rest: oneLine(str(args.pattern) || message.target) };
  if (/^(glob|find_files)$/i.test(name)) return { lead: done ? "Globbed" : "Globbing", rest: oneLine(str(args.pattern) || message.target) };
  if (/^web_search$/i.test(name)) return { lead: done ? "Web search" : "Searching web", rest: oneLine(str(args.query) || message.target) };
  if (/^generate_image$/i.test(name)) return { lead: done ? "Image" : "Generating image", rest: oneLine(message.target) };
  if (/^spawn_agents$/i.test(name)) {
    const n = Array.isArray(args.tasks) ? args.tasks.length : 0;
    return { lead: done ? "Agents finished" : "Agents", rest: n ? `${n} task${n === 1 ? "" : "s"}` : oneLine(message.target) };
  }
  if (/^browser/i.test(name)) return { lead: done ? "Browser" : "Browser", rest: oneLine(str(args.action) || message.target) };
  if (/^(todo_write|write_todos)$/i.test(name)) return { lead: "Todos", rest: "" };
  if (/^create_plan$/i.test(name)) return { lead: done ? "Plan" : "Planning", rest: oneLine(message.target) };
  return { lead: done ? name : `${name}…`, rest: oneLine(message.target) };
}

export function MessageView({
  message,
  syntaxStyle,
  treeSitterClient,
  onToggle,
}: {
  message: UiMessage;
  syntaxStyle?: SyntaxStyle;
  treeSitterClient?: TreeSitterClient;
  /** Toggle expand/collapse for tool and thought blocks (click). */
  onToggle?: (id: string) => void;
}) {
  if (message.kind === "user") {
    return (
      <box style={{ flexDirection: "row", marginBottom: 1 }}>
        <text content="› " fg={colors.green} attributes={TextAttributes.BOLD} />
        <box style={{ flexDirection: "column", flexShrink: 1 }}>
          <Highlighted text={message.text} />
        </box>
      </box>
    );
  }

  if (message.kind === "assistant") {
    if (!message.text) {
      return (
        <box style={{ flexDirection: "row", marginBottom: 1 }}>
          <text content="● " fg={colors.yellow} />
          <text content="…" fg={colors.dim} />
        </box>
      );
    }
    return (
      <box style={{ marginBottom: 1, flexShrink: 1 }}>
        {syntaxStyle ? (
          <markdown
            content={message.text}
            syntaxStyle={syntaxStyle}
            treeSitterClient={treeSitterClient}
            streaming={message.streaming === true}
            conceal
            fg={colors.text}
            tableOptions={{ style: "grid", widthMode: "full", borderColor: colors.border, cellPaddingX: 1 }}
          />
        ) : (
          <text content={message.text} fg={colors.text} wrapMode="word" />
        )}
      </box>
    );
  }

  if (message.kind === "notice") {
    return (
      <box style={{ marginBottom: 1, paddingLeft: 2 }}>
        <text wrapMode="word">
          <span fg={colors.faint}>· </span>
          {segments(message.text).map((part, index) => (
            <span
              key={`${index}-${part.text.slice(0, 8)}`}
              fg={
                part.tone === "command"
                  ? colors.orange
                  : part.tone === "code"
                    ? colors.yellow
                    : part.tone === "link"
                      ? colors.cyan
                      : colors.dim
              }
              attributes={part.tone === "plain" ? TextAttributes.NONE : TextAttributes.BOLD}
            >
              {part.text}
            </span>
          ))}
        </text>
      </box>
    );
  }

  if (message.kind === "todos") {
    return (
      <box
        title="Plan"
        titleColor={colors.dim}
        style={{ border: true, borderColor: colors.border, backgroundColor: colors.surface, paddingLeft: 1, paddingRight: 1, marginBottom: 1 }}
      >
        {message.todos.length ? (
          message.todos.map((todo, index) => (
            <text
              key={`${index}-${todo.content}`}
              content={`${todo.status === "completed" ? "✓" : todo.status === "in_progress" ? "▸" : "○"} ${todo.content}`}
              fg={todo.status === "completed" ? colors.dim : todo.status === "in_progress" ? colors.yellow : colors.text}
            />
          ))
        ) : (
          <text content="(no plan yet)" fg={colors.dim} />
        )}
      </box>
    );
  }

  if (message.kind === "thought") {
    if (message.streaming) {
      const tail = message.text.split("\n").filter((l) => l.trim()).slice(-5).join("\n");
      return (
        <box style={{ flexDirection: "column", marginBottom: 1, paddingLeft: 1 }}>
          <text content="∴ thinking" fg={colors.faint} attributes={TextAttributes.BOLD} />
          <text content={tail || "…"} fg={colors.dim} wrapMode="word" style={{ flexShrink: 1 }} />
        </box>
      );
    }
    return (
      <box style={{ flexDirection: "row", marginBottom: 1, paddingLeft: 1 }} onMouseDown={() => onToggle?.(message.id)}>
        <text content={message.expanded ? "− thought" : "+ thought"} fg={colors.faint} />
        {message.expanded ? (
          <text content={`  ${message.text.replace(/\s+/g, " ").slice(0, 200)}`} fg={colors.dim} wrapMode="word" style={{ flexShrink: 1 }} />
        ) : null}
      </box>
    );
  }

  // Compact one-line tool summary (OpenCode-style): no bordered dump by default.
  // Short outputs stay inline; long outputs collapse behind a click-to-expand hint.
  const { lead, rest } = toolSummaryLine(message);
  const running = message.status === "running";
  const diffStats =
    !running && message.diffs?.length
      ? ` +${message.diffs.reduce((n, d) => n + d.additions, 0)} −${message.diffs.reduce((n, d) => n + d.deletions, 0)}`
      : "";
  const outputLines = message.output ? message.output.replace(/\r/g, "").split("\n") : [];
  const showOutputInline = running ? outputLines.length > 0 : message.expanded || outputLines.length <= 6;
  return (
    <box
      style={{ flexDirection: "column", marginBottom: 1, paddingLeft: 1 }}
      onMouseDown={() => onToggle?.(message.id)}
    >
      <box style={{ flexDirection: "row" }}>
        <text
          content={/^(edit_file|multi_edit|str_replace|propose_str_replace|apply_patch|write_file|propose_write_file)$/i.test(message.name) ? "← " : "↳ "}
          fg={running ? colors.yellow : colors.blue}
          attributes={TextAttributes.BOLD}
          style={{ flexShrink: 0 }}
        />
        <text content={lead} fg={running ? colors.yellow : colors.blue} attributes={TextAttributes.BOLD} style={{ flexShrink: 0 }} />
        {rest ? <text content={` · ${rest}${diffStats}`} fg={colors.dim} wrapMode="word" style={{ flexShrink: 1 }} /> : null}
        {running ? <text content=" …" fg={colors.faint} /> : null}
      </box>
      {!running && message.diffs?.length ? message.diffs.map((diff) => <DiffBlock key={diff.path} diff={diff} />) : null}
      {showOutputInline && message.output ? (
        <OutputLines output={message.output} max={running ? 8 : 48} />
      ) : !running && outputLines.length > 6 ? (
        <text content={`⋯ ${outputLines.length} lines output — click to expand`} fg={colors.faint} />
      ) : null}
    </box>
  );
}

const DIFF_MAX_ROWS = 26;

type DiffRow =
  | { gap: true }
  | { gap?: false; left?: FileDiff["lines"][number]; right?: FileDiff["lines"][number] };

/** Pair deletions/additions between context lines into side-by-side rows. */
function buildDiffRows(lines: FileDiff["lines"]): DiffRow[] {
  const rows: DiffRow[] = [];
  let prevOld = 0;
  let prevNew = 0;
  const gapIfJump = (line: FileDiff["lines"][number]) => {
    const jumpOld = line.oldLine !== undefined && prevOld > 0 && line.oldLine > prevOld + 1;
    const jumpNew = line.newLine !== undefined && prevNew > 0 && line.newLine > prevNew + 1;
    if (jumpOld || jumpNew) rows.push({ gap: true });
  };
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type === "ctx") {
      gapIfJump(lines[i]);
      rows.push({ left: lines[i], right: lines[i] });
      if (lines[i].oldLine) prevOld = lines[i].oldLine!;
      if (lines[i].newLine) prevNew = lines[i].newLine!;
      i++;
      continue;
    }
    const dels: FileDiff["lines"] = [];
    const adds: FileDiff["lines"] = [];
    while (i < lines.length && lines[i].type !== "ctx") {
      (lines[i].type === "del" ? dels : adds).push(lines[i]);
      i++;
    }
    const first = dels[0] ?? adds[0];
    if (first) gapIfJump(first);
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: dels[k], right: adds[k] });
      if (dels[k]?.oldLine) prevOld = dels[k].oldLine!;
      if (adds[k]?.newLine) prevNew = adds[k].newLine!;
    }
  }
  return rows;
}

const DIFF_KEYWORDS =
  "if else return const let var function import from export default class extends new await async try catch finally throw for while do switch case break continue typeof instanceof in of yield delete void this super static public private protected readonly interface type enum impl fn pub mod use def lambda pass print True False None and or not is with as global nonlocal assert del raise";

interface DiffSpan { text: string; fg: string }

/** Lightweight per-line syntax highlighting for diff rows (comments/strings/numbers/keywords/types/calls). */
function highlightLine(text: string): DiffSpan[] {
  const re = new RegExp(
    `(\\/\\/.*$|#.*$)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(0x[\\da-fA-F_]+|\\d[\\d_]*(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b|\\b(${DIFF_KEYWORDS.replace(/ /g, "|")})\\b|([A-Z][\\w$]*)|([A-Za-z_$][\\w$]*)(?=\\s*\\()`,
    "gm",
  );
  const spans: DiffSpan[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) spans.push({ text: text.slice(last, m.index), fg: colors.text });
    const fg = m[1] ? colors.faint : m[2] ? colors.green : m[3] ? colors.orange : m[4] ? colors.purple : m[5] ? colors.orange : colors.blue;
    spans.push({ text: m[0], fg });
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < text.length) spans.push({ text: text.slice(last), fg: colors.text });
  return spans.length ? spans : [{ text, fg: colors.text }];
}

/** Hard-wrap a diff line into column-width segments (word-boundary aware). */
function wrapDiffText(text: string, maxChars: number): string[] {
  const flat = text.replace(/\r/g, "").replace(/\t/g, "  ");
  if (!flat) return [""];
  if (flat.length <= maxChars) return [flat];
  const parts: string[] = [];
  let rest = flat;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(" ", maxChars);
    if (cut < Math.floor(maxChars * 0.5)) cut = maxChars;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts.length ? parts : [""];
}

function DiffCell({
  line,
  side,
  maxChars,
  wrap = false,
}: {
  line?: FileDiff["lines"][number];
  side: "left" | "right";
  maxChars?: number;
  wrap?: boolean;
}) {
  if (!line) return <box style={{ height: 1 }} />;
  const number = (side === "left" ? line.oldLine : line.newLine) ?? "";
  const sign = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
  const signFg = line.type === "add" ? colors.green : line.type === "del" ? colors.red : colors.faint;
  let flat = line.text.replace(/\r/g, "").replace(/\t/g, "  ");
  if (!wrap && maxChars && flat.length > maxChars) flat = `${flat.slice(0, maxChars - 1)}…`;
  const bg = line.type === "add" ? `${colors.green}2E` : line.type === "del" ? `${colors.red}2E` : undefined;
  return (
    <box style={bg ? { backgroundColor: bg } : undefined}>
      <text wrapMode="word">
        <span fg={colors.faint}>{`${String(number).padStart(4, " ")} `}</span>
        <span fg={signFg} attributes={TextAttributes.BOLD}>{`${sign} `}</span>
        {highlightLine(flat).map((span, i) => (
          <span key={i} fg={span.fg}>
            {span.text}
          </span>
        ))}
      </text>
    </box>
  );
}

/** Side-by-side diff (OpenCode-style): old | new columns with line numbers and tinting. Pure additions/deletions render single-column full-width (wrapping, no truncation). */
function DiffBlock({ diff }: { diff: FileDiff }) {
  const { width } = useTerminalDimensions();
  const unified = diff.additions === 0 || diff.deletions === 0;
  if (unified) {
    const maxLines = 40;
    const shownLines = diff.lines.slice(0, maxLines);
    const hidden = diff.lines.length - shownLines.length;
    let prevOld = 0;
    let prevNew = 0;
    const items: React.ReactNode[] = [];
    shownLines.forEach((line, i) => {
      const jump =
        (line.oldLine !== undefined && prevOld > 0 && line.oldLine > prevOld + 1) ||
        (line.newLine !== undefined && prevNew > 0 && line.newLine > prevNew + 1);
      if (jump) items.push(<text key={`gap-${i}`} content="      ⋯" fg={colors.faint} />);
      if (line.oldLine) prevOld = line.oldLine;
      if (line.newLine) prevNew = line.newLine;
      items.push(<DiffCell key={i} line={line} side={line.type === "del" ? "left" : "right"} wrap />);
    });
    return (
      <box style={{ flexDirection: "column", marginTop: 1 }}>
        {items}
        {hidden > 0 || diff.truncated ? <text content="  ⋯ more lines hidden — expand the tool output" fg={colors.faint} /> : null}
      </box>
    );
  }
  const rows = buildDiffRows(diff.lines);
  const shown = rows.slice(0, DIFF_MAX_ROWS);
  const hiddenRows = rows.length - shown.length;
  // Fixed-width columns: the chat column is narrower than the terminal when
  // the sidebar/browser pane is open, so deriving widths from the full
  // terminal width made both columns overflow into each other. Reserve the
  // sidebar width, give each column an explicit width, and pre-wrap text to
  // fit inside it (no reliance on flex shrink behaviour of text nodes).
  const totalW = width || 120;
  const availW = Math.max(40, totalW - (totalW >= 120 ? 41 : 4));
  const colW = Math.max(18, Math.floor(availW / 2) - 1);
  const maxChars = Math.max(10, colW - 8);
  // Paired rows with wrapped segments: both columns share the same row height
  // (max of the two wraps), continuations get a blank gutter — OpenCode layout.
  const segCell = (line: FileDiff["lines"][number] | undefined, seg: string | null, first: boolean, side: "left" | "right") => {
    const bg = line?.type === "add" ? `${colors.green}2E` : line?.type === "del" ? `${colors.red}2E` : undefined;
    if (seg === null) return <box key={`${side}-blank`} style={bg ? { backgroundColor: bg, height: 1 } : { height: 1 }} />;
    const number = first ? ((side === "left" ? line?.oldLine : line?.newLine) ?? "") : "";
    const sign = first ? (line?.type === "add" ? "+" : line?.type === "del" ? "−" : " ") : " ";
    const signFg = line?.type === "add" ? colors.green : line?.type === "del" ? colors.red : colors.faint;
    return (
      <box key={`${side}-${first ? "a" : "b"}-${seg.slice(0, 8)}`} style={bg ? { backgroundColor: bg } : undefined}>
        <text wrapMode="none">
          <span fg={colors.faint}>{`${String(number).padStart(4, " ")} `}</span>
          <span fg={signFg} attributes={TextAttributes.BOLD}>{`${sign} `}</span>
          {highlightLine(seg).map((span, i) => (
            <span key={i} fg={span.fg}>
              {span.text}
            </span>
          ))}
        </text>
      </box>
    );
  };
  return (
    <box style={{ flexDirection: "column", marginTop: 1 }}>
      {shown.map((row, i) => {
        if (row.gap) {
          return (
            <box key={i} style={{ flexDirection: "row" }}>
              <box style={{ flexDirection: "column", width: colW, flexShrink: 0, marginRight: 1 }}>
                <text content="      ⋯" fg={colors.faint} />
              </box>
              <box style={{ flexDirection: "column", width: colW, flexShrink: 0 }}>
                <text content="      ⋯" fg={colors.faint} />
              </box>
            </box>
          );
        }
        const leftSegs = row.left ? wrapDiffText(row.left.text, maxChars) : [null];
        const rightSegs = row.right ? wrapDiffText(row.right.text, maxChars) : [null];
        const height = Math.max(leftSegs.length, rightSegs.length);
        return (
          <box key={i} style={{ flexDirection: "row" }}>
            <box style={{ flexDirection: "column", width: colW, flexShrink: 0, marginRight: 1 }}>
              {Array.from({ length: height }, (_, k) => segCell(row.left, k < leftSegs.length ? leftSegs[k] : null, k === 0, "left"))}
            </box>
            <box style={{ flexDirection: "column", width: colW, flexShrink: 0 }}>
              {Array.from({ length: height }, (_, k) => segCell(row.right, k < rightSegs.length ? rightSegs[k] : null, k === 0, "right"))}
            </box>
          </box>
        );
      })}
      {hiddenRows > 0 || diff.truncated ? (
        <text content={`  ⋯ ${hiddenRows > 0 ? `${hiddenRows} more row${hiddenRows === 1 ? "" : "s"} hidden — expand the tool output` : "more lines hidden"}`} fg={colors.faint} />
      ) : null}
    </box>
  );
}

export function Logo() {
  return (
    <box style={{ flexDirection: "column", alignItems: "center" }}>
      {/* FREECODE = free + code: the code half gets its own accent colour. */}
      <box style={{ flexDirection: "row" }}>
        <ascii-font text="FREE" font="block" color={colors.text} />
        <ascii-font text="CODE" font="block" color={colors.cyan} />
      </box>
      <text content="free terminal coding agent" fg={colors.dim} />
    </box>
  );
}

const PALETTE_WINDOW = 7;

export function CommandPalette({ options, selected }: { options: { name: string; description: string }[]; selected: number }) {
  const start = Math.max(0, Math.min(selected - Math.floor(PALETTE_WINDOW / 2), options.length - PALETTE_WINDOW));
  const visible = options.slice(start, start + PALETTE_WINDOW);
  return (
    <box
      style={{
        border: true,
        borderColor: colors.border,
        backgroundColor: colors.surfaceAlt,
        paddingLeft: 1,
        paddingRight: 1,
        flexDirection: "column",
        // In a conversation the transcript scrollbox above grows and would
        // otherwise squeeze this list to zero height — / showed no options.
        flexShrink: 0,
      }}
    >
      <box style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <text content="Commands" fg={colors.text} attributes={TextAttributes.BOLD} />
        <text content={`${options.length} · esc`} fg={colors.faint} />
      </box>
      {options.length ? (
        visible.map((option, offset) => {
          const index = start + offset;
          const active = index === selected;
          return (
            <box
              key={option.name}
              style={{
                flexDirection: "row",
                backgroundColor: active ? colors.orange : colors.surfaceAlt,
                paddingLeft: 1,
                paddingRight: 1,
              }}
            >
              <text content={option.name.padEnd(12)} fg={active ? "#151722" : colors.yellow} />
              <text
                content={option.description}
                fg={active ? "#151722" : colors.dim}
                wrapMode="word"
                style={{ flexShrink: 1 }}
              />
            </box>
          );
        })
      ) : (
        <text content="no matching command" fg={colors.dim} />
      )}
      {options.length > PALETTE_WINDOW ? (
        <text
          content={`${start > 0 ? "↑" : " "} ${options.length - start - visible.length > 0 ? "↓" : " "}  ${selected + 1}/${options.length} · ↑↓ navigate · enter run`}
          fg={colors.faint}
        />
      ) : null}
    </box>
  );
}

export type InputBoxProps = {
  textareaRef: RefObject<TextareaRenderable | null>;
  inputKey: number;
  focused: boolean;
  placeholder: string;
  attachments?: UiAttachment[];
  /** Meta line (agent · model · effort) rendered inside the composer box. */
  footer?: React.ReactNode;
  onSubmit: () => void;
  onContentChange: (value: string) => void;
  onActivate?: () => void;
};

export function InputBox({
  textareaRef,
  inputKey,
  focused,
  placeholder,
  attachments,
  footer,
  onSubmit,
  onContentChange,
  onActivate,
}: InputBoxProps) {
  return (
    <box
      // Clicking the composer takes the keyboard back from the browser pane.
      onMouseDown={() => onActivate?.()}
      style={{
        border: ["left"],
        borderColor: colors.borderFocus,
        backgroundColor: colors.surface,
        paddingLeft: 1,
        paddingRight: 1,
        height: (attachments?.length ? 5 : 4) + (footer ? 1 : 0),
        flexShrink: 0,
        flexDirection: "column",
      }}
    >
      {attachments?.length ? <AttachmentBar attachments={attachments} /> : null}
      <textarea
        key={inputKey}
        ref={textareaRef}
        placeholder={placeholder}
        focused={focused}
        keyBindings={SUBMIT_KEY_BINDINGS}
        onSubmit={() => onSubmit()}
        onContentChange={() => onContentChange(textareaRef.current?.plainText ?? "")}
        style={{ flexGrow: 1 }}
        textColor={colors.text}
        placeholderColor={colors.dim}
        backgroundColor={colors.surface}
        focusedBackgroundColor={colors.surface}
        focusedTextColor={colors.text}
      />
      {footer}
    </box>
  );
}

export function AgentLine({ mode }: { mode: string }) {
  const agent = AGENTS.find((item) => item.mode === mode) ?? AGENTS[0];
  return (
    <box style={{ flexDirection: "row" }}>
      <text content={agent.name} fg={agentColor(agent)} attributes={TextAttributes.BOLD} />
      <text content=" · " fg={colors.faint} />
      <text content={agent.description} fg={colors.dim} wrapMode="word" style={{ flexShrink: 1 }} />
    </box>
  );
}

export function KeyHints() {
  return (
    <box style={{ flexDirection: "row", justifyContent: "flex-end" }}>
      <text content="shift+tab " fg={colors.text} attributes={TextAttributes.BOLD} />
      <text content="agents   " fg={colors.dim} />
      <text content="ctrl+p " fg={colors.text} attributes={TextAttributes.BOLD} />
      <text content="commands" fg={colors.dim} />
    </box>
  );
}

/** `Build · groq/gpt-oss-120b · medium · 12.3k tok` — the line under the composer. */
export function ComposerMeta({
  agent,
  model,
  effort,
  accent,
  state,
  tokens,
}: {
  agent: string;
  model: string;
  effort: string;
  accent?: string;
  state?: "idle" | "pending" | "ready" | "error";
  tokens?: number;
}) {
  const marker = state === "error" ? " !" : state === "pending" ? " …" : "";
  const tone = state === "error" ? colors.red : state === "pending" ? colors.yellow : colors.dim;
  const label = model.length > 34 ? `${model.slice(0, 33)}…` : model;
  return (
    <box style={{ flexDirection: "row" }}>
      <text content={agent} fg={accent ?? colors.blue} attributes={TextAttributes.BOLD} />
      <text content=" · " fg={colors.faint} />
      <text content={label} fg={tone} />
      <text content={marker} fg={tone} attributes={TextAttributes.BOLD} />
      <text content=" · " fg={colors.faint} />
      <text content={effort} fg={colors.orange} attributes={TextAttributes.BOLD} />
      {tokens ? <text content={` · ${formatTokens(tokens)} tok`} fg={colors.dim} /> : null}
    </box>
  );
}

export function WorkingLine({ spinner, label, elapsed, hint }: { spinner: string; label: string; elapsed: number; hint?: string }) {
  return (
    <box style={{ flexDirection: "row", paddingLeft: 1, paddingRight: 1 }}>
      <text content={`${spinner} `} fg={colors.yellow} />
      <text content={label} fg={colors.yellow} wrapMode="word" style={{ flexShrink: 1 }} />
      <text content={`  ${elapsed}s`} fg={colors.dim} />
      <text content={hint ? `  ·  ${hint}` : "  ·  esc to interrupt"} fg={colors.faint} />
    </box>
  );
}

export function LoadingLine({ spinner, label }: { spinner: string; label: string }) {
  return (
    <box style={{ flexDirection: "row", justifyContent: "center", paddingLeft: 1, paddingRight: 1 }}>
      <text content={`${spinner} `} fg={colors.yellow} />
      <text content={`${label}…`} fg={colors.dim} />
    </box>
  );
}

export function Tip({ text }: { text: string }) {
  return (
    <box style={{ flexDirection: "row", justifyContent: "center" }}>
      <text content="● Tip " fg={colors.yellow} attributes={TextAttributes.BOLD} />
      <text content={text} fg={colors.dim} wrapMode="word" />
    </box>
  );
}

export function Toast({ text }: { text: string }) {
  return (
    <box style={{ flexDirection: "row", paddingLeft: 1, paddingRight: 1 }}>
      <text content="✓ " fg={colors.green} />
      <text content={text} fg={colors.dim} />
    </box>
  );
}

export function SkillChip({ name }: { name: string }) {
  return (
    <box style={{ flexDirection: "row", paddingLeft: 1, paddingRight: 1 }}>
      <text content="◆ skill " fg={colors.purple} attributes={TextAttributes.BOLD} />
      <text content={`${name} · applies to the next message`} fg={colors.dim} />
    </box>
  );
}

export type UiAttachment = { name: string; kind: "image" | "file"; size: number };

/** Compact chips like `[Image 1]` — the file name/size lives in the notice line. */
export function AttachmentBar({ attachments }: { attachments: UiAttachment[] }) {
  if (!attachments.length) return null;
  let imageCount = 0;
  let fileCount = 0;
  return (
    <box style={{ flexDirection: "row", paddingLeft: 1, paddingRight: 1, flexShrink: 0 }}>
      {attachments.map((attachment, index) => {
        const label = attachment.kind === "image" ? `[Image ${++imageCount}]` : `[File ${++fileCount}]`;
        return (
          <box key={`${attachment.name}-${index}`} style={{ flexDirection: "row" }}>
            <box
              style={{
                backgroundColor: attachment.kind === "image" ? colors.orange : colors.green,
                paddingLeft: 1,
                paddingRight: 1,
              }}
            >
              <text content={label} fg="#151722" attributes={TextAttributes.BOLD} />
            </box>
            <text content=" " fg={colors.dim} />
          </box>
        );
      })}
      <text content="esc clears · ctrl+x removes last" fg={colors.faint} wrapMode="none" />
    </box>
  );
}

/** Live, real counts for the current turn. Clicking opens the tool details. */
export function TurnStatsBar({ label, onClick }: { label: string; onClick: () => void }) {
  if (!label) return null;
  return (
    <box
      onMouseDown={() => onClick()}
      style={{ flexDirection: "row", paddingLeft: 1, paddingRight: 1, flexShrink: 0 }}
    >
      <text content="∴ " fg={colors.faint} />
      <text content={label} fg={colors.dim} />
      <text content="   click for details" fg={colors.faint} />
    </box>
  );
}

export function ApprovalBox({ approval, onAnswer }: { approval: ApprovalRequest; onAnswer: (approved: boolean, always?: boolean) => void }) {
  void onAnswer;
  const handoff = approval.kind === "handoff";
  const accent = handoff ? colors.green : colors.red;
  return (
    <box
      title={handoff ? approval.title || "Your turn in the browser" : "Permission required"}
      titleColor={accent}
      style={{ border: true, borderColor: accent, backgroundColor: colors.surface, paddingLeft: 1, paddingRight: 1, height: 6, flexDirection: "column" }}
    >
      <text content={`${approval.tool}(${approval.target || approval.description})`} fg={accent} wrapMode="word" />
      <text content={approval.description} fg={colors.dim} wrapMode="word" />
      <text
        content={handoff ? `${approval.confirmLabel || "[y] done — continue"}   ${approval.cancelLabel || "[n] cancel"}` : "[y] allow once   [a] always allow   [n] deny"}
        fg={colors.purple}
      />
    </box>
  );
}

export function QuestionBox({
  approval,
  selected = 0,
  typing = false,
  draft = "",
}: {
  approval: ApprovalRequest;
  selected?: number;
  typing?: boolean;
  draft?: string;
}) {
  const question = approval.question;
  const options = question?.options ?? [];
  // opencode always offers a free-text escape hatch after the model's options.
  const rows = [
    ...options.map((option) => ({ label: option.label || "", description: option.description })),
    { label: "Type your own answer", description: undefined },
  ];
  const activeIndex = Math.max(0, Math.min(selected, rows.length - 1));
  return (
    <box
      title={approval.title || question?.header || "Questions"}
      titleColor={colors.blue}
      style={{
        border: true,
        borderColor: colors.blue,
        backgroundColor: colors.surface,
        paddingLeft: 1,
        paddingRight: 1,
        maxHeight: 20,
        flexDirection: "column",
      }}
    >
      <text content={question?.question || approval.description} fg={colors.text} wrapMode="word" />
      <box style={{ flexDirection: "column", marginTop: 1 }}>
        {rows.map((option, index) => {
          const active = index === activeIndex;
          const custom = index === rows.length - 1;
          return (
            <box key={`${index}-${option.label}`} style={{ flexDirection: "column" }}>
              <box style={{ flexDirection: "row" }}>
                <text
                  content={`${active ? "› " : "  "}${index + 1}. `}
                  fg={active ? colors.orange : colors.blue}
                  attributes={TextAttributes.BOLD}
                />
                <text
                  content={option.label || `option ${index + 1}`}
                  fg={active ? colors.text : colors.blue}
                  attributes={active ? TextAttributes.BOLD : TextAttributes.NONE}
                  wrapMode="word"
                  style={{ flexShrink: 1 }}
                />
              </box>
              {option.description ? (
                <box style={{ flexDirection: "row" }}>
                  <text content="     " />
                  <text content={option.description} fg={colors.dim} wrapMode="word" style={{ flexShrink: 1 }} />
                </box>
              ) : null}
              {custom && typing ? (
                <box style={{ flexDirection: "row" }}>
                  <text content="     ▌ " fg={colors.orange} />
                  <text content={draft || "type your answer…"} fg={draft ? colors.text : colors.faint} wrapMode="none" />
                </box>
              ) : null}
            </box>
          );
        })}
      </box>
      <text
        content={typing ? "enter submit · esc back" : "↑↓ select   enter submit   esc dismiss"}
        fg={colors.faint}
      />
    </box>
  );
}

export function StatusBar({
  workspace,
  branch,
  connected,
  mcpCount,
  mcpConnected,
  busy,
  spinner,
  model,
  modelState,
  tokens,
  contextTokens,
  contextPct,
  elapsed,
  lastTurnMs,
  onOpenWorkspace,
}: {
  workspace: string;
  branch?: string | null;
  connected: boolean;
  mcpCount: number;
  /** How many of the configured MCP servers are actually connected. */
  mcpConnected?: number;
  busy: boolean;
  spinner?: string;
  model?: string;
  modelState?: "idle" | "pending" | "ready" | "error";
  tokens?: number;
  /** Tokens in the current context (last step's prompt size) + its % of the window. */
  contextTokens?: number;
  contextPct?: number;
  /** Seconds the current turn has been running (live clock while busy). */
  elapsed?: number;
  /** Duration of the last finished turn, shown when idle. */
  lastTurnMs?: number;
  onOpenWorkspace?: () => void;
}) {
  const { width } = useTerminalDimensions();
  const showHints = (width || 120) >= 110;
  const path = `${shortPath(workspace, 24)}${branch ? `:${branch}` : ""}`;
  const marker = modelState === "error" ? " !" : modelState === "pending" ? " …" : "";
  const tone = modelState === "error" ? colors.red : modelState === "pending" ? colors.yellow : colors.dim;
  const label = model ? (model.length > 24 ? `${model.slice(0, 23)}…` : model) : "auto";
  return (
    <box style={{ flexDirection: "row", justifyContent: "space-between", paddingLeft: 1, paddingRight: 1, height: 1, flexShrink: 0 }}>
      <box
        // Clicking the path opens the Working directory actions, like opencode.
        onMouseDown={() => onOpenWorkspace?.()}
        style={{ flexDirection: "row", flexShrink: 1, minWidth: 0 }}
      >
        <text content={path} fg={colors.dim} />
        <text content={`  ${connected ? "●" : "○"}`} fg={connected ? colors.green : colors.red} />
        {mcpCount ? (
          <text
            content={
              mcpConnected === undefined
                ? ` ${mcpCount} MCP`
                : mcpConnected > 0
                  ? ` ${mcpConnected} MCP`
                  : " MCP offline"
            }
            fg={mcpConnected === undefined || (mcpConnected ?? 0) > 0 ? colors.faint : colors.yellow}
          />
        ) : null}
        {busy ? (
          <text content={`  ${spinner ?? "⠋"} working${elapsed !== undefined ? ` ${elapsed}s` : ""}`} fg={colors.yellow} />
        ) : lastTurnMs !== undefined ? (
          <text content={`  ⏱ last ${formatElapsed(lastTurnMs)}`} fg={colors.faint} />
        ) : null}
      </box>
      <box style={{ flexDirection: "row", flexShrink: 0 }}>
        <text content={label} fg={tone} />
        <text content={marker} fg={tone} attributes={TextAttributes.BOLD} />
        {contextTokens !== undefined && contextPct !== undefined ? (
          <text
            content={` · ${formatTokens(contextTokens)} (${contextPct}%)`}
            fg={contextPct >= 90 ? colors.red : contextPct >= 70 ? colors.yellow : colors.dim}
          />
        ) : tokens ? (
          <text content={` · ${formatTokens(tokens)} tok`} fg={colors.dim} />
        ) : null}
        {showHints ? (
          <>
            <text content="   shift+tab " fg={colors.text} attributes={TextAttributes.BOLD} />
            <text content="agents   " fg={colors.dim} />
            <text content="ctrl+p " fg={colors.text} attributes={TextAttributes.BOLD} />
            <text content="commands" fg={colors.dim} />
          </>
        ) : null}
      </box>
    </box>
  );
}

/** Right-hand session panel (OpenCode-style): title, context usage, MCP servers. Hidden on narrow terminals or when the browser pane is open. */
function redactTitle(text: string): string {
  return text
    .replace(/\bBearer\s+\S+/gi, "Bearer •••")
    .replace(/\b(?:fgmc|fgp|sk|pk|ghp|gho|AKIA)[-_A-Za-z0-9]{8,}\b/g, "•••")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "•••");
}

/** OpenCode-style session tabs across the top: click a tab to resume that
 * session, click + for a fresh one. Titles are secret-redacted like the sidebar. */
export function SessionTabs({
  tabs,
  activeId,
  onSelect,
  onNew,
}: {
  tabs: { id: string; title: string }[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  const { width } = useTerminalDimensions();
  if ((width || 0) < 60 || !tabs.length) return null;
  return (
    <box
      style={{
        flexDirection: "row",
        flexShrink: 0,
        height: 2,
        border: ["bottom"],
        borderColor: colors.border,
        backgroundColor: colors.bg,
        paddingLeft: 1,
        paddingRight: 1,
        alignItems: "center",
      }}
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId || (tab.id === "__new__" && !activeId);
        const label = redactTitle(tab.title.trim() || "Session");
        const shown = label.length > 30 ? `${label.slice(0, 29)}…` : label;
        return (
          <box
            key={tab.id}
            style={{
              flexShrink: 0,
              marginRight: 1,
              paddingLeft: 1,
              paddingRight: 1,
              height: 1,
              backgroundColor: active ? colors.surfaceAlt : undefined,
              border: active ? ["bottom"] : undefined,
              borderColor: active ? colors.orange : undefined,
            }}
            onMouseDown={() => {
              if (tab.id !== "__new__") onSelect(tab.id);
            }}
          >
            <text
              content={shown}
              fg={active ? colors.text : colors.faint}
              attributes={active ? TextAttributes.BOLD : TextAttributes.NONE}
              wrapMode="none"
            />
          </box>
        );
      })}
      <box
        style={{ flexShrink: 0, paddingLeft: 1, paddingRight: 1, height: 1 }}
        onMouseDown={() => onNew()}
      >
        <text content="+" fg={colors.dim} attributes={TextAttributes.BOLD} wrapMode="none" />
      </box>
    </box>
  );
}

export function SessionSidebar({
  title,
  contextTokens,
  contextPct,
  sessionTokens,
  mcpServers,
}: {
  title?: string;
  contextTokens?: number;
  contextPct?: number;
  sessionTokens?: number;
  mcpServers: { name: string; connected: boolean }[];
}) {
  const { width } = useTerminalDimensions();
  if ((width || 0) < 120) return null;
  // Defense in depth for sessions saved before title sanitization existed:
  // never render bearer tokens / long secrets in the sidebar title.
  const safeTitle = title ? redactTitle(title) : title;
  return (
    <box
      style={{
        width: 38,
        flexShrink: 0,
        flexDirection: "column",
        border: ["left"],
        borderColor: colors.border,
        backgroundColor: colors.surface,
        paddingLeft: 2,
        paddingRight: 1,
        paddingTop: 1,
      }}
    >
      <text content={safeTitle?.trim() ? safeTitle : "FREECODE session"} fg={colors.text} attributes={TextAttributes.BOLD} wrapMode="word" style={{ flexShrink: 1 }} />
      <box style={{ height: 1 }} />
      <text content="Context" fg={colors.text} attributes={TextAttributes.BOLD} />
      <text content={contextTokens !== undefined ? `${contextTokens.toLocaleString("en-US")} tokens` : "—"} fg={colors.dim} />
      <text content={contextPct !== undefined ? `${contextPct}% used` : "—"} fg={contextPct !== undefined && contextPct >= 90 ? colors.red : contextPct !== undefined && contextPct >= 70 ? colors.yellow : colors.dim} />
      {sessionTokens ? <text content={`${formatTokens(sessionTokens)} tok this session`} fg={colors.faint} /> : null}
      <box style={{ height: 1 }} />
      <text content="MCP" fg={colors.text} attributes={TextAttributes.BOLD} />
      {mcpServers.length ? (
        mcpServers.map((server) => (
          <box key={server.name} style={{ flexDirection: "row" }}>
            <text content={server.connected ? "• " : "○ "} fg={server.connected ? colors.green : colors.red} />
            <text content={`${server.name} `} fg={colors.text} wrapMode="word" style={{ flexShrink: 1 }} />
            <text content={server.connected ? "Connected" : "Offline"} fg={colors.faint} />
          </box>
        ))
      ) : (
        <text content="none configured" fg={colors.faint} />
      )}
    </box>
  );
}

/* ---------------------------------------------------------------- overlays */

function fit(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

export function filterOverlayOptions(options: OverlayOption[], query: string): OverlayOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  return options.filter((option) => `${option.name} ${option.description} ${option.suffix ?? ""}`.toLowerCase().includes(q));
}

function Modal({
  title,
  width = 72,
  children,
}: {
  title: string;
  width?: number;
  children: React.ReactNode;
}) {
  const { width: terminalWidth, height: terminalHeight } = useTerminalDimensions();
  const boxWidth = Math.max(36, Math.min(width, terminalWidth - 4));
  return (
    <box
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <box
        style={{
          width: boxWidth,
          maxHeight: Math.max(8, terminalHeight - 4),
          backgroundColor: colors.surfaceAlt,
          border: true,
          borderColor: colors.border,
          paddingLeft: 2,
          paddingRight: 2,
          paddingTop: 1,
          paddingBottom: 1,
          flexDirection: "column",
        }}
      >
        <box style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 1 }}>
          <text content={title} fg={colors.text} attributes={TextAttributes.BOLD} />
          <text content="esc" fg={colors.faint} />
        </box>
        {children}
      </box>
    </box>
  );
}

function SelectRows({
  options,
  selected,
  current,
  multi = false,
  checked,
}: {
  options: OverlayOption[];
  selected: number;
  current?: string;
  multi?: boolean;
  checked?: Set<string>;
}) {
  if (!options.length) return <text content="no matches — type to search" fg={colors.dim} />;
  const start = Math.max(0, Math.min(selected - Math.floor(SELECT_WINDOW / 2), options.length - SELECT_WINDOW));
  const visible = options.slice(start, start + SELECT_WINDOW);
  return (
    <box style={{ flexDirection: "column" }}>
      {visible.map((option, offset) => {
        const index = start + offset;
        const active = index === selected;
        const isCurrent = current === option.value;
        const isChecked = multi && !!checked?.has(option.value);
        const showGroup = !!option.group && (index === 0 || options[index - 1]?.group !== option.group);
        return (
          <box key={option.value} style={{ flexDirection: "column" }}>
            {showGroup ? (
              <text content={option.group?.toUpperCase() ?? ""} fg={colors.orange} attributes={TextAttributes.BOLD} />
            ) : null}
            <box
              style={{
                flexDirection: "row",
                backgroundColor: active ? colors.orange : colors.surfaceAlt,
                paddingLeft: 1,
                paddingRight: 1,
              }}
            >
              {multi ? (
                <text
                  content={`${isChecked ? "[x]" : "[ ]"}${isCurrent ? "●" : " "} `}
                  fg={active ? "#2A2110" : isChecked ? colors.green : isCurrent ? colors.orange : colors.faint}
                />
              ) : (
                <text content={isCurrent ? "● " : "  "} fg={active ? "#2A2110" : colors.orange} />
              )}
              <text
                content={fit(option.name, option.description ? 18 : 26)}
                fg={active ? "#151722" : colors.text}
                attributes={isCurrent || active || isChecked ? TextAttributes.BOLD : TextAttributes.NONE}
                wrapMode="none"
              />
              {option.free ? <text content="free " fg={active ? "#3A2B16" : colors.green} wrapMode="none" /> : null}
              {option.description ? (
                <text
                  content={option.description}
                  fg={active ? "#3A2B16" : colors.dim}
                  wrapMode="none"
                  style={{ flexShrink: 1 }}
                />
              ) : null}
              {option.suffix || option.removable ? <box style={{ flexGrow: 1 }} /> : null}
              {option.suffix ? (
                <text content={option.suffix} fg={active ? "#3A2B16" : colors.faint} wrapMode="none" />
              ) : null}
              {removableIndicator(option)}
              {option.removable ? (
                <text content="del" fg={active ? colors.orange : colors.faint} wrapMode="none" attributes={TextAttributes.BOLD} />
              ) : null}
            </box>
          </box>
        );
      })}
      {options.length > SELECT_WINDOW ? (
        <text
          content={`${start > 0 ? "↑" : " "} ${options.length - start - visible.length > 0 ? "↓" : " "}  ${selected + 1}/${options.length}`}
          fg={colors.faint}
        />
      ) : null}
    </box>
  );
}

function DiffBody({ diff, untracked }: { diff: string; untracked: string[] }) {
  const lines = diff ? diff.split("\n") : [];
  return (
    <box style={{ flexDirection: "column" }}>
      {lines.map((line, index) => (
        <text key={`d-${index}`} content={line || " "} fg={line.startsWith("#") ? colors.dim : lineColor(line)} wrapMode="word" />
      ))}
      {!diff ? <text content="No tracked changes." fg={colors.dim} /> : null}
      {untracked.length ? (
        <box style={{ flexDirection: "column", marginTop: 1 }}>
          <text content="Untracked files" fg={colors.yellow} attributes={TextAttributes.BOLD} />
          {untracked.map((file) => (
            <text key={file} content={`+ ${file}`} fg={colors.dim} />
          ))}
        </box>
      ) : null}
      <box style={{ height: 1 }} />
    </box>
  );
}

export function OverlayView({
  overlay,
  selected,
  query,
  scrollRef,
  formIndex = 0,
  formValues = {},
  onPaste,
  freeOnly = false,
  checked,
}: {
  overlay: Overlay;
  selected: number;
  query: string;
  scrollRef?: RefObject<ScrollBoxRenderable | null>;
  formIndex?: number;
  formValues?: Record<string, string>;
  onPaste?: (text: string) => void;
  freeOnly?: boolean;
  checked?: Set<string>;
}) {
  if (overlay.kind === "select" || overlay.kind === "theme") {
    const options = visibleOverlayOptions(overlay, query, freeOnly);
    const isTheme = overlay.kind === "theme";
    const multi = overlay.kind === "select" && overlay.multi === true;
    const checkedCount = multi && checked ? [...checked].filter((value) => overlay.options.some((option) => option.value === value)).length : 0;
    const hints = [
      "↑↓ navigate",
      "enter select",
      multi ? "space tick" : null,
      multi ? (checkedCount ? `ctrl+d delete ${checkedCount}` : "ctrl+d delete") : null,
      multi ? "ctrl+a connect" : null,
      multi ? "ctrl+u hidden" : null,
      freeOnly ? "ctrl+f show all" : null,
      "esc close",
    ].filter(Boolean);
    return (
      <Modal title={overlay.title} width={isTheme ? 52 : 72}>
        <box style={{ flexDirection: "row", marginBottom: 1 }}>
          <text content="▌ " fg={colors.orange} />
          <text content={query || "Search"} fg={query ? colors.text : colors.faint} />
        </box>
        <SelectRows
          options={options}
          selected={Math.max(0, Math.min(selected, options.length - 1))}
          current={isTheme ? overlay.current : undefined}
          multi={multi}
          checked={checked}
        />
        <box style={{ height: 1 }} />
        <text content={overlay.footer || (isTheme ? "↑↓ preview · enter apply · esc cancel" : hints.join(" · "))} fg={colors.faint} />
      </Modal>
    );
  }

  if (overlay.kind === "form") {
    const windowSize = 5;
    const total = overlay.fields.length;
    const start = Math.max(0, Math.min(formIndex - Math.floor(windowSize / 2), total - windowSize));
    const visible = overlay.fields.slice(start, start + windowSize);
    return (
      <Modal title={overlay.title} width={72}>
        {overlay.description ? (
          <text content={overlay.description} fg={colors.dim} wrapMode="word" />
        ) : null}
        <box style={{ height: 1 }} />
        {visible.map((field, offset) => {
          const index = start + offset;
          const active = index === formIndex;
          const value = formValues[field.key] ?? "";
          const toggle = field.kind === "toggle";
          const enabled = value === "true";
          const shown = field.secret && value ? "•".repeat(Math.min(value.length, 48)) : value;
          return (
            <box key={field.key} style={{ flexDirection: "column", marginBottom: 1 }}>
              <text
                content={field.label}
                fg={active ? colors.orange : colors.dim}
                attributes={active ? TextAttributes.BOLD : TextAttributes.NONE}
              />
              <box style={{ flexDirection: "row" }}>
                <text content={active ? "▌ " : "  "} fg={colors.orange} />
                {toggle ? (
                  <text
                    content={enabled ? "[x] Enabled" : "[ ] Disabled"}
                    fg={enabled ? colors.green : colors.faint}
                    attributes={enabled ? TextAttributes.BOLD : TextAttributes.NONE}
                  />
                ) : (
                  <text
                    content={shown || field.placeholder || " "}
                    fg={shown ? colors.text : colors.faint}
                    wrapMode="none"
                    style={{ flexShrink: 1 }}
                    onPaste={active ? (event: PasteEvent) => { event.preventDefault(); event.stopPropagation(); void onPaste?.(decodePasteBytes(event.bytes)); } : undefined}
                  />
                )}
                {field.kind === "select" && active ? <text content="   ‹ enter ›" fg={colors.faint} /> : null}
              </box>
              {field.hint && active ? <text content={field.hint} fg={colors.faint} wrapMode="word" /> : null}
            </box>
          );
        })}
        {total > windowSize ? (
          <text content={`${start > 0 ? "↑" : " "} ${start + windowSize < total ? "↓" : " "}  ${formIndex + 1}/${total}`} fg={colors.faint} />
        ) : null}
        <text content={overlay.footer || "tab next · enter next/save · esc cancel"} fg={colors.faint} />
      </Modal>
    );
  }

  if (overlay.kind === "prompt") {
    const shown = overlay.masked ? "•".repeat(Math.min(query.length, 64)) : query;
    return (
      <Modal title={overlay.title} width={60}>
        <text content={overlay.label} fg={colors.dim} wrapMode="word" />
        <box style={{ flexDirection: "row", marginTop: 1 }}>
          <text content="▌ " fg={colors.orange} />
          <text content={shown || " "} fg={colors.text} wrapMode="none" />
        </box>
        {overlay.hint ? <text content={overlay.hint} fg={colors.faint} wrapMode="word" /> : null}
        <box style={{ height: 1 }} />
        <text content={overlay.footer || "enter submit · esc cancel"} fg={colors.faint} />
      </Modal>
    );
  }

  if (overlay.kind === "activity") {
    const height = Math.min(Math.max(6, overlay.items.length * 4), 22);
    return (
      <Modal title={overlay.title} width={96}>
        <scrollbox ref={scrollRef} style={{ height, flexShrink: 0 }} focused={false} stickyScroll stickyStart="bottom">
          <box style={{ flexDirection: "column" }}>
            {overlay.items.length ? (
              overlay.items.map((item, index) => (
                <box key={`${item.name}-${index}`} style={{ flexDirection: "column", marginBottom: 1 }}>
                  <box style={{ flexDirection: "row" }}>
                    <text
                      content="⟨ "
                      fg={item.status === "running" ? colors.yellow : colors.blue}
                      attributes={TextAttributes.BOLD}
                    />
                    <box
                      style={{
                        backgroundColor: item.status === "running" ? colors.yellow : colors.blue,
                        paddingLeft: 1,
                        paddingRight: 1,
                      }}
                    >
                      <text content={item.name} fg="#151722" attributes={TextAttributes.BOLD} />
                    </box>
                    {item.target ? (
                      <text content={` ${item.target}`} fg={colors.dim} wrapMode="word" style={{ flexShrink: 1 }} />
                    ) : null}
                    {item.status === "running" ? <text content="  running…" fg={colors.faint} /> : null}
                  </box>
                  {item.args ? <text content={item.args} fg={colors.faint} wrapMode="word" /> : null}
                  {item.diffs?.map((diff, diffIndex) => <DiffBlock key={`${diff.path}-${diffIndex}`} diff={diff} />)}
                  {item.output ? <OutputLines output={item.output} /> : null}
                </box>
              ))
            ) : (
              <text content="no tool calls in this turn yet" fg={colors.dim} />
            )}
          </box>
        </scrollbox>
        <text content="↑↓ scroll · esc close" fg={colors.faint} />
      </Modal>
    );
  }

  if (overlay.kind === "diff") {
    return (
      <Modal title={overlay.title} width={92}>
        <text content={overlay.stat || "(clean working tree)"} fg={colors.dim} wrapMode="word" />
        <box style={{ height: 1 }} />
        <scrollbox
          ref={scrollRef}
          style={{
            height: Math.min(Math.max(3, overlay.diff.split("\n").length + overlay.untracked.length + 2), 16),
            flexShrink: 0,
          }}
          focused={false}
          stickyScroll
          stickyStart="top"
        >
          <DiffBody diff={overlay.diff} untracked={overlay.untracked} />
        </scrollbox>
        <text content="↑↓ scroll · esc close" fg={colors.faint} />
      </Modal>
    );
  }

  return (
    <Modal title={overlay.title} width={84}>
      <scrollbox
        ref={scrollRef}
        style={{ height: Math.min(Math.max(1, overlay.lines.length), 16), flexShrink: 0 }}
        focused={false}
        stickyScroll
        stickyStart="top"
      >
        <box style={{ flexDirection: "column" }}>
          {overlay.lines.map((line, index) => (
            <text key={`o-${index}`} content={line || " "} fg={line.startsWith("#") ? colors.orange : colors.text} wrapMode="word" />
          ))}
        </box>
      </scrollbox>
      <text content={overlay.footer || "↑↓ scroll · esc close"} fg={colors.faint} />
    </Modal>
  );
}

export function helpLines(): string[] {
  return [
    `# FREECODE ${VERSION} — commands`,
    ...COMMANDS.map((command) => `${command.name.padEnd(14)} ${command.description}`),
    "",
    "# Keys",
    ...KEYS_HELP,
    "",
    "# Web automation",
    "Describe a web task in plain language. The agent drives its own persistent browser through browser-use (local, free).",
    "The FREECODE browser pane sits right of the chat and mirrors that same Chrome: /agent-browser shows it, ctrl+o focuses it.",
    "The browser sub-agent (browser_agent) finishes a whole web job in one call with its own small context — that is the fast path.",
    "spawn_agents fans independent work out to up to 10 read-only sub-agents in parallel (one per file/area/question), each able to nest one level of up to 4 children (24-agent cap per turn), and merges their reports.",
    "Recreating a site means studying it: open it in the pane, read the rendered DOM, inspect screenshots and computed styles, then build original code. clone_site is only for an offline archive the user explicitly asks for.",
    "Pane size follows your browser when you use your own Chrome; /agent-browser width half|wide|full and zoom auto|fit|natural change it, ctrl+b or ✂ cuts it to a strip.",
    "Browse view (the default) is Browsh-style: the real page characters snapped onto the cell grid, so layout and colours survive and the text stays sharp.",
    "Text view reflows the page into one readable column with numbered form fields: alt+N focuses a field, Enter activates the focused link/button.",
    "Image view streams live frames but is only sharp on a kitty/sixel terminal; /agent-browser browse|text|image switches.",
    "Progress and elapsed time stream into the terminal while it works.",
    "Long work runs in the background: bash {background:true} starts servers, fuzzers and scans, jobs {action:\"log\"} reads them, jobs {action:\"kill\"} stops them.",
    "Skills: every bundled playbook (image-generation, ctf, pentest, reverse-engineering, web-clone, heavy-projects and more) is auto-installed for every workspace; /skills lists them and /skill <name> loads one.",
    "Pentesting: /pentest switches to the Pentest agent (full power, sudo auto-approved) and loads the pentest skill; /pentest tools inventories nmap, Metasploit, sqlmap, ffuf, hydra, hashcat, aircrack-ng, impacket and other Parrot/Kali tools installed on this machine. Destructive system commands stay blocked.",
    "MCP servers: /mcp add <name> <url> [token] connects a remote MCP instantly (token stored in a separate 0600 file); /mcp add <name> <command> [args...] adds a local one. The agent uses the mcp tool the same way — one call to add, verify and connect, tools live on the next step, /mcps + sidebar refresh immediately.",
    "Attachments: paste or drag any file path (spaces may arrive escaped as \\ ), or use /attach <path>; images go to vision models, text files are read into the message, binaries stay as a path. esc clears, ctrl+x removes the last.",
    "While the agent works, the ∴ line counts the real commands, edits, thoughts, reads and other tools in this turn; click it to open every tool call with its args, output and diffs.",
    "Login, OTP, CAPTCHA, payment and personal choices pause for you: sign in inside the pane, then press y to continue.",
    "chrome-devtools MCP is research-only; /agent-browser (pane) and /browser (process) control the agent browser.",
    "",
    "# Repositories",
    "Give the agent a repo path or GitHub URL. It calls repo_setup to read manifests and install dependencies with one approval.",
    "",
    "# Approval",
    "Once approved, the same tool is remembered in the permissions file.",
    "",
    "# Skills",
    "All bundled skills are installed automatically under ~/.config/freecode/coding/skills/. Drop",
    "SKILL.md files in .agents/skills/<name>/ or ~/.config/freecode/coding/skills/<name>/ and load",
    "them with /skills or /skill <name>. The agent can install skills by writing the file itself; they appear in /mcps and /skills immediately.",
    "",
    "# Updates",
    "Run /update to pull the latest FREECODE (git checkout) or upgrade the npm/bun package.",
    "The command also refreshes bundled skills; restart FREECODE after an update.",
  ];
}
