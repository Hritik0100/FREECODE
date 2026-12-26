import { config } from "../config";
import type {
  ChatMessage,
  ChatOptions,
  ProviderBackend,
  StreamEvent,
  ToolCall,
} from "./types";

/** Providers disagree on usage keys: OpenAI uses prompt/completion, Anthropic input/output. */
function normalizedUsage(usage: any): { prompt_tokens: number; completion_tokens: number } {
  return {
    prompt_tokens: Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0,
    completion_tokens: Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0,
  };
}

function wireOpenAiMessages(messages: ChatMessage[]): unknown[] {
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

/**
 * Gateways answer 429/5xx for transient capacity problems. Kilo-style clients
 * only look reliable because they retry these with backoff; without it a burst
 * of "provider capacity is exhausted" surfaces as a failed turn.
 */
export function isRetryableStatus(status: number, body: string): boolean {
  if (status === 408 || status === 425 || status === 429) return true;
  if (status >= 500) return true;
  return /overloaded|capacity|rate.?limit|try again|temporar/i.test(body);
}

/**
 * A daily-quota/billing refusal will not clear inside a turn's retry window —
 * fail fast instead of burning the whole wait budget. Capacity/overload 429s
 * (Numes free models at peak) clear in seconds-to-minutes and DO get retried.
 */
export function isDailyQuotaExhausted(body: string): boolean {
  return /tokens per day|\bTPD\b|daily.*(limit|quota|exhaust|cap)|quota.*(reset|refill).*(day|tomorrow|24)|insufficient.*(quota|balance|credit)|billing|free allowance|allowance.*(exhausted|used|period)|rolling.*period|period.*starts on|usage limit|weekly.*limit|monthly.*limit/i.test(body);
}

/**
 * Some OpenAI-compatible gateways reject optional params (`stream_options`,
 * `reasoning_effort`) with a 400. Retrying without them works but costs a full
 * round trip on *every* turn. Remember the rejection per provider so later
 * turns skip the doomed first request.
 */
const providerParamPrefs = new Map<string, { noUsage?: boolean; noEffort?: boolean; noCacheKey?: boolean }>();

/**
 * Gateways front their origin with Cloudflare: a slow origin comes back as a
 * full HTML error page (524 origin timeout, 522, 503…) instead of JSON.
 * Dumping that page into the transcript is useless — summarize it. JSON
 * provider errors pass through untouched (they carry the useful message).
 */
export function summarizeErrorBody(status: number, body: string): string {
  const trimmed = body.trim();
  if (/^(<!doctype|<html[\s>])/i.test(trimmed) || /<html[\s>]/.test(trimmed.slice(0, 200))) {
    const kind =
      status === 524 ? "origin timeout (gateway waited, provider never answered in time)" :
      status === 522 ? "origin unreachable (gateway could not connect)" :
      status === 503 || status === 502 ? "gateway/bad-origin error" :
      "gateway HTML error page";
    return `HTTP ${status} ${kind} — provider overloaded or slow; retrying usually clears it`;
  }
  return trimmed;
}

export function retryAfterMs(res: Response | null, attempt: number): number {
  const header = res?.headers.get("retry-after")?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 0), 60_000);
  }
  // Exponential backoff 2s → 4s → 8s → 16s → 30s cap, plus up to 1s jitter so
  // concurrent turns do not retry in lockstep against the same overloaded pool.
  const base = Math.min(2_000 * 2 ** attempt, 30_000);
  return base + Math.floor(Math.random() * 1_000);
}

/** Whether an error thrown by a provider call is worth retrying automatically. */
export function isRetryableProviderError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (isDailyQuotaExhausted(message)) return false;
  if (/API error (?:408|425|429|5\d\d)\b/i.test(message)) return true;
  if (/bad gateway|gateway timeout|origin timeout|origin unreachable|overloaded|capacity|rate.?limit|temporar/i.test(message)) return true;
  if (/connection dropped|network error|fetch failed|timed out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket|no response|empty response|provider stalled/i.test(message)) return true;
  return false;
}

