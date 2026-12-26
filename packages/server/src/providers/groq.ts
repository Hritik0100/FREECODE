import { config } from "../config";
import {
  allConfiguredModelCapabilities,
  allProviders,
  canonicalModelId,
  isModelHidden,
  loadProviders,
  modelInputsFromRecord,
  PROVIDERS,
  providerModelCapabilities,
  resolveProvider,
  splitModelRef,
  type ModelInput,
  type ProvidersConfig,
} from "./registry";
import { isRetryableProviderError, retryAfterMs, sleepAbortable, streamAnthropic, streamOpenAiCompatible } from "./generic";
import type {
  ChatMessage,
  ChatOptions,
  ProviderBackend,
  StreamEvent,
  ToolCall,
  ToolSpec,
} from "./types";

export type { ChatMessage, ChatOptions, ImageAttachment, StreamEvent, ToolCall, ToolSpec } from "./types";

function wireMessages(messages: ChatMessage[]): unknown[] {
  return messages.map(({ images, ...message }) => {
    if (!images?.length) return message;
    return {
      ...message,
      content: [
        { type: "text", text: message.content ?? "" },
        ...images.map((image) => ({ type: "image_url", image_url: { url: image.dataUrl } })),
      ],
    };
  });
}

/** Ids Groq lists on /models that cannot do a general chat completion. */
const NON_CHAT_MODEL = /whisper|transcribe|tts|voice|orpheus|prompt-guard|llama-guard|safeguard|embed|rerank|moderation/i;

const MODELS_TTL_MS = 10 * 60_000;
export type ModelCatalog = {
  models: string[];
  capabilities: Record<string, ModelInput[]>;
  /** Advertised context window (tokens) per catalog model id, when the provider lists one. */
  contextLimits: Record<string, number>;
};
let discovered: { at: number; catalog: ModelCatalog; active: string } | null = null;

/** Groq credentials may come from /provider add or the legacy .env key. */
async function groqConnection(cfg?: ProvidersConfig): Promise<{ key: string; base: string }> {
  const saved = resolveProvider("groq", cfg ?? await loadProviders());
  return {
    key: saved?.apiKey || config.groqKey,
    base: saved?.baseUrl || config.groqBaseUrl,
  };
}

type BackendChoice =
  | { kind: "groq" }
  | { kind: "generic"; backend: ProviderBackend };

/** Resolve an explicit `<provider>:<model>` selection or the active provider. */
async function resolveBackend(requested?: string): Promise<BackendChoice> {
  const cfg = await loadProviders();
  const raw = requested?.trim() ?? "";
  const colon = raw.indexOf(":");
  if (colon > 0) {
    let id = raw.slice(0, colon).toLowerCase();
    let model = raw.slice(colon + 1).trim();
    if (id === "free") {
      id = "freellmapi";
      if (!model) model = config.freeLlmModel || "auto";
    }
    const resolved = resolveProvider(id, cfg);
    if (resolved?.configured && model) {
      return {
        kind: "generic",
        backend: {
          id: resolved.definition.id,
          api: resolved.definition.api,
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          // Bare ids ("deepseek-v4.1-flash:free") 400 on gateways whose canonical
          // slug carries a vendor prefix ("deepseek/deepseek-v4.1-flash:free").
          model: await canonicalModelId(resolved.definition.id, model),
          temperature: config.groqTemperature,
          maxCompletionTokens: config.groqMaxCompletionTokens,
          effort: cfg.effort,
        },
      };
    }
  }

  const activeId = cfg.active || "pollinations";
  if (activeId === "groq") return { kind: "groq" };
  const active = resolveProvider(activeId, cfg);
  if (!active?.configured) {
    const fallback = resolveProvider("pollinations", cfg);
    if (!fallback?.configured) return { kind: "groq" };
    return {
      kind: "generic",
      backend: {
        id: fallback.definition.id,
        api: fallback.definition.api,
        baseUrl: fallback.baseUrl,
        apiKey: fallback.apiKey,
        model: await canonicalModelId(fallback.definition.id, raw || fallback.model || fallback.definition.defaultModel || ""),
        temperature: config.groqTemperature,
        maxCompletionTokens: config.groqMaxCompletionTokens,
        effort: cfg.effort,
      },
    };
  }
  return {
    kind: "generic",
    backend: {
      id: active.definition.id,
      api: active.definition.api,
      baseUrl: active.baseUrl,
      apiKey: active.apiKey,
      model: await canonicalModelId(active.definition.id, raw || active.model || active.definition.defaultModel || ""),
      temperature: config.groqTemperature,
      maxCompletionTokens: config.groqMaxCompletionTokens,
      effort: cfg.effort,
    },
  };
}

