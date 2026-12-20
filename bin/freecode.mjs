#!/usr/bin/env node
/**
 * FREECODE launcher.
 *
 * npm installs this file as the `freecode` command. It finds a Bun runtime,
 * starts the coding API in the background, waits until it is healthy, then
 * hands the terminal to the TUI. The directory you run it from is the
 * workspace, just like opencode.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrateLegacyConfig } from "./migrate.mjs";

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const args = process.argv.slice(2);

/** First non-empty env var from a list (FREECODE_* preferred, legacy TUISEARCH_* accepted). */
function envAny(...names) {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return "";
}

function packageJson() {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return { version: "unknown" };
  }
}

const version = packageJson().version || "unknown";

function help() {
  console.log(`FREECODE ${version} — free terminal coding agent

Usage:
  freecode                start the agent in the current directory
  freecode serve          start only the API server
  freecode update         update FREECODE (git pull or npm/bun global install)
  freecode update --check check whether a newer version is available
  freecode doctor         show runtime, Bun and package paths
  freecode --version      print the version
  freecode --help         show this help

Environment:
  FREECODE_PORT               API port (default 4876; a free port is chosen if busy)
  FREECODE_API_URL            use an already-running API instead of starting one
  FREECODE_BUN                path to a specific Bun binary
  FREECODE_CODING_WORKSPACE   override the workspace directory
`);
}

function fail(message) {
  console.error(`\nfreecode: ${message}\n`);
  process.exit(1);
}

function commandWorks(command, commandArgs) {
  try {
    const result = spawnSync(command, commandArgs, {
      encoding: "utf8",
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** Explicit path → bundled Bun npm package → Bun on PATH. */
function resolveBun(verbose = false) {
  const explicit = envAny("FREECODE_BUN", "TUIRAG_BUN");
  if (explicit) {
    if (existsSync(explicit) && commandWorks(explicit, ["--version"])) return explicit;
    fail(`FREECODE_BUN points to ${explicit}, but it is not a working Bun binary`);
  }

  try {
    const bunPackage = require.resolve("bun/package.json");
    const binDir = join(dirname(bunPackage), "bin");
    // The npm bun package names the platform binary bun.exe on every OS
    // (it is a Mach-O/ELF file on macOS/Linux), so check both names.
    const names = isWin ? ["bun.exe", "bun"] : ["bun", "bun.exe"];
    for (const name of names) {
      const bundled = join(binDir, name);
      if (existsSync(bundled) && commandWorks(bundled, ["--version"])) {
        if (verbose) console.log(`bun: ${bundled} (bundled)`);
        return bundled;
      }
    }
  } catch {
    // optional dependency was not installed; fall back to PATH
  }

  const onPath = isWin ? "bun.exe" : "bun";
  if (commandWorks(onPath, ["--version"])) {
    if (verbose) console.log(`bun: ${onPath} (PATH)`);
    return onPath;
  }

  fail(
    "Bun is required but was not found.\n" +
      "  macOS / Linux:  curl -fsSL https://bun.sh/install | bash\n" +
      '  Windows:        powershell -c "irm bun.sh/install.ps1 | iex"\n' +
      "  or:             npm install -g bun\n" +
      "Then run: freecode",
  );
}

function tryResolveBun() {
  try {
    const bunPackage = require.resolve("bun/package.json");
    const binDir = join(dirname(bunPackage), "bin");
    for (const name of isWin ? ["bun.exe", "bun"] : ["bun", "bun.exe"]) {
      const bundled = join(binDir, name);
      if (existsSync(bundled) && commandWorks(bundled, ["--version"])) return bundled;
    }
  } catch {
    // fall through to PATH
  }
  const onPath = isWin ? "bun.exe" : "bun";
  return commandWorks(onPath, ["--version"]) ? onPath : null;
}

function serverEntry() {
  const entry = join(root, "packages", "server", "src", "cli.ts");
  if (!existsSync(entry)) fail(`package is incomplete — missing ${entry}`);
  return entry;
}

function tuiEntry() {
  const entry = join(root, "packages", "tui", "src", "terminal.tsx");
  if (!existsSync(entry)) fail(`package is incomplete — missing ${entry}`);
  return entry;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function healthy(apiUrl) {
  try {
    const response = await fetch(`${apiUrl}/api/health`, { signal: AbortSignal.timeout(800) });
    if (!response.ok) return false;
    const data = await response.json();
    return data?.ok === true;
  } catch {
    return false;
  }
}

async function canListen(port) {
  return new Promise((resolvePromise) => {
    const server = net.createServer();
    server.once("error", () => resolvePromise(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolvePromise(true));
    });
  });
}

async function freePort(start) {
  const preferred = Number.isFinite(start) && start > 0 ? start : 4876;
  for (let offset = 0; offset < 30; offset++) {
    const candidate = preferred + offset;
    if (await canListen(candidate)) return candidate;
  }
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePromise(port));
    });
  });
}

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    if (isWin) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 1_500).unref();
    }
  } catch {
    // best effort
  }
}

