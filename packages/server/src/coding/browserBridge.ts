import { mkdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Thin JSON-line client for the local browser-use Python bridge.
 *
 * The bridge owns one persistent visible Chrome profile. It never uses
 * Browser Use Cloud or a gateway key: the LLM comes from FREECODE's own provider
 * configuration and is passed per task.
 */

const IS_WIN = process.platform === "win32";
const CONFIG_DIR = join(homedir(), ".config", "freecode", "coding");
const VENV_DIR = process.env.TUISEARCH_BROWSER_USE_VENV || join(CONFIG_DIR, "browser-use-venv");
const VENV_BIN = IS_WIN ? "Scripts" : "bin";
const PYTHON = process.env.TUISEARCH_BROWSER_USE_PYTHON || join(VENV_DIR, VENV_BIN, IS_WIN ? "python.exe" : "python");
const SCRIPT = process.env.TUISEARCH_BROWSER_USE_SCRIPT || join(import.meta.dir, "../../python/tuisearch_browser_bridge.py");
const PIN = "browser-use==1.0.9";

type BridgeEvent = { event: string; [key: string]: unknown };
type Pending = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let proc: ReturnType<typeof Bun.spawn> | null = null;
let starting: Promise<void> | null = null;
let nextId = 1;
let buffer = "";
let stderrTail = "";
const pending = new Map<number, Pending>();
const listeners = new Set<(event: BridgeEvent) => void>();

export function onBridgeEvent(listener: (event: BridgeEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function runCommand(argv: string[], timeoutMs = 180_000): Promise<string> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout as ReadableStream<Uint8Array>).text(),
      new Response(child.stderr as ReadableStream<Uint8Array>).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err.trim() || out.trim() || `${argv[0]} exited ${code}`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function hasSystemBrowser(): Promise<boolean> {
  const candidates = IS_WIN
    ? [
        join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env.LOCALAPPDATA || homedir(), "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env.ProgramFiles || "C:\\Program Files", "Chromium", "Application", "chrome.exe"),
      ]
    : [
        "/Applications/Google Chrome.app",
        "/Applications/Chromium.app",
        join(homedir(), "Applications", "Google Chrome.app"),
        join(homedir(), "Applications", "Chromium.app"),
      ];
  for (const path of candidates) {
    if (await exists(path)) return true;
  }
  for (const command of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "brave-browser", "microsoft-edge", "microsoft-edge-stable"]) {
    if (Bun.which(command)) return true;
  }
  return false;
}

async function ensureInstalled(): Promise<void> {
  let installed = false;
  try {
    const version = await runCommand([PYTHON, "-c", "import browser_use; print(browser_use.__version__)"], 15_000);
    installed = version.trim().length > 0;
  } catch {
    // Install the pinned open-source package into a private venv.
  }
  if (!installed) {
    // A broken/moved venv (e.g. from an old config migration) fails the import
    // check; rebuild it cleanly instead of trying to install over the wreckage.
    await rm(VENV_DIR, { recursive: true, force: true });
    await mkdir(VENV_DIR, { recursive: true });
    const candidates = [
      process.env.FREECODE_PYTHON || "",
      process.env.TUISEARCH_PYTHON || "",
      join(homedir(), ".local", "bin", "python3.11"),
      "python3.11",
      "python3.12",
      "python3",
      "python",
      "py",
    ];
    let base = "";
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        await runCommand(candidate === "py" ? [candidate, "-3", "--version"] : [candidate, "--version"], 10_000);
        base = candidate;
        break;
      } catch {
        // try the next interpreter
      }
    }
    if (!base) throw new Error(`Python 3.11+ is required for ${PIN}. Install Python and retry.`);
    const venvArgs = base === "py" ? [base, "-3", "-m", "venv", VENV_DIR] : [base, "-m", "venv", VENV_DIR];
    await runCommand(venvArgs, 120_000);
    await runCommand(
      [join(VENV_DIR, VENV_BIN, IS_WIN ? "pip.exe" : "pip"), "install", "--disable-pip-version-check", PIN],
      600_000,
    );
  }
  if (!(await hasSystemBrowser())) {
    try {
      await runCommand(
        [join(VENV_DIR, VENV_BIN, IS_WIN ? "browser-use.exe" : "browser-use"), "install"],
        900_000,
      );
    } catch {
      // `browser-use install` shells out to `uvx playwright`; on machines
      // without uv, install Playwright's Chromium directly into our venv.
      const pip = join(VENV_DIR, VENV_BIN, IS_WIN ? "pip.exe" : "pip");
      try {
        await runCommand([PYTHON, "-m", "playwright", "install", "chromium"], 900_000);
      } catch {
        await runCommand([pip, "install", "--disable-pip-version-check", "playwright"], 300_000);
        await runCommand([PYTHON, "-m", "playwright", "install", "chromium"], 900_000);
      }
    }
  }
}

