import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A custom (runtime-defined) provider that is configured but whose configured
// model is not returned by its /models endpoint — the exact shape that used to
// make a freshly added provider's model disappear from /models.
let server: Server;
let dir = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith("/v1/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "glm-5.3:free", context_length: 131072 }, { id: "deepseek-v4.1-flash:free" }, { id: "deepseek/deepseek-v4.1-flash:free" }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  dir = await mkdtemp(join(tmpdir(), "tuirag-providers-"));
  const file = join(dir, "providers.json");
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      active: "groq",
      entries: { testrouter: { apiKey: "sk-test-000000", baseUrl, model: "custom-only-model" } },
      custom: {
        testrouter: {
          id: "testrouter",
          name: "Test Router",
          api: "openai",
          baseUrl,
          keyRequired: false,
          defaultModel: "custom-only-model",
        },
      },
      hidden: ["deepseek-v4.1-flash"],
    }),
    "utf8",
  );
  process.env.TUISEARCH_PROVIDERS_FILE = file;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
  delete process.env.TUISEARCH_PROVIDERS_FILE;
});

describe("custom provider models", () => {
  test("lists models of a runtime-defined provider", async () => {
    const { providerModels } = await import("../src/providers/registry");
    const models = await providerModels("testrouter");
    expect(models).toContain("glm-5.3:free");
  });

  test("still hides models flagged in the hidden list", async () => {
    const { providerModels } = await import("../src/providers/registry");
    const models = await providerModels("testrouter", undefined, true);
    expect(models).not.toContain("deepseek-v4.1-flash:free");
  });

  test("captures advertised context limits", async () => {
    const { chatModelCatalog } = await import("../src/providers/groq");
    const catalog = await chatModelCatalog(true);
    expect(catalog.contextLimits["testrouter:glm-5.3:free"]).toBe(131072);
  });

  test("always keeps the provider's configured model visible", async () => {
    const { providerModels } = await import("../src/providers/registry");
    const models = await providerModels("testrouter", undefined, true);
    expect(models).toContain("custom-only-model");
  });

  test("the combined model list keeps the configured model too", async () => {
    const { chatModels } = await import("../src/providers/groq");
    const models = await chatModels(true);
    expect(models).toContain("testrouter:custom-only-model");
  });

  test("unhideModel removes a core name from the hidden list", async () => {
    const { unhideModel, listHiddenModels } = await import("../src/providers/registry");
    await unhideModel("deepseek-v4.1-flash");
    expect(await listHiddenModels()).not.toContain("deepseek-v4.1-flash");
  });
});

describe("canonical model ids", () => {
  // Numes-style gateways list BOTH the bare id and the vendor-prefixed canonical
  // slug in /models, but chat accepts only the prefixed one (400 otherwise).
  test("bare listed id snaps to its unique prefixed twin", async () => {
    const { canonicalModelId } = await import("../src/providers/registry");
    expect(await canonicalModelId("testrouter", "deepseek-v4.1-flash:free")).toBe("deepseek/deepseek-v4.1-flash:free");
  });

  test("canonical id stays as-is", async () => {
    const { canonicalModelId } = await import("../src/providers/registry");
    expect(await canonicalModelId("testrouter", "deepseek/deepseek-v4.1-flash:free")).toBe("deepseek/deepseek-v4.1-flash:free");
  });

  test("bare-only model and unknown ids pass through unchanged", async () => {
    const { canonicalModelId } = await import("../src/providers/registry");
    expect(await canonicalModelId("testrouter", "glm-5.3:free")).toBe("glm-5.3:free");
    expect(await canonicalModelId("testrouter", "no-such-model")).toBe("no-such-model");
  });

  test("selectModel persists the canonical id", async () => {
    const { selectModel, loadProviders } = await import("../src/providers/registry");
    const info = await selectModel("testrouter:deepseek-v4.1-flash:free");
    expect(info.model).toBe("deepseek/deepseek-v4.1-flash:free");
    const cfg = await loadProviders();
    expect(cfg.entries.testrouter?.model).toBe("deepseek/deepseek-v4.1-flash:free");
  });
});

