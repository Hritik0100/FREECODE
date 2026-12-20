import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { skillsRoot, VERSION } from "./theme";

export type Skill = {
  name: string;
  description: string;
  path: string;
  source: "project" | "global";
};

function normalizeName(value: string): string {
  return value
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Minimal YAML frontmatter reader: only `name` and `description` are needed. */
export function parseFrontmatter(text: string): { name?: string; description?: string; body: string } {
  if (!text.startsWith("---")) return { body: text };
  const end = text.indexOf("\n---", 3);
  if (end < 0) return { body: text };
  const header = text.slice(3, end);
  const body = text.slice(end + 4).replace(/^\r?\n/, "");
  const fields: Record<string, string> = {};
  for (const line of header.split(/\r?\n/)) {
    const match = /^([A-Za-z_-]+):\s*(.*)$/.exec(line.trim());
    if (match) fields[match[1].toLowerCase()] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return { name: fields.name, description: fields.description, body };
}

function firstParagraph(text: string): string {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("---")) continue;
    return trimmed.replace(/^[-*]\s+/, "").slice(0, 160);
  }
  return "skill";
}

async function collect(root: string, source: Skill["source"]): Promise<Skill[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const skills: Skill[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    let file: string | null = null;
    if (entry.isDirectory()) {
      const candidate = join(path, "SKILL.md");
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile()) file = candidate;
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
      file = path;
    }
    if (!file) continue;
    const text = await readFile(file, "utf8").catch(() => "");
    if (!text.trim()) continue;
    const parsed = parseFrontmatter(text);
    const fallback = entry.isDirectory() ? entry.name : basename(entry.name, ".md");
    skills.push({
      name: normalizeName(parsed.name || fallback),
      description: parsed.description || firstParagraph(parsed.body),
      path: file,
      source,
    });
  }
  return skills;
}

/**
 * Skills live in `SKILL.md` files under:
 *   <workspace>/.agents/skills/<name>/SKILL.md
 *   <workspace>/.freecode/skills/<name>/SKILL.md
 *   ~/.config/freecode/coding/skills/<name>/SKILL.md
 * Project skills win over global ones with the same name.
 */
export async function loadSkills(workspace: string): Promise<Skill[]> {
  const groups: { root: string; source: Skill["source"] }[] = [
    { root: join(workspace, ".agents", "skills"), source: "project" },
    { root: join(workspace, ".freecode", "skills"), source: "project" },
    { root: join(workspace, ".tuisearch", "skills"), source: "project" },
    { root: skillsRoot, source: "global" },
  ];
  const all: Skill[] = [];
  for (const group of groups) all.push(...(await collect(group.root, group.source)));
  const seen = new Set<string>();
  return all
    .filter((skill) => {
      if (seen.has(skill.name)) return false;
      seen.add(skill.name);
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function readSkill(skill: Skill): Promise<string> {
  const text = await readFile(skill.path, "utf8");
  return parseFrontmatter(text).body.trim();
}

/** The skills that ship inside the FREECODE package. */
export function bundledSkillsRoot(): string {
  return join(import.meta.dir, "..", "..", "..", "..", ".agents", "skills");
}

/**
 * FREECODE ships with a full skill library (image generation, web cloning,
 * reverse engineering, CTF, reviews, …). Install/refresh all of them into the
 * global skills folder on startup so users never have to run /skill install.
 */
export async function ensureBundledSkills(): Promise<{ installed: number; root: string; names: string[] }> {
  const bundled = bundledSkillsRoot();
  const entries = await readdir(bundled, { withFileTypes: true }).catch(() => []);
  await mkdir(skillsRoot, { recursive: true });
  const marker = join(skillsRoot, ".bundled-version");
  const currentMarker = await readFile(marker, "utf8").catch(() => "");
  const refresh = currentMarker.trim() !== VERSION;
  const names: string[] = [];
  for (const entry of entries) {
    const src = join(bundled, entry.name);
    let isSkill = false;
    if (entry.isDirectory()) {
      const info = await stat(join(src, "SKILL.md")).catch(() => null);
      isSkill = !!info?.isFile();
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
      isSkill = true;
    }
    if (!isSkill) continue;
    const dest = join(skillsRoot, entry.name);
    if (entry.isDirectory()) {
      const existing = await stat(join(dest, "SKILL.md")).catch(() => null);
      if (!refresh && existing?.isFile()) {
        names.push(entry.name);
        continue;
      }
      await cp(src, dest, { recursive: true, force: true });
      names.push(entry.name);
    } else {
      const existing = await stat(join(skillsRoot, entry.name)).catch(() => null);
      if (!refresh && existing?.isFile()) {
        names.push(basename(entry.name, ".md"));
        continue;
      }
      await cp(src, join(skillsRoot, entry.name), { force: true });
      names.push(basename(entry.name, ".md"));
    }
  }
  await writeFile(marker, VERSION, "utf8").catch(() => undefined);
  return { installed: names.length, root: skillsRoot, names };
}

/**
 * Install a bundled playbook into the global skills folder so it is visible
 * (and usable) from every workspace, not just the repo it ships in.
 * Looks at the workspace first, then the skills that ship beside this TUI.
 */
export async function installBundledSkill(
  name: string,
  workspace: string,
): Promise<{ name: string; path: string }> {
  const normalized = normalizeName(name);
  if (!normalized) throw new Error("skill name is required");
  const repoSkills = bundledSkillsRoot();
  const candidates = [
    join(workspace, ".agents", "skills", normalized),
    join(workspace, ".freecode", "skills", normalized),
    join(workspace, ".tuisearch", "skills", normalized),
    join(repoSkills, normalized),
  ];
  let source: string | null = null;
  for (const candidate of candidates) {
    const info = await stat(join(candidate, "SKILL.md")).catch(() => null);
    if (info?.isFile()) {
      source = candidate;
      break;
    }
  }
  if (!source) {
    throw new Error(`no bundled skill named "${normalized}" — available playbooks: ${join(repoSkills)}`);
  }
  const target = join(skillsRoot, normalized);
  await mkdir(skillsRoot, { recursive: true });
  await cp(source, target, { recursive: true, force: true });
  const file = join(target, "SKILL.md");
  const parsed = parseFrontmatter(await readFile(file, "utf8"));
  return { name: normalizeName(parsed.name || normalized), path: file };
}
