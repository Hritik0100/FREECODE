import { stat } from "node:fs/promises";
import { resolve } from "node:path";

export type DiffResult = {
  isGit: boolean;
  stat: string;
  diff: string;
  untracked: string[];
};

async function git(workspace: string, args: string[], timeoutMs = 10_000): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  } finally {
    clearTimeout(timer);
  }
}

const MAX_DIFF_CHARS = 120_000;

/** Working-tree diff plus untracked files. Read-only and bounded. */
export async function workspaceDiff(workspace: string): Promise<DiffResult> {
  const root = resolve(workspace);
  const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]).catch(() => null);
  if (!inside || inside.code !== 0 || inside.out.trim() !== "true") {
    return { isGit: false, stat: "", diff: "", untracked: [] };
  }

  const [stat, working, staged, untracked] = await Promise.all([
    git(root, ["diff", "--stat", "HEAD"]),
    git(root, ["diff", "--no-color", "--unified=3", "HEAD"]),
    git(root, ["diff", "--cached", "--no-color", "--unified=3"]),
    git(root, ["ls-files", "--others", "--exclude-standard"]),
  ]);

  const untrackedFiles = untracked.out.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 200);
  const diff = [working.out.trim(), staged.out.trim()].filter(Boolean).join("\n\n");

  return {
    isGit: true,
    stat: stat.out.trim(),
    diff: diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n…[diff truncated]` : diff,
    untracked: untrackedFiles,
  };
}

/** Current branch name, or null when the workspace is not a git repository. */
export async function workspaceBranch(workspace: string): Promise<string | null> {
  const root = resolve(workspace);
  const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]).catch(() => null);
  if (!inside || inside.code !== 0 || inside.out.trim() !== "true") return null;
  const branch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null);
  const name = branch?.out.trim();
  return name && name !== "HEAD" ? name : null;
}

/** Reveal the workspace in the OS file manager (never an editor). */
export async function revealWorkspace(workspace: string): Promise<{ command: string }> {
  const root = resolve(workspace);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`folder not found: ${root}`);
  if (process.platform === "darwin") {
    Bun.spawn(["open", root], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    return { command: `open ${root}` };
  }
  if (process.platform === "win32") {
    Bun.spawn(["cmd", "/c", "start", "", root], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    return { command: `start ${root}` };
  }
  Bun.spawn(["xdg-open", root], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  return { command: `xdg-open ${root}` };
}

/** Launch the user's editor for the workspace, falling back to the OS file manager. */
export async function openWorkspaceInEditor(workspace: string): Promise<{ command: string }> {
  const root = resolve(workspace);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`folder not found: ${root}`);

  const configured = [process.env.TUISEARCH_EDITOR, process.env.VISUAL, process.env.EDITOR]
    .map((value) => value?.trim())
    .filter((value): value is string => !!value);
  const candidates = [...configured, "code", "cursor", "zed", "subl"];

  for (const candidate of candidates) {
    const [bin, ...rest] = candidate.split(/\s+/);
    if (!Bun.which(bin)) continue;
    Bun.spawn([bin, ...rest, root], { cwd: root, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    return { command: `${candidate} ${root}` };
  }

  if (process.platform === "darwin") {
    Bun.spawn(["open", root], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    return { command: `open ${root}` };
  }
  if (process.platform === "win32") {
    Bun.spawn(["cmd", "/c", "start", "", root], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    return { command: `start ${root}` };
  }
  Bun.spawn(["xdg-open", root], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  return { command: `xdg-open ${root}` };
}
