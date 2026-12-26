import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { ProviderApi, ReasoningEffort } from "./types";

export type ProviderDefinition = {
  id: string;
  name: string;
  api: ProviderApi;
  baseUrl: string;
  keyRequired: boolean;
  free: boolean;
  local?: boolean;
  /** The provider can run at least one image-understanding model. */
  vision?: boolean;
  /** The provider accepts a reasoning-effort hint. */
  reasoning?: boolean;
  docs: string;
  /** Suggested model when the provider cannot list models. */
  defaultModel?: string;
  hint?: string;
};

/** Every provider here is reachable from `/provider add`. OpenAI-compatible ones
 * work through the generic chat adapter; Anthropic has its own messages API.
 * "free" means the provider has a usable free tier (limits still apply).
 */
export const PROVIDERS: ProviderDefinition[] = [
  { id: "opencode", name: "OpenCode Zen", api: "openai", baseUrl: "https://opencode.ai/zen/v1", keyRequired: true, free: true, docs: "https://opencode.ai/auth", defaultModel: "deepseek-v4-pro", hint: "Curated gateway — one key for GPT, Claude, Gemini and open models" },
  { id: "groq", name: "Groq", api: "openai", baseUrl: "https://api.groq.com/openai/v1", keyRequired: true, free: true, docs: "https://console.groq.com/keys", defaultModel: "openai/gpt-oss-120b" },
  { id: "ollama", name: "Ollama (local)", api: "openai", baseUrl: "http://127.0.0.1:11434/v1", keyRequired: false, free: true, local: true, vision: true, docs: "https://ollama.com", defaultModel: "llama3.2", hint: "Run 'ollama serve' and 'ollama pull llama3.2' first" },
  { id: "tokenreply", name: "TokenReply", api: "openai", baseUrl: "https://api.tokenreply.com/v1", keyRequired: true, free: true, docs: "https://tokenreply.com/docs/use-api-key", defaultModel: "glm-5.2", hint: "Free models available; sk-... key from tokenreply.com" },
  { id: "freemodel", name: "FreeModel", api: "openai", baseUrl: "https://freemodel.in/v1", keyRequired: true, free: true, vision: true, docs: "https://freemodel.in", defaultModel: "claude-haiku-5-5", hint: "fm_live_... key from freemodel.in · OpenAI-compatible endpoint" },
  { id: "anthropic", name: "Anthropic / Claude", api: "anthropic", baseUrl: "https://api.anthropic.com/v1", keyRequired: true, free: false, vision: true, docs: "https://console.anthropic.com/settings/keys", defaultModel: "claude-sonnet-4-5" },
  { id: "openai", name: "OpenAI", api: "openai", baseUrl: "https://api.openai.com/v1", keyRequired: true, free: false, vision: true, docs: "https://platform.openai.com/api-keys", defaultModel: "gpt-4o-mini" },
  { id: "gemini", name: "Google Gemini", api: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyRequired: true, free: true, vision: true, docs: "https://aistudio.google.com/apikey", defaultModel: "gemini-2.5-flash", hint: "AI Studio key; free tier available" },
  { id: "openrouter", name: "OpenRouter", api: "openai", baseUrl: "https://openrouter.ai/api/v1", keyRequired: true, free: true, vision: true, docs: "https://openrouter.ai/keys", hint: "Models ending in :free are free" },
  { id: "freellmapi", name: "FreeLLMAPI", api: "openai", baseUrl: process.env.FREECODE_FREE_LLM_BASE_URL || process.env.TUISEARCH_FREE_LLM_BASE_URL || "http://localhost:3001/v1", keyRequired: true, free: true, docs: "https://github.com/The-Pocket/PocketFlow", defaultModel: process.env.FREECODE_FREE_LLM_MODEL || process.env.TUISEARCH_FREE_LLM_MODEL || "auto", hint: "Free OpenAI-compatible router (28+ providers)" },
  { id: "cerebras", name: "Cerebras", api: "openai", baseUrl: "https://api.cerebras.ai/v1", keyRequired: true, free: true, docs: "https://cloud.cerebras.ai", defaultModel: "llama-4-scout-17b-16e-instruct", hint: "Free tier: ~1M tokens/day" },
  { id: "nvidia", name: "NVIDIA NIM", api: "openai", baseUrl: "https://integrate.api.nvidia.com/v1", keyRequired: true, free: true, docs: "https://build.nvidia.com/settings/api-keys", defaultModel: "nvidia/llama-3.3-nemotron-super-49b-v1", hint: "Free evaluation credits" },
  { id: "mistral", name: "Mistral", api: "openai", baseUrl: "https://api.mistral.ai/v1", keyRequired: true, free: true, vision: true, docs: "https://console.mistral.ai/api-keys", defaultModel: "mistral-small-latest", hint: "Free tier 'La Plateforme'" },
  { id: "sambanova", name: "SambaNova", api: "openai", baseUrl: "https://api.sambanova.ai/v1", keyRequired: true, free: true, docs: "https://cloud.sambanova.ai/apis", defaultModel: "Meta-Llama-3.3-70B-Instruct" },
  { id: "github", name: "GitHub Models", api: "openai", baseUrl: "https://models.inference.ai.azure.com", keyRequired: true, free: true, vision: true, docs: "https://github.com/settings/tokens", defaultModel: "gpt-4o-mini", hint: "Use a GitHub PAT with models:read scope" },
  { id: "cloudflare", name: "Cloudflare Workers AI", api: "openai", baseUrl: "", keyRequired: true, free: true, docs: "https://dash.cloudflare.com", hint: "Base URL: https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1" },
  { id: "vercel", name: "Vercel AI Gateway", api: "openai", baseUrl: "https://ai-gateway.vercel.sh/v1", keyRequired: true, free: true, docs: "https://vercel.com/docs/ai-gateway", defaultModel: "openai/gpt-oss-20b" },
  { id: "kilo", name: "Kilo Code Gateway", api: "openai", baseUrl: "https://api.kilo.ai/api/gateway", keyRequired: true, free: true, docs: "https://kilo.ai", defaultModel: "kilo/auto", hint: "Free model pool" },
  { id: "pollinations", name: "Pollinations AI (free, no key)", api: "openai", baseUrl: "https://text.pollinations.ai/openai", keyRequired: false, free: true, docs: "https://pollinations.ai", defaultModel: "openai", hint: "Default — works with no API key; free with rate limits" },
  { id: "chutes", name: "Chutes", api: "openai", baseUrl: "https://llm.chutes.ai/v1", keyRequired: true, free: true, docs: "https://chutes.ai/docs/guides/starter-guide", defaultModel: "deepseek-ai/DeepSeek-V3-0324", hint: "Free credits; keys start with cpk_" },
  { id: "nebius", name: "Nebius AI Studio", api: "openai", baseUrl: "https://api.studio.nebius.com/v1", keyRequired: true, free: true, docs: "https://docs.studio.nebius.com/api-reference/introduction", defaultModel: "meta-llama/Llama-3.3-70B-Instruct", hint: "Free credits on signup" },
  { id: "deepseek", name: "DeepSeek", api: "openai", baseUrl: "https://api.deepseek.com/v1", keyRequired: true, free: false, docs: "https://platform.deepseek.com/api_keys", defaultModel: "deepseek-chat" },
  { id: "together", name: "Together AI", api: "openai", baseUrl: "https://api.together.xyz/v1", keyRequired: true, free: false, docs: "https://api.together.ai/settings/api-keys", defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo" },
  { id: "custom", name: "Custom (OpenAI-compatible)", api: "openai", baseUrl: "", keyRequired: false, free: false, docs: "Any OpenAI-compatible /v1 endpoint", hint: "Provide your own base URL and optional key" },
];

export type ProviderEntry = { apiKey?: string; baseUrl?: string; model?: string };
/** A provider the user defined at runtime (any OpenAI-compatible endpoint). */
export type CustomProviderRecord = {
  id: string;
  name: string;
  api?: ProviderApi;
  baseUrl: string;
  keyRequired?: boolean;
  vision?: boolean;
  reasoning?: boolean;
  defaultModel?: string;
};
export type ProvidersConfig = {
  version: 1;
  active: string;
  effort?: ReasoningEffort;
  entries: Record<string, ProviderEntry>;
  custom?: Record<string, CustomProviderRecord>;
  /** Core model names (the part after the last "/" in a bare model id) the user has hidden from every picker. */
  hidden?: string[];
};

/** Custom definitions registered from the saved config, keyed by id. */
const customProviders = new Map<string, ProviderDefinition>();

function normalizeProviderId(value: string): string {
  return value.toLowerCase().trim();
}

export function isValidProviderId(id: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(id);
}

function registerCustomProviders(records: Record<string, CustomProviderRecord>): void {
  customProviders.clear();
  for (const [rawId, record] of Object.entries(records)) {
    const id = normalizeProviderId(rawId);
    if (!isValidProviderId(id) || !record || typeof record !== "object") continue;
    const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
    if (!baseUrl) continue;
    customProviders.set(id, {
      id,
      name: (typeof record.name === "string" && record.name.trim()) || id,
      api: record.api === "anthropic" ? "anthropic" : "openai",
      baseUrl,
      keyRequired: record.keyRequired === true,
      free: false,
      vision: record.vision === true,
      reasoning: record.reasoning === true,
      docs: "",
      defaultModel: typeof record.defaultModel === "string" ? record.defaultModel : undefined,
      hint: "Custom provider",
    });
  }
}

/** The built-in catalog plus every custom provider saved in the config. */
export function allProviders(): ProviderDefinition[] {
  return [...PROVIDERS, ...customProviders.values()];
}

/** Reasoning levels offered by /effort and the model picker. */
export const EFFORTS: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh"];

/**
 * Effort levels a provider/model actually accepts. Showing levels the backend
 * rejects only produces 404s (e.g. Numes: reasoning_effort "minimal" ->
 * "No endpoints found"), so the picker shows only what works for the active
 * provider: OpenAI takes the full set, Anthropic takes low..xhigh, Groq's
 * gpt-oss takes low/medium/high, generic OpenAI-compatible gateways take
 * low/medium/high, and local Ollama takes none.
 */
export function effortsForProvider(id: string): ReasoningEffort[] {
  const definition = providerById(id);
  if (!definition) return ["low", "medium", "high"];
  if (definition.id === "ollama") return [];
  if (definition.api === "anthropic") return ["low", "medium", "high", "xhigh"];
  if (definition.id === "openai") return [...EFFORTS];
  return ["low", "medium", "high"];
}
export const DEFAULT_EFFORT: ReasoningEffort = "medium";
export function isEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (EFFORTS as string[]).includes(value);
}

