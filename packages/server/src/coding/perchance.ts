import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pythonBinary } from "./shell";

/**
 * Perchance image generation (https://perchance.org/api-gen backend).
 *
 * Two backends, zero LLM tokens for pixels:
 * 1. Primary: the vendored perchance-api repo (python/perchance-api/) —
 *    a local FastAPI server driving the real generator page with a persistent
 *    off-screen Chrome (perchancy + DrissionPage, 106 page style presets).
 *    Deps auto-install into a private venv on first use (like browser-use).
 * 2. Fallback: the embed-iframe Playwright harness (python/perchance_gen.py).
 *
 * Styles: deterministic maps. The repo backend takes its own preset names;
 * the embed backend takes prompt suffixes appended here for free.
 */

export type PerchanceJob = {
  /** Raw prompt as the model wrote it (no style suffix pre-applied). */
  prompt: string;
  out: string;
  seed?: number;
  negativePrompt?: string;
  resolution: string;
  /** My style name (anime, 3d, …); inferred from the prompt when omitted. */
  style?: string;
};

export type PerchanceResult = {
  ok: boolean;
  out: string;
  seed?: number;
  bytes?: number;
  via?: "perchance-api" | "embed";
  error?: string;
};

const EMBED_SCRIPT = join(import.meta.dir, "../../python/perchance_gen.py");
const REPO_DIR = join(import.meta.dir, "../../python/perchance-api");
const REPO_PORT = Number(process.env.TUISEARCH_PERCHANCE_REPO_PORT || "8000");
const REPO_BASE = `http://127.0.0.1:${REPO_PORT}`;

/** api-gen style recipes: appended to the prompt for the embed backend, zero tokens. */
export const PERCHANCE_STYLES: Record<string, { suffix: string; negative?: string }> = {
  none: { suffix: "" },
  anime: {
    suffix: ", vibrant anime style, studio anime key visual, clean line art, rich cel shading, detailed background art",
    negative: "photorealistic, 3d render, blurry, lowres",
  },
  "3d": {
    suffix: ", polished 3D render, Pixar-style animation still, soft cinematic lighting, octane render, ultra detailed",
    negative: "2d flat, sketch, pixelated",
  },
  photorealistic: {
    suffix: ", photorealistic photograph, natural lighting, shot on 85mm lens, ultra detailed, 8k",
    negative: "anime, cartoon, illustration, painting",
  },
  cinematic: {
    suffix: ", cinematic film still, dramatic lighting, shallow depth of field, anamorphic, film grain",
    negative: "flat lighting, cartoon",
  },
  pixel: {
    suffix: ", detailed pixel art, 16-bit retro game style, crisp pixels",
    negative: "smooth gradients, photo",
  },
  oil: {
    suffix: ", classical oil painting on canvas, visible brushstrokes, rich texture, museum quality",
    negative: "digital art, photo",
  },
  watercolor: {
    suffix: ", soft watercolor painting, paper texture, delicate washes of color",
    negative: "photo, sharp digital edges",
  },
  comic: {
    suffix: ", bold comic book art, halftone dots, ink outlines, dramatic shading",
    negative: "photorealistic, soft 3d",
  },
  fantasy: {
    suffix: ", epic fantasy digital painting, magical atmosphere, intricate details, trending on artstation",
    negative: "modern photo, mundane",
  },
  "sci-fi": {
    suffix: ", science fiction concept art, futuristic, dramatic rim lighting, ultra detailed",
    negative: "vintage, medieval",
  },
  cyberpunk: {
    suffix: ", cyberpunk neon aesthetic, rain-slick streets, magenta and cyan glow, cinematic",
    negative: "pastel, daylight",
  },
  minimalist: {
    suffix: ", minimalist flat illustration, simple geometric shapes, limited elegant color palette, lots of negative space",
    negative: "busy, detailed texture, cluttered",
  },
  logo: {
    suffix: ", minimal modern logo mark, flat vector style, bold simple silhouette, centered on plain solid background, no text",
    negative: "photorealistic, detailed background, text, letters, watermark",
  },
  background: {
    suffix: ", seamless atmospheric background art, wide establishing view, no characters, rich environmental detail, soft depth",
    negative: "close-up portrait, text, watermark",
  },
};

