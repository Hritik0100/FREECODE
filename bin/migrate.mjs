import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Copy files/directories that exist in src but are missing in dest (never overwrites). */
function copyMissing(src, dest) {
  let info;
  try {
    info = lstatSync(src);
  } catch {
    return;
  }
  // Preserve symlinks (venv interpreters, linked config files). copyFileSync
  // would dereference them and leave a broken copy behind.
  if (info.isSymbolicLink()) {
    if (existsSync(dest)) return;
    try {
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(readlinkSync(src), dest);
    } catch {
      // ignore symlink failures on platforms without symlink permission
    }
    return;
  }
  if (info.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const name of readdirSync(src)) {
      // Machine-specific Python environments are rebuilt on demand; copying
      // them is slow and breaks relocated/standalone interpreters.
      if (name === "browser-use-venv" || name === "perchance-venv" || name === "__pycache__") continue;
      copyMissing(join(src, name), join(dest, name));
    }
    return;
  }
  if (!existsSync(dest)) {
    try {
      copyFileSync(src, dest);
    } catch {
      // ignore single-file copy failures
    }
  }
}

function isProviderConfigured(id, cfg) {
  if (!id) return false;
  const entry = cfg.entries?.[id] ?? {};
  if (id === "pollinations" || id === "ollama") return true;
  if (id === "groq") return !!(entry.apiKey || process.env.GROQ_API_KEY);
  const custom = cfg.custom?.[id];
  if (custom) return !!custom.baseUrl && (custom.keyRequired !== true || !!entry.apiKey);
  // Built-in providers that need a key: treat any saved entry with a key or base as configured.
  return !!entry.apiKey;
}

/**
 * One-time migration from the legacy `~/.config/tuisearch` folder to
 * `~/.config/freecode`. Copies missing files and merges providers.json so
 * previously added custom providers/keys/models are never lost.
 */
export function migrateLegacyConfig(options = {}) {
  const home = options.home || homedir();
  const legacyRoot = join(home, ".config", "tuisearch");
  const newRoot = join(home, ".config", "freecode");
  if (!existsSync(legacyRoot)) return { migrated: false };

  mkdirSync(newRoot, { recursive: true });
  const marker = join(newRoot, ".legacy-migrated");
  if (existsSync(marker) && !options.force) return { migrated: false };

  // 1) Bring over every missing file (sessions, permissions, skills, mcp config, ...).
  copyMissing(legacyRoot, newRoot);

  // 2) Merge providers.json: keep legacy providers, keys, custom definitions,
  //    and fill any missing fields in current entries without clobbering new values.
  const legacyProvidersPath = join(legacyRoot, "coding", "providers.json");
  const currentProvidersPath = join(newRoot, "coding", "providers.json");
  if (existsSync(legacyProvidersPath)) {
    const legacy = readJson(legacyProvidersPath);
    const current = readJson(currentProvidersPath);
    if (legacy) {
      if (!current) {
        mkdirSync(join(newRoot, "coding"), { recursive: true });
        writeFileSync(currentProvidersPath, JSON.stringify(legacy, null, 2) + "\n", "utf8");
      } else {
        const entries = {};
        for (const id of new Set([...Object.keys(legacy.entries ?? {}), ...Object.keys(current.entries ?? {})])) {
          entries[id] = { ...(legacy.entries?.[id] ?? {}), ...(current.entries?.[id] ?? {}) };
        }
        const merged = {
          ...legacy,
          ...current,
          entries,
          custom: { ...(legacy.custom ?? {}), ...(current.custom ?? {}) },
          hidden: [...new Set([...(legacy.hidden ?? []), ...(current.hidden ?? [])])],
        };
        // If the new config's active provider is unusable but the legacy one is
        // configured, restore the legacy selection (e.g. Numes/TokenHarbour).
        if (!isProviderConfigured(current.active, merged) && isProviderConfigured(legacy.active, merged)) {
          merged.active = legacy.active;
          if (legacy.effort) merged.effort = legacy.effort;
        }
        writeFileSync(currentProvidersPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
      }
    }
  }

  writeFileSync(marker, new Date().toISOString() + "\n", "utf8");
  return { migrated: true };
}
