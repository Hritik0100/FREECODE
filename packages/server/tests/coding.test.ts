import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decidePermission, commandSegments, globToRegExp, ruleMatches, validatePermissions, type PermissionConfig } from "../src/coding/permissions";
import { diffText, globMatch, resolveWorkspacePath, walkWorkspace } from "../src/coding/fsutils";
import { codingToolSpecs, codingTools, decodeBingResultUrl, decodeSearchResultUrl, executeCodingTool, needsAutomationBrowser, parseBingResults, parseDuckDuckGoResults, replaceExact, toolTarget, type CodingToolContext, type CodingTodo } from "../src/coding/tools";
import { createSession, deleteSession, forkSession, loadCustomCommands, loadSession, sanitizeSessionTitle, saveSession, stripImagesForStorage } from "../src/coding/context";
import { callSignature, composeEmptyFinal, findSummaryCut, isContinuationCue, isVerificationCommand, needsVerification, runTypeDiagnostics, shouldResetStaleTodos } from "../src/coding/runtime";
import { modelSupportsImages } from "../src/providers/groq";
import { executeTool } from "../src/agent/tools";

let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "tuirag-coding-"));
  await mkdir(join(workspace, "src", "components"), { recursive: true });
  await mkdir(join(workspace, "node_modules", "evil"), { recursive: true });
  await writeFile(join(workspace, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "echo ok" } }));
  await writeFile(join(workspace, "src", "index.ts"), "export const answer = 42;\n");
  await writeFile(join(workspace, "src", "components", "Button.tsx"), "export function Button() { return null; }\n");
  await writeFile(join(workspace, "node_modules", "evil", "index.ts"), "export const secret = 'ignore me';\n");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function context(): CodingToolContext & { todos: CodingTodo[] } {
  const rules: PermissionConfig = validatePermissions({
    mode: "acceptAll",
    allow: [],
    deny: ["Bash(rm -rf:*)"],
    ask: [],
    workspaceOnly: true,
  });
  const state: CodingToolContext & { todos: CodingTodo[] } = {
    workspace,
    rules,
    todos: [],
    approve: async () => ({ id: "test", approved: true }),
    setTodos(next) {
      this.todos = next;
    },
  };
  return state;
}

async function run(name: string, args: Record<string, unknown>, ctx = context()) {
  return executeCodingTool(name, JSON.stringify(args), ctx);
}

