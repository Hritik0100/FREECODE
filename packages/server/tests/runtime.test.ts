import { describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Deterministic fake provider: the model plans, then goes SILENT (the exact
// field failure), then resumes only after the runtime nudges it.
let calls = 0;
mock.module("../src/providers/groq", () => ({
  chatStream: async function* () {
    calls++;
    if (calls === 1) {
      yield {
        type: "tool_calls",
        tool_calls: [{
          id: "c1",
          name: "todo_write",
          arguments: JSON.stringify({
            todos: [
              { content: "create main.html", status: "in_progress" },
              { content: "verify the page", status: "pending" },
            ],
          }),
        }],
      };
    } else if (calls === 2) {
      // Model emits nothing and stops — the bug from the field report.
    } else if (calls === 3) {
      yield {
        type: "tool_calls",
        tool_calls: [{ id: "c2", name: "write_file", arguments: JSON.stringify({ path: "main.html", content: "<html><body>coffee</body></html>" }) }],
      };
    } else if (calls === 4) {
      yield {
        type: "tool_calls",
        tool_calls: [{
          id: "c3",
          name: "todo_write",
          arguments: JSON.stringify({
            todos: [
              { content: "create main.html", status: "completed" },
              { content: "verify the page", status: "completed" },
            ],
          }),
        }],
      };
    } else {
      yield { type: "text", text: "Landing page written and verified." };
    }
    yield { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5 } };
  },
  modelSupportsImages: () => false,
  pickVisionModel: async () => null,
  chatModels: async () => ({ models: [], default: "test" }),
}));

const { runCodingAgent } = await import("../src/coding/runtime");

describe("coding runtime autonomy", () => {
  test("auto-continues when the model goes silent after planning", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "tuirag-runtime-"));
    process.env.TUISEARCH_CODING_SESSIONS_DIR = await mkdtemp(join(tmpdir(), "tuirag-sessions-"));
    try {
      const events: { type: string; text?: string }[] = [];
      for await (const event of runCodingAgent({
        workspace,
        sessionId: null,
        userMessage: "write a main.html 3d coffee shop landing page",
        approve: async (request) => ({ id: request.id, approved: true }),
      })) {
        events.push(event as { type: string; text?: string });
      }

      const types = events.map((e) => e.type);
      expect(types).toContain("auto_continue");
      expect(types).toContain("done");

      const done = events.find((e) => e.type === "done") as { text?: string };
      expect(done.text).toContain("Landing page written and verified.");

      const toolNames = events.filter((e) => e.type === "tool").map((e) => (e as { name?: string }).name);
      expect(toolNames).toContain("write_file");

      const writeEvent = events.find((e) => e.type === "tool" && (e as { name?: string }).name === "write_file") as {
        diffs?: { path: string; additions: number; lines: { type: string; text: string }[] }[];
      };
      expect(writeEvent.diffs?.length).toBeGreaterThan(0);
      expect(writeEvent.diffs![0].additions).toBeGreaterThan(0);
      expect(writeEvent.diffs![0].lines.some((l) => l.type === "add" && l.text.includes("coffee"))).toBe(true);

      const continuationNotice = events.find((e) => e.type === "auto_continue") as { remaining?: number };
      expect(continuationNotice.remaining).toBe(2);
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(process.env.TUISEARCH_CODING_SESSIONS_DIR!, { recursive: true, force: true });
    }
  });
});
