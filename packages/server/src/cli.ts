#!/usr/bin/env bun
import { stat } from "node:fs/promises";
import { migrateLegacyConfig } from "../../../bin/migrate.mjs";
import { config } from "./config";
import { migrate, closeDb, sql } from "./db";
import { startServer } from "./http/server";
import {
  initKnowledgeBase,
  indexKnowledgeBase,
  getKnowledgeBaseStatus,
  listKnowledgeBases,
  getKnowledgeBaseByPath,
  resolveRoot,
} from "./ingestion/indexer";
import { hybridSearch, toCitations } from "./rag/retrieval";
import { mcpManager } from "./mcp";

export async function main(argv: string[]): Promise<number> {
  migrateLegacyConfig();
  const [command, ...args] = argv;

  if (command === "migrate") {
    await migrate();
    console.log("database schema is up to date");
    await closeDb();
    return 0;
  }

  if (command === "init") {
    const root = resolveRoot(args[0] || ".");
    const st = await stat(root).catch(() => null);
    if (!st || !st.isDirectory()) {
      console.error(`folder not found: ${root}`);
      await closeDb();
      return 1;
    }
    await migrate();
    const kb = await initKnowledgeBase(root);
    console.log(`knowledge base ready: ${kb.name} -> ${kb.root_path}`);
    console.log("indexing in background…");
    const summary = await indexKnowledgeBase(kb.id, kb.root_path);
    console.log(
      `indexing complete: ${summary.total} discovered, ${summary.processed} indexed, ${summary.failed} failed, ${summary.unchanged} unchanged, ${summary.skipped} skipped, ${summary.deleted} removed`,
    );
    if (summary.total === 0) {
      console.error(
        `nothing to index under ${root} — the folder is empty or every file was skipped (dotfiles, node_modules, and anything over ${Math.round(config.maxFileSizeBytes / 1024 / 1024)} MB)`,
      );
    }
    await closeDb();
    return summary.failed > 0 || summary.total === 0 ? 1 : 0;
  }

  if (command === "serve" || command === undefined) {
    const server = startServer();
    console.log(`freecode API listening on http://localhost:${server.port} (WS + REST)`);
    console.log("start the TUI with: bun run --cwd packages/tui dev");
    mcpManager.connectAll().then(() => {
      console.log("[mcp] initialized");
    }).catch((err) => {
      console.error("[mcp] init failed:", (err as Error).message);
    });
    return 0;
  }

  if (command === "list") {
    await migrate();
    const kbs = await listKnowledgeBases();
    if (kbs.length === 0) console.log("no knowledge bases. initialize with: freecode init ./some/dir");
    else for (const kb of kbs) console.log(`${kb.id}\t${kb.name}\t${kb.root_path}\t${kb.updated_at.toISOString()}`);
    await closeDb();
    return 0;
  }

  if (command === "status") {
    await migrate();
    const kb = await requireKb(args[0]);
    if (!kb) return 1;
    const s = await getKnowledgeBaseStatus(kb.id);
    if (!s) return 1;
    console.log(`knowledge base: ${s.knowledgeBase.name} (${s.knowledgeBase.root_path})`);
    console.log(`documents: ${s.documents.docs} total, ${s.documents.indexed} indexed, ${s.documents.failed} failed`);
    console.log(`chunks: ${s.chunks}`);
    if (s.latestJob) {
      console.log(
        `latest job: #${s.latestJob.id} ${s.latestJob.status} (${s.latestJob.processed_files}/${s.latestJob.total_files} processed, ${s.latestJob.failed_files} failed)`,
      );
    }
    await closeDb();
    return 0;
  }

  if (command === "reindex") {
    await migrate();
    const kb = await requireKb(args[0]);
    if (!kb) return 1;
    console.log(`reindexing ${kb.root_path}…`);
    const summary = await indexKnowledgeBase(kb.id, kb.root_path);
    console.log(`done: ${summary.total} discovered, ${summary.processed} indexed, ${summary.failed} failed, ${summary.unchanged} unchanged, ${summary.skipped} skipped, ${summary.deleted} removed`);
    await closeDb();
    return summary.failed > 0 ? 1 : 0;
  }

  if (command === "search") {
    await migrate();
    const query = args.join(" ");
    if (!query) {
      console.error("usage: freecode search <query>");
      await closeDb();
      return 1;
    }
    const kb = await requireKb(null);
    if (!kb) return 1;
    const rows = await hybridSearch(kb.id, query, 10);
    const citations = toCitations(rows);
    if (citations.length === 0) console.log("no matches");
    else
      for (const c of citations) {
        console.log(`[${c.ref}] ${c.file_name}${c.page_number != null ? ` p.${c.page_number}` : ""} (score ${c.score})`);
        console.log(`    ${c.snippet}`);
      }
    await closeDb();
    return 0;
  }

  if (command === "mcp") {
    const sub = args[0];
    if (sub === "list" || !sub) {
      const servers = await mcpManager.refreshFromDisk();
      if (servers.length === 0) console.log("no MCP servers configured. add with: freecode mcp add <name> --url <endpoint> [--token <token>]  or  freecode mcp add <name> <command> [args...]");
      else for (const s of servers) console.log(`${s.connected ? "●" : "○"} ${s.name}  ${s.url ?? `${s.config.command ?? ""} ${(s.config.args ?? []).join(" ")}`.trim()}  (${s.tools.length} tools)${s.error ? "  error: " + s.error : ""}`);
      console.log(`config: ${mcpManager.getPath()}`);
      return 0;
    }
    if (sub === "add") {
      const name = args[1];
      const rest = args.slice(2);
      const flagValue = (flag: string): string | undefined => {
        const eq = rest.find((a) => a.startsWith(`${flag}=`));
        if (eq) return eq.slice(flag.length + 1);
        const i = rest.indexOf(flag);
        return i >= 0 && rest[i + 1] ? rest[i + 1] : undefined;
      };
      const url = flagValue("--url") ?? rest.find((a) => /^https?:\/\//i.test(a));
      const token = flagValue("--token");
      if (!name) {
        console.error("usage: freecode mcp add <name> --url <endpoint> [--token <token>]\n       freecode mcp add <name> <command> [args...]");
        return 1;
      }
      try {
        if (url) {
          const status = await mcpManager.addRemoteServer(name, url, token);
          console.log(`added MCP server: ${name} (${status.transport}) · ${status.tools.length} tools`);
        } else {
          const cmd = rest[0];
          if (!cmd) {
            console.error("usage: freecode mcp add <name> --url <endpoint> [--token <token>]\n       freecode mcp add <name> <command> [args...]");
            return 1;
          }
          await mcpManager.addServer(name, { command: cmd, args: rest.slice(1) });
          console.log(`added MCP server: ${name}`);
        }
      } catch (err) {
        console.error(`failed: ${(err as Error).message}`);
        return 1;
      }
      return 0;
    }
    if (sub === "remove" || sub === "rm") {
      const name = args[1];
      if (!name) {
        console.error("usage: freecode mcp remove <name>");
        return 1;
      }
      await mcpManager.removeServer(name);
      console.log(`removed MCP server: ${name}`);
      return 0;
    }
    if (sub === "test") {
      const name = args[1];
      if (!name) {
        console.error("usage: freecode mcp test <name>");
        return 1;
      }
      const r = await mcpManager.testServer(name);
      console.log(r.ok ? `${name}: ok (${r.tools} tools)` : `${name}: failed - ${r.error}`);
      return r.ok ? 0 : 1;
    }
    console.error(`unknown mcp subcommand: ${sub}`);
    return 1;
  }

  console.log("freecode — your data. your terminal. your AI analyst.\n");
  console.log("commands:");
  console.log("  init [dir]     create/refresh a knowledge base and index it");
  console.log("  serve          start the API server for the TUI");
  console.log("  status [dir]   show indexing status");
  console.log("  list           list knowledge bases");
  console.log("  reindex [dir]  rebuild index");
  console.log("  search <query> one-shot hybrid search (no LLM)");
  console.log("  mcp [list|add|remove|test]  manage MCP servers");
  console.log("  migrate        apply database schema");
  await closeDb();
  return 0;
}

async function requireKb(dirOrArg: string | null) {
  let kb = null;
  if (dirOrArg) kb = await getKnowledgeBaseByPath(resolveRoot(dirOrArg));
  if (!kb) {
    const rows = await listKnowledgeBases();
    kb = rows[0] ?? null;
  }
  if (!kb) {
    console.error("no knowledge base found. run: freecode init ./your/data");
    await closeDb();
    return null;
  }
  return kb;
}

void sql;

if (import.meta.main) {
  process.exitCode = await main(Bun.argv.slice(2));
}