describe("coding permissions", () => {
  test("rules match tool aliases and wildcard tails", () => {
    expect(ruleMatches("Bash(npm run test:*)", { tool: "bash", target: "npm run test --watch" })).toBe(true);
    expect(ruleMatches("Bash(npm run test:*)", { tool: "bash", target: "npm run build" })).toBe(false);
    expect(ruleMatches("Read(*)", { tool: "read_file", target: "src/index.ts" })).toBe(true);
    expect(globToRegExp("src/**").test("src/a/b.ts")).toBe(true);
  });

  test("deny rules beat acceptAll mode", () => {
    const rules = validatePermissions({ mode: "acceptAll", deny: ["Bash(rm -rf:*)"] });
    const denied = decidePermission({ tool: "bash", target: "rm -rf /tmp/x" }, rules);
    expect(denied.decision).toBe("deny");
    expect(decidePermission({ tool: "bash", target: "bun test" }, rules).decision).toBe("allow");
  });

  test("compound shell commands cannot bypass deny rules", () => {
    const rules = validatePermissions({ mode: "acceptAll", deny: ["Bash(sudo:*)", "Bash(rm -rf:*)"] });
    expect(decidePermission({ tool: "bash", target: "echo hi && sudo rm -rf /tmp" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "bash", target: "cd /tmp; rm -rf x" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "bash", target: "echo $(sudo id)" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "bash", target: "bun test | tee log" }, rules).decision).toBe("allow");
    expect(commandSegments("echo a && cat b ; ls | wc -l").length).toBe(4);
  });

  test("plan mode denies the automation browser", () => {
    const rules = validatePermissions({ mode: "plan" });
    expect(decidePermission({ tool: "browser", target: "click @e1" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "browser_login", target: "https://example.com" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "grep", target: "foo" }, rules).decision).toBe("allow");
    const auto = validatePermissions({ mode: "acceptAll" });
    expect(decidePermission({ tool: "browser", target: "snapshot" }, auto).decision).toBe("allow");
  });

  test("default mode asks before mutating and allows reads", () => {
    const rules = validatePermissions({});
    expect(decidePermission({ tool: "read_file", target: "a.ts" }, rules).decision).toBe("allow");
    expect(decidePermission({ tool: "bash", target: "bun install" }, rules).decision).toBe("ask");
    expect(decidePermission({ tool: "write_file", target: "a.ts" }, rules).decision).toBe("ask");
  });

  test("pentest mode gives full testing power but keeps destructive deny rules", () => {
    const rules = validatePermissions({ mode: "pentest" });
    expect(rules.mode).toBe("pentest");
    expect(decidePermission({ tool: "bash", target: "sudo nmap -sS 10.0.0.5" }, rules).decision).toBe("allow");
    expect(decidePermission({ tool: "bash", target: "sudo tcpdump -i any -c 10" }, rules).decision).toBe("allow");
    expect(decidePermission({ tool: "bash", target: "msfconsole -q -x 'version; exit'" }, rules).decision).toBe("allow");
    expect(decidePermission({ tool: "write_file", target: "pentest-report.md" }, rules).decision).toBe("allow");
    expect(decidePermission({ tool: "bash", target: "sudo rm -rf /tmp/lab" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "bash", target: "sudo -u root rm -rf /tmp/lab" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "bash", target: "sudo env rm -rf /tmp/lab" }, rules).decision).toBe("deny");
    expect(decidePermission({ tool: "security_tools", target: "inventory" }, rules).decision).toBe("allow");
    const normal = validatePermissions({ mode: "default" });
    expect(decidePermission({ tool: "bash", target: "sudo nmap -sS 10.0.0.5" }, normal).decision).toBe("deny");
  });
});

describe("coding filesystem helpers", () => {
  test("glob patterns match with ** and brace expansion", () => {
    expect(globMatch("src/**/*.tsx", "src/components/Button.tsx")).toBe(true);
    expect(globMatch("**/*.test.ts", "a.test.ts")).toBe(true);
    expect(globMatch("**/*.tsx", "src/index.ts")).toBe(false);
  });

  test("workspace confinement rejects traversal", () => {
    expect(resolveWorkspacePath("../outside.ts", workspace, true).ok).toBe(false);
    expect(resolveWorkspacePath("src/index.ts", workspace, true).ok).toBe(true);
    expect(resolveWorkspacePath("/tmp/other.ts", workspace, false).ok).toBe(true);
  });

  test("walk skips ignored directories", async () => {
    const files = await walkWorkspace(workspace);
    expect(files).toContain("src/index.ts");
    expect(files.some((f) => f.startsWith("node_modules"))).toBe(false);
  });
});

describe("diff output", () => {
  test("diffText renders added and removed lines", () => {
    const diff = diffText("const a = 1;\nconst b = 2;\n", "const a = 1;\nconst b = 3;\n");
    expect(diff).toContain("-const b = 2;");
    expect(diff).toContain("+const b = 3;");
    expect(diffText("same\n", "same\n")).toBe("(unchanged)");
  });
});

describe("coding runtime", () => {
  test("empty final text falls back to a useful summary", () => {
    const text = composeEmptyFinal(2, "write_file src/app.ts", "Wrote src/app.ts\n\nVerified with bun test");
    expect(text).toContain("2 tool steps completed");
    expect(text).toContain("Last action: write_file src/app.ts");
    expect(text).toContain("Wrote src/app.ts Verified with bun test");
    expect(composeEmptyFinal(0, "", "")).toBe("(no output from the model)");
  });
});

