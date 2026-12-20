import { chatStream } from "../providers/groq";
import type { ChatMessage, ToolCall, ToolSpec } from "../providers/types";

/**
 * A small, fast browser sub-agent.
 *
 * The coding agent's own loop is expensive: every browser step costs a full
 * round trip through the big coding context (system prompt, repo context,
 * transcript). This sub-agent exists so a whole web job — open, fill five
 * fields, submit, read the confirmation — runs inside ONE tool call with a tiny
 * context that contains only the task and the last page observation.
 *
 * It has no filesystem, shell or MCP tools on purpose: it can only act on the
 * page and then report back.
 */

export type BrowserStepOutcome = { ok: boolean; observation: string };

export type BrowserAgentOptions = {
  task: string;
  url?: string;
  maxSteps: number;
  model?: string;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
  /** Run one or more steps (batch) on the shared browser and return what the page says. */
  run: (steps: Record<string, unknown>[]) => Promise<BrowserStepOutcome>;
};

export type BrowserAgentResult = {
  success: boolean;
  result: string;
  steps: { action: string; ok: boolean; note: string }[];
};

const STEP_PROPERTIES: Record<string, unknown> = {
  action: {
    type: "string",
    description:
      "open, click, dblclick, fill, type, press, select, hover, focus, check, uncheck, scroll, scrollintoview, wait, back, forward, reload, upload, eval, get",
  },
  selector: { type: "string", description: "Durable CSS selector or an @e ref from the observation" },
  text: { type: "string", description: "Text to type (fill/type) or content to wait for" },
  value: { type: "string", description: "Value for select/get, or scroll direction" },
  key: { type: "string", description: "Key for press, e.g. Enter" },
  url: { type: "string", description: "URL for open, or URL fragment for wait" },
  files: { type: "array", items: { type: "string" }, description: "Absolute or workspace-relative paths for upload" },
  script: { type: "string", description: "JavaScript for eval" },
};

const BROWSER_STEP_TOOL: ToolSpec = {
  type: "function",
  function: {
    name: "browser_step",
    description:
      "Run one or more browser steps. Put every step you already know into ONE `steps` array (e.g. five file uploads, then the submit click) instead of calling again for each one. Selectors must be durable CSS (or @e refs from this observation).",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          description: "Ordered steps to run in one batch",
          items: { type: "object", properties: STEP_PROPERTIES, required: ["action"] },
        },
      },
      required: ["steps"],
    },
  },
};

const FINISH_TOOL: ToolSpec = {
  type: "function",
  function: {
    name: "finish",
    description: "Stop and report the concrete outcome of the task (reference numbers, what you saw, what is left).",
    parameters: {
      type: "object",
      properties: {
        result: { type: "string", description: "The outcome in one or two sentences" },
        success: { type: "boolean", description: "True only when the task is actually done" },
      },
      required: ["result"],
    },
  },
};

const SYSTEM = `You are a fast, focused browser sub-agent. You drive one Chrome page and finish the task in as few steps as possible.

RULES
- Every reply must be a tool call. Never ask questions; make the sensible choice.
- Prefer one browser_step call with ALL independent steps in its steps array. Only wait for a new observation when the next step truly depends on what the page said.
- Use stable CSS selectors (input[type=file], #id, name=..., button[type=submit]) rather than brittle long paths. @e refs from the observation are fine for this page.
- Verify the result on the page, then call finish with the concrete outcome.
- If the page needs a login, OTP, CAPTCHA or payment confirmation that you cannot do, call finish with success=false and say exactly what the human must do.`;

function parseSteps(raw: string): Record<string, unknown>[] {
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(raw || "{}") as Record<string, unknown>;
  } catch {
    return [];
  }
  const list = Array.isArray(args.steps) ? args.steps : [];
  return list
    .filter((step): step is Record<string, unknown> => Boolean(step) && typeof step === "object")
    .slice(0, 12);
}

function describeStep(step: Record<string, unknown>): string {
  const action = typeof step.action === "string" ? step.action : "step";
  const target =
    (typeof step.selector === "string" && step.selector) ||
    (typeof step.url === "string" && step.url) ||
    (typeof step.text === "string" && step.text) ||
    (typeof step.key === "string" && step.key) ||
    "";
  return target ? `${action} ${String(target).slice(0, 60)}` : action;
}

export async function runBrowserAgent(options: BrowserAgentOptions): Promise<BrowserAgentResult> {
  const steps: BrowserAgentResult["steps"] = [];
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: [
        `TASK: ${options.task}`,
        options.url ? `START URL: ${options.url}` : "",
        "Start by calling browser_step. Use one call with every step you already know.",
      ]
        .filter(Boolean)
        .join("\n"),
    },
  ];
  let lastObservation = "";
  let nudges = 0;

  for (let step = 0; step < options.maxSteps; step++) {
    if (options.signal?.aborted) throw new DOMException("aborted", "AbortError");
    let text = "";
    let calls: ToolCall[] = [];
    for await (const event of chatStream({
      messages,
      tools: [BROWSER_STEP_TOOL, FINISH_TOOL],
      model: options.model,
      signal: options.signal,
      maxCompletionTokens: 900,
    })) {
      if (event.type === "text") text += event.text;
      else if (event.type === "tool_calls") calls = event.tool_calls;
    }

    if (!calls.length) {
      if (!lastObservation || nudges >= 2) {
        return {
          success: false,
          result: text.trim() || "the browser sub-agent stopped without an answer",
          steps,
        };
      }
      nudges += 1;
      messages.push({ role: "assistant", content: text || null });
      messages.push({
        role: "user",
        content: `Keep going with a browser_step call, or call finish if the task is done. Last page state:\n${lastObservation.slice(0, 3_000)}`,
      });
      continue;
    }

    messages.push({
      role: "assistant",
      content: text || null,
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    for (const call of calls) {
      if (call.name === "finish") {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
        } catch {
          // fall through with an empty result
        }
        const result = typeof parsed.result === "string" ? parsed.result : "";
        return {
          success: parsed.success === true && Boolean(result.trim()),
          result: result.trim() || "finished without a written result",
          steps,
        };
      }

      const plan = parseSteps(call.arguments);
      if (!plan.length) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: "error: browser_step needs a non-empty steps array",
        });
        continue;
      }

      const labels = plan.map(describeStep).join(" → ");
      options.onProgress?.(`[agent ${step + 1}] ${labels}`);
      let outcome: BrowserStepOutcome;
      try {
        outcome = await options.run(plan);
      } catch (err) {
        outcome = { ok: false, observation: `error: ${(err as Error).message}` };
      }
      steps.push({ action: labels, ok: outcome.ok, note: outcome.observation.slice(0, 200) });
      lastObservation = outcome.observation;
      options.onProgress?.(`[agent ${step + 1}] ${outcome.ok ? "ok" : "failed"} · ${outcome.observation.replace(/\s+/g, " ").slice(0, 140)}`);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: outcome.observation.slice(0, 6_000),
      });
    }
  }

  return {
    success: false,
    result: `stopped after ${options.maxSteps} steps. Last page state: ${lastObservation.replace(/\s+/g, " ").slice(0, 400) || "(none)"}`,
    steps,
  };
}
