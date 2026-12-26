import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Remote (Streamable HTTP) MCP flow, tested against a local fake server that
 * speaks both JSON and SSE responses — the shape real endpoints like
 * https://forgegui.com/mcp use. Mirrors the reported failure: adding a remote
 * MCP must verify, connect, list tools and become callable in one step.
 */

let server: Server;
let port = 0;
let dir = "";
let homeDir = "";
let seenAuth: string[] = [];

type Manager = typeof import("../src/mcp/index")["mcpManager"];
let manager: Manager;

function handleMcp(req: any, res: any, sse: boolean) {
  let raw = "";
  req.on("data", (c: any) => (raw += c));
  req.on("end", () => {
    const auth = req.headers.authorization;
    if (typeof auth === "string") seenAuth.push(auth);
    let msg: any = {};
    try {
      msg = JSON.parse(raw || "{}");
    } catch {}
    const reply = (payload: any) => {
      const body = JSON.stringify(payload);
      if (sse && payload.id != null) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${body}\n\n`);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
      }
    };
    if (msg.method === "initialize") {
      res.setHeader("mcp-session-id", "sess-test-1");
      reply({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "testforge", version: "1.0.0" },
        },
      });
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/list") {
      reply({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "search", description: "Search things", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
            { name: "create", description: "Create a thing", inputSchema: { type: "object", properties: {} } },
          ],
        },
      });
      return;
    }
    if (msg.method === "tools/call") {
      reply({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: `found:${msg.params?.arguments?.q ?? ""}` }] },
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

beforeAll(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "fc-mcp-home-"));
  dir = await mkdtemp(join(tmpdir(), "fc-mcp-cfg-"));
  process.env.HOME = homeDir;
  process.env.FREECODE_MCP_CONFIG = join(dir, "mcp.json");
  await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }), "utf8");
  server = createServer((req, res) => {
    if (req.url?.startsWith("/mcp-sse")) return handleMcp(req, res, true);
    if (req.url?.startsWith("/mcp")) return handleMcp(req, res, false);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as { port: number }).port;
  ({ mcpManager: manager } = await import("../src/mcp/index"));
});

afterAll(async () => {
  if (manager) {
    for (const name of ["testforge", "sseforge", "toolforge", "manualforge"]) {
      await manager.removeServer(name).catch(() => undefined);
    }
    manager.closeAll();
  }
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
  if (homeDir) await rm(homeDir, { recursive: true, force: true });
  delete process.env.FREECODE_MCP_CONFIG;
});

describe("remote streamable HTTP MCP", () => {
  test("add connects, lists tools, expands token from its 0600 file, and can call tools", async () => {
    seenAuth = [];
    const status = await manager.addRemoteServer("testforge", `http://127.0.0.1:${port}/mcp`, "secret-token-123");
    expect(status.connected).toBe(true);
    expect(status.transport).toBe("http");
    expect(status.tools.map((t) => t.name)).toEqual(["search", "create"]);
    expect(seenAuth).toContain("Bearer secret-token-123");

    const cfgText = await readFile(join(dir, "mcp.json"), "utf8");
    expect(cfgText).not.toContain("secret-token-123");
    expect(cfgText).toContain("{file:~/.config/freecode/coding/.testforge-token}");
    // homedir() ignores $HOME on macOS, so resolve the token path the same way the code does.
    const tokenPath = join(homedir(), ".config", "freecode", "coding", ".testforge-token");
    expect((await readFile(tokenPath, "utf8")).trim()).toBe("secret-token-123");
    const st = await stat(tokenPath);
    expect(st.mode & 0o777).toBe(0o600);

    const listed = manager.getServer("testforge");
    expect(listed?.connected).toBe(true);
    expect(manager.getTools().map((t) => t.tool.name)).toContain("search");

    const res: any = await manager.callTool("testforge", "search", { q: "hello" });
    expect(res.content[0].text).toBe("found:hello");
  });

  test("SSE-framed responses work too", async () => {
    const status = await manager.addRemoteServer("sseforge", `http://127.0.0.1:${port}/mcp-sse`);
    expect(status.connected).toBe(true);
    expect(status.tools.length).toBe(2);
    const res: any = await manager.callTool("sseforge", "search", { q: "sse" });
    expect(res.content[0].text).toBe("found:sse");
    await manager.removeServer("sseforge");
    expect(manager.getServer("sseforge")).toBeUndefined();
  });

  test("agent mcp tool adds, lists, tests and removes in one flow", async () => {
    const { executeCodingTool } = await import("../src/coding/tools");
    const { validatePermissions } = await import("../src/coding/permissions");
    const ws = await mkdtemp(join(tmpdir(), "fc-mcp-ws-"));
    const ctx: any = {
      workspace: ws,
      rules: validatePermissions({ mode: "acceptAll", allow: [], deny: [], ask: [] }),
      todos: [],
      approve: async () => ({ id: "t", approved: true }),
      setTodos() {},
    };
    try {
      const add = await executeCodingTool(
        "mcp",
        JSON.stringify({ action: "add", name: "toolforge", url: `http://127.0.0.1:${port}/mcp`, token: "tok-999" }),
        ctx,
      );
      expect(add.output).toContain("toolforge connected");
      expect(add.output).toContain("search");
      expect(add.output).not.toContain("tok-999");
      expect(manager.getServer("toolforge")?.connected).toBe(true);

      const call = await executeCodingTool("mcp__toolforge__search", JSON.stringify({ q: "via-agent" }), ctx);
      expect(call.output).toContain("found:via-agent");

      const list = await executeCodingTool("mcp", JSON.stringify({ action: "list" }), ctx);
      expect(list.output).toContain("● toolforge");
      expect(list.output).toContain("2 tools");

      const testRes = await executeCodingTool("mcp", JSON.stringify({ action: "test", name: "toolforge" }), ctx);
      expect(testRes.output).toContain("connected");

      const removed = await executeCodingTool("mcp", JSON.stringify({ action: "remove", name: "toolforge" }), ctx);
      expect(removed.output).toContain("removed");
      expect(manager.getServer("toolforge")).toBeUndefined();
    } finally {
      await rm(ws, { recursive: true, force: true });
      await manager.removeServer("toolforge").catch(() => undefined);
    }
  });

  test("invalid names and configs are rejected", async () => {
    await expect(manager.addRemoteServer("bad__name", `http://127.0.0.1:${port}/mcp`)).rejects.toThrow(/invalid MCP server name/);
    await expect(manager.addServer("nocfg", {})).rejects.toThrow(/url.*command|needs either/);
    await expect(manager.addRemoteServer("badurl", "not-a-url")).rejects.toThrow(/invalid url/);
  });

  test("syncFromDisk picks up externally edited servers and connects them", async () => {
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({ mcpServers: { manualforge: { url: `http://127.0.0.1:${port}/mcp`, transport: "http" } } }),
      "utf8",
    );
    const servers = await manager.syncFromDisk({ connectNew: true });
    const manual = servers.find((s) => s.name === "manualforge");
    expect(manual?.connected).toBe(true);
    expect(manual?.tools.length).toBe(2);
    await manager.removeServer("manualforge");
  });
});
