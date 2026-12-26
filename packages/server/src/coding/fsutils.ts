import { open, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const IGNORED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".nuxt", ".cache",
  "vendor", ".venv", "venv", "__pycache__", ".turbo", ".svelte-kit", ".gradle", "target",
]);

export const IGNORED_FILES = new Set([".DS_Store", ".env", ".env.local", "pnpm-lock.yaml"]);

export type PathResult = { ok: true; absolute: string; relative: string } | { ok: false; error: string };

/** All file tools stay inside the workspace unless permissions explicitly allow leaving it. */
export function resolveWorkspacePath(input: string, workspace: string, workspaceOnly = true): PathResult {
  if (!input.trim()) return { ok: false, error: "path is required" };
  const root = resolve(workspace);
  const candidate = isAbsolute(input) ? resolve(input) : resolve(root, input);
  const rel = relative(root, candidate);
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (!inside && workspaceOnly) {
    return { ok: false, error: `path outside the workspace: ${input} (workspace: ${root})` };
  }
  return { ok: true, absolute: candidate, relative: inside ? rel || "." : relative(root, candidate) };
}

export function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Simple brace expansion, bounded so a hostile pattern cannot explode. */
export function expandBraces(pattern: string): string[] {
  const match = pattern.match(/^(.*?)\{([^{}]+)\}(.*)$/);
  if (!match) return [pattern];
  const [, before, body, after] = match;
  const choices = body.split(",");
  if (choices.length > 64) return [pattern];
  const out: string[] = [];
  for (const choice of choices) {
    for (const tail of expandBraces(before + choice + after)) out.push(tail);
    if (out.length > 200) break;
  }
  return out;
}

export function globToRegExp(pattern: string): RegExp {
  let normalized = toPosix(pattern).replace(/^\.\//, "");
  let prefix = "^";
  if (normalized.startsWith("**/")) {
    prefix += "(?:.*/)?";
    normalized = normalized.slice(3);
  }
  let out = prefix;
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === "*" && normalized[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = normalized.indexOf("]", i);
      if (end > i) {
        out += normalized.slice(i, end + 1);
        i = end;
      } else out += "\\[";
    } else out += escapeRegex(c);
  }
  return new RegExp(out + "$", "i");
}

export function globMatch(pattern: string, path: string): boolean {
  return expandBraces(pattern).some((p) => globToRegExp(p).test(toPosix(path)));
}

/** Compile a glob once and reuse it for many paths (grep/glob over whole trees). */
export function compileGlob(pattern: string): (path: string) => boolean {
  const regexes = expandBraces(pattern).map((p) => globToRegExp(p));
  return (path: string) => {
    const posix = toPosix(path);
    return regexes.some((r) => r.test(posix));
  };
}

export const DEFAULT_CODE_GLOB = "**/*.{ts,tsx,js,jsx,mjs,cjs,json,md,py,go,rs,java,css,scss,html,yml,yaml,sql,sh}";

export async function walkWorkspace(
  workspace: string,
  options: { maxFiles?: number; includeIgnored?: boolean } = {},
): Promise<string[]> {
  const root = resolve(workspace);
  const maxFiles = options.maxFiles ?? 20_000;
  const out: string[] = [];
  const queue: string[] = [root];

  // Index pointer instead of shift(): shift() is O(n) per call on long queues.
  for (let qi = 0; qi < queue.length && out.length < maxFiles; qi++) {
    const dir = queue[qi];
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!options.includeIgnored && IGNORED_DIRS.has(entry.name)) continue;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) queue.push(absolute);
      else if (entry.isFile()) {
        if (!options.includeIgnored && IGNORED_FILES.has(entry.name)) continue;
        out.push(toPosix(relative(root, absolute)));
      }
    }
  }
  return out.sort();
}

export async function readText(absolute: string, maxBytes = 200_000): Promise<string> {
  const info = await stat(absolute);
  if (!info.isFile()) throw new Error(`not a file: ${absolute}`);
  const handle = await open(absolute, "r");
  try {
    const size = Math.min(maxBytes, info.size);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buf, 0, size, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    return info.size > bytesRead ? text + `\n…[truncated: ${info.size - bytesRead} bytes omitted]` : text;
  } finally {
    await handle.close();
  }
}

export function numberLines(text: string, from = 1): string {
  const width = String(from + text.split("\n").length).length;
  return text
    .split("\n")
    .map((line, i) => `${String(from + i).padStart(width, " ")}\t${line}`)
    .join("\n");
}

export function truncateOutput(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + `\n…[output truncated at ${max} chars]` : text;
}

/** Compact prefix/suffix diff with +/- lines, similar to what coding agents show in the terminal. */
export function diffText(before: string, after: string, context = 2, maxLines = 120): string {
  const a = before ? before.replace(/\n$/, "").split("\n") : [];
  const b = after ? after.replace(/\n$/, "").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const removed = a.slice(start, endA + 1);
  const added = b.slice(start, endB + 1);
  if (!removed.length && !added.length) return "(unchanged)";
  const lines = [
    `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...a.slice(Math.max(0, start - context), start).map((l) => ` ${l}`),
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    ...a.slice(endA + 1, endA + 1 + context).map((l) => ` ${l}`),
  ];
  return lines.length > maxLines ? lines.slice(0, maxLines).join("\n") + `\n…[diff truncated]` : lines.join("\n");
}