describe("coding tools", () => {
  test("all advertised tools have unique names", () => {
    const names = codingTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("bash");
    expect(names).toContain("multi_edit");
    expect(names).toContain("security_tools");
  });

  test("security_tools inventories Parrot/OSINT tooling", async () => {
    const res = await run("security_tools", { category: "Web" });
    expect(res.output).toContain("environment:");
    expect(res.output).toContain("sqlmap");
    expect(res.output).toContain("ffuf");
    expect(res.output).toContain("# Install hint");
    expect(toolTarget("security_tools", JSON.stringify({ category: "Web" }), workspace)).toBe("Web");
  });

  test("tool specs are slimmed and profiled (structure preserved)", () => {
    const full = codingToolSpecs(false);
    expect(JSON.stringify(full).length).toBeLessThan(20_500);
    const bash = full.find((s) => s.function.name === "bash");
    expect(bash?.function.parameters.required).toEqual(["command", "description"]);
    const browser = full.find((s) => s.function.name === "browser");
    const actionEnum = (browser?.function.parameters as any)?.properties?.action?.enum as string[];
    expect(actionEnum).toContain("snapshot");
    const codingOnly = codingToolSpecs(false, { browserTools: false, securityTools: false });
    const names = codingOnly.map((s) => s.function.name);
    expect(names).not.toContain("browser");
    expect(names).not.toContain("security_tools");
    expect(names).toContain("bash");
    expect(names).toContain("mcp");
    expect(JSON.stringify(codingOnly).length).toBeLessThan(JSON.stringify(full).length - 3_000);
  });

  test("replaceExact failure points at the closest line", () => {
    const text = ["line one", "const answer = 41;", "return answer;"].join("\n");
    const out = replaceExact(text, "const answer = 42;", "const answer = 43;");
    expect("error" in out).toBe(true);
    if ("error" in out) {
      expect(out.error).toContain("Closest match near line 2");
      expect(out.error).toContain("const answer = 41;");
    }
    const ok = replaceExact(text, "const answer = 41;", "const answer = 43;");
    expect("next" in ok && ok.next.includes("43")).toBe(true);
  });

  test("apply_patch rejects stale deletions instead of silently dropping them", async () => {
    await writeFile(join(workspace, "patchme.ts"), "alpha\nbeta\n");
    const res = await run("apply_patch", {
      operation: { type: "update_file", path: "patchme.ts", diff: "-gamma\n+delta" },
    });
    expect(res.output).toContain("patch deletion not found");
  });

  test("verification commands are recognized, plain shell is not", () => {
    expect(isVerificationCommand("npm run typecheck")).toBe(true);
    expect(isVerificationCommand("bun test")).toBe(true);
    expect(isVerificationCommand("npx tsc --noEmit")).toBe(true);
    expect(isVerificationCommand("pytest -q")).toBe(true);
    expect(isVerificationCommand("ls -la")).toBe(false);
    expect(isVerificationCommand("echo test done")).toBe(false);
    expect(isVerificationCommand("cat package.json")).toBe(false);
  });

  test("callSignature hashes the full arguments", () => {
    const a = callSignature("write_file", `{"path":"a.ts","content":"${"x".repeat(5000)}1"}`);
    const b = callSignature("write_file", `{"path":"a.ts","content":"${"x".repeat(5000)}2"}`);
    expect(a).not.toBe(b);
    expect(callSignature("bash", "{}")).toBe(callSignature("bash", "{}"));
  });

  test("session titles redact tokens and secrets", async () => {
    const dirty = "install mcp Bearer fgmc_10f hầmsecretvalue1234567890 https://forgegui.com/mcp";
    const clean = sanitizeSessionTitle(dirty);
    expect(clean).not.toContain("fgmc_");
    expect(clean).toContain("Bearer •••");
    expect(clean).toContain("https://forgegui.com/mcp");
    const session = await createSession(workspace, dirty);
    expect(session.title).not.toContain("fgmc_");
    expect(sanitizeSessionTitle("fix the login bug in auth.ts")).toBe("fix the login bug in auth.ts");
  });

  test("glob and grep find code in the workspace", async () => {
    const glob = await run("glob", { pattern: "src/**/*.tsx" });
    expect(glob.output).toContain("src/components/Button.tsx");

    const grep = await run("grep", { pattern: "answer", output_mode: "content" });
    expect(grep.output).toContain("src/index.ts:1:");

    const ignored = await run("grep", { pattern: "secret", output_mode: "files_with_matches" });
    expect(ignored.output).toBe("no matches");
  });

  test("read_file numbers lines and honours offset", async () => {
    await writeFile(join(workspace, "lines.txt"), "a\nb\nc\n");
    const res = await run("read_file", { path: "lines.txt", offset: 2, limit: 1 });
    expect(res.output).toContain("2\tb");
    expect(res.output).not.toContain("1\ta");
  });

  test("edit_file refuses ambiguous matches without replace_all", async () => {
    await writeFile(join(workspace, "dup.ts"), "x\nx\n");
    const bad = await run("edit_file", { path: "dup.ts", old_string: "x", new_string: "y" });
    expect(bad.output).toContain("appears 2 times");
    const good = await run("edit_file", { path: "dup.ts", old_string: "x", new_string: "y", replace_all: true });
    expect(good.output).toContain("2 replacements");
  });

  test("multi_edit applies all edits atomically", async () => {
    await writeFile(join(workspace, "app.ts"), "const a = 1;\nconst b = 2;\n");
    const res = await run("multi_edit", {
      path: "app.ts",
      edits: [
        { old_string: "const a = 1;", new_string: "const a = 10;" },
        { old_string: "const b = 2;", new_string: "const b = 20;" },
      ],
    });
    expect(res.output).toContain("applied 2 edits");
    expect(await Bun.file(join(workspace, "app.ts")).text()).toContain("const b = 20;");
  });

  test("write_file creates directories and bash runs in the workspace", async () => {
    const written = await run("write_file", { path: "src/deep/new.ts", content: "export const ok = true;\n" });
    expect(written.output).toContain("wrote src/deep/new.ts");
    const shell = await run("bash", { command: "cat src/deep/new.ts", description: "verify file" });
    expect(shell.output).toContain("export const ok = true;");
  });

  test("bash streams output to the UI while running", async () => {
    const ctx = context();
    const chunks: string[] = [];
    ctx.onOutput = (chunk) => chunks.push(chunk);
    const res = await run("bash", { command: "echo STREAM_ME", description: "verify streaming" }, ctx);
    expect(res.output).toContain("STREAM_ME");
    expect(chunks.join("")).toContain("STREAM_ME");
  });

  test("deny rules block bash commands", async () => {
    const ctx = context();
    ctx.rules = validatePermissions({ mode: "acceptAll", deny: ["Bash(cat:*)"] });
    const res = await run("bash", { command: "cat package.json", description: "read package" }, ctx);
    expect(res.output).toContain("blocked by a deny rule");
  });

  test("todo_write updates the shared plan", async () => {
    const ctx = context();
    await run("todo_write", {
      todos: [
        { content: "inspect repo", status: "completed" },
        { content: "add route", status: "in_progress" },
      ],
    }, ctx);
    expect(ctx.todos[1].status).toBe("in_progress");
  });

  test("toolTarget produces readable approval labels", () => {
    expect(toolTarget("bash", JSON.stringify({ command: "bun test" }), workspace)).toContain("bun test");
    expect(toolTarget("write_file", JSON.stringify({ path: "src/app.ts" }), workspace)).toBe("src/app.ts");
  });

  test("freebuff file tools read batches and search content", async () => {
    const files = await run("read_files", { paths: ["package.json", "src/index.ts"] });
    expect(files.output).toContain("### package.json");
    expect(files.output).toContain("### src/index.ts");
    const found = await run("code_search", { pattern: "answer", maxResults: 10 });
    expect(found.output).toContain("src/index.ts");
    const listed = await run("list_directory", { path: "src" });
    expect(listed.output).toContain("components/");
  });

  test("str_replace and apply_patch apply grouped file edits", async () => {
    await writeFile(join(workspace, "plan.ts"), "const a = 1;\nconst b = 2;\n");
    const replaced = await run("str_replace", {
      path: "plan.ts",
      replacements: [
        { oldString: "const a = 1;", newString: "const a = 10;" },
        { oldString: "const b = 2;", newString: "const b = 20;" },
      ],
    });
    expect(replaced.output).toContain("applied 2 replacements");
    expect(await Bun.file(join(workspace, "plan.ts")).text()).toContain("const b = 20;");

    const patched = await run("apply_patch", {
      operation: { type: "create_file", path: "src/patch.ts", content: "export const patched = true;\n" },
    });
    expect(patched.output).toContain("create_file src/patch.ts");
    expect(await Bun.file(join(workspace, "src", "patch.ts")).text()).toContain("patched");
  });

  test("an approved tool is remembered with a wildcard rule", () => {
    const ctx = context();
    ctx.rules = validatePermissions({ mode: "default", ask: ["Bash(*)"] });
    ctx.approve = async () => ({ id: "test", approved: true });
    expect(ruleMatches("Bash(*)", { tool: "bash", target: "npm install" })).toBe(true);
    expect(ruleMatches("Bash(*)", { tool: "bash", target: "git status" })).toBe(true);
  });
});

