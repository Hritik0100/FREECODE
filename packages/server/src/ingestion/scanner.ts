import { config } from "../config";
import { stat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

export type ScannedFile = {
  path: string;
  name: string;
  type: string;
  size: number;
  mtime: Date;
};

export type ScanResult = {
  files: ScannedFile[];
  skipped: number;
};

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".venv", "__pycache__", ".freecode", ".tuisearch",
  "vendor", "Pods", "bundle", ".bundle", "target", "out", ".next", ".nuxt",
  ".gradle", ".idea", "DerivedData", "xcuserdata",
]);

const KNOWN_EXTENSIONLESS: Record<string, string> = {
  podfile: "config",
  dockerfile: "config",
  makefile: "config",
  gemfile: "config",
  rakefile: "config",
  fastfile: "config",
  appfile: "config",
  matchfile: "config",
  cartfile: "config",
  "podfile.lock": "config",
  "package.swift": "config",
  readme: "markdown",
  license: "text",
  changelog: "text",
};

export function fileTypeOf(name: string): string {
  const lower = name.toLowerCase();
  if (KNOWN_EXTENSIONLESS[lower]) return KNOWN_EXTENSIONLESS[lower];
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "unknown";
  const ext = name.slice(dot + 1).toLowerCase();
  switch (ext) {
    case "pdf": return "pdf";
    case "docx": return "docx";
    case "txt": return "txt";
    case "md": case "mdx": return "markdown";
    case "csv": case "tsv": return "csv";
    case "json": case "jsonl": return "json";
    case "py": case "ts": case "tsx": case "js": case "jsx": case "go": case "rs": case "java": case "c": case "cpp": case "h": case "sh": case "rb": case "sql": case "swift": case "m": case "kt": case "dart": case "scala": case "php": case "cs": case "fs": case "vue": case "svelte": case "kt": return "code";
    case "log": return "log";
    case "yaml": case "yml": case "toml": case "conf": case "ini": case "cfg": return "config";
    case "plist": case "pbxproj": case "gradle": case "properties": return "config";
    default: if (ext.length <= 5) return "text"; return "unknown";
  }
}

type IgnorePattern = { base: string; pattern: string; negated: boolean; dirOnly: boolean };

function parseGitignore(content: string, base: string): IgnorePattern[] {
  const out: IgnorePattern[] = [];
  for (let raw of content.split(/\n/)) {
    // strip trailing whitespace (not escaped)
    raw = raw.replace(/[ \t]+$/, "");
    if (!raw || raw.startsWith("#")) continue;
    let negated = false;
    let line = raw;
    if (line.startsWith("!")) { negated = true; line = line.slice(1); }
    let dirOnly = false;
    if (line.endsWith("/")) { dirOnly = true; line = line.replace(/\/+$/, ""); }
    if (!line) continue;
    out.push({ base, pattern: line, negated, dirOnly });
  }
  return out;
}

function globToRegex(pat: string): RegExp {
  let re = "";
  let i = 0;
  while (i < pat.length) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") { re += "(?:.*/)?"; i += 3; continue; }
        re += ".*"; i += 2; continue;
      }
      re += "[^/]*";
      i++;
    } else if (c === "?") {
      re += "[^/]";
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      re += "\\" + c;
      i++;
    } else {
      re += c;
      i++;
    }
  }
  return new RegExp("^" + re + "$");
}

const regexCache = new Map<string, RegExp>();
function getRegex(pat: string): RegExp {
  let r = regexCache.get(pat);
  if (!r) { r = globToRegex(pat); regexCache.set(pat, r); }
  return r;
}

function matchesPattern(p: IgnorePattern, relPath: string, isDir: boolean): boolean {
  const base = p.base;
  let localRel: string | null;
  if (base === "") {
    localRel = relPath;
  } else {
    const prefix = base + "/";
    if (relPath === base) localRel = "";
    else if (relPath.startsWith(prefix)) localRel = relPath.slice(prefix.length);
    else return false;
  }
  if (localRel === null) return false;
  if (p.dirOnly && !isDir) return false;
  const pat = p.pattern;
  const anchored = pat.includes("/");
  const target = anchored ? localRel : (localRel.split("/").pop() ?? localRel);
  if (target === "") return false;
  // For directory patterns matched against a file path, also try full path
  let matched = getRegex(pat).test(target);
  if (!matched && !anchored) {
    // also allow matching any path segment sequence
    matched = getRegex(pat).test(localRel);
  }
  return matched;
}

function isIgnored(relPath: string, isDir: boolean, patterns: IgnorePattern[]): boolean {
  let ignored = false;
  for (const p of patterns) {
    if (matchesPattern(p, relPath, isDir)) {
      ignored = !p.negated;
    }
  }
  return ignored;
}

export async function scanDirectory(rootPath: string): Promise<ScanResult> {
  const out: ScannedFile[] = [];
  let skipped = 0;

  async function walk(dir: string, depth: number, relDir: string, patterns: IgnorePattern[]): Promise<void> {
    if (depth > 16) return;
    // read .gitignore at this level
    let localPatterns: IgnorePattern[] = [];
    try {
      const content = await readFile(path.join(dir, ".gitignore"), "utf8");
      localPatterns = parseGitignore(content, relDir);
    } catch {
      // no .gitignore
    }
    const combined = [...patterns, ...localPatterns];

    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>;
    try {
      entries = (await readdir(dir, { withFileTypes: true })) as unknown as Array<{
        name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean;
      }>;
    } catch {
      return;
    }

    for (const entry of entries) {
      const name = String(entry.name);
      const full = path.join(dir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;

      if (entry.isSymbolicLink()) { skipped++; continue; }

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) { skipped++; continue; }
        if (name.startsWith(".") && name !== ".") {
          // skip hidden dirs except allow walking into them? skip to avoid secrets
          skipped++;
          continue;
        }
        if (isIgnored(relPath, true, combined)) { skipped++; continue; }
        await walk(full, depth + 1, relPath, combined);
      } else if (entry.isFile()) {
        if (name.startsWith(".")) {
          // allow a few known dot-config files
          const allowedDot = new Set([".env.example", ".gitignore", ".editorconfig", ".babelrc", ".eslintrc", ".prettierrc"]);
          if (!allowedDot.has(name)) { skipped++; continue; }
        }
        const type = fileTypeOf(name);
        if (type === "unknown") { skipped++; continue; }
        let st;
        try {
          st = await stat(full);
        } catch {
          skipped++;
          continue;
        }
        if (st.size > config.maxFileSizeBytes) { skipped++; continue; }
        if (isIgnored(relPath, false, combined)) { skipped++; continue; }
        out.push({ path: full, name, type, size: st.size, mtime: st.mtime });
      }
    }
  }

  await walk(rootPath, 0, "", []);
  return { files: out, skipped };
}

export function fingerprint(content: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}