describe("provider capacity retries", () => {
  test("transient capacity 429s are retryable, daily quota is not retried", async () => {
    const { isRetryableStatus, isDailyQuotaExhausted } = await import("../src/providers/generic");
    const capacity = '{"error":{"code":429,"message":"provider capacity is exhausted","metadata":{"error_type":"provider_overloaded"}}}';
    expect(isRetryableStatus(429, capacity)).toBe(true);
    expect(isDailyQuotaExhausted(capacity)).toBe(false); // clears in minutes: use the long budget
    expect(isDailyQuotaExhausted("tokens per day limit reached, try again tomorrow")).toBe(true);
    expect(isDailyQuotaExhausted("insufficient balance, billing required")).toBe(true);
    expect(isDailyQuotaExhausted("You've used this period's free allowance. Your next rolling 7-day period starts on 16 Dec 2026")).toBe(true);
    expect(isRetryableStatus(400, "invalid model")).toBe(false);
    expect(isRetryableStatus(503, "overloaded")).toBe(true);
  });

  test("backoff grows exponentially and respects Retry-After", async () => {
    const { retryAfterMs } = await import("../src/providers/generic");
    expect(retryAfterMs(null, 0)).toBeGreaterThanOrEqual(2_000);
    expect(retryAfterMs(null, 0)).toBeLessThanOrEqual(3_000);
    expect(retryAfterMs(null, 3)).toBeGreaterThanOrEqual(16_000);
    expect(retryAfterMs(null, 3)).toBeLessThanOrEqual(17_000);
    expect(retryAfterMs(null, 9)).toBeLessThanOrEqual(31_000); // 30s cap + jitter
    const res = new Response("x", { headers: { "retry-after": "45" } });
    expect(retryAfterMs(res, 0)).toBe(45_000);
  });
});

