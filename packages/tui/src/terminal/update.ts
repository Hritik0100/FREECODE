import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Path to the CLI launcher that owns the update logic. */
export function updateScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..", "..", "bin", "freecode.mjs");
}

/**
 * Run `freecode update [--check]` and capture its output.
 * The launcher handles both git checkouts (`git pull --ff-only`) and
 * npm/bun global installs (`npm install -g freecode@latest`).
 */
export async function runFreecodeUpdate(checkOnly = false): Promise<{ ok: boolean; output: string }> {
  const script = updateScriptPath();
  if (!existsSync(script)) {
    return { ok: false, output: `update script not found: ${script}` };
  }
  const args = [script, "update", ...(checkOnly ? ["--check"] : [])];
  return new Promise((resolvePromise) => {
    let output = "";
    let settled = false;
    const finish = (result: { ok: boolean; output: string }) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    const child = spawn(process.execPath, args, {
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > 24_000) output = output.slice(-24_000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error) => finish({ ok: false, output: `update failed: ${error.message}` }));
    child.on("close", (code) => {
      const text = output.trim();
      finish({
        ok: code === 0,
        output: text || (code === 0 ? "done" : `update exited with code ${code}`),
      });
    });
  });
}