const DEFAULT_PROVIDER = "pollinations";
const DEFAULT_CONFIG: ProvidersConfig = { version: 1, active: DEFAULT_PROVIDER, effort: DEFAULT_EFFORT, entries: {} };

export function providerPath(): string {
  return (
    process.env.FREECODE_PROVIDERS_FILE ||
    process.env.TUISEARCH_PROVIDERS_FILE ||
    join(homedir(), ".config", "freecode", "coding", "providers.json")
  );
}

export function providerById(id: string): ProviderDefinition | undefined {
  const key = normalizeProviderId(id);
  return PROVIDERS.find((p) => p.id === key) ?? customProviders.get(key);
}

const providersCache = new Map<string, { mtimeMs: number; size: number; value: ProvidersConfig }>();

export async function loadProviders(): Promise<ProvidersConfig> {
  const path = providerPath();
  try {
    const st = await stat(path).catch(() => null);
    const hit = providersCache.get(path);
    if (st && hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      registerCustomProviders(hit.value.custom ?? {});
      return structuredClone(hit.value);
    }
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ProvidersConfig>;
    // Register custom definitions first: the entry filter below and every later
    // lookup use providerById(), which must already know these ids.
    const custom = parsed.custom && typeof parsed.custom === "object" ? parsed.custom : {};
    registerCustomProviders(custom);
    const entries: Record<string, ProviderEntry> = {};
    for (const [id, value] of Object.entries(parsed.entries ?? {})) {
      if (!providerById(id) || !value || typeof value !== "object") continue;
      const entry = value as ProviderEntry;
      entries[id] = {
        apiKey: typeof entry.apiKey === "string" ? entry.apiKey : undefined,
        baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : undefined,
        model: typeof entry.model === "string" ? entry.model : undefined,
      };
    }
    const active = typeof parsed.active === "string" && providerById(parsed.active) ? parsed.active : DEFAULT_PROVIDER;
    const effort = isEffort(parsed.effort) ? parsed.effort : DEFAULT_EFFORT;
    const rawHidden = parsed.hidden;
    let hidden: string[];
    if (Array.isArray(rawHidden)) {
      hidden = rawHidden.filter((v): v is string => typeof v === "string");
    } else if (typeof rawHidden === "object" && rawHidden !== null) {
      const cores: string[] = [];
      for (const models of Object.values(rawHidden)) {
        if (Array.isArray(models)) {
          for (const m of models) {
            if (typeof m === "string") {
              const core = m.split("/").pop()?.split(":")[0] ?? m;
              if (!cores.includes(core)) cores.push(core);
            }
          }
        }
      }
      hidden = cores;
    } else {
      hidden = [];
    }
    const config: ProvidersConfig = { version: 1, active, effort, entries, custom, hidden };
    if (st) providersCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, value: structuredClone(config) });
    return config;
  } catch {
    registerCustomProviders({});
    return structuredClone(DEFAULT_CONFIG);
  }
}