/** Wait, but wake up immediately when the turn is cancelled. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

async function* parseOpenAiSse(res: Response, model: string, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
  if (!res.body) throw new Error(`empty response from provider (${model})`);
  yield { type: "model", model };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let buffer = "";
  // Gateways sometimes hold the connection open and stop sending. Without this
  // the turn sits on "agent is working" forever: no bytes, no done, no error.
  const stallMs = 180_000;

  while (true) {
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let read: Awaited<ReturnType<typeof reader.read>>;
    try {
      read = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          stallTimer = setTimeout(
            () => reject(new Error(`provider stalled: no data for ${Math.round(stallMs / 1000)}s (${model})`)),
            stallMs,
          );
        }),
      ]);
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
    if (read.done) break;
    buffer += decoder.decode(read.value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, sep).trim();
      buffer = buffer.slice(sep + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]" || !payload) continue;
      let chunk: any;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      if (signal?.aborted) return;
      if (chunk.usage) yield { type: "usage", usage: normalizedUsage(chunk.usage) };
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning) yield { type: "reasoning", text: reasoning };
      if (delta.content) yield { type: "text", text: delta.content };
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

  const calls: ToolCall[] = Array.from(toolAcc.values()).map((t) => ({
    id: t.id || `call_${Math.random().toString(36).slice(2)}`,
    name: t.name,
    arguments: t.args || "{}",
  }));
  if (calls.length) yield { type: "tool_calls", tool_calls: calls };
}

export async function* streamOpenAiCompatible(
  backend: ProviderBackend,
  options: ChatOptions,
  opts?: { attemptTimeoutMs?: number; waitBudgetMs?: number; maxRetries?: number },
): AsyncGenerator<StreamEvent> {
  const params: Record<string, unknown> = {
    model: backend.model,
    messages: wireOpenAiMessages(options.messages),
    tools: options.tools?.length ? options.tools : undefined,
    stream: true,
    temperature: backend.temperature,
    max_completion_tokens: options.maxCompletionTokens ?? backend.maxCompletionTokens,
  };
  const prefs = providerParamPrefs.get(backend.id) ?? {};
  // Ask OpenAI-compatible APIs to emit the final usage chunk. Some gateways
  // reject the field, so the retry below removes it on a 400 — and remembers
  // the provider so the next turn skips it entirely.
  if (!prefs.noUsage) params.stream_options = { include_usage: true };
  // Reasoning models accept this; plain chat models answer 400 and the retry
  // below drops it, so a saved effort never breaks an ordinary model.
  // "minimal" is OpenAI-only vocabulary — gateways reject/filter it (Numes
  // answers 404 "no endpoints found" for the whole request), so map it down.
  const effortRaw = options.effort ?? backend.effort;
  const effort = effortRaw === "minimal" && backend.id !== "openai" ? "low" : effortRaw;
  if (effort && !prefs.noEffort) params.reasoning_effort = effort;
  // Stable cache key so OpenAI-compatible providers can reuse the (large,
  // mostly static) prompt prefix across steps instead of re-billing it.
  // Direct OpenAI only: free gateways proxy to many backends and unknown
  // params make them answer 404 "no endpoints found" instead of ignoring it.
  if (backend.id === "openai" && !prefs.noCacheKey) params.prompt_cache_key = `${backend.id}:${backend.model}`.slice(0, 64);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(backend.apiKey ? { Authorization: `Bearer ${backend.apiKey}` } : {}),
  };
  if (backend.id === "openrouter") {
    headers["HTTP-Referer"] = "https://freecode.local";
    headers["X-Title"] = "FREECODE";
  }

  let res: Response | null = null;
  let errorBody = "";
  let retries = 0;
  let adjust = 0;
  const startedAt = Date.now();
  // Kilo-grade patience for transient capacity: free-pool overload windows
  // (Numes "provider capacity is exhausted") often need 1-3 minutes to clear,
  // and a 60s/5-try budget surfaces that as a failed turn. Daily-quota refusals
  // are exempt (fail fast below). Esc/abort still wakes the sleep immediately.
  // The budget counts SLEEP time only: a 524 attempt itself burns ~100s inside
  // Cloudflare, and counting that against the budget starved retries exactly
  // when they were needed. A separate overall deadline bounds the worst case.
  const waitBudgetMs = opts?.waitBudgetMs ?? config.providerRetryWaitMs;
  const overallDeadlineMs = Math.max(900_000, waitBudgetMs * 2);
  const maxRetries = opts?.maxRetries ?? config.providerMaxRetries;
  const attemptTimeoutMs = opts?.attemptTimeoutMs ?? 180_000;
  let waitedMs = 0;
  for (;;) {
    if (options.signal?.aborted) break;
    // Header timeout ONLY: clear the timer once response headers arrive. The
    // SSE stall detector (180s without data) owns the streaming phase — a
    // wall-clock abort here would kill long-but-healthy generations mid-stream
    // ("connection dropped after partial output — The operation timed out").
    const controller = new AbortController();
    const headerTimer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    const attemptSignal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    try {
      res = await fetch(`${backend.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(params),
        signal: attemptSignal,
      });
      clearTimeout(headerTimer);
    } catch (err) {
      clearTimeout(headerTimer);
      // Network reset / DNS / header timeout: retryable like a 5xx, unless
      // the USER aborted (then the turn is over either way).
      if (options.signal?.aborted) throw err;
      const timedOut = (err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError";
      res = null;
      errorBody = timedOut
        ? `request timed out after ${Math.round(attemptTimeoutMs / 1000)}s with no response`
        : `network error: ${(err as Error).message}`;
      if (
        retries < maxRetries &&
        waitedMs + 2_000 <= waitBudgetMs &&
        Date.now() - startedAt <= overallDeadlineMs
      ) {
        const wait = retryAfterMs(null, retries);
        retries++;
        waitedMs += wait;
        yield {
          type: "retry",
          attempt: retries,
          delayMs: wait,
          message: `${backend.id}: ${errorBody}`,
        };
        await sleepAbortable(wait, options.signal);
        if (options.signal?.aborted) break;
        continue;
      }
      break;
    }
    if (res.ok) {
      // Stream now, inside the retry loop: sockets get reset mid-stream
      // (ECONNRESET) especially on free gateways. If nothing visible was
      // emitted yet, the whole request can safely restart with backoff;
      // after content has streamed, surface a clear error instead.
      let emittedContent = false;
      try {
        for await (const ev of parseOpenAiSse(res, backend.model, options.signal)) {
          if (ev.type !== "model") emittedContent = true;
          yield ev;
        }
        return;
      } catch (err) {
        if (options.signal?.aborted) throw err;
        const cause = (err as Error & { cause?: { message?: string; code?: string } }).cause;
        const detail = `${(err as Error).message}${cause?.code ? ` (${cause.code})` : ""}`.trim();
        if (!emittedContent && retries < maxRetries && Date.now() - startedAt <= overallDeadlineMs) {
          const wait = retryAfterMs(null, retries);
          if (waitedMs + wait <= waitBudgetMs) {
            retries++;
            waitedMs += wait;
            res = null;
            errorBody = `connection dropped before any output (${detail})`;
            yield {
              type: "retry",
              attempt: retries,
              delayMs: wait,
              message: `${backend.id}: ${errorBody}`,
            };
            await sleepAbortable(wait, options.signal);
            continue;
          }
        }
        const note = retries ? ` (retried ${retries}x)` : "";
        throw new Error(
          `${backend.id} API error: connection dropped mid-stream${emittedContent ? " after partial output" : ""} — ${detail}${note}`,
        );
      }
    }
    errorBody = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 300);
    // Optional-param rejection: strict gateways answer 400, OpenRouter-style
    // routers answer 404 "No endpoints found that can handle the requested
    // parameters" (they filter endpoints by supported params). Either way:
    // drop every optional param still present, remember it, and retry once
    // clean instead of failing the turn.
    if (
      (res.status === 400 || res.status === 404) &&
      adjust < 4 &&
      /prompt_cache_key|reasoning_effort|stream_options|include_usage|no endpoints found/i.test(errorBody)
    ) {
      const nextPrefs = { ...providerParamPrefs.get(backend.id) };
      let stripped = false;
      if ("prompt_cache_key" in params) {
        delete params.prompt_cache_key;
        nextPrefs.noCacheKey = true;
        stripped = true;
      }
      if ("reasoning_effort" in params) {
        delete params.reasoning_effort;
        nextPrefs.noEffort = true;
        stripped = true;
      }
      if ("stream_options" in params) {
        delete params.stream_options;
        nextPrefs.noUsage = true;
        stripped = true;
      }
      if (!stripped) break;
      providerParamPrefs.set(backend.id, nextPrefs);
      adjust++;
      continue;
    }
    // A few OpenAI-compatible APIs only accept `max_tokens`.
    if (res.status === 400 && adjust < 4 && /max_completion_tokens|max_tokens/i.test(errorBody)) {
      delete params.max_completion_tokens;
      params.max_tokens = options.maxCompletionTokens ?? backend.maxCompletionTokens;
      adjust++;
      continue;
    }
    if (retries < maxRetries && isRetryableStatus(res.status, errorBody) && !isDailyQuotaExhausted(errorBody)) {
      const wait = retryAfterMs(res, retries);
      if (options.signal?.aborted) break;
      if (waitedMs + wait > waitBudgetMs) break;
      if (Date.now() - startedAt > overallDeadlineMs) break;
      retries++;
      waitedMs += wait;
      yield {
        type: "retry",
        attempt: retries,
        delayMs: wait,
        message: `${backend.id} HTTP ${res.status}: ${summarizeErrorBody(res.status, errorBody)}`,
      };
      await sleepAbortable(wait, options.signal);
      continue;
    }
    break;
  }
  if (!res) {
    const note = retries ? ` (retried ${retries}x)` : "";
    throw new Error(`${backend.id} API error: ${summarizeErrorBody(0, errorBody) || "no response"}${note}`);
  }
  if (!res.ok) {
    const note = retries ? ` (retried ${retries}x)` : "";
    const cleanBody = summarizeErrorBody(res.status, errorBody);
    const modelHint =
      (res.status === 400 || res.status === 404) && /not a valid model|invalid.*model|model.*not found|unknown model|no endpoints found/i.test(errorBody)
        ? ` — "${backend.model}" was rejected by ${backend.id}; pick the exact id from /models (some gateways require the full canonical slug, e.g. "deepseek/deepseek-v4.1-flash:free")`
        : "";
    throw new Error(`${backend.id} API error ${res.status}: ${cleanBody}${note}${modelHint}`);
  }
  // Unreachable: ok responses stream (and return/throw) inside the loop above.
  throw new Error(`${backend.id} API error: no response`);
}

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

function wireAnthropicMessages(messages: ChatMessage[]): { system: string; messages: { role: "user" | "assistant"; content: AnthropicBlock[] }[] } {
  let system = "";
  const out: { role: "user" | "assistant"; content: AnthropicBlock[] }[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      system = [system, message.content ?? ""].filter(Boolean).join("\n");
      continue;
    }
    if (message.role === "tool") {
      out.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: message.tool_call_id ?? "", content: message.content ?? "" }],
      });
      continue;
    }
    const content: AnthropicBlock[] = [];
    if (message.content) content.push({ type: "text", text: message.content });
    for (const image of message.images ?? []) {
      const match = image.dataUrl.match(/^data:image\/([\w+]+);base64,(.*)$/);
      if (match) {
        content.push({ type: "image", source: { type: "base64", media_type: `image/${match[1]}`, data: match[2] } });
      }
    }
    for (const call of message.tool_calls ?? []) {
      content.push({
        type: "tool_use",
        id: call.id,
        name: call.function.name,
        input: JSON.parse(call.function.arguments || "{}") as Record<string, unknown>,
      });
    }
    out.push({ role: message.role === "assistant" ? "assistant" : "user", content });
  }
  // Rolling cache breakpoint: mark the last block of the last message so the
  // whole history prefix (tool results included) is cacheable next step.
  // Without it only the system/tools benefit and every prior tool result is
  // re-billed uncached on each step.
  const last = out[out.length - 1];
  if (last && last.content.length) {
    const block = last.content[last.content.length - 1] as { type: string; cache_control?: { type: string } };
    if (block.type === "text" || block.type === "tool_result" || block.type === "tool_use") {
      block.cache_control = { type: "ephemeral" };
    }
  }
  return { system, messages: out };
}

export async function* streamAnthropic(
  backend: ProviderBackend,
  options: ChatOptions,
): AsyncGenerator<StreamEvent> {
  const { system, messages } = wireAnthropicMessages(options.messages);
  const body: Record<string, unknown> = {
    model: backend.model,
    max_tokens: options.maxCompletionTokens ?? backend.maxCompletionTokens,
    messages,
    stream: true,
    temperature: backend.temperature,
  };
  // Prompt caching: the system block and tool definitions are byte-stable across
  // steps of a turn, so mark them ephemeral-cacheable. Anthropic charges a small
  // write premium once, then reads are ~10x cheaper — this is the main token-cost
  // lever on Claude backends (OpenAI-compatible gateways cache prefixes themselves).
  if (system) body.system = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
  if (options.tools?.length) {
    body.tools = options.tools.map((t, i) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
      ...(i === options.tools!.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
  }
  const res = await fetch(`${backend.baseUrl}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": backend.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`anthropic API error ${res.status}: ${text}`);
  }
  if (!res.body) throw new Error("empty response from anthropic");
  yield { type: "model", model: backend.model };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const calls = new Map<number, { id: string; name: string; args: string }>();
  let buffer = "";

  while (true) {
    // Stall guard (matches the OpenAI-compatible reader): a held-open stream
    // with no bytes must fail instead of hanging the turn forever.
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let read: Awaited<ReturnType<typeof reader.read>>;
    try {
      read = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          stallTimer = setTimeout(
            () => reject(new Error(`anthropic provider stalled: no data for 180s (${backend.model})`)),
            180_000,
          );
        }),
      ]);
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
    }
    const { done, value } = read;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, sep).trim();
      buffer = buffer.slice(sep + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let event: any;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }
      if (signalAborted(options.signal)) return;
      switch (event.type) {
        case "content_block_start": {
          const block = event.content_block;
          if (block?.type === "tool_use") {
            calls.set(event.index ?? calls.size, { id: block.id ?? "", name: block.name ?? "", args: "" });
          }
          break;
        }
        case "content_block_delta": {
          const delta = event.delta;
          if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
            yield { type: "reasoning", text: delta.thinking };
          }
          if (delta?.type === "text_delta" && delta.text) yield { type: "text", text: delta.text };
          if (delta?.type === "input_json_delta" && delta.partial_json) {
            const idx = event.index ?? 0;
            const entry = calls.get(idx) ?? { id: "", name: "", args: "" };
            entry.args += delta.partial_json;
            calls.set(idx, entry);
          }
          break;
        }
        case "message_start":
          if (event.message?.usage) yield { type: "usage", usage: normalizedUsage(event.message.usage) };
          break;
        case "message_delta":
          if (event.usage) yield { type: "usage", usage: normalizedUsage(event.usage) };
          break;
      }
    }
  }

  const toolCalls: ToolCall[] = Array.from(calls.values()).map((c) => ({
    id: c.id || `call_${Math.random().toString(36).slice(2)}`,
    name: c.name,
    arguments: c.args || "{}",
  }));
  if (toolCalls.length) yield { type: "tool_calls", tool_calls: toolCalls };
}

function signalAborted(signal?: AbortSignal): boolean {
  return !!signal?.aborted;
}
