import { sql, KnowledgeBase } from "../db";
import { scanDirectory } from "../ingestion/scanner";
import { hybridSearch, Retrieved, Citation, toCitations, vectorSearch, keywordSearch } from "../rag/retrieval";
import { getEmbedder } from "../providers/embeddings";
import type { ToolSpec } from "../providers/groq";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { mcpManager } from "../mcp";
import { executeDuckDBQuery, formatDuckDBResult, registerCSV, registerAllCSVs, listDuckDBTables, describeDuckDBTable, getDuckDBInstance } from "../utils/duckdb";
import { pythonBinary, shellCommand } from "../coding/shell";

export type ToolContext = { kbId: number; rootPath: string };

export type ToolResult = {
  output: string;
  citations?: Citation[];
  retrieved?: Retrieved[];
};

export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
};

function normPath(s: string): string {
  const out: string[] = [];
  for (const part of s.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/") || "/";
}

type WorkPath = { ok: true; path: string } | { ok: false; error: string };

export function resolveWorkPath(p: string, rootPath: string): WorkPath {
  if (!p.trim()) return { ok: false, error: "path required" };
  const root = normPath(rootPath);
  let input = p;
  if (input === "~" || input.startsWith("~/")) {
    input = homedir() + input.slice(1);
  }
  const norm = normPath(input.startsWith("/") ? input : root.replace(/\/$/, "") + "/" + input);
  const home = normPath(homedir());
  const inRoot = norm === root || norm.startsWith(root.endsWith("/") ? root : root + "/");
  const inHome = norm === home || norm.startsWith(home + "/");
  if (inRoot || inHome) return { ok: true, path: norm };
  return { ok: false, error: `path not allowed: ${p} (must be inside the knowledge base or your home directory)` };
}

// --- MCP tool cache (populated by initMcp) ---
type McpCachedTool = { server: string; tool: string; spec: ToolSpec };
let mcpToolCache: McpCachedTool[] = [];

export function refreshMcpTools(): void {
  mcpToolCache = mcpManager.getTools().map(({ server, tool }) => ({
    server,
    tool: tool.name,
    spec: {
      type: "function",
      function: {
        name: `mcp__${server}__${tool.name}`,
        description: tool.description ?? `MCP tool ${tool.name} from ${server}`,
        parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      },
    },
  }));
}

export async function initMcp(): Promise<void> {
  await mcpManager.connectAll();
  refreshMcpTools();
}

function argId(args: Record<string, unknown>): number | undefined {
  const n = args.k ?? args.limit ?? args.k_limit;
  return typeof n === "number" && n > 0 ? Math.min(n, 40) : undefined;
}

function formatRows(rows: Retrieved[]): string {
  if (rows.length === 0) return "no matching passages";
  return rows
    .map((r, i) => {
      return `[[cite ref=${i + 1}]] ${r.file_name}${r.page_number != null ? ` p.${r.page_number}` : ""} (score ${r.fused_score.toFixed(4)})\n${r.content}`;
    })
    .join("\n\n");
}

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(Number.isFinite(n) ? n : min, min), max);

/** Extensions safe to read as text; everything else is searched through its indexed chunks. */
const TEXT_EXTS = new Set([
  "json", "jsonl", "txt", "md", "mdx", "csv", "tsv", "log", "yaml", "yml", "toml", "conf",
  "py", "ts", "tsx", "js", "jsx", "go", "rs", "java", "c", "cpp", "h", "sh", "rb", "sql",
]);

const SCAN_BYTE_LIMIT = 60 * 1024 * 1024;

async function readText(path: string): Promise<string> {
  try {
    return await Bun.file(path).text();
  } catch {
    return "";
  }
}

/** A match inside a record is useless without the record's identity — borrow the nearest preceding title/name. */
const TITLE_BEFORE = /"(?:title|name|product|product_name|item|subject)"\s*:\s*"([^"\n]{3,90})"/g;

function labelFor(text: string, at: number): string {
  const prefix = text.slice(Math.max(0, at - 6000), at);
  let last: RegExpExecArray | null = null;
  const re = new RegExp(TITLE_BEFORE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(prefix))) last = m;
  return last ? `${last[1]} \u2192 ` : "";
}