/** The reasoning level every request should use. */
export async function currentEffort(cfg?: ProvidersConfig): Promise<ReasoningEffort> {
  const current = cfg ?? await loadProviders();
  return current.effort ?? DEFAULT_EFFORT;
}

export async function setEffort(effort: string): Promise<ReasoningEffort> {
  const next = effort.toLowerCase().trim();
  if (!isEffort(next)) throw new Error(`unknown effort: ${effort} (${EFFORTS.join(", ")})`);
  const cfg = await loadProviders();
  cfg.effort = next;
  await saveProviders(cfg);
  return next;
}

export async function saveProviders(next: ProvidersConfig): Promise<void> {
  const path = providerPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(next, null, 2) + "\n", "utf8");
  await chmod(path, 0o600).catch(() => undefined);
  providersCache.delete(path);
}

export function maskKey(key?: string): string {
  if (!key) return "";
  if (key.length <= 8) return `${key.slice(0, 2)}***`;
  return `${key.slice(0, 4)}***${key.slice(-4)}`;
}

export type ResolvedProvider = {
  definition: ProviderDefinition;
  baseUrl: string;
  apiKey: string;
  model?: string;
  configured: boolean;
};

/** Merge saved settings with catalog defaults and legacy env variables. */
export function resolveProvider(id: string, cfg: ProvidersConfig): ResolvedProvider | null {
  const definition = providerById(id);
  if (!definition) return null;
  const entry = cfg.entries[definition.id] ?? {};
  let apiKey = entry.apiKey ?? "";
  let baseUrl = entry.baseUrl ?? definition.baseUrl;
  if (definition.id === "groq" && !apiKey) apiKey = process.env.GROQ_API_KEY ?? "";
  if (definition.id === "freellmapi") {
    if (!apiKey) apiKey = process.env.FREECODE_FREE_LLM_KEY ?? process.env.TUISEARCH_FREE_LLM_KEY ?? "";
    if (!baseUrl) baseUrl = process.env.FREECODE_FREE_LLM_BASE_URL ?? process.env.TUISEARCH_FREE_LLM_BASE_URL ?? "";
  }
  const model =
    entry.model ||
    (definition.id === "groq"
      ? process.env.FREECODE_GROQ_MODEL || process.env.TUISEARCH_GROQ_MODEL
      : definition.defaultModel);
  return {
    definition,
    baseUrl: (baseUrl || "").replace(/\/$/, ""),
    apiKey,
    model,
    configured: !!baseUrl && (!definition.keyRequired || !!apiKey),
  };
}