describe("ask_user question flow", () => {
  test("blocks and returns the user's chosen option", async () => {
    const ctx = context();
    const requests: any[] = [];
    ctx.approve = async (request) => {
      requests.push(request);
      return { id: "test", approved: true, answer: "Most recent: Screenshot 2026-11-25 at 3.56.24 PM.png" };
    };
    const res = await run("ask_user", {
      questions: [{
        question: "Which screenshot should I convert to PDF?",
        header: "Select screenshot",
        options: [
          { label: "Most recent: Screenshot 2026-11-25 at 3.56.24 PM.png" },
          { label: "Screenshot 2026-11-24 at 3.41.12 PM.png" },
        ],
      }],
    }, ctx);
    expect(res.output).toContain("user answered: Most recent: Screenshot 2026-11-25");
    expect(requests[0].kind).toBe("question");
    expect(requests[0].question.options[0].label).toContain("Most recent");
  });

  test("reports dismissal when the user skips the question", async () => {
    const ctx = context();
    ctx.approve = async () => ({ id: "test", approved: false });
    const res = await run("ask_user", {
      questions: [{ question: "Which one?", options: [{ label: "A" }, { label: "B" }] }],
    }, ctx);
    expect(res.output).toContain("dismissed");
  });

  test("errors when questions are missing", async () => {
    const res = await run("ask_user", { questions: [] });
    expect(res.output).toContain("error");
  });
});