describe("gateway 524 handling", () => {
  // Cloudflare answers a slow origin with an HTML page (524), not JSON.
  // The client must retry through it, then summarize — never dump raw HTML.
  async function withFlakyGateway(
    failFirst: number,
    run: (baseUrl: string, hits: () => number) => Promise<void>,
  ): Promise<void> {
    let count = 0;
    const srv = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        count++;
        if (count <= failFirst) {
          res.writeHead(524, { "content-type": "text/html", "retry-after": "0" });
          res.end("<!DOCTYPE html><html><head><title>cdn error</title></head><body>origin timeout</body></html>");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    try {
      await run(`http://127.0.0.1:${port}/v1`, () => count);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  const backend = (baseUrl: string) => ({
    id: "flakygw",
    api: "openai" as const,
    baseUrl,
    apiKey: "sk-test",
    model: "deepseek/deepseek-v4.1-flash:free",
    temperature: 0.2,
    maxCompletionTokens: 100,
  });

  test("retries through 524 HTML pages and then streams", async () => {
    const { streamOpenAiCompatible } = await import("../src/providers/generic");
    await withFlakyGateway(2, async (baseUrl, hits) => {
      let text = "";
      for await (const ev of streamOpenAiCompatible(backend(baseUrl), {
        messages: [{ role: "user", content: "hi" }],
      })) {
        if (ev.type === "text") text += ev.text;
      }
      expect(text).toBe("OK");
      expect(hits()).toBe(3);
    });
  });

  test("keeps retrying transient gateway failures beyond the old 12-attempt cap", async () => {
    const { streamOpenAiCompatible } = await import("../src/providers/generic");
    await withFlakyGateway(20, async (baseUrl, hits) => {
      let text = "";
      const retries: number[] = [];
      for await (const ev of streamOpenAiCompatible(backend(baseUrl), {
        messages: [{ role: "user", content: "hi" }],
      })) {
        if (ev.type === "text") text += ev.text;
        if (ev.type === "retry") retries.push(ev.attempt);
      }
      expect(text).toBe("OK");
      expect(hits()).toBe(21);
      expect(retries.length).toBeGreaterThan(12);
    });
  });

  test("404 no-endpoints (param filtering) strips optional params and retries clean", async () => {
    const { streamOpenAiCompatible } = await import("../src/providers/generic");
    let hits = 0;
    let sawEffortOnRetry = true;
    let sawCacheKey = false;
    const srv = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          hits++;
          const body = JSON.parse(raw || "{}");
          if (hits === 1) {
            expect(body.reasoning_effort).toBe("low"); // minimal mapped down for gateways
            expect(body.prompt_cache_key).toBeUndefined(); // never sent to generic gateways
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: 404, message: "No endpoints found that can handle the requested parameters.", metadata: { error_type: "not_found" } } }));
            return;
          }
          sawEffortOnRetry = "reasoning_effort" in body;
          sawCacheKey = "prompt_cache_key" in body;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    try {
      let text = "";
      for await (const ev of streamOpenAiCompatible(
        { id: "numeslike", api: "openai" as const, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test", model: "deepseek/deepseek-v4.1-flash:free", temperature: 0.2, maxCompletionTokens: 100, effort: "minimal" as const },
        { messages: [{ role: "user", content: "hi" }] },
      )) {
        if (ev.type === "text") text += ev.text;
      }
      expect(text).toBe("OK");
      expect(hits).toBe(2);
      expect(sawEffortOnRetry).toBe(false);
      expect(sawCacheKey).toBe(false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  test("persistent 524s fail with a sanitized message, not raw HTML", async () => {
    const { streamOpenAiCompatible, summarizeErrorBody } = await import("../src/providers/generic");
    expect(summarizeErrorBody(524, "<!DOCTYPE html><html>nope</html>")).toContain("524");
    expect(summarizeErrorBody(524, "<!DOCTYPE html><html>nope</html>")).not.toContain("<html");
    expect(summarizeErrorBody(400, '{"error":"bad"}')).toBe('{"error":"bad"}');
    await withFlakyGateway(999, async (baseUrl, hits) => {
      let message = "";
      try {
        for await (const _ev of streamOpenAiCompatible(backend(baseUrl), {
          messages: [{ role: "user", content: "hi" }],
        })) {
          // drain
        }
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("524");
      expect(message).not.toContain("<!DOCTYPE");
      expect(message).toContain("retried");
      expect(hits()).toBeGreaterThan(3);
    });
  });
});

describe("anthropic prompt caching", () => {
  test("system block and last tool carry ephemeral cache_control", async () => {
    const { streamAnthropic } = await import("../src/providers/generic");
    let captured: any = null;
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        captured = JSON.parse(raw || "{}");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          [
            'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"x"}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}',
            'data: {"type":"message_delta","delta":{},"usage":{"output_tokens":2}}',
            'data: {"type":"message_stop"}',
          ].join("\n\n") + "\n\n",
        );
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    try {
      let text = "";
      for await (const ev of streamAnthropic(
        { id: "anthropic", api: "anthropic", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-ant", model: "claude-test", temperature: 0.2, maxCompletionTokens: 100 },
        {
          messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }],
          tools: [{ type: "function", function: { name: "x_tool", description: "d", parameters: { type: "object" } } }],
        },
      )) {
        if (ev.type === "text") text += ev.text;
      }
      expect(text).toBe("OK");
      expect(captured.system[0].cache_control).toEqual({ type: "ephemeral" });
      expect(captured.tools[0].cache_control).toEqual({ type: "ephemeral" });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe("mid-stream connection drops", () => {
  async function withDroppingGateway(
    mode: "drop-before-content" | "drop-after-content",
    run: (baseUrl: string, hits: () => number) => Promise<void>,
  ): Promise<void> {
    let count = 0;
    const srv = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        count++;
        if (count === 1) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (mode === "drop-after-content") {
            res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
          } else {
            res.write('data: {"choices":[{"delta":{}}]}'); // incomplete line: nothing emitted yet
          }
          setTimeout(() => res.socket?.destroy(), 30);
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    try {
      await run(`http://127.0.0.1:${port}/v1`, () => count);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  const backend = (baseUrl: string) => ({
    id: "dropgw",
    api: "openai" as const,
    baseUrl,
    apiKey: "sk-test",
    model: "deepseek/deepseek-v4.1-flash:free",
    temperature: 0.2,
    maxCompletionTokens: 100,
  });

  test("socket drop before any content retries the request", async () => {
    const { streamOpenAiCompatible } = await import("../src/providers/generic");
    await withDroppingGateway("drop-before-content", async (baseUrl, hits) => {
      let text = "";
      for await (const ev of streamOpenAiCompatible(backend(baseUrl), { messages: [{ role: "user", content: "hi" }] })) {
        if (ev.type === "text") text += ev.text;
      }
      expect(text).toBe("OK");
      expect(hits()).toBe(2);
    });
  }, 40_000);

  test("socket drop after partial content surfaces a clear error without duplicating", async () => {
    const { streamOpenAiCompatible } = await import("../src/providers/generic");
    await withDroppingGateway("drop-after-content", async (baseUrl, hits) => {
      let message = "";
      try {
        for await (const _ev of streamOpenAiCompatible(backend(baseUrl), { messages: [{ role: "user", content: "hi" }] })) {
          // drain
        }
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain("connection dropped mid-stream after partial output");
      expect(hits()).toBe(1);
    });
  });
});

describe("header timeout vs long streams", () => {
  test("a stream longer than the attempt timeout completes (timeout covers headers only)", async () => {
    const { streamOpenAiCompatible } = await import("../src/providers/generic");
    const srv = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"A"}}]}\n\n');
        setTimeout(() => {
          res.write('data: {"choices":[{"delta":{"content":"B"}}]}\n\ndata: [DONE]\n\n');
          res.end();
        }, 600);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    try {
      let text = "";
      // 250ms attempt timeout, 600ms total stream: must NOT be aborted mid-stream.
      for await (const ev of streamOpenAiCompatible(
        { id: "slowgw", api: "openai" as const, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk-test", model: "m", temperature: 0.2, maxCompletionTokens: 100 },
        { messages: [{ role: "user", content: "hi" }] },
        { attemptTimeoutMs: 250 },
      )) {
        if (ev.type === "text") text += ev.text;
      }
      expect(text).toBe("AB");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe("vision detection", () => {
  test("deepseek v4 counts as vision-capable", async () => {
    const { modelSupportsImages } = await import("../src/providers/groq");
    expect(modelSupportsImages("deepseek-v4.1-flash:free")).toBe(true);
    expect(modelSupportsImages("deepseek-vl-7b")).toBe(true);
    expect(modelSupportsImages("deepseek-chat")).toBe(false);
  });
});

describe("input modality capabilities", () => {
  test("parses provider metadata fields", async () => {
    const { modelInputsFromRecord } = await import("../src/providers/registry");
    expect(modelInputsFromRecord({ architecture: { input_modalities: ["text", "image", "video"] } }))
      .toEqual(["text", "image", "video"]);
    expect(modelInputsFromRecord({ input_modalities: ["text", "audio"] })).toEqual(["text", "audio"]);
    expect(modelInputsFromRecord({ architecture: { modality: "text+image+audio->text" } }))
      .toEqual(["text", "image", "audio"]);
    expect(modelInputsFromRecord({ id: "plain" })).toBeNull();
  });

  test("falls back to model-name heuristics", async () => {
    const { heuristicInputs } = await import("../src/providers/groq");
    expect(heuristicInputs("deepseek-v4.1-flash:free")).toEqual(["text", "image"]);
    expect(heuristicInputs("gemini-2.5-flash")).toEqual(["text", "image", "video"]);
    expect(heuristicInputs("gpt-4o-audio-preview")).toEqual(["text", "image", "audio"]);
    expect(heuristicInputs("xiaomi/mimo-v2.6-pro")).toEqual(["text", "image", "video", "audio"]);
    expect(heuristicInputs("deepseek-chat")).toEqual(["text"]);
  });
});


describe("provider failover", () => {
  test("dead active provider fails over to the next configured provider mid-turn", async () => {
    const { chatStream } = await import("../src/providers/groq");
    const { addCustomProvider, setActiveProvider } = await import("../src/providers/registry");
    let flakyHits = 0;
    const flaky = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        flakyHits++;
        res.writeHead(524, { "content-type": "text/html", "retry-after": "0" });
        res.end("<!DOCTYPE html><html>timeout</html>");
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    const solid = createServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"from-solid"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await Promise.all([
      new Promise<void>((r) => flaky.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => solid.listen(0, "127.0.0.1", () => r())),
    ]);
    try {
      const flakyPort = (flaky.address() as { port: number }).port;
      const solidPort = (solid.address() as { port: number }).port;
      await addCustomProvider({ id: "flaky1", baseUrl: `http://127.0.0.1:${flakyPort}/v1`, apiKey: "sk-flaky", model: "flaky-model" });
      await addCustomProvider({ id: "solid1", baseUrl: `http://127.0.0.1:${solidPort}/v1`, apiKey: "sk-solid", model: "solid-model" });
      await setActiveProvider("flaky1");
      let text = "";
      const models: string[] = [];
      for await (const ev of chatStream({ messages: [{ role: "user", content: "hi" }] })) {
        if (ev.type === "text") text += ev.text;
        if (ev.type === "model") models.push(ev.model);
      }
      expect(text).toBe("from-solid");
      expect(models).toContain("solid-model");
      expect(flakyHits).toBeGreaterThan(3); // retried the dead provider before failing over
    } finally {
      await Promise.all([
        new Promise<void>((r) => flaky.close(() => r())),
        new Promise<void>((r) => solid.close(() => r())),
      ]);
    }
  });
});

describe("custom provider command flow", () => {
  test("addProvider creates an unknown provider with a base URL and updates it on a cold start", async () => {
    const { addProvider, loadProviders, providerModels } = await import("../src/providers/registry");
    const port = (server.address() as { port: number }).port;
    const prev = process.env.TUISEARCH_PROVIDERS_FILE;
    const dir2 = await mkdtemp(join(tmpdir(), "tuirag-providers-add-"));
    process.env.TUISEARCH_PROVIDERS_FILE = join(dir2, "providers.json");
    try {
      const created = await addProvider("nums2", {
        apiKey: "sk-test-111111",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: "deepseek/deepseek-v4.1-flash:free",
      });
      expect(created.definition.id).toBe("nums2");
      expect(created.baseUrl).toBe(`http://127.0.0.1:${port}/v1`);
      const cfg = await loadProviders();
      expect(cfg.custom?.nums2?.defaultModel).toBe("deepseek/deepseek-v4.1-flash:free");
      expect(cfg.active).toBe("nums2");
      // Re-adding a stored custom provider (e.g. after a server restart) must
      // resolve it from config rather than failing with "unknown provider".
      const updated = await addProvider("nums2", { apiKey: "sk-test-222222" });
      expect(updated.apiKey).toBe("sk-test-222222");
      expect(updated.baseUrl).toBe(`http://127.0.0.1:${port}/v1`);
      expect(await providerModels("nums2")).toContain("deepseek/deepseek-v4.1-flash:free");
    } finally {
      process.env.TUISEARCH_PROVIDERS_FILE = prev;
      await rm(dir2, { recursive: true, force: true });
    }
  });
});