export async function addProvider(
  id: string,
  options: { apiKey?: string; baseUrl?: string; model?: string; activate?: boolean },
): Promise<ResolvedProvider> {
  // Load first: custom providers are only registered once config is read, and
  // /provider add <custom-id> <key> must work on a fresh server process too.
  const cfg = await loadProviders();
  const definition = providerById(id);
  if (!definition) {
    const customBase = options.baseUrl?.trim() ?? "";
    if (customBase) {
      // Convenience path used by `/provider add nums <key> --base=<url>`:
      // an unknown id with a base URL creates a custom OpenAI-compatible provider.
      return addCustomProvider({
        id,
        baseUrl: customBase,
        apiKey: options.apiKey,
        model: options.model,
        activate: options.activate,
      });
    }
    throw new Error(`unknown provider: ${id} — add --base=<url> to create a custom provider`);
  }
  const apiKey = options.apiKey?.trim() ?? "";
  const baseUrl = options.baseUrl?.trim() ?? definition.baseUrl;
  if (definition.keyRequired && !apiKey && definition.id !== "groq") {
    throw new Error(`${definition.name} needs an API key (${definition.docs})`);
  }
  if (!baseUrl) throw new Error(`${definition.name} needs a base URL`);
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error("base URL must start with http:// or https://");
  cfg.entries[definition.id] = {
    ...(apiKey ? { apiKey } : {}),
    ...(options.baseUrl?.trim() ? { baseUrl } : {}),
    ...(options.model?.trim() ? { model: options.model.trim() } : {}),
  };
  if (options.activate !== false) cfg.active = definition.id;
  await saveProviders(cfg);
  const resolved = resolveProvider(definition.id, cfg);
  if (!resolved) throw new Error(`could not save ${definition.name}`);
  return resolved;
}

