import { config } from "../config";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { sql } from "../db";
import {
  initKnowledgeBase,
  indexKnowledgeBase,
  getKnowledgeBaseStatus,
  listKnowledgeBases,
  listSessions,
  resolveRoot,
} from "../ingestion/indexer";
import { hybridSearch, toCitations } from "../rag/retrieval";
import { chatModelCatalog, type ImageAttachment } from "../providers/groq";
import { detectSecurityTools, formatSecurityToolsReport } from "../coding/securityTools";
import {
  activeModel,
  addCustomProvider,
  addProvider,
  allProviders,
  currentEffort,
  EFFORTS,
  effortsForProvider,
  hideModel,
  listHiddenModels,
  loadProviders,
  maskKey,
  previewModels,
  PROVIDERS,
  providerModels,
  providerPath,
  selectModel,
  removeProvider,
  resolveProvider,
  setActiveProvider,
  setEffort,
  unhideModel,
} from "../providers/registry";
import { runAgent } from "../agent/runtime";
import { mcpManager } from "../mcp";
import { runCodingAgent } from "../coding/runtime";
import {
  buildProjectContext, deleteSession, forkSession, formatProjectContext, initAgentsFile,
  listSessions as listCodingSessions, listWorkspaces, loadCustomCommands, loadSession,
  type CodingSession,
} from "../coding/context";
import { resolveWorkspacePath } from "../coding/fsutils";
import { openWorkspaceInEditor, revealWorkspace, workspaceBranch, workspaceDiff } from "../coding/git";
import { redoLastTurn, undoLastTurn } from "../coding/undo";
import {
  describeRequest,
  loadPermissions,
  savePermissions,
  validatePermissions,
  type ApprovalResult,
  type PermissionRequest,
} from "../coding/permissions";

type ApprovalWaiter = (result: ApprovalResult) => void;
type SocketData = {
  sessionId?: number;
  chatSeq: Map<number, AbortController>;
  codingSeq: Map<string, AbortController>;
  approvals: Map<string, ApprovalWaiter>;
};