/** Pick a style: explicit name wins, else infer from prompt keywords. */
export function inferStyle(prompt: string, requested?: string): { name: string; suffix: string; negative?: string } {
  const want = (requested ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (want && PERCHANCE_STYLES[want]) return { name: want, ...PERCHANCE_STYLES[want] };
  if (want === "3d-render" || want === "3d-disney" || want === "render") return { name: "3d", ...PERCHANCE_STYLES["3d"] };
  if (want === "pixel-art" || want === "pixelart") return { name: "pixel", ...PERCHANCE_STYLES.pixel };
  const p = prompt.toLowerCase();
  const rules: [RegExp, string][] = [
    [/\b(logo|icon|emblem|brand mark)\b/, "logo"],
    [/\b(background|backdrop|wallpaper|hero image)\b/, "background"],
    [/\banime\b|\bmanga\b/, "anime"],
    [/\b3d\b|pixar|octane|render\b/, "3d"],
    [/\bpixel art\b|\b16-?bit\b/, "pixel"],
    [/\boil painting\b/, "oil"],
    [/\bwatercolor\b/, "watercolor"],
    [/\bcomic\b/, "comic"],
    [/\bcyberpunk\b|\bneon\b/, "cyberpunk"],
    [/\bsci-?fi\b|futuristic|spaceship/, "sci-fi"],
    [/\bfantasy\b|magical|dragon/, "fantasy"],
    [/\bphotoreal|photograph|realistic photo\b/, "photorealistic"],
    [/\bcinematic\b|film still/, "cinematic"],
    [/\bminimalist\b|\bflat illustration\b/, "minimalist"],
  ];
  for (const [re, name] of rules) {
    if (re.test(p)) return { name, ...PERCHANCE_STYLES[name] };
  }
  return { name: "none", suffix: "" };
}

/** Apply style suffix + merge negative prompts (embed backend). */
export function styledPrompt(prompt: string, style: string | undefined, negativePrompt?: string): { prompt: string; negativePrompt: string; styleName: string } {
  const styleInfo = inferStyle(prompt, style);
  const clean = prompt.trim().replace(/\s+/g, " ");
  const already = styleInfo.suffix && clean.toLowerCase().endsWith(styleInfo.suffix.trim().toLowerCase());
  const finalPrompt = already ? clean : clean + styleInfo.suffix;
  const negatives = [negativePrompt?.trim(), styleInfo.negative].filter(Boolean);
  return { prompt: finalPrompt, negativePrompt: negatives.join(", "), styleName: styleInfo.name };
}

/** My style name → the vendored perchance-api generator-page preset (all_styles.json). */
export const REPO_STYLES: Record<string, string> = {
  none: "𝗡𝗼 𝘀𝘁𝘆𝗹𝗲",
  anime: "Painted Anime Plus",
  "3d": "3D Disney Character",
  photorealistic: "Realistic images",
  cinematic: "Cinematic",
  pixel: "Pixel Art",
  oil: "Oil Painting",
  watercolor: "Watercolor",
  comic: "Vintage Comic",
  fantasy: "Fantasy Painting",
  "sci-fi": "Concept Art",
  cyberpunk: "Concept Art",
  minimalist: "Flat Illustration",
  logo: "Flat Style Logo",
  background: "𝗡𝗼 𝘀𝘁𝘆𝗹𝗲",
};

export function repoStyleFor(styleName: string): string {
  return REPO_STYLES[styleName.trim().toLowerCase()] ?? "𝗡𝗼 𝘀𝘁𝘆𝗹𝗲";
}

const SHAPES: Record<string, string> = {
  landscape: "768x512",
  wide: "768x512",
  portrait: "512x768",
  vertical: "512x768",
  square: "768x768",
  "768x512": "768x512",
  "512x768": "512x768",
  "768x768": "768x768",
  "512x512": "512x512",
};

export function resolveResolution(shape?: string): string {
  const key = (shape ?? "").trim().toLowerCase();
  return SHAPES[key] ?? (key === "landscape" ? SHAPES.landscape : SHAPES.square);
}

// ---------------------------------------------------------------------------
// Python discovery (probe imports; auto-install perchance-api deps into a venv)
// ---------------------------------------------------------------------------

const VENV_DIR =
  process.env.FREECODE_PERCHANCE_VENV ||
  process.env.TUISEARCH_PERCHANCE_VENV ||
  join(homedir(), ".config", "freecode", "coding", "perchance-venv");
const venvPython = (): string =>
  join(VENV_DIR, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

function pythonCandidates(): string[] {
  const raw = [
    process.env.TUISEARCH_PERCHANCE_PYTHON || "",
    pythonBinary(),
    "python3",
    "python",
    venvPython(),
    join(homedir(), ".config", "freecode", "coding", "browser-use-venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"),
  ];
  return raw.filter((c, i, arr) => !!c && arr.indexOf(c) === i);
}

const importCache = new Map<string, boolean>();
async function pythonCanImport(python: string, modules: string[]): Promise<boolean> {
  const key = `${python}\u0000${modules.join(",")}`;
  const hit = importCache.get(key);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    const code = `import ${modules.join(", ")}; print("ok")`;
    const proc = Bun.spawn([python, "-c", code], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    ok = exit === 0 && out.includes("ok");
  } catch {
    ok = false;
  }
  importCache.set(key, ok);
  return ok;
}

async function runQuiet(argv: string[], timeoutMs: number): Promise<boolean> {
  try {
    const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return code === 0;
  } catch {
    return false;
  }
}

/** Install the vendored perchance-api requirements into a private venv (once). */
async function ensureRepoVenv(): Promise<string | null> {
  if (process.env.TUISEARCH_PERCHANCE_NO_INSTALL === "1") return null;
  const py = venvPython();
  if (await pythonCanImport(py, ["perchancy", "DrissionPage", "fastapi"])) return py;
  const base = pythonBinary();
  if (!(await runQuiet([base, "-m", "venv", VENV_DIR], 180_000))) return null;
  const ok = await runQuiet(
    [py, "-m", "pip", "install", "--disable-pip-version-check", "-r", join(REPO_DIR, "requirements.txt")],
    900_000,
  );
  if (!ok) return null;
  importCache.delete(`${py}\u0000perchancy,DrissionPage,fastapi`);
  return (await pythonCanImport(py, ["perchancy", "DrissionPage", "fastapi"])) ? py : null;
}

let repoPythonPromise: Promise<string | null> | undefined;
function findRepoPython(): Promise<string | null> {
  repoPythonPromise ??= (async () => {
    for (const candidate of pythonCandidates()) {
      if (await pythonCanImport(candidate, ["perchancy", "DrissionPage", "fastapi"])) return candidate;
    }
    return ensureRepoVenv();
  })();
  return repoPythonPromise;
}

let embedPythonPromise: Promise<string | null> | undefined;
function findEmbedPython(): Promise<string | null> {
  embedPythonPromise ??= (async () => {
    for (const candidate of pythonCandidates()) {
      if (await pythonCanImport(candidate, ["playwright"])) return candidate;
    }
    return null;
  })();
  return embedPythonPromise;
}

// ---------------------------------------------------------------------------
// Vendored perchance-api server lifecycle (spawn once, reuse warm browser)
// ---------------------------------------------------------------------------

type RepoServerState = { proc: ReturnType<typeof Bun.spawn> | null; ready: Promise<boolean> };
let repoServer: RepoServerState | null = null;

async function repoHealth(timeoutMs = 3_000): Promise<{ ready?: boolean; error?: string | null } | null> {
  try {
    const res = await fetch(`${REPO_BASE}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as { ready?: boolean; error?: string | null };
  } catch {
    return null;
  }
}

function drain(stream: ReadableStream<Uint8Array> | null): void {
  if (!stream) return;
  void (async () => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // pipe closed when the server exits
    }
  })();
}

function ensureRepoServer(python: string): Promise<boolean> {
  if (repoServer) return repoServer.ready;
  const state: RepoServerState = { proc: null, ready: Promise.resolve(false) };
  repoServer = state;
  state.ready = (async (): Promise<boolean> => {
    // Reuse a perchance-api server already listening on the port (e.g. started by hand).
    let health = await repoHealth();
    if (!health) {
      const proc = Bun.spawn([python, "app.py"], {
        cwd: REPO_DIR,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PERCHANCE_API_PORT: String(REPO_PORT) },
      });
      state.proc = proc;
      // The warm server must not pin the event loop (one-shot scripts would
      // hang forever) nor outlive us as an orphan Chrome: unref + kill on exit.
      (proc as unknown as { unref?: () => void }).unref?.();
      process.once("exit", () => {
        try { proc.kill(); } catch { /* already gone */ }
      });
      drain(proc.stdout as ReadableStream<Uint8Array>);
      drain(proc.stderr as ReadableStream<Uint8Array>);
      void proc.exited.then(() => {
        if (repoServer === state) repoServer = null; // died: next call respawns
      });
    }
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      health = await repoHealth(2_000);
      if (health?.ready) return true;
      if (health?.error) return false;
      if (state.proc && state.proc.exitCode !== null) return false;
      await new Promise((r) => setTimeout(r, 1_500));
    }
    return false;
  })();
  void state.ready.then((ok) => {
    if (!ok && repoServer === state) repoServer = null; // failed start: next call retries
  });
  return state.ready;
}

async function generateViaRepo(job: PerchanceJob, timeoutMs: number, signal?: AbortSignal): Promise<PerchanceResult> {
  const styleName = inferStyle(job.prompt, job.style).name;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(`${REPO_BASE}/api/v1/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: job.prompt.trim(),
      negative_prompt: job.negativePrompt?.trim() || "",
      style: repoStyleFor(styleName),
      aspect_ratio: job.resolution,
      guidance_scale: 7,
      num_images: 1,
      response_format: "both",
    }),
    signal: combined,
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 240);
    throw new Error(`perchance-api HTTP ${res.status}: ${body || res.statusText}`);
  }
  const data = (await res.json()) as { images?: { url?: string; b64?: string; filename?: string }[] };
  const image = data.images?.[0];
  if (!image) throw new Error("perchance-api returned no images");
  let bytes: Buffer;
  if (image.url) {
    const imgRes = await fetch(image.url, { signal: AbortSignal.timeout(60_000) });
    if (!imgRes.ok) throw new Error(`perchance-api image download HTTP ${imgRes.status}`);
    bytes = Buffer.from(await imgRes.arrayBuffer());
  } else if (image.b64) {
    bytes = Buffer.from(image.b64, "base64");
  } else {
    throw new Error("perchance-api returned neither url nor b64");
  }
  await mkdir(dirname(job.out), { recursive: true });
  await writeFile(job.out, bytes);
  return { ok: true, out: job.out, bytes: bytes.length, via: "perchance-api" };
}