export async function addCustomProvider(input: {
  id: string;
  name?: string;
  api?: ProviderApi;
  baseUrl: string;
  apiKey?: string;
  model?: string;
  vision?: boolean;
  reasoning?: boolean;
  activate?: boolean;
}): Promise<ResolvedProvider> {
  const id = normalizeProviderId(input.id);
  if (!isValidProviderId(id)) {
    throw new Error("provider id must be lowercase letters, numbers, hyphens, or underscores");
  }
  if (PROVIDERS.some((provider) => provider.id === id)) {
    throw new Error(`"${id}" is a built-in provider id — pick another one`);
  }
  const baseUrl = input.baseUrl.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error("base URL must start with http:// or https://");
  const apiKey = input.apiKey?.trim() ?? "";
  const model = input.model?.trim() ?? "";
  const cfg = await loadProviders();
  const record: CustomProviderRecord = {
    id,
    name: input.name?.trim() || id,
    api: input.api === "anthropic" ? "anthropic" : "openai",
    baseUrl,
    keyRequired: false,
    vision: input.vision === true,
    reasoning: input.reasoning === true,
    ...(model ? { defaultModel: model } : {}),
  };
  cfg.custom = { ...(cfg.custom ?? {}), [id]: record };
  cfg.entries[id] = {
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(model ? { model } : {}),
  };
  if (input.activate !== false) cfg.active = id;
  await saveProviders(cfg);
  registerCustomProviders(cfg.custom);
  const resolved = resolveProvider(id, cfg);
  if (!resolved) throw new Error(`could not save ${record.name}`);
  return resolved;
}

export async function setActiveProvider(id: string): Promise<void> {
  const cfg = await loadProviders();
  if (!providerById(id)) throw new Error(`unknown provider: ${id}`);
  cfg.active = id.toLowerCase().trim();
  await saveProviders(cfg);
}

export type ActiveModelInfo = {
  provider: string;
  providerName: string;
  model: string;
  configured: boolean;
  vision: boolean;
};

/** The model a fresh TUI session will actually use, based on the active provider. */
export async function activeModel(cfg?: ProvidersConfig): Promise<ActiveModelInfo> {
  const current = cfg ?? await loadProviders();
  const provider = current.active;
  const resolved = resolveProvider(provider, current);
  return {
    provider,
    providerName: resolved?.definition.name ?? provider,
    model: resolved?.model ?? "",
    configured: !!resolved?.configured,
    vision: !!resolved?.definition.vision,
  };
}

/**
 * Persist a model choice. A `<provider>:<model>` value also switches the active
 * provider, so selecting a model in /models can never leave the request pointed
 * at a different backend. Unprefixed values update the active provider.
 */
export async function selectModel(requested: string): Promise<ActiveModelInfo> {
  const raw = requested.trim();
  if (!raw) throw new Error("model is required");
  const cfg = await loadProviders();
  let provider = cfg.active;
  let model = raw;

  const prefix = raw.match(/^([a-z0-9_-]+):(.+)$/i);
  if (prefix) {
    if (prefix[1].toLowerCase() === "free") {
      provider = "freellmapi";
      model = prefix[2].trim();
    } else if (providerById(prefix[1])) {
      provider = prefix[1].toLowerCase();
      model = prefix[2].trim();
    }
  }
  if (!model) throw new Error("model is required");

  const resolved = resolveProvider(provider, cfg);
  if (!resolved) throw new Error(`unknown provider: ${provider}`);
  if (!resolved.configured) {
    throw new Error(`${resolved.definition.name} is not connected — run /connect first`);
  }

  // Snap a bare/typed id ("deepseek-v4.1-flash:free") to the provider's canonical
  // listed id ("deepseek/deepseek-v4.1-flash:free") before persisting: several
  // gateways list canonical slugs in /models but 400 on the bare core name.
  model = await canonicalModelId(provider, model);

  cfg.active = provider;
  cfg.entries[provider] = { ...(cfg.entries[provider] ?? {}), model };
  await saveProviders(cfg);
  return activeModel(cfg);
}