/** Which models this API key can actually call, plus the inputs each accepts.
 *  Hard-coded lists go stale the day a provider renames a model. */
export async function chatModelCatalog(force = false): Promise<ModelCatalog> {
  const cfg = await loadProviders();
  if (!force && discovered && discovered.active === cfg.active && Date.now() - discovered.at < MODELS_TTL_MS) {
    return discovered.catalog;
  }
  const models: string[] = [];
  const capabilities: Record<string, ModelInput[]> = {};
  const contextLimits: Record<string, number> = {};
  const add = (id: string, inputs: ModelInput[], contextLength?: number) => {
    if (!id) return;
    models.push(id);
    if (!capabilities[id]) capabilities[id] = inputs.length ? inputs : heuristicInputs(id);
    if (contextLength && Number.isFinite(contextLength) && contextLength > 0 && !contextLimits[id]) {
      contextLimits[id] = Math.floor(contextLength);
    }
  };

  const groq = await groqConnection();
  // Do not wait on a no-key Groq request: it only delays startup, and the
  // active provider (Gemini/OpenRouter/Ollama/...) already has its own models.
  if (groq.key) {
    try {
      const res = await fetch(`${groq.base}/models`, {
        headers: { Authorization: `Bearer ${groq.key}` },
        signal: AbortSignal.timeout(6_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { data?: Record<string, unknown>[] };
        for (const record of data.data ?? []) {
          const id = String(record.id ?? "");
          if (!id || NON_CHAT_MODEL.test(id) || /embed/i.test(id)) continue;
          // A Groq model may only be selected without a prefix while Groq is the
          // active provider; otherwise it must carry the `groq:` prefix.
          const full = cfg.active === "groq" ? id : `groq:${id}`;
          const rawLen = record.context_length ?? record.max_context_length ?? record.context_window;
          add(full, mergeInputs(modelInputsFromRecord(record), id), typeof rawLen === "number" ? rawLen : undefined);
        }
      }
    } catch {
      // keep the previous answer; the chain still degrades gracefully
    }
  }

  // Every configured provider contributes `<provider>:<model>` entries. The
  // active provider's models are also exposed without a prefix so /model works.
  const configured = await allConfiguredModelCapabilities(force);
  for (const entry of configured) {
    for (const model of entry.models) {
      const inputs = mergeInputs(model.inputs, model.id);
      add(`${entry.id}:${model.id}`, inputs, model.contextLength);
      if (entry.id === cfg.active) add(model.id, inputs, model.contextLength);
      if (entry.id === "freellmapi") add(`free:${model.id.replace(/^freellmapi:/, "")}`, inputs, model.contextLength);
    }
  }
  // A stale hide entry (from an earlier ctrl+d) must never silently hide a model
  // again; hide entries are per core name, so deletion stays consistent.
  const seen = new Set<string>();
  const visible: string[] = [];
  for (const id of models) {
    if (seen.has(id) || isModelHidden(cfg, id)) continue;
    seen.add(id);
    visible.push(id);
  }
  const visibleLimits: Record<string, number> = {};
  for (const id of visible) if (contextLimits[id]) visibleLimits[id] = contextLimits[id];
  const catalog: ModelCatalog = { models: visible, capabilities, contextLimits: visibleLimits };
  if (visible.length) discovered = { at: Date.now(), catalog, active: cfg.active };
  return visible.length ? catalog : (discovered?.active === cfg.active ? discovered.catalog : { models: [], capabilities: {}, contextLimits: {} });
}

export async function chatModels(force = false): Promise<string[]> {
  return (await chatModelCatalog(force)).models;
}

/** Advertised context window for a model id (any ref form), when known. Cheap path first: one provider's /models (registry-cached), full catalog only as fallback. */
export async function modelContextLimit(model?: string): Promise<number | undefined> {
  const raw = model?.trim();
  if (!raw) return undefined;
  const cfg = await loadProviders().catch(() => null);
  const { provider, model: bare } = splitModelRef(raw, cfg?.active ?? "");
  const providerId = provider || cfg?.active || "";
  if (providerId && providerByIdSafe(providerId)) {
    const caps = await providerModelCapabilities(providerId).catch(() => []);
    const hit = caps.find((c) => c.id === raw || splitModelRef(c.id).model === bare);
    if (hit?.contextLength) return hit.contextLength;
  }
  const catalog = await chatModelCatalog().catch(() => null);
  if (!catalog) return undefined;
  const limits = catalog.contextLimits;
  if (limits[raw]) return limits[raw];
  for (const [id, len] of Object.entries(limits)) {
    if (splitModelRef(id).model === bare) return len;
  }
  return undefined;
}

function providerByIdSafe(id: string): boolean {
  // providerModelCapabilities returns [] for unknown providers; this guard just
  // avoids a pointless fetch for obviously bogus ids (e.g. "deepseek-v4.1-flash").
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(id) && !id.includes(".");
}

// llama-4, gemma-3 and deepseek-v4 are multimodal families; without them the
// agent would refuse to use perfectly vision-capable models for attached images.
const VISION_MODEL = /claude|vl|vision|image|gpt-4o|gemini|llama-4|gemma-3|pixtral|molmo|deepseek-v4|deepseek-vl|mimo|multimodal/i;
// Families that accept video/audio. Used only when a provider returns no
// modality metadata; explicit metadata always wins.
const VIDEO_MODEL = /video|veo|sora|mimo|gemini|qwen.*vl/i;
const AUDIO_MODEL = /audio|speech|voice|tts|whisper|omni|realtime|voxtral|mimo/i;
const VISION_PREFERENCE = [
  "free:claude-sonnet-4-5",
  "free:claude-haiku-4-5",
  "free:claude-opus-4-5",
  "free:qwen2.5-vl-72b",
];

/** Best-effort input modalities from a model id when the API has no metadata. */
export function heuristicInputs(model: string): ModelInput[] {
  const id = model.toLowerCase();
  const inputs: ModelInput[] = ["text"];
  if (VISION_MODEL.test(id)) inputs.push("image");
  if (VIDEO_MODEL.test(id)) inputs.push("video");
  if (AUDIO_MODEL.test(id)) inputs.push("audio");
  return inputs;
}

/** Provider metadata and name heuristics are additive: gateways frequently
 *  omit modalities, or report text-only for models that still accept images. */
function mergeInputs(provided: ModelInput[] | null, model: string): ModelInput[] {
  return [...new Set<ModelInput>([...(provided ?? []), ...heuristicInputs(model)])];
}

export function modelSupportsImages(model: string | undefined): boolean {
  return !!model && VISION_MODEL.test(model);
}

export async function pickVisionModel(preferred?: string): Promise<string | null> {
  if (modelSupportsImages(preferred)) return preferred!;
  // 1) The ACTIVE provider's configured model comes first: attaching an image
  //    must not silently jump to whatever vision model the catalog lists first
  //    (e.g. Numes deepseek-v4.1-flash accepts images, but the old code picked
  //    an unrelated provider's model whenever the TUI sent no explicit model).
  const cfg = await loadProviders().catch(() => null);
  const activeModel = cfg ? resolveProvider(cfg.active, cfg)?.model?.trim() : "";
  const ownCandidates = [
    activeModel,
    activeModel && cfg ? `${cfg.active}:${activeModel}` : "",
    preferred,
  ].filter((c): c is string => Boolean(c));
  for (const candidate of ownCandidates) {
    if (modelSupportsImages(candidate)) return candidate;
  }
  // 2) Catalog: metadata capabilities unioned with name heuristics.
  let catalog = await chatModelCatalog().catch(() => null);
  const supports = (id: string): boolean =>
    modelSupportsImages(id) || Boolean(catalog?.capabilities[id]?.includes("image"));
  for (const candidate of ownCandidates) {
    if (supports(candidate)) return candidate;
    // Bare active-model id may be listed prefixed in the catalog.
    const prefixed = catalog ? Object.keys(catalog.capabilities).find((k) => splitModelRef(k).model === splitModelRef(candidate).model) : undefined;
    if (prefixed && supports(prefixed)) return prefixed;
  }
  let available = catalog?.models ?? [];
  if (!available.some(supports)) {
    catalog = await chatModelCatalog(true).catch(() => catalog);
    available = catalog?.models ?? (await chatModels(true).catch(() => []));
  }
  for (const model of VISION_PREFERENCE) {
    if (available.includes(model)) return model;
  }
  return available.find((m) => modelSupportsImages(m) || Boolean(catalog?.capabilities[m]?.includes("image"))) ?? null;
}

const MAX_WAIT_MS = 45_000;

type RateScope = "day" | "minute" | "requests" | "unknown";

function rateScope(body: string): RateScope {
  if (/tokens per day|TPD/i.test(body)) return "day";
  if (/tokens per minute|TPM/i.test(body)) return "minute";
  if (/requests per/i.test(body)) return "requests";
  return "unknown";
}

/** Groq writes durations as `2m58.848s`, `1.5s` or `750ms`; `ms` must win over `m`. */
function parseRetryAfter(body: string, res?: Response): number {
  const header = Number(res?.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return header * 1000;
  const text = body.match(/try again in\s+((?:[0-9.]+\s?(?:ms|h|m|s)\s?){1,4})/i);
  if (!text) return 0;
  let total = 0;
  const unit = /([0-9.]+)(ms|h|m|s)/g;
  let part: RegExpExecArray | null;
  while ((part = unit.exec(text[1]))) {
    const value = parseFloat(part[1]);
    if (!Number.isFinite(value)) continue;
    total += part[2] === "h" ? value * 3_600_000 : part[2] === "m" ? value * 60_000 : part[2] === "s" ? value * 1_000 : value;
  }
  return total;
}

function describeApiError(status: number, model: string, body: string, available: string[]): string {
  const snippet = body.replace(/\s+/g, " ").trim().slice(0, 160);
  if (status === 429) {
    const waitMin = Math.ceil(parseRetryAfter(body) / 60_000);
    const scope = rateScope(body);
    if (scope === "day") {
      return `Groq daily token limit reached on ${model}${waitMin > 0 ? ` (refills in ~${waitMin} min)` : ""}. Every model in the failover chain was drained; switch with /models or wait for the bucket.`;
    }
    if (scope === "minute") return `Groq per-minute limit reached on ${model}${waitMin > 0 ? ` (clears in ~${waitMin} min)` : ""}.`;
    return `Groq rate limit reached on ${model}: ${snippet}`;
  }
  if (status === 404 || /model_not_found|does not exist or you do not have access/i.test(body)) {
    const hint = available.length
      ? `Pick one with /models: ${available.slice(0, 6).join(", ")}.`
      : `This key lists no chat models — add/check your key with /provider add groq <key>.`;
    return `Groq has no model \`${model}\` on this API key. ${hint}`;
  }
  if (status === 401) return "Groq rejected the API key (401). Check GROQ_API_KEY in .env.";
  return `Groq API error ${status}: ${snippet}`;
}

function modelChain(preferred: string | undefined, available: string[], toolMode = false): string[] {
  const wanted = [preferred?.trim(), config.groqModel, ...config.groqFallbacks].filter(Boolean) as string[];
  const known = available.filter((m) => !isUnavailable(m));
  // When tools are in play, only fall back among configured models: arbitrary discovered
  // models may have tiny context windows and choke on the tool schema payload (413).
  const pool = toolMode ? wanted : [...wanted, ...known];
  const ordered: string[] = [];
  for (const m of pool) {
    if (m && !ordered.includes(m) && !isUnavailable(m) && (toolMode ? known.includes(m) || wanted.includes(m) : true)) ordered.push(m);
  }
  // If every candidate was 404'd once, re-probe anyway rather than dead-locking the session.
  return ordered.length ? ordered : wanted;
}

type Opened = { res: Response; model: string };

/** Models whose Groq daily bucket is spent, with the time it should free up again. */
const drainedUntil = new Map<string, number>();

function isDrained(model: string): boolean {
  const until = drainedUntil.get(model);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  drainedUntil.delete(model);
  return false;
}

/** Ids this key returned 404 for, so the next step does not re-probe them. */
const unavailableUntil = new Map<string, number>();
const UNAVAILABLE_TTL_MS = 30 * 60_000;

function isUnavailable(model: string): boolean {
  const until = unavailableUntil.get(model);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  unavailableUntil.delete(model);
  return false;
}

async function openStream(options: ChatOptions, available: string[]): Promise<Opened> {
  const groq = await groqConnection();
  // Explicit free-provider selection (model id prefixed with "free:")
  if (options.model?.startsWith("free:") && config.freeLlmBaseUrl) {
    const freeModel = options.model.slice("free:".length);
    const params: Record<string, unknown> = {
      model: freeModel,
      messages: wireMessages(options.messages),
      tools: options.tools?.length ? options.tools : undefined,
      stream: true,
      temperature: config.groqTemperature,
      max_completion_tokens: config.groqMaxCompletionTokens,
    };
    const res = await fetch(`${config.freeLlmBaseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.freeLlmKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: options.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`FreeLLM API error ${res.status}: ${body.replace(/\s+/g, " ").trim().slice(0, 160)}`);
    }
    return { res, model: freeModel };
  }

  const toolMode = !!(options.tools && options.tools.length);
  const all = modelChain(options.model, available, toolMode);
  // A known-spent bucket is not worth probing on every step, but re-probing beats giving up.
  const fresh = all.filter((m) => !isDrained(m));
  const chain = fresh.length ? fresh : all;
  let failure: { status: number; model: string; body: string } | null = null;

  for (const model of chain) {
    let dropReasoning = false;
    for (let attempt = 0; ; attempt++) {
      const params: Record<string, unknown> = {
        model,
        messages: wireMessages(options.messages),
        tools: options.tools?.length ? options.tools : undefined,
        stream: true,
        temperature: config.groqTemperature,
        max_completion_tokens: options.maxCompletionTokens ?? config.groqMaxCompletionTokens,
      };
      // Only the gpt-oss family takes reasoning_effort; other models answer 400 for the unknown field.
      if (!dropReasoning) params.reasoning_effort = options.effort ?? config.groqReasoningEffort;

      const res = await fetch(`${groq.base}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${groq.key}`, "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: options.signal,
      });

      if (res.ok) return { res, model };

      const body = await res.text().catch(() => "");
      failure = { status: res.status, model, body };

      // A dead key will not improve with the next candidate — report it immediately.
      if (res.status === 401) {
        throw new Error(describeApiError(res.status, model, body, available));
      }
      if (res.status === 403) break;

      if (res.status === 404 || /model_not_found|does not exist or you do not have access/i.test(body)) {
        unavailableUntil.set(model, Date.now() + UNAVAILABLE_TTL_MS);
        discovered = null;
        break;
      }
      if (res.status === 400 && !dropReasoning && /reasoning_effort/i.test(body)) {
        dropReasoning = true;
        continue;
      }
      if (res.status === 400 && /tool calling.*not supported|does not support.*tool|function calling.*not supported/i.test(body)) {
        unavailableUntil.set(model, Date.now() + UNAVAILABLE_TTL_MS);
        discovered = null;
        break;
      }
      if (res.status === 413 || /request too large|context.length|context_length_exceeded|maximum context/i.test(body)) {
        unavailableUntil.set(model, Date.now() + UNAVAILABLE_TTL_MS);
        discovered = null;
        break;
      }
      if (res.status !== 429) break;

      const scope = rateScope(body);
      const waitMs = parseRetryAfter(body, res);

      // A daily bucket will not refill inside a turn, so move to the next model;
      // minute/request buckets are worth sleeping on because every model shares them.
      if (scope === "day") {
        drainedUntil.set(model, Date.now() + Math.min(waitMs || 300_000, 3_600_000) + 5_000);
        break;
      }
      if (scope === "unknown" || attempt >= 2 || waitMs > MAX_WAIT_MS) break;
      await new Promise((r) => setTimeout(r, Math.max(1_000, waitMs) + 1_000));
    }
  }

  // FreeLLMAPI / generic OpenAI-compatible fallback provider
  if (config.freeLlmBaseUrl && config.freeLlmModel) {
    try {
      const params: Record<string, unknown> = {
        model: config.freeLlmModel,
        messages: wireMessages(options.messages),
        tools: options.tools?.length ? options.tools : undefined,
        stream: true,
        temperature: config.groqTemperature,
        max_completion_tokens: options.maxCompletionTokens ?? config.groqMaxCompletionTokens,
      };
      const res = await fetch(`${config.freeLlmBaseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.freeLlmKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(params),
        signal: options.signal,
      });
      if (res.ok) return { res, model: config.freeLlmModel };
      const body = await res.text().catch(() => "");
      failure = { status: res.status, model: config.freeLlmModel, body };
    } catch (err) {
      // ignore, fall through to throw
    }
  }

  if (failure) throw new Error(describeApiError(failure.status, failure.model, failure.body, available));
  throw new Error(
    `No Groq chat model left to try (${all.join(", ") || config.groqModel}). Refresh with /models or add a key with /provider add groq <key>.`,
  );
}

export async function* chatStream(options: ChatOptions): AsyncGenerator<StreamEvent> {
  // The reasoning level is a saved setting; callers may override it per turn.
  if (!options.effort) {
    const cfg = await loadProviders();
    options = { ...options, effort: cfg.effort };
  }
  const choice = await resolveBackend(options.model);
  if (choice.kind === "generic") {
    if (!choice.backend.baseUrl) throw new Error(`${choice.backend.id} has no base URL — set it with /provider add ${choice.backend.id} <key> <base-url>`);
    const streamOnce = (backend: ProviderBackend, opts?: { waitBudgetMs: number; maxRetries: number; attemptTimeoutMs: number }) =>
      backend.api === "anthropic" ? streamAnthropic(backend, options) : streamOpenAiCompatible(backend, options, opts);
    // When another configured provider could take over, don't burn the full
    // 5-minute retry budget on a dying primary first — fail over sooner.
    const cfgForBackup = await loadProviders().catch(() => null);
    const hasBackup = cfgForBackup
      ? allProviders().some((d) => d.id !== choice.backend.id && resolveProvider(d.id, cfgForBackup)?.configured)
      : false;
    const primaryOpts = hasBackup ? { waitBudgetMs: 90_000, maxRetries: 8, attemptTimeoutMs: 120_000 } : undefined;
    // If the whole provider chain stays down (gateway 502/503/504/524), keep
    // retrying instead of ending the turn. The agent stays cancellable with Esc.
    const retryDeadline = Date.now() + Math.max(config.providerRetryWaitMs, 60_000);
    const visible = (ev: StreamEvent): boolean => ev.type !== "model" && ev.type !== "retry";
    let round = 0;
    for (;;) {
      let emitted = false;
      try {
        for await (const ev of streamOnce(choice.backend, primaryOpts)) {
          if (visible(ev)) emitted = true;
          yield ev;
        }
        return;
      } catch (err) {
        // Provider failover: if the active provider died before emitting anything
        // visible this step (524 storm, capacity exhaustion, socket reset), the
        // SAME request can safely restart on another configured provider — the
        // turn continues instead of dying. After partial output, never switch
        // (would duplicate text/tool calls); surface the original error.
        if (emitted || options.signal?.aborted) throw err;
        // TUISEARCH_NO_PROVIDER_FAILOVER disables switching backends, but the
        // same provider is still retried automatically below.
        const cfg = process.env.TUISEARCH_NO_PROVIDER_FAILOVER === "1" ? null : await loadProviders().catch(() => null);
        if (cfg) {
          let attempts = 0;
          // User-curated custom providers first (their configured fallbacks), then builtins.
          const builtinIds = new Set(PROVIDERS.map((p) => p.id));
          const orderedDefs = [...allProviders().filter((d) => !builtinIds.has(d.id)), ...allProviders().filter((d) => builtinIds.has(d.id))];
          const dbg = process.env.TUISEARCH_DEBUG_FAILOVER === "1";
          // Time-budgeted, not count-budgeted: dead candidates usually fail in
          // milliseconds (403/404/quota), so counting them starves live backups
          // later in the list. Stop after ~60s of total failover effort.
          const failoverDeadline = Date.now() + 60_000;
          for (const def of orderedDefs) {
            if (Date.now() > failoverDeadline || options.signal?.aborted) break;
            if (def.id === choice.backend.id) continue;
            const resolved = resolveProvider(def.id, cfg);
            if (!resolved?.configured) continue;
            const model = await canonicalModelId(def.id, resolved.model || choice.backend.model).catch(() => resolved.model || choice.backend.model);
            if (!model) continue;
            if (dbg) console.error(`[failover] candidate ${def.id} model=${model}`);
            // Skip candidates whose (canonicalized) model is not even listed (typo'd
            // model, unpulled Ollama model): a /models fetch is cached and far
            // cheaper than burning failover time on a guaranteed 404.
            const caps = await providerModelCapabilities(def.id).catch(() => []);
            if (caps.length && !caps.some((c) => c.id === model)) {
              if (dbg) console.error(`[failover] skip ${def.id}: configured model not listed`);
              continue;
            }
            attempts++;
            const backup: ProviderBackend = {
              id: resolved.definition.id,
              api: resolved.definition.api,
              baseUrl: resolved.baseUrl,
              apiKey: resolved.apiKey,
              model,
              temperature: config.groqTemperature,
              maxCompletionTokens: config.groqMaxCompletionTokens,
              effort: cfg.effort,
            };
            try {
              for await (const ev of streamOnce(backup, { waitBudgetMs: 30_000, maxRetries: 2, attemptTimeoutMs: 60_000 })) {
                if (visible(ev)) emitted = true;
                yield ev;
              }
              return;
            } catch (failErr) {
              if (emitted) throw failErr;
              if (dbg) console.error(`[failover] ${def.id} failed: ${(failErr as Error).message.slice(0, 160)}`);
              continue; // try the next configured provider
            }
          }
        }
        if (!isRetryableProviderError(err)) throw err;
        if (options.signal?.aborted) throw err;
        if (Date.now() >= retryDeadline) throw err;
        round++;
        const wait = Math.max(5_000, retryAfterMs(null, Math.min(round + 1, 9)));
        yield {
          type: "retry",
          attempt: round,
          delayMs: wait,
          message: `${choice.backend.id} gateway unavailable — retrying the provider chain: ${(err as Error).message.replace(/\s+/g, " ").slice(0, 180)}`,
        };
        await sleepAbortable(wait, options.signal);
        if (options.signal?.aborted) throw err;
        continue;
      }
    }
  }
  const groq = await groqConnection();
  if (!groq.key) throw new Error("No provider configured. Run /provider add groq <key>, or set GROQ_API_KEY in .env");
  const available = await chatModels();
  let { res, model } = await openStream(options, available);

  // A reasoning model can spend the entire completion budget on reasoning and
  // end the stream with finish_reason "length" and no content or tool calls —
  // the "agent went silent after one tool call" failure. Retry once with a
  // 4x budget instead of surfacing a silent turn.
  for (let attempt = 0; ; attempt++) {
    if (!res.body) throw new Error(`Groq returned an empty response from ${model}`);
    yield { type: "model", model };
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finishReason: string | null = null;
    let emittedText = false;
    let streamDropped = false;

    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      let stallTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            stallTimer = setTimeout(() => reject(new Error(`groq provider stalled: no data for 180s (${model})`)), 180_000);
          }),
        ]);
      } catch {
        // Socket reset / stall mid-stream (ECONNRESET on free gateways): stop
        // reading here; the silent-retry below reopens when nothing was emitted.
        await reader.cancel().catch(() => undefined);
        streamDropped = true;
        break;
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
      }
      if (chunk.done) break;
      const value = chunk.value;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, sep).trim();
        buffer = buffer.slice(sep + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        let chunk: any;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (chunk.usage) {
          yield { type: "usage", usage: chunk.usage };
          continue;
        }
        const delta = choice?.delta;
        if (!delta) continue;
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
        if (delta.content) {
          emittedText = true;
          yield { type: "text", text: delta.content };
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const entry = toolAcc.get(idx) ?? { id: "", name: "", args: "" };
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.name += tc.function.name;
            if (tc.function?.arguments) entry.args += tc.function.arguments;
            toolAcc.set(idx, entry);
          }
        }
      }
    }

    const toolCalls: ToolCall[] = Array.from(toolAcc.values()).map((t) => ({
      id: t.id || `call_${Math.random().toString(36).slice(2)}`,
      name: t.name,
      arguments: t.args || "{}",
    }));
    if (toolCalls.length > 0) yield { type: "tool_calls", tool_calls: toolCalls };

    const silent = !emittedText && toolCalls.length === 0;
    if (!silent || attempt >= 1 || options.signal?.aborted) return;

    // 2x, capped: a 4x/64k silent retry is a token bomb on flaky reasoning turns.
    const bumped = Math.min((options.maxCompletionTokens ?? config.groqMaxCompletionTokens) * 2, 32_768);
    ({ res, model } = await openStream({ ...options, maxCompletionTokens: bumped }, available));
  }
}