// ---------------------------------------------------------------------------
// Embed-iframe fallback (existing Playwright harness)
// ---------------------------------------------------------------------------

async function runEmbedJobs(
  python: string,
  jobs: PerchanceJob[],
  timeoutPerJobMs: number,
  signal?: AbortSignal,
): Promise<PerchanceResult[]> {
  const timeoutPerJob = Math.max(30, Math.min(Math.floor(timeoutPerJobMs / 1000), 600));
  const styled = jobs.map((job) => {
    const s = styledPrompt(job.prompt, job.style, job.negativePrompt);
    return { prompt: s.prompt, out: job.out, seed: job.seed, negativePrompt: s.negativePrompt || undefined, resolution: job.resolution };
  });
  const proc = Bun.spawn([python, "-u", EMBED_SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const kill = () => {
    try { proc.kill(); } catch { /* already exited */ }
  };
  const timer = setTimeout(kill, (timeoutPerJob * jobs.length + 60) * 1000);
  if (signal) {
    if (signal.aborted) kill();
    else signal.addEventListener("abort", kill, { once: true });
  }
  try {
    const stdin = proc.stdin as { write: (s: string) => void; end: () => void };
    stdin.write(JSON.stringify({ jobs: styled, timeoutPerJob }));
    stdin.end();
    const [out, errB, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      const detail = errB.trim().split("\n").filter(Boolean).slice(-3).join(" | ").slice(0, 400);
      return jobs.map((job) => ({
        ok: false,
        out: job.out,
        error: `Perchance embed generator crashed (exit ${code})${detail ? `: ${detail}` : ""}`,
      }));
    }
    const parsed = JSON.parse(out.trim().split("\n").pop() || "{}") as { results?: PerchanceResult[] };
    if (!Array.isArray(parsed.results) || parsed.results.length !== jobs.length) {
      return jobs.map((job) => ({ ok: false, out: job.out, error: "Perchance embed generator returned no result" }));
    }
    return parsed.results.map((r) => ({ ...r, via: "embed" as const }));
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Public entry: repo backend first, embed harness per-job fallback
// ---------------------------------------------------------------------------

export async function generatePerchanceImages(
  jobs: PerchanceJob[],
  options: { timeoutPerJobMs?: number; signal?: AbortSignal } = {},
): Promise<PerchanceResult[]> {
  const timeoutPerJobMs = Math.max(30_000, Math.min(options.timeoutPerJobMs ?? 150_000, 600_000));
  const results: (PerchanceResult | undefined)[] = jobs.map(() => undefined);
  const repoErrors = new Map<number, string>();

  // 1) Vendored perchance-api (real generator page, persistent warm Chrome).
  const repoPython = await findRepoPython().catch(() => null);
  if (repoPython) {
    const up = await ensureRepoServer(repoPython).catch(() => false);
    if (up) {
      for (let i = 0; i < jobs.length; i++) {
        if (options.signal?.aborted) break;
        try {
          results[i] = await generateViaRepo(jobs[i], timeoutPerJobMs, options.signal);
        } catch (err) {
          repoErrors.set(i, (err as Error).message);
        }
      }
    } else {
      for (let i = 0; i < jobs.length; i++) repoErrors.set(i, "perchance-api server did not become ready (check Chrome is installed; see packages/server/python/perchance-api/README.md)");
    }
  }

  // 2) Embed-iframe fallback for anything the repo backend could not do.
  const pending = jobs.map((_, i) => i).filter((i) => !results[i]);
  if (pending.length) {
    const embedPython = await findEmbedPython().catch(() => null);
    if (embedPython) {
      const embedResults = await runEmbedJobs(
        embedPython,
        pending.map((i) => jobs[i]),
        timeoutPerJobMs,
        options.signal,
      ).catch((err) => pending.map((i) => ({ ok: false, out: jobs[i].out, error: (err as Error).message })));
      embedResults.forEach((r, k) => {
        const i = pending[k];
        results[i] = r.ok
          ? r
          : { ...r, error: [repoErrors.get(i) ? `perchance-api: ${repoErrors.get(i)}` : "", r.error].filter(Boolean).join("; embed: ").slice(0, 600) };
      });
    }
  }

  const installHint =
    "No image backend available: install the perchance-api deps with `python3 -m pip install -r packages/server/python/perchance-api/requirements.txt` (uses your system Chrome; FREECODE also auto-installs them into ~/.config/freecode/coding/perchance-venv on first use), or `python3 -m pip install playwright` for the embed fallback. Manual fallback: https://perchance.org/api-gen";
  return jobs.map((job, i) => {
    const r = results[i];
    if (r) return r;
    const repoErr = repoErrors.get(i);
    return { ok: false, out: job.out, error: repoErr ? `perchance-api: ${repoErr}` : installHint };
  });
}