export async function removeProvider(id: string): Promise<void> {
  const cfg = await loadProviders();
  const definition = providerById(id);
  if (!definition) throw new Error(`unknown provider: ${id}`);
  delete cfg.entries[definition.id];
  if (cfg.custom?.[definition.id]) {
    delete cfg.custom[definition.id];
    registerCustomProviders(cfg.custom);
  }
  if (cfg.active === definition.id) cfg.active = DEFAULT_PROVIDER;
  await saveProviders(cfg);
}

/** Input modalities a model advertises or is known to accept. */
export type ModelInput = "text" | "image" | "video" | "audio";
export type ModelCapability = { id: string; inputs: ModelInput[]; contextLength?: number };

const MODEL_INPUT_ALIASES: { input: ModelInput; test: RegExp }[] = [
  { input: "text", test: /text|language/i },
  { input: "image", test: /image|vision|visual|photo/i },
  { input: "video", test: /video|movie/i },
  { input: "audio", test: /audio|speech|voice|sound/i },
];

function parseInputs(raw: unknown): ModelInput[] {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[+,>/|;\s]+/)
      : [];
  const found = new Set<ModelInput>();
  for (const value of values) {
    const text = String(value).toLowerCase();
    for (const { input, test } of MODEL_INPUT_ALIASES) {
      if (test.test(text)) found.add(input);
    }
  }
  return [...found];
}

/** Pull `input_modalities` / `modalities` / `architecture.modality` out of any provider shape. */
export function modelInputsFromRecord(record: Record<string, unknown>): ModelInput[] | null {
  const architecture = (record.architecture ?? {}) as Record<string, unknown>;
  const candidates = [
    architecture.input_modalities,
    record.input_modalities,
    record.modalities,
    architecture.modality,
    record.modality,
  ];
  for (const candidate of candidates) {
    const parsed = parseInputs(candidate);
    if (parsed.length) return parsed;
  }
  return null;
}

async function modelEntries(resolved: ResolvedProvider): Promise<ModelCapability[]> {
  const { definition, baseUrl, apiKey } = resolved;
  if (!baseUrl) return [];
  const headers: Record<string, string> = definition.api === "anthropic"
    ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
    : apiKey
      ? { Authorization: `Bearer ${apiKey}` }
      : {};
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Record<string, unknown>[]; models?: Record<string, unknown>[] };
    const records = data.data ?? data.models ?? [];
    const entries: ModelCapability[] = [];
    for (const record of records) {
      const id = String(record.id ?? record.name ?? "").trim();
      if (!id || /embed|whisper|transcribe|tts|moderation|rerank/i.test(id)) continue;
      const rawLen = record.context_length ?? record.max_context_length ?? record.context_window;
      const contextLength = typeof rawLen === "number" && Number.isFinite(rawLen) && rawLen > 0 ? Math.floor(rawLen) : undefined;
      entries.push({ id, inputs: modelInputsFromRecord(record) ?? [], ...(contextLength ? { contextLength } : {}) });
    }
    return entries;
  } catch {
    return [];
  }
}

/** List models at an ad-hoc endpoint before saving a custom provider. */
export async function previewModels(baseUrl: string, apiKey = "", api: ProviderApi = "openai"): Promise<string[]> {
  const clean = baseUrl.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(clean)) return [];
  const entries = await modelEntries({
    definition: { id: "preview", name: "preview", api, baseUrl: clean, keyRequired: false, free: false, docs: "" },
    baseUrl: clean,
    apiKey: apiKey.trim(),
    configured: true,
  });
  return entries.map((entry) => entry.id);
}