/** Every case-insensitive hit with its neighbourhood, de-duplicated because overlapping windows repeat. */
function windowsIn(text: string, phrase: string, radius: number): { total: number; list: string[] } {
  const haystack = text.toLowerCase();
  const needle = phrase.toLowerCase();
  const list: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  let from = 0;
  while (true) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    total++;
    from = at + needle.length;
    const window = text.slice(Math.max(0, at - radius), Math.min(text.length, from + radius)).replace(/\s+/g, " ").trim();
    if (!window || seen.has(window)) continue;
    seen.add(window);
    list.push(`${labelFor(text, at)}${window}`);
  }
  return { total, list };
}

/** pdf/docx have no readable bytes: walk every indexed chunk of that document instead. */
async function windowsInChunks(kbId: number, filePath: string, phrase: string, radius: number) {
  const rows: { content: string; page_number: number | null }[] = await sql`
    SELECT c.content, c.page_number FROM document_chunks c
    JOIN documents d ON d.id = c.document_id
    WHERE d.knowledge_base_id = ${kbId} AND d.file_path = ${filePath} AND c.content ILIKE ${"%" + phrase + "%"}
    ORDER BY c.chunk_index`;
  const list: string[] = [];
  let total = 0;
  for (const r of rows) {
    const hits = windowsIn(r.content, phrase, radius);
    total += hits.total;
    for (const w of hits.list) list.push(`${r.page_number != null ? `p.${r.page_number}: ` : ""}${w}`);
  }
  return { total, list };
}

