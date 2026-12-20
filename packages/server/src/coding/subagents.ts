import { chatStream } from "../providers/groq";
import type { ChatMessage, ToolSpec } from "../providers/types";

/**
 * Multi-agent fan-out.
 *
 * A single coding turn is one model call at a time. For work that splits into
 * independent pieces (find X, check Y, research Z), running those pieces one
 * after another is the slow part. This runs up to 10 small agents at once, each
 * with its own short context and a read-only tool set, and returns their
 * findings together so the main agent can write the answer/code once.
 */

export type SubAgentTask = { title?: string; prompt: string };

export type SubAgentReport = {
  title: string;
  ok: boolean;
  result: string;
  steps: number;
  error?: string;
};

export type SubAgentOptions = {
  tasks: SubAgentTask[];
  tools: ToolSpec[];
  allowed: Set<string>;
  model?: string;
  maxSteps: number;
  limit: number;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
  runTool: (name: string, args: Record<string, unknown>, agent: string) => Promise<string>;
};

const FINISH: ToolSpec = {
  type: "function",
  function: {
    name: "finish",
    description: "Report what you found or did. Keep it short and concrete (paths, line numbers, URLs, values).",
    parameters: {
      type: "object",
      properties: {
        result: { type: "string", description: "Findings/outcome for the main agent, max ~1500 chars" },
        ok: { type: "boolean", description: "False if you could not complete your piece" },
      },
      required: ["result"],
    },
  },
};

const SYSTEM = `You are one of several parallel sub-agents working for a coding agent in a real workspace.
- You own ONLY the piece described in your task. Do not do the other agents' work, and do not ask questions.
- Use the tools: read/search your way to facts, then call finish with the concrete answer (file paths and line numbers, exact values, URLs).
- You cannot edit files. You CAN read anything, search the web, and run read-only investigation.
- Be fast: batch independent tool calls in one turn, put every read you already know into one read_files call, and finish within a few steps.
- If your piece itself contains 3+ independent questions, you may call spawn_agents ONCE with up to 4 children (they cannot nest further). Never delegate your whole piece — you own the final answer.
- Never invent results; if something is not found, say exactly what you checked.`;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…[trimmed]` : text;
}

export async function runSubAgents(options: SubAgentOptions): Promise<SubAgentReport[]> {
  const limit = Math.max(1, Math.min(options.limit, 10, options.tasks.length || 1));
  const results: SubAgentReport[] = new Array(options.tasks.length);
  let cursor = 0;

  const runOne = async (task: SubAgentTask, index: number): Promise<SubAgentReport> => {
    const title = (task.title || `agent ${index + 1}`).slice(0, 60);
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM },
      { role: "user", content: `YOUR PIECE (${title}):\n${task.prompt}` },
    ];
    let steps = 0;
    let lastText = "";

    for (let step = 0; step < options.maxSteps; step++) {
      if (options.signal?.aborted) return { title, ok: false, result: "", steps, error: "aborted" };
      let text = "";
      let calls: { id: string; name: string; arguments: string }[] = [];
      for await (const event of chatStream({
        messages,
        tools: [FINISH, ...options.tools],
        model: options.model,
        signal: options.signal,
        maxCompletionTokens: 900,
      })) {
        if (event.type === "text") text += event.text;
        else if (event.type === "tool_calls") calls = event.tool_calls;
      }
      lastText = text.trim() || lastText;
      if (!calls.length) return { title, ok: true, result: lastText || "(no findings)", steps };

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
            // keep empty
          }
          const result = typeof parsed.result === "string" ? parsed.result : "";
          return { title, ok: parsed.ok !== false && Boolean(result.trim()), result: result || lastText, steps };
        }
        if (!options.allowed.has(call.name)) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: `error: ${call.name} is not available to sub-agents (read-only work only)`,
          });
          continue;
        }
        let args: Record<string, unknown> = {};
        try {
          args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
        } catch {
          messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: "error: invalid JSON arguments" });
          continue;
        }
        steps++;
        options.onProgress?.(`[${index + 1}/${options.tasks.length}] ${title} · ${call.name}`);
        let output: string;
        try {
          output = await options.runTool(call.name, args, title);
        } catch (err) {
          output = `error: ${(err as Error).message}`;
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: clip(output || "(no output)", 6_000),
        });
      }
    }

    return { title, ok: false, result: lastText, steps, error: `stopped after ${options.maxSteps} steps` };
  };

  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= options.tasks.length) return;
      try {
        results[index] = await runOne(options.tasks[index], index);
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        results[index] = {
          title: options.tasks[index].title || `agent ${index + 1}`,
          ok: false,
          result: "",
          steps: 0,
          error: (err as Error).message,
        };
      }
    }
  });

  await Promise.all(workers);
  return results;
}