const MODEL_CACHE_MS = 5 * 60_000;
const modelCache = new Map<string, { at: number; entries: ModelCapability[] }>();

async function providerModelEntries(id: string, cfg?: ProvidersConfig, force = false): Promise<ModelCapability[]> {
  // Load the config first: custom providers only exist in the registry after
  // loadProviders() registers them, so looking them up before this returns
  // undefined on a cold-start request (e.g. GET /api/providers/models right
  // after the server boots) and the provider's models silently disappear.
  const config = cfg ?? await loadProviders();
  const definition = providerById(id);
  if (!definition) return [];
  const resolved = resolveProvider(definition.id, config);
  if (!resolved?.configured) return [];
  const key = `${definition.id}\u0000${resolved.baseUrl}\u0000${resolved.apiKey.slice(-8)}`;
  const cached = modelCache.get(key);
  if (!force && cached && Date.now() - cached.at < MODEL_CACHE_MS) return cached.entries;
  const entries = await modelEntries(resolved);
  // Surface the provider's configured/default model even when the endpoint does
  // not list it: the user just picked it in the add form.
  const configured = resolved.model?.trim();
  const withConfigured = configured && !entries.some((entry) => entry.id === configured)
    ? [{ id: configured, inputs: [] as ModelInput[] }, ...entries]
    : entries;
  // Explicitly hidden models stay hidden so ctrl+d deletion keeps working.
  const visible = withConfigured.filter((entry) => !isModelHidden(config, `${definition.id}:${entry.id}`));
  if (visible.length) modelCache.set(key, { at: Date.now(), entries: visible });
  return visible;
}

export async function providerModels(id: string, cfg?: ProvidersConfig, force = false): Promise<string[]> {
  return (await providerModelEntries(id, cfg, force)).map((entry) => entry.id);
}

/**
 * Resolve a possibly-bare model id to the provider's canonical listed id.
 * Gateways (Numes, OpenRouter-style routers, Kilo) list canonical slugs like
 * "deepseek/deepseek-v4.1-flash:free" in /models but reject the bare core
 * "deepseek-v4.1-flash:free" with 400 "not a valid model ID" — while Kilo Code
 * works because it sends the canonical slug. If the requested id is not listed
 * verbatim, snap it when exactly one listed model shares its core (after the
 * last "/" and before the first ":"). Ambiguous or unknown ids pass through.
 */
export async function canonicalModelId(providerId: string, model: string): Promise<string> {
  const requested = model.trim();
  if (!requested) return requested;
  const list = [...new Set(await providerModels(providerId).catch(() => [] as string[]))];
  if (!list.length) return requested;
  const tail = (value: string): string => value.split("/").pop() ?? value;
  const core = (value: string): string => tail(value).split(":")[0] ?? value;
  const qualifier = (value: string): string => {
    const t = tail(value);
    const idx = t.indexOf(":");
    return idx >= 0 ? t.slice(idx + 1) : "";
  };
  // Same tail + same qualifier, listed with a vendor prefix: the canonical slug.
  // Some gateways (Numes) list BOTH "deepseek-v4.1-flash:free" and
  // "deepseek/deepseek-v4.1-flash:free" in /models, but chat accepts only the
  // prefixed slug and 400s on the bare one — so a unique prefixed twin wins
  // even when the bare id is itself listed.
  const twins = list.filter((id) => tail(id) === tail(requested) && qualifier(id) === qualifier(requested));
  const prefixed = twins.filter((id) => id.includes("/"));
  if (prefixed.length === 1) return prefixed[0];
  if (twins.length === 1) return twins[0];
  // Unlisted bare id: snap when exactly one listed model shares its core+qualifier,
  // else when exactly one shares its core at all.
  const coreMatches = list.filter((id) => core(id) === core(requested) && qualifier(id) === qualifier(requested));
  if (coreMatches.length === 1) return coreMatches[0];
  const anyCore = list.filter((id) => core(id) === core(requested));
  return anyCore.length === 1 ? anyCore[0] : requested;
}

/** Models plus their advertised input modalities. */
export async function providerModelCapabilities(id: string, cfg?: ProvidersConfig, force = false): Promise<ModelCapability[]> {
  return providerModelEntries(id, cfg, force);
}