describe("vision model selection", () => {
  test("detects model ids that can read images", () => {
    expect(modelSupportsImages("free:claude-sonnet-4-5")).toBe(true);
    expect(modelSupportsImages("free:qwen2.5-vl-72b")).toBe(true);
    expect(modelSupportsImages("openai/gpt-oss-120b")).toBe(false);
    expect(modelSupportsImages(undefined)).toBe(false);
  });

  test("groq multimodal families count as vision models", () => {
    expect(modelSupportsImages("meta-llama/llama-4-scout-17b-16e-instruct")).toBe(true);
    expect(modelSupportsImages("meta-llama/llama-4-maverick-17b-128e-instruct")).toBe(true);
    expect(modelSupportsImages("google/gemma-3-27b-it")).toBe(true);
  });
});

describe("automation browser detection", () => {
  test("matches real account tasks but not ordinary wording", () => {
    expect(needsAutomationBrowser("book movie tickets for tonight")).toBe(true);
    expect(needsAutomationBrowser("log in to my dashboard and export the report")).toBe(true);
    expect(needsAutomationBrowser("in order to fix this, verify the typecheck")).toBe(false);
    expect(needsAutomationBrowser("order the imports alphabetically")).toBe(false);
    expect(needsAutomationBrowser("take into account the edge cases")).toBe(false);
  });
});