export const tools: ToolDef[] = [
  {
    name: "search_documents",
    description:
      "Hybrid semantic + keyword retrieval over the knowledge base. Use for concept questions, paraphrased queries, and 'what does the data say' questions. Returns ranked passages with source metadata.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, k: { type: "integer" } },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "");
      if (!query.trim()) return { output: "error: empty query" };
      const rows = await hybridSearch(ctx.kbId, query, argId(args) ?? 8);
      return { output: formatRows(rows), citations: toCitations(rows), retrieved: rows };
    },
  },
  {
    name: "keyword_search",
    description:
      "Strict full-text search for exact terms, identifiers, error messages, or technical keywords (no semantics). Use when the user quotes precise strings like table names, function names, or error codes.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, k: { type: "integer" } },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "");
      if (!query.trim()) return { output: "error: empty query" };
      const rows: Retrieved[] = await keywordSearch(ctx.kbId, query, argId(args) ?? 8);
      return { output: formatRows(rows), citations: toCitations(rows), retrieved: rows };
    },
  },
  {
    name: "vector_search",
    description:
      "Pure semantic similarity retrieval, ignores exact keywords. Use to find passages *about* a topic even when wording differs.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, k: { type: "integer" } },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "");
      if (!query.trim()) return { output: "error: empty query" };
      const embedder = getEmbedder();
      const [emb] = await embedder.embed([query]);
      const rows = await vectorSearch(ctx.kbId, emb, argId(args) ?? 8);
      return { output: formatRows(rows), citations: toCitations(rows), retrieved: rows };
    },
  },
  {
    name: "get_document",
    description:
      "Read the full indexed content of one document by its file_name or partial file_path match (ordered chunks by page). Use after a search hits the right file.",
    parameters: {
      type: "object",
      properties: { file_name: { type: "string" }, max_chunks: { type: "integer" } },
      required: ["file_name"],
    },
    async execute(args, ctx) {
      const name = String(args.file_name ?? "");
      const maxChunks = typeof args.max_chunks === "number" ? args.max_chunks : 20;
      const docs: { id: number; file_path: string; file_name: string }[] = await sql`
        SELECT id, file_path, file_name FROM documents
        WHERE knowledge_base_id = ${ctx.kbId} AND (file_name ILIKE ${"%" + name + "%"} OR file_path ILIKE ${"%" + name + "%"})
        LIMIT 1`;
      if (!docs[0]) return { output: `no indexed document matching "${name}"` };
      const chunks: { chunk_index: number; content: string; page_number: number | null }[] = await sql`
        SELECT chunk_index, content, page_number FROM document_chunks WHERE document_id = ${docs[0].id}
        ORDER BY chunk_index LIMIT ${maxChunks}`;
      const text = chunks.map((c) => `[chunk ${c.chunk_index}${c.page_number != null ? ` p.${c.page_number}` : ""}]\n${c.content}`).join("\n\n");
      return {
        output: text || `(document "${docs[0].file_name}" has no chunks yet)`,
        citations: [{
          ref: 1, file_path: docs[0].file_path, file_name: docs[0].file_name,
          page_number: chunks[0]?.page_number ?? null, chunk_index: chunks[0]?.chunk_index ?? 0,
          snippet: chunks[0]?.content.slice(0, 280) ?? "", score: 1,
        }],
      };
    },
  },
  {
    name: "list_documents",
    description:
      "List indexed documents in the knowledge base, optionally filtered by type (e.g. pdf, csv, code). Use to inventory what is available.",
    parameters: {
      type: "object",
      properties: { file_type: { type: "string" }, k: { type: "integer" } },
    },
    async execute(args, ctx) {
      const limit = argId(args) ?? 50;
      const type = args.file_type ? String(args.file_type) : null;
      const rows: { file_name: string; file_path: string; file_type: string; indexing_status: string; chunk_count: number }[] = await sql`
        SELECT d.file_name, d.file_path, d.file_type, d.indexing_status,
          (SELECT count(*)::int FROM document_chunks c WHERE c.document_id = d.id) AS chunk_count
        FROM documents d WHERE d.knowledge_base_id = ${ctx.kbId}
        ${type ? sql`AND d.file_type = ${type}` : sql``}
        ORDER BY d.file_name LIMIT ${limit}`;
      if (rows.length === 0) return { output: "no documents match" };
      return { output: rows.map((d) => `${d.file_name} (${d.file_type}, ${d.indexing_status}, ${d.chunk_count} chunks) — ${d.file_path}`).join("\n") };
    },
  },
  {
    name: "list_all_matches",
    description:
      "Exhaustive scan of the raw files: EVERY occurrence of a phrase, with the record around it and a true total count. Ranked tools (search_documents/vector_search) return only the top-k passages and always under-report. REQUIRED for 'list all', 'every', 'which ones' and 'how many' questions.",
    parameters: {
      type: "object",
      properties: {
        phrase: { type: "string", description: "exact text to find, case-insensitive" },
        context: { type: "integer", description: "characters of surrounding text per match (default 300)" },
        max_matches: { type: "integer", description: "cap on matches returned, the total is always counted (default 60)" },
      },
      required: ["phrase"],
    },
    async execute(args, ctx) {
      const phrase = String(args.phrase ?? "").trim();
      if (!phrase) return { output: "error: empty phrase" };
      const radius = clamp(Number(args.context) || 300, 60, 900);
      const cap = clamp(Number(args.max_matches) || 60, 1, 200);
      const scanResult = await scanDirectory(ctx.rootPath);
      const files = scanResult.files;
      const groups: { file: string; total: number; shown: string[] }[] = [];
      let scanned = 0;
      let stopped = false;

      for (const f of files) {
        if (scanned > SCAN_BYTE_LIMIT) {
          stopped = true;
          break;
        }
        const windows = TEXT_EXTS.has(f.name.slice(f.name.lastIndexOf(".") + 1).toLowerCase())
          ? windowsIn(await readText(f.path), phrase, radius)
          : await windowsInChunks(ctx.kbId, f.path, phrase, radius);
        if (!windows.total) continue;
        scanned += f.size;
        groups.push({ file: f.name, total: windows.total, shown: windows.list.slice(0, cap) });
      }

      if (!groups.length) {
        return { output: `no occurrence of "${phrase}" in ${files.length} files under ${ctx.rootPath}` };
      }
      const grandTotal = groups.reduce((n, g) => n + g.total, 0);
      const lines = groups.map((g) => {
        const head = `${g.file} — ${g.total} match${g.total === 1 ? "" : "es"}`;
        const body = g.shown.map((w, i) => `  ${i + 1}. ${w}`).join("\n");
        const omitted = g.total > g.shown.length ? `\n  …${g.total - g.shown.length} more in this file (raise max_matches to see them)` : "";
        return `${head}\n${body}${omitted}`;
      });
      const header =
        `"${phrase}": ${grandTotal} match${grandTotal === 1 ? "" : "es"} across ${groups.length} file${groups.length === 1 ? "" : "s"} ` +
        `(${files.length} files scanned${stopped ? `, scan stopped at ${Math.round(SCAN_BYTE_LIMIT / 1e6)} MB — results are partial` : ""})`;
      const citations: Citation[] = groups.slice(0, 4).map((g, i) => ({
        ref: i + 1,
        file_path: files.find((f) => f.name === g.file)?.path ?? g.file,
        file_name: g.file,
        page_number: null,
        chunk_index: 0,
        snippet: `[${g.total} matches] ${g.shown[0]?.slice(0, 240) ?? ""}`,
        score: 1,
      }));
      return { output: [header, ...lines].join("\n\n"), citations };
    },
  },
  {
    name: "run_shell",
    description:
      "Run a STRICTLY read-only shell command (ls, cat, head, tail, find, grep, rg, wc, sort, uniq, stat, file, du, tree) inside the knowledge-base directory to inspect files that may not be indexed yet. No pipes, redirects, chaining, shell expansion, or network. Use it to hunt for evidence yourself when search tools miss it.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "single allowlisted command, e.g. 'find . -name *.pdf' or 'grep -ri vector .'",
        },
      },
      required: ["command"],
    },
    async execute(args, ctx) {
      const command = String(args.command ?? "").trim();
      if (!command) return { output: "error: empty command" };

      // Block dangerous constructs
      if (/[;&$`]/.test(command) || /\$\(/.test(command) || /\|\|/.test(command) || /&&/.test(command)) {
        return { output: "error: shell metacharacters or command substitution are not allowed" };
      }

      // Block dangerous find/exec flags (-fprintf et al. are file-write primitives)
      if (/-exec|-delete|-ok|-execdir|-fprint|-fls/.test(command)) {
        return { output: "error: dangerous find flags not allowed" };
      }

      const ALLOWED = new Set([
        "ls", "cat", "head", "tail", "find", "grep", "rg", "wc", "sort",
        "uniq", "stat", "file", "du", "tree", "basename", "dirname",
        "cut", "tr", "echo", "pwd", "nl", "rev",
      ]);
      // awk (`system()`), xargs (spawns any binary) and sed (GNU `e` command)
      // can execute arbitrary programs, so they are not on the read-only list.

      // Validate first binary of each pipeline stage
      const stages = command.split("|").map(s => s.trim()).filter(Boolean);
      for (const stage of stages) {
        const [bin] = stage.split(/\s+/).filter(Boolean);
        if (!ALLOWED.has(bin)) {
          return { output: `error: command "${bin}" not on the allowlist` };
        }
      }

      // Check for path traversal
      const allArgs = command.split(/\s+/).filter(Boolean);
      for (const arg of allArgs) {
        if (arg.includes("..")) {
          return { output: "error: path traversal (..) not allowed" };
        }
      }

      const proc = Bun.spawn(shellCommand(command), {
        cwd: ctx.rootPath,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), 10_000);
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      clearTimeout(timer);
      void proc.exited;
      const out = (stdout + (stderr ? "\n[stderr] " + stderr : "")).trim();
      const shown = out.length > 4000 ? out.slice(0, 4000) + "\n…[truncated]" : out;

      // surface files mentioned in the output as synthetic citations so the
      // model's shell-derived answer is still traceable
      const cited = [];
      const seen = new Set();
      for (const m of out.matchAll(/(?:^|[\s"'(])([A-Za-z0-9_.-]+\.(?:md|txt|csv|tsv|json|yml|yaml|log|ts|js|py|parquet)(?![\w.(]))/g)) {
        const rel = m[1];
        if (seen.has(rel)) continue;
        seen.add(rel);
        const abs = ctx.rootPath.replace(/\/?$/, "/") + rel;
        if (!(await Bun.file(abs).exists())) continue;
        cited.push({
          ref: 0,
          file_path: abs,
          file_name: rel,
          page_number: null,
          chunk_index: 0,
          snippet: "[shell output] " + (out.split("\n").find((l) => l.includes(rel))?.slice(0, 200) ?? ""),
          score: 0.5,
        });
        if (cited.length >= 3) break;
      }

      return { output: shown || "(no output)", citations: cited };
    },
  },
  {
    name: "read_file",
    description: "Read a text file from the knowledge-base directory or anywhere under your home directory. Returns the file contents.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        max_bytes: { type: "integer", description: "cap on bytes returned (default 20000)" },
      },
      required: ["path"],
    },
    async execute(args, ctx) {
      const r = resolveWorkPath(String(args.path ?? ""), ctx.rootPath);
      if (!r.ok) return { output: `error: ${r.error}` };
      try {
        const buf = await readFile(r.path);
        const max = Math.min(Number(args.max_bytes) || 20_000, 200_000);
        const text = buf.subarray(0, max).toString("utf8");
        return { output: buf.length > max ? text + `\n…[${buf.length - max} more bytes]` : text };
      } catch (err) {
        return { output: `error: cannot read ${r.path}: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "write_file",
    description: "Create a new file or overwrite an existing one with exact content. Use when the user asks to create or save a file. Parent directories are created as needed.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    async execute(args, ctx) {
      const r = resolveWorkPath(String(args.path ?? ""), ctx.rootPath);
      if (!r.ok) return { output: `error: ${r.error}` };
      const content = String(args.content ?? "");
      await mkdir(dirname(r.path), { recursive: true });
      await writeFile(r.path, content, "utf8");
      return { output: `ok: wrote ${r.path} (${content.length} chars)` };
    },
  },
  {
    name: "edit_file",
    description: "Edit an existing file: replace old_string with new_string (or delete old_string when new_string is empty). Use to modify a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean", description: "replace every occurrence (default false)" },
      },
      required: ["path", "old_string"],
    },
    async execute(args, ctx) {
      const r = resolveWorkPath(String(args.path ?? ""), ctx.rootPath);
      if (!r.ok) return { output: `error: ${r.error}` };
      const oldStr = String(args.old_string ?? "");
      const newStr = String(args.new_string ?? "");
      if (!oldStr) return { output: "error: old_string required" };
      let text: string;
      try {
        text = await readFile(r.path, "utf8");
      } catch (err) {
        return { output: `error: cannot read ${r.path}: ${(err as Error).message}` };
      }
      let changed: string;
      if (args.replace_all === true) {
        const parts = text.split(oldStr);
        if (parts.length === 1) return { output: "error: old_string not found" };
        changed = parts.join(newStr);
      } else {
        const at = text.indexOf(oldStr);
        if (at < 0) return { output: "error: old_string not found" };
        changed = text.slice(0, at) + newStr + text.slice(at + oldStr.length);
      }
      await mkdir(dirname(r.path), { recursive: true });
      await writeFile(r.path, changed, "utf8");
      return { output: `ok: edited ${r.path} (${changed.length} chars)` };
    },
  },
  {
    name: "analyze_csv",
    description:
      "Analyze a CSV file in the knowledge base using DuckDB SQL. Returns schema, row count, and sample data. Use for numerical analysis, aggregations, and data exploration.",
    parameters: {
      type: "object",
      properties: {
        file_name: { type: "string", description: "CSV file name in the knowledge base" },
        query: { type: "string", description: "Optional SQL query to run on the CSV data (table alias: t)" },
      },
      required: ["file_name"],
    },
    async execute(args, ctx) {
      const fileName = String(args.file_name ?? "");
      if (!fileName.trim()) return { output: "error: file_name required" };
      
      try {
        const tableName = await registerCSV(ctx.kbId, ctx.rootPath, fileName);
        const instance = await getDuckDBInstance(ctx.kbId);
        const conn = await instance.connect();
        
        let resultText = "";
        const schema = await describeDuckDBTable(ctx.kbId, tableName);
        resultText += `Schema for ${fileName}:\n${schema.map(c => `${c.name}: ${c.type}`).join(", ")}\n\n`;
        
        const countResult = await conn.run(`SELECT COUNT(*) as cnt FROM ${tableName}`);
        const countRows = await countResult.getRows();
        resultText += `Row count: ${countRows[0]?.[0] ?? 0}\n\n`;
        
        if (args.query) {
          const query = String(args.query).replace(/\bt\b/g, tableName);
          const result = await conn.run(query);
          const rows = await result.getRows();
          resultText += `Query result:\n${formatDuckDBResult({ columns: result.columnNames(), rows, rowCount: rows.length })}`;
        } else {
          const sampleResult = await conn.run(`SELECT * FROM ${tableName} LIMIT 20`);
          const sampleRows = await sampleResult.getRows();
          resultText += `Sample (first 20 rows):\n${formatDuckDBResult({ columns: sampleResult.columnNames(), rows: sampleRows, rowCount: sampleRows.length })}`;
        }
        
        return { output: resultText };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "execute_sql",
    description:
      "Execute a DuckDB SQL query on CSV/JSON files registered in the knowledge base. Use for complex analytics, joins across files, aggregations, and data transformations. Tables are named like: kb_<kbId>_<docId>_<filename>.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "SQL query to execute" },
      },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "");
      if (!query.trim()) return { output: "error: query required" };
      
      try {
        await registerAllCSVs(ctx.kbId, ctx.rootPath);
        const tables = await listDuckDBTables(ctx.kbId);
        if (tables.length === 0) return { output: "No CSV/JSON tables registered. Use analyze_csv first or check for CSV files." };
        
        const result = await executeDuckDBQuery(ctx.kbId, query);
        let output = formatDuckDBResult(result);
        output = `Available tables: ${tables.join(", ")}\n\n` + output;
        return { output };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "run_python",
    description:
      "Run a Python script for calculations, data analysis, or transformations. Has access to standard library and common data packages (pandas, numpy, duckdb). Input/output via stdin/stdout. Timeout: 30s. Use for math, stats, or when SQL isn't enough.",
    parameters: {
      type: "object",
      properties: {
        script: { type: "string", description: "Python script to execute" },
        input_data: { type: "string", description: "Optional JSON input passed via stdin" },
      },
      required: ["script"],
    },
    async execute(args, ctx) {
      const script = String(args.script ?? "");
      if (!script.trim()) return { output: "error: script required" };
      
      const inputData = args.input_data ? String(args.input_data) : "";
      
      try {
        const proc = Bun.spawn([pythonBinary(), "-c", script], {
          cwd: ctx.rootPath,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, PYTHONPATH: ctx.rootPath },
        });
        
        const timer = setTimeout(() => proc.kill(), 30_000);
        if (inputData) {
          const encoder = new TextEncoder();
          await proc.stdin.write(encoder.encode(inputData));
          await proc.stdin.end();
        }
        
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        clearTimeout(timer);
        void proc.exited;
        
        const out = (stdout + (stderr ? "\n[stderr] " + stderr : "")).trim();
        const shown = out.length > 8000 ? out.slice(0, 8000) + "\n…[truncated]" : out;
        return { output: shown || "(no output)" };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
  {
    name: "search_metadata",
    description:
      "Search document metadata (file_name, file_path, file_type, file_size, modification_time, metadata JSON) in the knowledge base. Use to find documents by criteria like file type, size, date, or a substring inside their metadata JSON.",
    parameters: {
      type: "object",
      properties: {
        file_type: { type: "string" },
        min_size: { type: "integer" },
        max_size: { type: "integer" },
        modified_after: { type: "string", description: "ISO date string" },
        metadata_query: { type: "string", description: "case-insensitive substring matched inside the metadata JSON" },
        k: { type: "integer" },
      },
    },
    async execute(args, ctx) {
      const limit = argId(args) ?? 50;
      const fileType = args.file_type ? sql` AND d.file_type = ${String(args.file_type)}` : sql``;
      const minSize = typeof args.min_size === "number" ? sql` AND d.file_size >= ${args.min_size}` : sql``;
      const maxSize = typeof args.max_size === "number" ? sql` AND d.file_size <= ${args.max_size}` : sql``;
      const modAfter = args.modified_after ? sql` AND d.modification_time >= ${String(args.modified_after)}` : sql``;
      const metaQuery = args.metadata_query ? sql` AND d.metadata::text ILIKE ${"%" + String(args.metadata_query) + "%"}` : sql``;

      const rows: { file_name: string; file_path: string; file_type: string; file_size: number; modification_time: Date; metadata: Record<string, unknown> }[] = await sql`
        SELECT d.file_name, d.file_path, d.file_type, d.file_size, d.modification_time, d.metadata
        FROM documents d
        WHERE d.knowledge_base_id = ${ctx.kbId}${fileType}${minSize}${maxSize}${modAfter}${metaQuery}
        ORDER BY d.file_name LIMIT ${limit}`;

      if (rows.length === 0) return { output: "no documents match" };

      return {
        output: rows.map(d =>
          `${d.file_name} (${d.file_type}, ${d.file_size} bytes, modified ${d.modification_time.toISOString()}) — ${d.file_path}`
        ).join("\n")
      };
    },
  },
  {
    name: "get_document_page",
    description:
      "Get a specific page or page range from a document by file_name. Use when you need content from a specific page of a PDF or paginated document.",
    parameters: {
      type: "object",
      properties: {
        file_name: { type: "string" },
        page: { type: "integer", description: "Page number (1-indexed)" },
        page_range: { type: "string", description: "Alternative: page range like '5-10'" },
      },
      required: ["file_name"],
    },
    async execute(args, ctx) {
      const name = String(args.file_name ?? "");
      if (!name.trim()) return { output: "error: file_name required" };
      
      const docs: { id: number; file_path: string; file_name: string }[] = await sql`
        SELECT id, file_path, file_name FROM documents
        WHERE knowledge_base_id = ${ctx.kbId} AND (file_name ILIKE ${"%" + name + "%"} OR file_path ILIKE ${"%" + name + "%"})
        LIMIT 1`;
      if (!docs[0]) return { output: `no indexed document matching "${name}"` };
      
      let pageFilter = "";
      const params: unknown[] = [docs[0].id];
      if (args.page_range) {
        const [start, end] = String(args.page_range).split("-").map(Number);
        if (start && end) {
          pageFilter = "AND c.page_number BETWEEN $2 AND $3";
          params.push(start, end);
        } else if (start) {
          pageFilter = "AND c.page_number >= $2";
          params.push(start);
        }
      } else if (typeof args.page === "number") {
        pageFilter = "AND c.page_number = $2";
        params.push(args.page);
      }
      
      const query = `
        SELECT chunk_index, content, page_number 
        FROM document_chunks 
        WHERE document_id = $1 ${pageFilter}
        ORDER BY chunk_index LIMIT 50`;
      
      const chunks: { chunk_index: number; content: string; page_number: number | null }[] = await sql.unsafe(query, params);
      
      if (chunks.length === 0) return { output: `no content found for page filter` };
      
      const text = chunks.map(c => `[chunk ${c.chunk_index}${c.page_number != null ? ` p.${c.page_number}` : ""}]\n${c.content}`).join("\n\n");
      return {
        output: text,
        citations: [{
          ref: 1, file_path: docs[0].file_path, file_name: docs[0].file_name,
          page_number: chunks[0]?.page_number ?? null, chunk_index: chunks[0]?.chunk_index ?? 0,
          snippet: chunks[0]?.content.slice(0, 280) ?? "", score: 1,
        }],
      };
    },
  },
  {
    name: "create_report",
    description:
      "Generate a structured markdown report from gathered evidence. Use at the end of an investigation to produce a final deliverable. Provide title, sections (each with heading and content), and optional citations.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        sections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              heading: { type: "string" },
              content: { type: "string" },
              citations: { type: "array", items: { type: "integer" } },
            },
            required: ["heading", "content"],
          },
        },
      },
      required: ["title", "sections"],
    },
    async execute(args, ctx) {
      const title = String(args.title ?? "Report");
      const sections = Array.isArray(args.sections) ? args.sections : [];
      
      let md = `# ${title}\n\n`;
      md += `*Generated on ${new Date().toISOString()}*\n\n`;
      
      for (const s of sections) {
        md += `## ${s.heading}\n\n${s.content}\n\n`;
        if (s.citations && s.citations.length) {
          md += `*Sources: [${s.citations.join(", ")}]*\n\n`;
        }
      }
      
      const r = resolveWorkPath(`reports/${title.replace(/[^a-z0-9]/gi, "_")}.md`, ctx.rootPath);
      if (r.ok) {
        await mkdir(dirname(r.path), { recursive: true });
        await writeFile(r.path, md, "utf8");
        return { output: `Report saved to ${r.path}\n\n${md}` };
      }
      return { output: md };
    },
  },
  {
    name: "git",
    description:
      "Run a read-only git command in the knowledge-base directory. Supports: status, log, diff, show, branch, blame, ls-files, grep. Use to understand code history, changes, and structure.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "git subcommand and args, e.g. 'status', 'log --oneline -10', 'diff HEAD~1', 'blame src/main.ts'" },
      },
      required: ["command"],
    },
    async execute(args, ctx) {
      const command = String(args.command ?? "").trim();
      if (!command) return { output: "error: command required" };

      const [sub, ...rest] = command.split(/\s+/).filter(Boolean);
      const ALLOWED = new Set(["status", "log", "diff", "show", "branch", "blame", "ls-files", "grep", "rev-parse", "describe", "shortlog", "tag", "stash", "reflog"]);
      if (!ALLOWED.has(sub)) {
        return { output: `error: git subcommand "${sub}" not allowed. Allowed: ${Array.from(ALLOWED).join(", ")}` };
      }

      // branch/tag/stash mutate the repository when given a name or -d/-D/-m;
      // this tool is read-only, so only their listing forms may run.
      const mutatingFlag = /^(-d|-d\b|--delete|-m|--move|-c|--copy|-f|--force|-u|--set-upstream)/;
      if ((sub === "branch" || sub === "tag") && rest.some((arg) => !arg.startsWith("-") || mutatingFlag.test(arg))) {
        return { output: `error: git ${sub} is listing-only here (this tool cannot create or delete ${sub === "tag" ? "tags" : "branches"})` };
      }
      if (sub === "stash") {
        // Bare `git stash` is a push (it reverts the working tree), so require an explicit listing verb.
        const first = rest[0] ?? "";
        if (!["list", "show", "log"].includes(first) || rest.some((arg) => mutatingFlag.test(arg))) {
          return { output: "error: only `git stash list|show|log` is allowed (stash push/drop would change the working tree)" };
        }
      }

      const fullCmd = command.toLowerCase();
      if (/\|\||&&|;|\$/.test(fullCmd)) {
        return { output: "error: dangerous flags not allowed" };
      }

      const proc = Bun.spawn(["git", sub, ...rest], {
        cwd: ctx.rootPath,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill(), 15_000);
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      clearTimeout(timer);
      void proc.exited;
      const out = (stdout + (stderr ? "\n[stderr] " + stderr : "")).trim();
      const shown = out.length > 8000 ? out.slice(0, 8000) + "\n…[truncated]" : out;
      return { output: shown || "(no output)" };
    },
  },
  {
    name: "web_search",
    description:
      "Search the web for documentation, error messages, or general information. Use when you need external knowledge not in the knowledge base. Returns titles and URLs.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "search query" },
        num_results: { type: "integer", description: "number of results (default 5)" },
      },
      required: ["query"],
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "").trim();
      if (!query) return { output: "error: query required" };
      const num = Math.min(Number(args.num_results) || 5, 10);

      try {
        const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
          headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" },
          signal: AbortSignal.timeout(10_000),
        });
        const html = await res.text();
        const results = [];
        const regex = /<a[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g;
        let match;
        while ((match = regex.exec(html)) !== null && results.length < num) {
          const url = match[1];
          const title = match[2].replace(/<[^>]*>/g, "").trim();
          if (url && title) results.push({ title, url });
        }
        if (results.length === 0) return { output: "no results found" };
        return { output: results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n\n") };
      } catch (err) {
        return { output: `error: ${(err as Error).message}` };
      }
    },
  },
];