export function startServer(port = config.port) {
  const server = Bun.serve<SocketData>({
    port,
    // Local-only by default: the agent can run shell commands, so never
    // expose it to the LAN without an explicit reverse proxy.
    hostname: "127.0.0.1",
    websocket: {
      open(ws) {
        ws.data.chatSeq = new Map();
        ws.data.codingSeq = new Map();
        ws.data.approvals = new Map();
      },
      async message(ws, raw) {
        let msg: {
          type: string;
          sessionId?: number | string;
          kbId?: number;
          content?: string;
          workspace?: string;
          model?: string;
          id?: string;
          approved?: boolean;
          always?: boolean;
          answer?: string;
        };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          ws.send(JSON.stringify({ type: "error", message: "bad json" }));
          return;
        }
        if (msg.type === "chat") {
          await handleChat(ws as Bun.ServerWebSocket<SocketData>, msg);
        } else if (msg.type === "coding_chat") {
          await handleCodingChat(ws as Bun.ServerWebSocket<SocketData>, msg);
        } else if (msg.type === "interrupt") {
          for (const ctl of ws.data.chatSeq.values()) ctl.abort();
        } else if (msg.type === "coding_interrupt") {
          for (const ctl of ws.data.codingSeq.values()) ctl.abort();
          for (const wait of ws.data.approvals.values()) wait({ id: "", approved: false });
          ws.data.approvals.clear();
        } else if (msg.type === "approval") {
          const waiter = ws.data.approvals.get(String(msg.id ?? ""));
          if (waiter) {
            ws.data.approvals.delete(String(msg.id ?? ""));
            waiter({
              id: String(msg.id ?? ""),
              approved: msg.approved === true,
              always: msg.always === true,
              answer: typeof msg.answer === "string" ? msg.answer : undefined,
            });
          }
        } else if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
        }
      },
      close(ws) {
        for (const ctl of ws.data.chatSeq?.values() ?? []) ctl.abort();
        for (const ctl of ws.data.codingSeq?.values() ?? []) ctl.abort();
        for (const wait of ws.data.approvals?.values() ?? []) wait({ id: "", approved: false });
      },
    },
    fetch: async (req, server) => {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/api/health") return json({ ok: true });

      if (req.method === "GET" && url.pathname === "/api/models") {
        // The active model and the model catalog are independent lookups; run
        // them together so /models opens without waiting twice.
        const [current, catalog, effort] = await Promise.all([
          activeModel(),
          chatModelCatalog(url.searchParams.get("refresh") === "1"),
          currentEffort(),
        ]);
        return json({
          models: catalog.models,
          capabilities: catalog.capabilities,
          contextLimits: catalog.contextLimits,
          default: current.model || config.groqModel,
          active: current,
          effort,
          efforts: effortsForProvider(current.provider),
        });
      }

      if (req.method === "POST" && url.pathname === "/api/models/select") {
        const body = await req.json() as { model?: string };
        try {
          return json({ ok: true, ...(await selectModel(String(body.model ?? ""))), effort: await currentEffort(), efforts: effortsForProvider((await loadProviders()).active) });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/models/remove") {
        const body = await req.json() as { model?: string };
        try {
          const removed = await hideModel(String(body.model ?? ""));
          return json({ ok: true, provider: removed.provider, model: removed.model });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/models/hidden") {
        return json({ hidden: await listHiddenModels() });
      }

      if (req.method === "POST" && url.pathname === "/api/models/unhide") {
        const body = await req.json() as { model?: string };
        try {
          const result = await unhideModel(String(body.model ?? ""));
          return json({ ok: true, core: result.core });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/effort") {
        const body = await req.json() as { effort?: string };
        try {
          return json({ ok: true, effort: await setEffort(String(body.effort ?? "")) });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/providers") {
        const cfg = await loadProviders();
        return json({
          active: cfg.active,
          path: providerPath(),
          providers: allProviders().map((definition) => {
            const resolved = resolveProvider(definition.id, cfg);
            return {
              id: definition.id,
              name: definition.name,
              custom: !PROVIDERS.some((provider) => provider.id === definition.id),
              free: definition.free,
              local: !!definition.local,
              vision: !!definition.vision,
              keyRequired: definition.keyRequired,
              api: definition.api,
              docs: definition.docs,
              hint: definition.hint ?? "",
              defaultBaseUrl: definition.baseUrl,
              configured: !!resolved?.configured,
              key: maskKey(resolved?.apiKey),
              baseUrl: resolved?.baseUrl || "",
              model: resolved?.model || "",
              active: cfg.active === definition.id,
            };
          }),
        });
      }

      if (req.method === "POST" && url.pathname === "/api/providers/custom") {
        const body = await req.json() as {
          id?: string;
          name?: string;
          api?: string;
          baseUrl?: string;
          apiKey?: string;
          model?: string;
          vision?: boolean;
          reasoning?: boolean;
          activate?: boolean;
        };
        try {
          const resolved = await addCustomProvider({
            id: String(body.id ?? ""),
            name: String(body.name ?? ""),
            api: body.api === "anthropic" ? "anthropic" : "openai",
            baseUrl: String(body.baseUrl ?? ""),
            apiKey: body.apiKey,
            model: body.model,
            vision: body.vision === true,
            reasoning: body.reasoning === true,
            activate: body.activate !== false,
          });
          return json({
            ok: true,
            id: resolved.definition.id,
            name: resolved.definition.name,
            active: (await loadProviders()).active,
            key: maskKey(resolved.apiKey),
            baseUrl: resolved.baseUrl,
            model: resolved.model,
          });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/providers/preview") {
        const body = await req.json() as { baseUrl?: string; apiKey?: string; api?: string };
        try {
          const models = await previewModels(
            String(body.baseUrl ?? ""),
            String(body.apiKey ?? ""),
            body.api === "anthropic" ? "anthropic" : "openai",
          );
          return json({ ok: true, models });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/providers/add") {
        const body = await req.json() as { id?: string; apiKey?: string; baseUrl?: string; model?: string; activate?: boolean };
        try {
          const resolved = await addProvider(String(body.id ?? ""), {
            apiKey: body.apiKey,
            baseUrl: body.baseUrl,
            model: body.model,
            activate: body.activate !== false,
          });
          return json({
            ok: true,
            id: resolved.definition.id,
            name: resolved.definition.name,
            active: (await loadProviders()).active,
            key: maskKey(resolved.apiKey),
            baseUrl: resolved.baseUrl,
            model: resolved.model,
          });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/providers/use") {
        const body = await req.json() as { id?: string };
        try {
          await setActiveProvider(String(body.id ?? ""));
          return json({ ok: true, active: (await loadProviders()).active });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/providers/remove") {
        const body = await req.json() as { id?: string };
        try {
          await removeProvider(String(body.id ?? ""));
          return json({ ok: true, active: (await loadProviders()).active });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/providers/test") {
        const body = await req.json() as { id?: string };
        try {
          const id = String(body.id ?? "");
          const models = await providerModels(id);
          return json({ ok: models.length > 0, id, models: models.slice(0, 20) });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/providers/models") {
        const id = String(url.searchParams.get("id") ?? "");
        if (!id) return json({ error: "id required" }, 400);
        return json({ id, models: await providerModels(id) });
      }

      if (req.method === "POST" && url.pathname === "/api/kb") {
        const body = await req.json() as { path?: string; name?: string };
        if (!body.path) return json({ error: "path required" }, 400);
        const root = resolveRoot(body.path);
        const st = await stat(root).catch(() => null);
        // A wrong guess used to create an empty knowledge base and report success.
        if (!st) return json({ error: `folder not found: ${root}` }, 400);
        if (!st.isDirectory()) return json({ error: `not a folder: ${root}` }, 400);
        const kb = await initKnowledgeBase(root, body.name);
        indexKnowledgeBase(kb.id, kb.root_path).catch((err) => {
          console.error("[ingestion] failed:", err.message);
        });
        return json({ knowledgeBase: kb });
      }

      if (req.method === "GET" && url.pathname === "/api/kb") return json({ knowledgeBases: await listKnowledgeBases() });

      const kbMatch = url.pathname.match(/^\/api\/kb\/(\d+)\/reindex$/);
      if (req.method === "POST" && kbMatch) {
        const [kb] = await sql`SELECT * FROM knowledge_bases WHERE id = ${Number(kbMatch[1])}`;
        if (!kb) return json({ error: "kb not found" }, 404);
        indexKnowledgeBase(kb.id, kb.root_path).catch((err) => {
          console.error("[ingestion] failed:", err.message);
        });
        return json({ started: true });
      }

      const statusMatch = url.pathname.match(/^\/api\/kb\/(\d+)\/status$/);
      if (req.method === "GET" && statusMatch) {
        const status = await getKnowledgeBaseStatus(Number(statusMatch[1]));
        if (!status) return json({ error: "kb not found" }, 404);
        return json(status);
      }

      const searchMatch = url.pathname.match(/^\/api\/kb\/(\d+)\/search$/);
      if (req.method === "POST" && searchMatch) {
        const body = await req.json() as { query?: string };
        if (!body.query) return json({ error: "query required" }, 400);
        const rows = await hybridSearch(Number(searchMatch[1]), body.query, 10);
        return json({ citations: toCitations(rows) });
      }

      if (req.method === "GET" && url.pathname === "/api/sessions") {
        const kbId = Number(url.searchParams.get("kbId"));
        if (!kbId) return json({ error: "kbId required" }, 400);
        return json({ sessions: await listSessions(kbId) });
      }

      const mcpListMatch = url.pathname === "/api/mcp";
      if (req.method === "GET" && mcpListMatch) {
        // Sync from disk first: servers added by hand (or by another agent)
        // must show up here without a restart. Then give disconnected
        // servers one throttled reconnect chance so "Offline" is accurate.
        const synced = await mcpManager.refreshFromDisk().catch(() => mcpManager.listServers());
        const servers = (await mcpManager.retryDisconnected(10_000).catch(() => synced)).map((s) => ({
          name: s.name,
          command: s.config.command ?? "",
          args: s.config.args ?? [],
          url: s.url,
          transport: s.transport,
          enabled: s.enabled,
          hasAuth: Boolean(s.config.headers && Object.keys(s.config.headers).some((k) => k.toLowerCase() === "authorization")),
          connected: s.connected,
          error: s.error,
          toolCount: s.tools.length,
          tools: s.tools.map((t) => t.name),
        }));
        return json({ servers, configPath: mcpManager.getPath() });
      }

      if (req.method === "POST" && mcpListMatch) {
        const body = await req.json() as {
          name?: string;
          command?: string;
          args?: string[];
          env?: Record<string, string>;
          url?: string;
          token?: string;
          headers?: Record<string, string>;
        };
        const name = (body.name ?? "").trim();
        if (!name) return json({ error: "name required" }, 400);
        if (!body.url && !body.command) {
          return json({ error: "url (remote HTTP MCP) or command (local stdio MCP) required" }, 400);
        }
        try {
          const status = body.url
            ? await mcpManager.addRemoteServer(name, body.url, body.token, body.headers)
            : await mcpManager.addServer(name, { command: body.command, args: body.args, env: body.env });
          const { refreshMcpTools } = await import("../agent/tools");
          refreshMcpTools();
          return json({
            ok: true,
            name,
            connected: status.connected,
            transport: status.transport,
            toolCount: status.tools.length,
            tools: status.tools.map((t) => t.name),
            configPath: mcpManager.getPath(),
          });
        } catch (err) {
          return json({ error: (err as Error).message, name, configPath: mcpManager.getPath() }, 400);
        }
      }

      const mcpDeleteMatch = url.pathname.match(/^\/api\/mcp\/([^/]+)$/);
      if (req.method === "DELETE" && mcpDeleteMatch) {
        const name = decodeURIComponent(mcpDeleteMatch[1]);
        await mcpManager.removeServer(name);
        const { refreshMcpTools } = await import("../agent/tools");
        refreshMcpTools();
        return json({ ok: true });
      }

      const mcpTestMatch = url.pathname.match(/^\/api\/mcp\/([^/]+)\/test$/);
      if (req.method === "POST" && mcpTestMatch) {
        const name = decodeURIComponent(mcpTestMatch[1]);
        const result = await mcpManager.testServer(name);
        const { refreshMcpTools } = await import("../agent/tools");
        refreshMcpTools();
        return json(result);
      }

      if (req.method === "GET" && url.pathname === "/api/coding/security-tools") {
        const filter = url.searchParams.get("filter") ?? "";
        const report = detectSecurityTools(filter);
        return json({
          ...report,
          report: formatSecurityToolsReport(filter, { verbose: true }),
        });
      }

      const codingStateMatch = url.pathname === "/api/coding/state";
      if (req.method === "GET" && codingStateMatch) {
        const raw = url.searchParams.get("workspace");
        const workspace = resolve(raw || process.env.PWD || process.cwd());
        const { codingToolSpecs } = await import("../coding/tools");
        const providerCfg = await loadProviders();
        const currentModel = await activeModel(providerCfg);
        const [branch, sessions] = await Promise.all([
          workspaceBranch(workspace),
          listCodingSessions(workspace),
        ]);
        return json({
          workspace,
          branch,
          permissions: await loadPermissions(),
          permissionsPath: (await import("../coding/permissions")).permissionsPath(),
          providers: {
            groq: !!config.groqKey,
            freeLlm: !!config.freeLlmKey,
            defaultModel: currentModel.model || config.groqModel,
            active: providerCfg.active,
            configured: providerCfg.entries,
          },
          model: currentModel,
          effort: await currentEffort(providerCfg),
          tools: codingToolSpecs().map((tool) => tool.function.name),
          mcpServers: (await mcpManager.syncFromDisk({ connectNew: false }).catch(() => mcpManager.listServers())).length,
          sessions: sessions.length,
        });
      }

      if (req.method === "GET" && url.pathname === "/api/coding/workspaces") {
        return json({ workspaces: await listWorkspaces() });
      }

      if (req.method === "POST" && url.pathname === "/api/coding/reveal") {
        const body = await req.json() as { workspace?: string };
        const workspace = resolve(body.workspace || process.env.PWD || process.cwd());
        try {
          return json({ ok: true, ...(await revealWorkspace(workspace)) });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/coding/diff") {
        const workspace = resolve(url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        const st = await stat(workspace).catch(() => null);
        if (!st?.isDirectory()) return json({ error: `folder not found: ${workspace}` }, 400);
        return json(await workspaceDiff(workspace));
      }

      if (req.method === "POST" && url.pathname === "/api/coding/init") {
        const body = await req.json() as { workspace?: string };
        const workspace = resolve(body.workspace || process.env.PWD || process.cwd());
        const st = await stat(workspace).catch(() => null);
        if (!st?.isDirectory()) return json({ error: `folder not found: ${workspace}` }, 400);
        const result = await initAgentsFile(workspace);
        return json({ ...result, path: result.path.replace(`${workspace}/`, "") });
      }

      if (req.method === "POST" && url.pathname === "/api/coding/editor") {
        const body = await req.json() as { workspace?: string };
        const workspace = resolve(body.workspace || process.env.PWD || process.cwd());
        try {
          return json(await openWorkspaceInEditor(workspace));
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/coding/browser") {
        const body = await req.json() as { action?: string; url?: string };
        try {
          const { runBrowserAction } = await import("../coding/tools");
          return json(await runBrowserAction(body.action || "status", body.url));
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "POST" && url.pathname === "/api/coding/undo") {
        const body = await req.json() as { workspace?: string; sessionId?: string };
        if (!body.workspace?.trim() || !body.sessionId?.trim()) {
          return json({ error: "workspace and sessionId required" }, 400);
        }
        const result = await undoLastTurn(resolve(body.workspace), body.sessionId.trim());
        return json(result, result.ok ? 200 : 400);
      }

      if (req.method === "POST" && url.pathname === "/api/coding/redo") {
        const body = await req.json() as { workspace?: string; sessionId?: string };
        if (!body.workspace?.trim() || !body.sessionId?.trim()) {
          return json({ error: "workspace and sessionId required" }, 400);
        }
        const result = await redoLastTurn(resolve(body.workspace), body.sessionId.trim());
        return json(result, result.ok ? 200 : 400);
      }

      if (req.method === "POST" && url.pathname === "/api/coding/workspace") {
        const body = await req.json() as { path?: string };
        if (!body.path?.trim()) return json({ error: "path required" }, 400);
        const workspace = resolve(body.path);
        const st = await stat(workspace).catch(() => null);
        if (!st) return json({ error: `folder not found: ${workspace}` }, 400);
        if (!st.isDirectory()) return json({ error: `not a folder: ${workspace}` }, 400);
        return json({ workspace });
      }

      if (req.method === "GET" && url.pathname === "/api/coding/permissions") {
        return json({ permissions: await loadPermissions(), path: (await import("../coding/permissions")).permissionsPath() });
      }

      if (req.method === "PUT" && url.pathname === "/api/coding/permissions") {
        const body = await req.json() as { permissions?: unknown };
        try {
          const saved = await savePermissions(validatePermissions(body.permissions));
          return json({ permissions: saved });
        } catch (err) {
          return json({ error: (err as Error).message }, 400);
        }
      }

      if (req.method === "GET" && url.pathname === "/api/coding/context") {
        const workspace = resolve(url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        return json({ context: formatProjectContext(await buildProjectContext(workspace)) });
      }

      if (req.method === "GET" && url.pathname === "/api/coding/sessions") {
        const workspace = resolve(url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        return json({ sessions: await listCodingSessions(workspace) });
      }

      const sessionMatch = url.pathname.match(/^\/api\/coding\/session\/([^/]+)$/);
      if (sessionMatch && req.method === "GET") {
        const workspace = resolve(url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        const session = await loadSession(workspace, decodeURIComponent(sessionMatch[1]));
        if (!session) return json({ error: "session not found" }, 404);
        return json({ session });
      }
      if (sessionMatch && req.method === "DELETE") {
        const workspace = resolve(url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        await deleteSession(workspace, decodeURIComponent(sessionMatch[1]));
        return json({ ok: true });
      }

      const forkMatch = url.pathname.match(/^\/api\/coding\/session\/([^/]+)\/fork$/);
      if (forkMatch && req.method === "POST") {
        const body = await req.json().catch(() => ({})) as { workspace?: string; upToIndex?: number };
        const workspace = resolve(body.workspace || url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        const fork = await forkSession(workspace, decodeURIComponent(forkMatch[1]), body.upToIndex);
        if (!fork) return json({ error: "session not found" }, 404);
        return json({ ok: true, session: fork });
      }

      const exportMatch = url.pathname.match(/^\/api\/coding\/session\/([^/]+)\/export$/);
      if (exportMatch && req.method === "POST") {
        const body = await req.json().catch(() => ({})) as { workspace?: string; path?: string };
        const workspace = resolve(body.workspace || url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        const session = await loadSession(workspace, decodeURIComponent(exportMatch[1]));
        if (!session) return json({ error: "session not found" }, 404);
        const wanted = body.path?.trim() || `exports/${session.id}.md`;
        const target = resolveWorkspacePath(wanted, workspace, false);
        if (!target.ok) return json({ error: target.error }, 400);
        await mkdir(dirname(target.absolute), { recursive: true });
        await writeFile(target.absolute, renderSessionMarkdown(session), "utf8");
        return json({ ok: true, path: target.relative });
      }

      if (req.method === "GET" && url.pathname === "/api/coding/commands") {
        const workspace = resolve(url.searchParams.get("workspace") || process.env.PWD || process.cwd());
        return json({ commands: await loadCustomCommands(workspace) });
      }

      if (server.upgrade(req, { data: { sessionId: undefined, chatSeq: new Map(), codingSeq: new Map(), approvals: new Map() } })) return undefined;
      return new Response("not found", { status: 404 });
    },
  });

  return server;
}

let pending = 0;
void pending;

/** Session transcript as markdown (for /export): roles as sections, bulky tool output capped. */
export function renderSessionMarkdown(session: CodingSession): string {
  const parts: string[] = [`# ${session.title || session.id}`, "", `Workspace: ${session.workspace}`, ""];
  for (const message of session.messages) {
    const content = typeof message.content === "string" ? message.content : "";
    const tools = message.tool_calls?.length ? `\n\n[tools: ${message.tool_calls.map((t) => t.function.name).join(", ")}]` : "";
    if (!content.trim() && !tools) continue;
    parts.push(`## ${message.role}`, "");
    parts.push(content.length > 6000 ? `${content.slice(0, 6000)}\n…[truncated]` : content);
    if (tools) parts.push(tools);
    parts.push("");
  }
  return parts.join("\n");
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function handleChat(ws: { data: SocketData; send: (s: string) => void }, msg: { sessionId?: number | string; kbId?: number; content?: string; model?: string }) {
  if (!msg.kbId || !msg.content?.trim()) {
    ws.send(JSON.stringify({ type: "error", message: "kbId and content required" }));
    return;
  }
  const [kb] = await sql`SELECT * FROM knowledge_bases WHERE id = ${msg.kbId}`;
  if (!kb) {
    ws.send(JSON.stringify({ type: "error", message: "knowledge base not found" }));
    return;
  }
  const seq = (ws.data.chatSeq ??= new Map());
  const id = typeof msg.sessionId === "number" ? msg.sessionId : Date.now();
  const ctl = new AbortController();
  seq.set(id, ctl);

  try {
    for await (const event of runAgent({
      kbId: msg.kbId,
      kbRootPath: kb.root_path,
      sessionId: typeof msg.sessionId === "number" ? msg.sessionId : null,
      model: msg.model?.trim() || undefined,
      userMessage: msg.content,
      signal: ctl.signal,
    })) {
      ws.send(JSON.stringify(event));
      if (event.type === "session") {
        ws.data.sessionId = event.sessionId;
      }
    }
  } catch (err) {
    ws.send(JSON.stringify({ type: "error", message: (err as Error).message }));
  } finally {
    seq.delete(id);
  }
}

async function handleCodingChat(
  ws: { data: SocketData; send: (s: string) => void },
  msg: { sessionId?: number | string; workspace?: string; content?: string; model?: string; images?: ImageAttachment[] },
) {
  if (!msg.workspace?.trim() || !msg.content?.trim()) {
    ws.send(JSON.stringify({ type: "error", message: "workspace and content are required" }));
    return;
  }
  const images: ImageAttachment[] = Array.isArray(msg.images)
    ? msg.images.slice(0, 6)
      .filter((i): i is ImageAttachment => !!i
        && typeof i.dataUrl === "string"
        && /^data:image\/(png|jpeg|webp|gif);base64,/.test(i.dataUrl)
        && i.dataUrl.length <= 8_000_000)
      .map((i) => ({ name: String(i.name || "image").slice(0, 120), dataUrl: i.dataUrl }))
    : [];
  const workspace = resolve(msg.workspace);
  const st = await stat(workspace).catch(() => null);
  if (!st?.isDirectory()) {
    ws.send(JSON.stringify({ type: "error", message: `workspace folder not found: ${workspace}` }));
    return;
  }

  const seq = (ws.data.codingSeq ??= new Map());
  const id = String(msg.sessionId ?? Date.now());
  const ctl = new AbortController();
  seq.set(id, ctl);
  const approvals = (ws.data.approvals ??= new Map());
  // A turn can sit on one slow model step or one quiet command for minutes.
  // Ticking keeps the socket visibly alive, so the TUI only reports a stall
  // when these stop arriving.
  const heartbeat = setInterval(() => {
    try {
      ws.send(JSON.stringify({ type: "heartbeat" }));
    } catch {
      // Socket already gone: the close handler aborts the turn.
    }
  }, 10_000);

  try {
    for await (const event of runCodingAgent({
      workspace,
      sessionId: typeof msg.sessionId === "string" ? msg.sessionId : null,
      userMessage: msg.content,
      model: msg.model?.trim() || undefined,
      images,
      signal: ctl.signal,
      approve: (request: PermissionRequest & { id: string }) =>
        new Promise<ApprovalResult>((resolveApproval) => {
          const timeoutMs = request.timeoutMs && request.timeoutMs > 0
            ? Math.min(request.timeoutMs, 3_600_000)
            : config.codingApprovalTimeoutMs;
          const timer = setTimeout(() => {
            approvals.delete(request.id);
            ws.send(JSON.stringify({ type: "approval_cancelled", id: request.id }));
            resolveApproval({ id: request.id, approved: false });
          }, timeoutMs);
          approvals.set(request.id, (result) => {
            clearTimeout(timer);
            resolveApproval(result);
          });
          ws.send(JSON.stringify({
            type: "approval_request",
            ...request,
            description: request.description || describeRequest(request),
          }));
        }),
    })) {
      ws.send(JSON.stringify(event));
    }
  } catch (err) {
    ws.send(JSON.stringify({ type: "error", message: (err as Error).message }));
  } finally {
    clearInterval(heartbeat);
    seq.delete(id);
  }
}

export type { SocketData };