/** Models from every configured provider, prefixed with the provider id. */
export async function allConfiguredModels(force = false): Promise<{ id: string; models: string[] }[]> {
  const cfg = await loadProviders();
  // Providers are queried in parallel: one slow/offline local server must not
  // delay every other provider's model list by its full 8s timeout.
  const entries = await Promise.all(
    allProviders().map(async (definition) => {
      const resolved = resolveProvider(definition.id, cfg);
      if (!resolved?.configured) return null;
      const models = await providerModels(definition.id, cfg, force);
      return models.length ? { id: definition.id, models } : null;
    }),
  );
  return entries.filter((entry): entry is { id: string; models: string[] } => !!entry);
}

/** Same as allConfiguredModels, but keeps each model's input modalities. */
export async function allConfiguredModelCapabilities(force = false): Promise<{ id: string; models: ModelCapability[] }[]> {
  const cfg = await loadProviders();
  const entries = await Promise.all(
    allProviders().map(async (definition) => {
      const resolved = resolveProvider(definition.id, cfg);
      if (!resolved?.configured) return null;
      const models = await providerModelCapabilities(definition.id, cfg, force);
      return models.length ? { id: definition.id, models } : null;
    }),
  );
  return entries.filter((entry): entry is { id: string; models: ModelCapability[] } => !!entry);
}

/** Split `<provider>:<model>` the same way selectModel does. */
export function splitModelRef(raw: string, fallbackProvider = ""): { provider: string; model: string } {
  const value = raw.trim();
  const prefix = value.match(/^([a-z0-9_-]+):(.+)$/i);
  if (prefix) {
    if (prefix[1].toLowerCase() === "free") return { provider: "freellmapi", model: prefix[2].trim() };
    if (providerById(prefix[1])) return { provider: prefix[1].toLowerCase(), model: prefix[2].trim() };
  }
  return { provider: fallbackProvider, model: value };
}

/** A model id is hidden when its base name (after the last "/" and before the first ":") equals a hidden core, or the raw bare model ends with a hidden core. This hides the same model across provider namespaces ("meta-llama/", "openai/") and prefix styles ("openai-"), and across qualifiers (":free", ":e2ee"). */
export function isModelHidden(cfg: ProvidersConfig, id: string): boolean {
  const { model } = splitModelRef(id, cfg.active);
  if (!model) return false;
  const core = model.split("/").pop()?.split(":")[0] ?? model;
  return cfg.hidden?.some((h) => core === h || model.endsWith(h)) ?? false;
}

/** Remove a model from every picker by hiding its base name (after the last "/" and before the first ":") across all providers and qualifiers. */
export async function hideModel(requested: string): Promise<{ provider: string; model: string }> {
  const cfg = await loadProviders();
  const { provider, model } = splitModelRef(requested, cfg.active);
  if (!model) throw new Error("model is required");
  if (!providerById(provider)) throw new Error(`unknown provider: ${provider}`);
  const core = model.split("/").pop()?.split(":")[0] ?? model;
  let hidden: string[] = Array.isArray(cfg.hidden) ? [...cfg.hidden] : [];
  if (!hidden.includes(core)) hidden.push(core);
  cfg.hidden = hidden;
  await saveProviders(cfg);
  modelCache.clear(); // visibility changed: cached lists must not keep stale entries
  return { provider, model };
}

/** Core names currently hidden from every picker. */
export async function listHiddenModels(cfg?: ProvidersConfig): Promise<string[]> {
  const config = cfg ?? await loadProviders();
  return Array.isArray(config.hidden) ? [...config.hidden] : [];
}

/** Reverse of hideModel: make a model (or bare core name) selectable again. */
export async function unhideModel(requested: string): Promise<{ core: string }> {
  const cfg = await loadProviders();
  const raw = requested.trim();
  if (!raw) throw new Error("model is required");
  // Accept either a full model ref (`provider:model`) or a bare core name.
  const { model } = splitModelRef(raw, cfg.active);
  const core = (model.split("/").pop()?.split(":")[0] ?? model).trim();
  const hidden = Array.isArray(cfg.hidden) ? cfg.hidden : [];
  const next = hidden.filter((entry) => entry !== core && entry !== raw);
  cfg.hidden = next;
  await saveProviders(cfg);
  modelCache.clear(); // visibility changed: cached lists must not keep stale entries (breaks canonical snapping after unhide)
  return { core };
}