/** Reject in-flight calls and kill a wedged bridge so the next call restarts it. */
function resetProcess(message: string): void {
  const current = proc;
  proc = null;
  buffer = "";
  if (current) {
    try {
      current.kill();
    } catch {
      // already gone
    }
  }
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(new Error(message));
  }
  pending.clear();
}

function readLoop(): void {
  const spawned = proc;
  if (!spawned) return;
  const reader = (spawned.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (msg.type === "event") {
            for (const listener of listeners) listener(msg as BridgeEvent);
          } else if (msg.type === "result" || msg.type === "task_result") {
            const id = Number(msg.id);
            const item = pending.get(id);
            if (!item) continue;
            pending.delete(id);
            clearTimeout(item.timer);
            if (msg.success === false) item.reject(new Error(String(msg.error || "browser bridge failed")));
            else item.resolve((msg.data as Record<string, unknown>) ?? {});
          }
        }
      }
    } catch (err) {
      if (proc === spawned) {
        for (const item of pending.values()) {
          clearTimeout(item.timer);
          item.reject(err instanceof Error ? err : new Error(String(err)));
        }
        pending.clear();
      }
    }
  })();
  void (async () => {
    try {
      const stream = spawned.stderr as ReadableStream<Uint8Array>;
      const stderrReader = stream.getReader();
      const stderrDecoder = new TextDecoder();
      while (true) {
        const { value, done } = await stderrReader.read();
        if (done) break;
        if (proc === spawned) {
          stderrTail = (stderrTail + stderrDecoder.decode(value, { stream: true })).slice(-4000);
        }
      }
    } catch {
      // ignore stderr drain errors
    }
  })();
  void spawned.exited.then((code) => {
    if (proc !== spawned) return;
    proc = null;
    const detail = stderrTail.trim().split("\n").slice(-3).join(" | ");
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(`browser bridge exited (${code})${detail ? `: ${detail}` : ""}`));
    }
    pending.clear();
  });
}

async function ensureProcess(): Promise<void> {
  if (proc) return;
  if (!starting) {
    starting = (async () => {
      await ensureInstalled();
      stderrTail = "";
      proc = Bun.spawn(
        [PYTHON, "-u", SCRIPT],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            BROWSER_USE_API_KEY: "",
            BROWSER_USE_AUTO_LOGIN: "false",
            BROWSER_USE_NO_UPDATE_CHECK: "1",
            ANONYMIZED_TELEMETRY: "false",
            PYTHONUNBUFFERED: "1",
          },
        },
      );
      readLoop();
      try {
        // First import of browser_use can be slow on fresh Linux/Windows installs.
        await bridgeCall("ping", {}, 60_000);
      } catch (err) {
        if (proc) {
          try {
            proc.kill();
          } catch {
            // already gone
          }
          proc = null;
        }
        throw err;
      }
    })().finally(() => {
      starting = null;
    });
  }
  await starting;
}

export async function bridgeCall(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  await ensureProcess();
  if (!proc) throw new Error("browser bridge is not running");
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`browser bridge timed out on ${method} after ${Math.round(timeoutMs / 1000)}s`));
      // A timed-out bridge may still be blocked on a dead CDP socket. Restart it
      // so the next call can reattach instead of queueing behind a wedged process.
      if (proc) resetProcess("browser bridge restarted after a timeout");
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    const stdin = proc?.stdin as
      | { write?: (text: string) => void; flush?: () => void; getWriter?: () => WritableStreamDefaultWriter<Uint8Array> }
      | undefined;
    if (!stdin) {
      pending.delete(id);
      clearTimeout(timer);
      reject(new Error("browser bridge stdin is unavailable"));
      return;
    }
    const line = JSON.stringify({ id, method, params }) + "\n";
    try {
      if (typeof stdin.write === "function") {
        stdin.write(line);
        stdin.flush?.();
      } else if (typeof stdin.getWriter === "function") {
        const writer = stdin.getWriter();
        void writer
          .write(new TextEncoder().encode(line))
          .then(() => writer.releaseLock())
          .catch((err) => {
            pending.delete(id);
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          });
      } else {
        throw new Error("browser bridge stdin has no writer");
      }
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function stopBridge(): Promise<void> {
  if (!proc) return;
  try {
    await bridgeCall("stop", {}, 30_000);
  } catch {
    // stop is best-effort
  }
  const current = proc;
  proc = null;
  current?.kill();
}

export const BROWSER_BACKEND = `browser-use ${PIN} (local)`;