async function startServer(bun, port, cwd) {
  const child = spawn(bun, [serverEntry(), "serve"], {
    cwd,
    env: {
      ...process.env,
      FREECODE_PORT: String(port),
      TUISEARCH_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let log = "";
  const collect = (chunk) => {
    log += chunk.toString();
    if (log.length > 24_000) log = log.slice(-24_000);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  let exited = null;
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  const apiUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`API server exited (${exited.signal || exited.code})\n${log.trim()}`);
    }
    if (await healthy(apiUrl)) return { child, apiUrl };
    await sleep(250);
  }

  killTree(child);
  throw new Error(`API server did not become healthy on ${apiUrl} within 35s\n${log.trim()}`);
}

function launchDirectory() {
  // npm/bun run changes process.cwd() to the package root. INIT_CWD (npm) and
  // npm_config_local_prefix (bun) both keep the folder the user actually ran
  // the command from, so `cd my-project && bun run dev:tui` makes my-project
  // the workspace instead of the FREECODE checkout.
  return (
    envAny("FREECODE_LAUNCH_CWD", "TUISEARCH_LAUNCH_CWD") ||
    process.env.INIT_CWD ||
    process.env.npm_config_local_prefix ||
    process.cwd()
  );
}

function workspaceDirectory() {
  return envAny("FREECODE_CODING_WORKSPACE", "TUISEARCH_CODING_WORKSPACE") || launchDirectory();
}

async function runAgent() {
  const bun = resolveBun();
  const cwd = launchDirectory();
  const requestedPort = Number(envAny("FREECODE_PORT", "TUISEARCH_PORT") || 4876);

  let apiUrl = envAny("FREECODE_API_URL", "TUISEARCH_API_URL").replace(/\/$/, "");
  let serverChild = null;

  if (apiUrl) {
    if (!(await healthy(apiUrl))) {
      fail(`FREECODE_API_URL is set to ${apiUrl}, but that API is not healthy`);
    }
    console.log(`using API ${apiUrl}`);
  } else {
    const existing = `http://127.0.0.1:${requestedPort}`;
    if (await healthy(existing)) {
      apiUrl = existing;
      console.log(`using already running API on ${apiUrl}`);
    } else {
      const port = await freePort(requestedPort);
      try {
        const started = await startServer(bun, port, cwd);
        serverChild = started.child;
        apiUrl = started.apiUrl;
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    }
  }

  const workspace = workspaceDirectory();
  const env = {
    ...process.env,
    FREECODE_API_URL: apiUrl,
    TUISEARCH_API_URL: apiUrl,
    FREECODE_LAUNCH_CWD: cwd,
    TUISEARCH_LAUNCH_CWD: cwd,
    FREECODE_CODING_WORKSPACE: workspace,
    TUISEARCH_CODING_WORKSPACE: workspace,
    PWD: cwd,
  };

  const tui = spawn(bun, [tuiEntry()], {
    cwd,
    env,
    stdio: "inherit",
    windowsHide: false,
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (tui.exitCode === null) tui.kill(signal);
    } catch {
      // already gone
    }
    killTree(serverChild);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  tui.on("error", (error) => {
    killTree(serverChild);
    fail(`could not start the TUI: ${error.message}`);
  });

  tui.on("exit", (code, signal) => {
    killTree(serverChild);
    if (code === 0 || code === null) process.exit(0);
    if (signal) console.error(`\nfreecode: TUI stopped by ${signal}`);
    process.exit(code ?? 1);
  });
}

function runServe() {
  const bun = resolveBun(true);
  const port = Number(envAny("FREECODE_PORT", "TUISEARCH_PORT") || 4876);
  console.log(`FREECODE API: http://127.0.0.1:${port}`);
  const child = spawn(bun, [serverEntry(), "serve"], {
    cwd: launchDirectory(),
    env: { ...process.env, FREECODE_PORT: String(port), TUISEARCH_PORT: String(port) },
    stdio: "inherit",
    windowsHide: false,
  });
  child.on("error", (error) => fail(`could not start the API: ${error.message}`));
  child.on("exit", (code) => process.exit(code ?? 0));

  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    killTree(child);
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

function git(args, cwd = root) {
  return spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

async function remoteLatestVersion() {
  const pkg = packageJson();
  const name = pkg.name || "freecode";
  try {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return typeof data?.version === "string" ? data.version : null;
  } catch {
    return null;
  }
}

async function runUpdate(updateArgs = []) {
  const checkOnly = updateArgs.includes("--check") || updateArgs.includes("check");
  const pkg = packageJson();
  const name = pkg.name || "freecode";
  const current = pkg.version || "unknown";
  const gitDir = join(root, ".git");

  if (existsSync(gitDir)) {
    const fetchRes = git(["fetch", "--quiet", "origin"]);
    if (fetchRes.status !== 0) {
      const detail = (fetchRes.stderr || fetchRes.stdout || fetchRes.error?.message || "").trim();
      console.error(`freecode: could not reach git remote${detail ? ` — ${detail}` : ""}`);
      return 1;
    }
    const branchRes = git(["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = (branchRes.stdout || "").trim();
    const localRes = git(["rev-parse", "HEAD"]);
    const localRev = (localRes.stdout || "").trim();
    const upstreamRes = git(["rev-parse", "--verify", `origin/${branch}`]);
    const upstreamRev = (upstreamRes.stdout || "").trim();
    if (upstreamRev && localRev === upstreamRev) {
      console.log(`FREECODE ${current} is already up to date (${branch})`);
      return 0;
    }
    const aheadBehind = upstreamRev ? git(["rev-list", "--left-right", "--count", `${localRev}...${upstreamRev}`]) : null;
    const counts = (aheadBehind?.stdout || "").trim().split(/\s+/).map(Number);
    const behind = Number.isFinite(counts[1]) ? counts[1] : 0;
    if (checkOnly) {
      console.log(
        upstreamRev
          ? `FREECODE ${current}: update available (${behind || "new"} commit${behind === 1 ? "" : "s"} behind origin/${branch}) — run /update`
          : `FREECODE ${current}: could not resolve origin/${branch}`,
      );
      return 0;
    }
    console.log(`Updating FREECODE ${current} from git (${branch})…`);
    const pull = spawnSync("git", ["-C", root, "pull", "--ff-only"], {
      stdio: "inherit",
      windowsHide: true,
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (pull.status !== 0) {
      console.error("freecode: git pull failed — commit or stash local changes, then retry.");
      return pull.status ?? 1;
    }
    const afterRes = git(["rev-parse", "HEAD"]);
    const afterRev = (afterRes.stdout || "").trim();
    if (afterRev === localRev) {
      console.log(`FREECODE ${current} is already up to date`);
      return 0;
    }
    // Install dependencies only when the manifest or lockfile changed.
    const changedRes = git(["diff", "--name-only", localRev, afterRev]);
    const changed = (changedRes.stdout || "").split(/\r?\n/).filter(Boolean);
    if (changed.some((file) => file === "package.json" || file === "bun.lock" || file.endsWith("/package.json"))) {
      const bun = tryResolveBun();
      if (bun) {
        console.log("Installing updated dependencies…");
        spawnSync(bun, ["install", "--silent"], { cwd: root, stdio: "inherit", windowsHide: true });
      }
    }
    const nextVersion = packageJson().version || current;
    console.log(
      `FREECODE updated${nextVersion !== current ? ` (${current} → ${nextVersion})` : ""} — ${localRev.slice(0, 7)} → ${afterRev.slice(0, 7)}`,
    );
    console.log("Restart FREECODE to use the new version.");
    return 0;
  }

  const latest = await remoteLatestVersion();
  if (checkOnly) {
    if (!latest) {
      console.log(`FREECODE ${current}: could not check the npm registry for ${name}`);
      return 1;
    }
    if (latest === current) {
      console.log(`FREECODE ${current} is already up to date`);
      return 0;
    }
    console.log(`FREECODE ${current}: update available (${latest}) — run /update`);
    return 0;
  }
  if (latest && latest === current) {
    console.log(`FREECODE ${current} is already up to date`);
    return 0;
  }

  const underBun = /[\\/]\.bun[\\/]/.test(root);
  const useBun = underBun && !!tryResolveBun();
  const manager = useBun ? "bun" : isWin ? "npm.cmd" : "npm";
  const managerArgs = useBun ? ["add", "-g", `${name}@latest`] : ["install", "-g", `${name}@latest`];
  console.log(`Updating FREECODE ${current} → ${latest || "latest"} with ${manager}…`);
  const result = spawnSync(manager, managerArgs, { stdio: "inherit", windowsHide: true, timeout: 300_000 });
  if (result.status !== 0) {
    console.error(
      `freecode: ${manager} update failed.\n` +
        `  Try manually:  ${manager} ${managerArgs.join(" ")}\n` +
        "  If it is a permissions error, fix your npm prefix or reinstall with your package manager.",
    );
    return result.status ?? 1;
  }
  console.log(`FREECODE updated to ${latest || "latest"}. Restart FREECODE to use it.`);
  return 0;
}

function doctor() {
  const bun = resolveBun(true);
  const info = spawnSync(bun, ["--version"], { encoding: "utf8", windowsHide: true });
  console.log(`freecode: ${version}`);
  console.log(`node:     ${process.version}`);
  console.log(`os:       ${process.platform} ${process.arch}`);
  console.log(`cwd:      ${launchDirectory()}`);
  console.log(`bun:      ${bun}`);
  console.log(`bun ver:  ${(info.stdout || info.stderr || "").trim()}`);
  console.log(`server:   ${serverEntry()}`);
  console.log(`tui:      ${tuiEntry()}`);
  console.log(`api:      ${envAny("FREECODE_API_URL", "TUISEARCH_API_URL") || `http://127.0.0.1:${envAny("FREECODE_PORT", "TUISEARCH_PORT") || 4876}`}`);
  console.log(`workspace:${workspaceDirectory()}`);
}

migrateLegacyConfig();

const first = args[0];
if (first === "--help" || first === "-h" || first === "help") {
  help();
} else if (first === "--version" || first === "-v" || first === "version") {
  console.log(version);
} else if (first === "doctor") {
  doctor();
} else if (first === "update" || first === "upgrade") {
  process.exit(await runUpdate(args.slice(1)));
} else if (first === "serve") {
  runServe();
} else if (first === "start") {
  await runAgent();
} else if (!first) {
  await runAgent();
} else {
  help();
  process.exitCode = 1;
}
