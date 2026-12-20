import { sql, KnowledgeBase } from "../db";
import { resolveWorkPath } from "../agent/tools";
import { DuckDBInstance, DuckDBMaterializedResult } from "@duckdb/node-api";

export type DuckDBResult = {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
};

const instanceCache = new Map<number, DuckDBInstance>();

export async function getDuckDBInstance(kbId: number): Promise<DuckDBInstance> {
  let instance = instanceCache.get(kbId);
  if (!instance) {
    instance = await DuckDBInstance.create(":memory:");
    instanceCache.set(kbId, instance);
  }
  return instance;
}

export async function registerCSV(kbId: number, rootPath: string, fileName: string): Promise<string> {
  const docs: { id: number; file_path: string; file_name: string }[] = await sql`
    SELECT id, file_path, file_name FROM documents
    WHERE knowledge_base_id = ${kbId} AND file_name = ${fileName}
    LIMIT 1`;
  
  if (!docs[0]) throw new Error(`CSV file not found: ${fileName}`);
  
  const r = resolveWorkPath(docs[0].file_path, rootPath);
  if (!r.ok) throw new Error(`Path not allowed: ${r.error}`);
  
  const instance = await getDuckDBInstance(kbId);
  const conn = await instance.connect();
  
  const tableName = `kb_${kbId}_${docs[0].id}_${fileName.replace(/[^a-zA-Z0-9]/g, "_")}`;
  await conn.run(`DROP TABLE IF EXISTS ${tableName}`);
  await conn.run(`CREATE TABLE ${tableName} AS SELECT * FROM read_csv_auto('${r.path.replace(/'/g, "''")}')`);
  return tableName;
}

export async function registerAllCSVs(kbId: number, rootPath: string): Promise<Record<string, string>> {
  const docs: { id: number; file_path: string; file_name: string }[] = await sql`
    SELECT id, file_path, file_name FROM documents
    WHERE knowledge_base_id = ${kbId} AND file_type = 'csv'`;
  
  const tables: Record<string, string> = {};
  const instance = await getDuckDBInstance(kbId);
  const conn = await instance.connect();
  
  for (const doc of docs) {
    const r = resolveWorkPath(doc.file_path, rootPath);
    if (!r.ok) continue;
    const tableName = `kb_${kbId}_${doc.id}_${doc.file_name.replace(/[^a-zA-Z0-9]/g, "_")}`;
    await conn.run(`DROP TABLE IF EXISTS ${tableName}`);
    await conn.run(`CREATE TABLE ${tableName} AS SELECT * FROM read_csv_auto('${r.path.replace(/'/g, "''")}')`);
    tables[doc.file_name] = tableName;
  }
  return tables;
}

export async function executeDuckDBQuery(kbId: number, query: string): Promise<DuckDBResult> {
  const instance = await getDuckDBInstance(kbId);
  const conn = await instance.connect();
  const result: DuckDBMaterializedResult = await conn.run(query);
  const columns = result.columnNames();
  const rows = await result.getRows();
  return { columns, rows, rowCount: rows.length };
}

export function formatDuckDBResult(result: DuckDBResult, maxRows = 50): string {
  if (result.rowCount === 0) return "Query returned no rows.";
  
  const header = result.columns.join(" | ");
  const separator = result.columns.map(() => "---").join(" | ");
  const displayRows = result.rows.slice(0, maxRows).map(row => 
    row.map(v => v === null ? "NULL" : String(v)).join(" | ")
  );
  
  let output = `${header}\n${separator}\n${displayRows.join("\n")}`;
  if (result.rowCount > maxRows) {
    output += `\n... (${result.rowCount - maxRows} more rows)`;
  }
  return output;
}

export async function listDuckDBTables(kbId: number): Promise<string[]> {
  const instance = await getDuckDBInstance(kbId);
  const conn = await instance.connect();
  const result = await conn.run("SHOW TABLES");
  const rows = await result.getRows();
  return rows.map(r => String(r[0]));
}

export async function describeDuckDBTable(kbId: number, tableName: string): Promise<{ name: string; type: string }[]> {
  const instance = await getDuckDBInstance(kbId);
  const conn = await instance.connect();
  const result = await conn.run(`DESCRIBE ${tableName}`);
  const rows = await result.getRows();
  return rows.map(r => ({ name: String(r[0]), type: String(r[1]) }));
}