describe("search result URLs", () => {
  test("duckduckgo redirect links unwrap to the real target", () => {
    expect(decodeSearchResultUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2Fdocs&rut=abc")).toBe("https://bun.sh/docs");
    expect(decodeSearchResultUrl("https://example.com/page")).toBe("https://example.com/page");
  });

  test("bing redirect links decode from the u=a1 base64url parameter", () => {
    expect(decodeBingResultUrl("https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9kb2Nz&amp;ntb=1")).toBe(
      "https://example.com/docs",
    );
    expect(decodeBingResultUrl("https://example.com/page")).toBe("https://example.com/page");
  });
});

describe("search result parsers", () => {
  test("duckduckgo parser tolerates attribute order and nested title tags", () => {
    const html = `
      <div class="results">
        <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fone" class="result__a">Plain <b>title</b> one</a>
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Ftwo">Second &amp; done</a>
        <a class="sitelink" href="https://ignore.example">ignored</a>
      </div>`;
    const results = parseDuckDuckGoResults(html, 5);
    expect(results).toEqual([
      { title: "Plain title one", url: "https://example.com/one" },
      { title: "Second & done", url: "https://example.com/two" },
    ]);
  });

  test("duckduckgo parser returns nothing for bot-challenge pages", () => {
    expect(parseDuckDuckGoResults("<html><body>Unfortunately, bots use DuckDuckGo too.</body></html>", 5)).toEqual([]);
  });

  test("bing parser decodes redirect hrefs and keeps direct links", () => {
    const html = `
      <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=x&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9kb2Nz&amp;ntb=1">Bing <b>wrapped</b> title</a></h2></li>
      <li class="b_algo"><h2><a class="b_title" href="https://direct.example/page">Direct title</a></h2></li>`;
    const results = parseBingResults(html, 5);
    expect(results).toEqual([
      { title: "Bing wrapped title", url: "https://example.com/docs" },
      { title: "Direct title", url: "https://direct.example/page" },
    ]);
  });

  test("web_search falls back through engines when the first is blocked", async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("duckduckgo.com")) {
        return new Response("<html><body>Unfortunately, bots use DuckDuckGo too.</body></html>", { status: 200 });
      }
      return new Response(
        `<h2><a href="https://www.bing.com/ck/a?!&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9kb2Nz&amp;ntb=1">Recovered title</a></h2>`,
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const ctx = context();
      const result = await executeCodingTool("web_search", JSON.stringify({ query: "bun docs" }), ctx);
      expect(result.output).toContain("Recovered title");
      expect(result.output).toContain("https://example.com/docs");
      expect(calls.some((u) => u.includes("bing.com/search"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("rag agent tools", () => {
  test("run_shell rejects code-execution allowlist bypasses", async () => {
    const ctx = { kbId: 0, rootPath: workspace };
    const awk = await executeTool("run_shell", JSON.stringify({ command: "awk 'BEGIN{system(\"id\")}'" }), ctx);
    expect(awk.output).toContain("not on the allowlist");
    const xargs = await executeTool("run_shell", JSON.stringify({ command: "ls | xargs cat" }), ctx);
    expect(xargs.output).toContain("not on the allowlist");
    const fprint = await executeTool("run_shell", JSON.stringify({ command: "find . -fprintf /tmp/x y" }), ctx);
    expect(fprint.output).toContain("dangerous find flags");
    const safe = await executeTool("run_shell", JSON.stringify({ command: "ls src" }), ctx);
    expect(safe.output).toContain("index.ts");
  });

  test("git tool only allows read-only subcommands", async () => {
    const ctx = { kbId: 0, rootPath: workspace };
    const stash = await executeTool("git", JSON.stringify({ command: "stash" }), ctx);
    expect(stash.output).toContain("stash list|show|log");
    const tag = await executeTool("git", JSON.stringify({ command: "tag v1.0.0" }), ctx);
    expect(tag.output).toContain("listing-only");
    const branchDelete = await executeTool("git", JSON.stringify({ command: "branch -D main" }), ctx);
    expect(branchDelete.output).toContain("listing-only");
  });
});

describe("verification gate", () => {
  test("code files need verification; docs/data/images do not", () => {
    expect(needsVerification(["/ws/src/index.ts"])).toBe(true);
    expect(needsVerification(["/ws/app.py"])).toBe(true);
    expect(needsVerification(["/ws/README.md"])).toBe(false);
    expect(needsVerification(["/ws/assets/hero.jpg", "/ws/notes.txt"])).toBe(false);
    expect(needsVerification(["/ws/package.json"])).toBe(false);
    expect(needsVerification([])).toBe(false);
  });
});

describe("fuzzy edit replacement", () => {
  test("exact match still works and enforces uniqueness", () => {
    expect(replaceExact("a b a", "a", "x")).toMatchObject({ error: expect.stringContaining("appears 2 times") });
    expect(replaceExact("hello world", "world", "there")).toEqual({ next: "hello there", count: 1 });
    expect(replaceExact("a a", "a", "x", true)).toEqual({ next: "x x", count: 2 });
  });

  test("typographic quotes/dashes in file match straight-quote oldString", () => {
    const text = "const s = \u201Chello\u201D;\nconst d = a \u2014 b;";
    const quoted = replaceExact(text, 'const s = "hello";', 'const s = "bye";');
    expect(quoted).toEqual({ next: "const s = \"bye\";\nconst d = a \u2014 b;", count: 1 });
    const dashed = replaceExact(text, "a - b", "a + b");
    expect(dashed).toMatchObject({ count: 1 });
  });

  test("indentation drift matches whitespace-insensitively", () => {
    const text = "function f() {\n        return 1;\n}";
    const out = replaceExact(text, "function f() {\n  return 1;\n}", "function f() {\n  return 2;\n}");
    expect(out).toEqual({ next: "function f() {\n  return 2;\n}", count: 1 });
  });

  test("already-applied edit is a no-op success; truly missing still errors", () => {
    expect(replaceExact("value = 42;", "value = 1;", "value = 42;")).toMatchObject({ alreadyApplied: true });
    expect(replaceExact("value = 42;", "nope", "other")).toMatchObject({ error: expect.stringContaining("not found") });
  });
});

describe("compaction cut point", () => {
  test("finds first user boundary at/after 45%", () => {
    const msg = (role: string) => ({ role, content: "x" }) as any;
    const chat = [msg("system"), msg("user"), msg("assistant"), msg("tool"), msg("assistant"), msg("tool"), msg("user"), msg("assistant"), msg("tool")];
    // length 9 → start floor(4.05)=4 → first user at/after 4 is index 6 (but needs < len-2=7 ✓)
    expect(findSummaryCut(chat)).toBe(6);
    expect(findSummaryCut([msg("system"), msg("user"), msg("assistant")])).toBe(-1);
  });
});

describe("stale todo reset", () => {
  const open = [{ content: "ZEBRA_TASK_ITEM", status: "pending" as const }];

  test("new request supersedes an unfinished plan from a previous turn", () => {
    expect(shouldResetStaleTodos(open, "Ab ek nayi website banao")).toBe(true);
    expect(shouldResetStaleTodos(open, "Make a Ben 10 manga film of 30 seconds")).toBe(true);
    expect(shouldResetStaleTodos(open, "new task: fix the login bug")).toBe(true);
  });

  test("continuation cues keep the plan", () => {
    expect(isContinuationCue("continue")).toBe(true);
    expect(isContinuationCue("aage badhao")).toBe(true);
    expect(isContinuationCue("yes")).toBe(true);
    expect(shouldResetStaleTodos(open, "continue")).toBe(false);
    expect(shouldResetStaleTodos(open, "haan aage badhao, ben 10 wala hi")).toBe(false);
  });

  test("completed todos never trigger a reset", () => {
    const done = [{ content: "x", status: "completed" as const }];
    expect(shouldResetStaleTodos(done, "something entirely new")).toBe(false);
  });
});

describe("session storage", () => {
  test("attached image payloads are stripped before save (no bloat)", () => {
    const session: any = {
      id: "s1", workspace: "/ws", title: "t", createdAt: "", updatedAt: "",
      todos: [],
      messages: [
        { role: "user", content: "look\n\n[Attached images: cat.png]", images: [{ name: "cat.png", dataUrl: "data:image/png;base64,AAAA" }] },
        { role: "assistant", content: "cute cat" },
      ],
    };
    const stored = stripImagesForStorage(session);
    expect(stored).not.toContain("base64,AAAA");
    expect(stored).toContain("[Attached images: cat.png]");
    const parsed = JSON.parse(stored);
    expect(parsed.messages[0].images).toBeUndefined();
    expect(parsed.messages[1].content).toBe("cute cat");
  });
});

describe("session fork + custom commands", () => {
  test("fork copies a truncated branch with a fresh id", async () => {
    const session = await createSession(workspace, "original topic");
    session.messages.push(
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    );
    session.todos = [{ content: "pending item", status: "pending" }];
    await saveSession(session);
    const fork = await forkSession(workspace, session.id, 2);
    expect(fork).not.toBeNull();
    expect(fork!.id).not.toBe(session.id);
    expect(fork!.messages.length).toBe(2);
    expect(fork!.title).toContain("(fork)");
    expect(fork!.todos.length).toBe(1);
    expect(fork!.undo).toEqual([]);
    const loaded = await loadSession(workspace, fork!.id);
    expect(loaded?.messages.length).toBe(2);
    await deleteSession(workspace, fork!.id);
    await deleteSession(workspace, session.id);
  });

  test("unknown session fork returns null", async () => {
    expect(await forkSession(workspace, "doesnotexist123")).toBeNull();
  });

  test("custom commands load from .tuisearch/commands with frontmatter", async () => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(workspace, ".tuisearch", "commands"), { recursive: true });
    await writeFile(join(workspace, ".tuisearch", "commands", "zztest123.md"), "---\ndescription: Say hello to $1\n---\nGreet $1 warmly. Extra: $ARGUMENTS");
    const commands = await loadCustomCommands(workspace);
    const found = commands.find((c) => c.name === "zztest123");
    expect(found).toBeDefined();
    expect(found!.description).toContain("Say hello");
    expect(found!.template).toContain("Greet $1 warmly");
    expect(found!.source).toBe("workspace");
  });
});

describe("ruff diagnostics (LSP-lite for Python)", () => {
  test("reports lint errors in mutated py files; clean when ruff passes", async () => {
    const { mkdir, writeFile, chmod } = await import("node:fs/promises");
    await writeFile(join(workspace, "pyproject.toml"), "[tool.ruff]\nline-length = 100\n");
    await mkdir(join(workspace, ".venv", "bin"), { recursive: true });
    const ruff = join(workspace, ".venv", "bin", "ruff");
    await writeFile(ruff, "#!/bin/sh\necho '/ws/bad.py:3:5: F401 unused import'\nexit 1\n");
    await chmod(ruff, 0o755);
    const bad = await runTypeDiagnostics(workspace, [join(workspace, "bad.py")]);
    expect(bad).toContain("bad.py");
    await writeFile(ruff, "#!/bin/sh\nexit 0\n");
    await chmod(ruff, 0o755);
    expect(await runTypeDiagnostics(workspace, [join(workspace, "bad.py")])).toBe("");
  });

  test("no ruff config means unavailable (null), not a false clean", async () => {
    expect(await runTypeDiagnostics(workspace, [join(workspace, "other.py")])).toBeNull();
  });
});