export function toolSpecs(): ToolSpec[] {
  const base = tools.map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  return [...base, ...mcpToolCache.map((t) => t.spec)];
}

export async function executeTool(name: string, argsStr: string, ctx: ToolContext): Promise<ToolResult> {
  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const idx = rest.indexOf("__");
    if (idx < 0) return { output: `error: bad mcp tool name "${name}"` };
    const server = rest.slice(0, idx);
    const tool = rest.slice(idx + 2);
    let args: Record<string, unknown> = {};
    try {
      args = argsStr ? JSON.parse(argsStr) : {};
    } catch {
      return { output: `error: invalid arguments JSON for ${name}` };
    }
    try {
      const res: any = await mcpManager.callTool(server, tool, args);
      const content = Array.isArray(res?.content) ? res.content : [];
      const text = content
        .map((c: any) => (c?.type === "text" ? c.text : JSON.stringify(c)))
        .join("\n");
      const out = text || (res?.isError ? "tool error" : JSON.stringify(res));
      if (res?.isError) return { output: `tool error: ${out}` };
      return { output: out || "(no output)" };
    } catch (err) {
      return { output: `tool error: ${(err as Error).message}` };
    }
  }

  const tool = tools.find((t) => t.name === name);
  if (!tool) return { output: `error: unknown tool "${name}"` };
  let args: Record<string, unknown> = {};
  try {
    args = argsStr ? JSON.parse(argsStr) : {};
  } catch {
    return { output: `error: invalid arguments JSON for ${name}` };
  }
  return tool.execute(args, ctx);
}
