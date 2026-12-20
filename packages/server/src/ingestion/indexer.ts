import path from "node:path";
import { sql, KnowledgeBase } from "../db";
import { config } from "../config";
import { scanDirectory, fingerprint, ScannedFile } from "./scanner";
import { parseFile } from "./parser";
import { chunkText } from "./chunker";
import { getEmbedder, toVectorLiteral } from "../providers/embeddings";

export async function initKnowledgeBase(rootPath: string, name?: string): Promise<KnowledgeBase> {
  const absolute = resolveRoot(rootPath);
  const kb = absolute.split("/").filter(Boolean).pop() || absolute;
  const rows = await sql`
    INSERT INTO knowledge_bases (name, root_path, configuration)
    VALUES (${name || kb}, ${absolute}, ${sql.json({ embedding_provider: config.embeddingProvider })})
    ON CONFLICT (root_path) DO UPDATE SET updated_at = now()
    RETURNING *`;
  const row = rows[0] as KnowledgeBase;
  return row;
}

export function resolveRoot(rootPath: string): string {
  let p = rootPath.trim();
  const home = process.env.HOME ?? "";
  if (home && (p === "~" || p.startsWith("~/"))) p = path.join(home, p.slice(2));
  if (!p || p === "." || p === "./") p = process.cwd();
  if (!p.startsWith("/")) p = path.resolve(p);
  return p.replace(/\/+$/, "");
}

export type IndexSummary = {
  jobId: number;
  total: number;
  processed: number;
  failed: number;
  deleted: number;
  unchanged: number;
  skipped: number;
};

export async function indexKnowledgeBase(kbId: number, rootPath: string): Promise<IndexSummary> {
  const started = Date.now();
  const [job] = await sql`
    INSERT INTO ingestion_jobs (knowledge_base_id, status, total_files)
    VALUES (${kbId}, 'running', 0) RETURNING id`;

  const absolute = resolveRoot(rootPath);
  const scanResult = await scanDirectory(absolute);
  const files = scanResult.files;
  const skippedCount = scanResult.skipped;
  await sql`UPDATE ingestion_jobs SET total_files = ${files.length} WHERE id = ${job.id}`;

  type Existing = { id: number; file_path: string; file_hash: string; indexing_status: string };
  const existing: Existing[] = await sql`SELECT id, file_path, file_hash, indexing_status FROM documents WHERE knowledge_base_id = ${kbId}`;
  const existingMap = new Map(existing.map((d) => [d.file_path, d]));

  const toIndex: Array<{ file: ScannedFile; docId: number | null }> = [];
  let unchanged = 0;
  for (const f of files) {
    const prior = existingMap.get(f.path);
    if (prior) {
      const content = await Bun.file(f.path).arrayBuffer();
      const hash = fingerprint(new Uint8Array(content));
      if (hash === prior.file_hash && prior.indexing_status === "indexed") {
        unchanged++;
        existingMap.delete(f.path);
        continue;
      }
      toIndex.push({ file: f, docId: prior.id });
      existingMap.delete(f.path);
    } else {
      toIndex.push({ file: f, docId: null });
    }
  }
  const deletedIds = Array.from(existingMap.values()).map((d) => d.id);
  let deleted = deletedIds.length;
  if (deletedIds.length) {
    await sql`DELETE FROM documents WHERE id IN ${sql(deletedIds)}`;
  }

  const embedder = getEmbedder();
  let processed = 0;
  let failed = 0;
  const errors: Array<{ file: string; error: string }> = [];

  for (const { file } of toIndex) {
    try {
      await indexOne(kbId, file, absolute, embedder);
      processed++;
    } catch (err) {
      failed++;
      errors.push({ file: file.path, error: (err as Error).message.slice(0, 500) });
      await sql`UPDATE documents SET indexing_status = 'failed', metadata = metadata || ${JSON.stringify({ error: (err as Error).message.slice(0, 500) })}::jsonb WHERE knowledge_base_id = ${kbId} AND file_path = ${file.path}`;
    }
    await sql`UPDATE ingestion_jobs SET processed_files = ${processed + failed}, failed_files = ${failed} WHERE id = ${job.id}`;
  }

  const [final] = await sql`
    UPDATE ingestion_jobs
    SET status = 'completed', completed_at = now(), error_details = ${JSON.stringify(errors)}::jsonb, total_files = ${files.length}
    WHERE id = ${job.id} RETURNING *`;

  if (processed + failed + unchanged === 0 && files.length === 0) {
    console.warn(`[ingestion] no files found under ${absolute}`);
  }
  console.log(`[ingestion] job #${job.id} done in ${Date.now() - started}ms: ${files.length} discovered, ${processed} indexed, ${failed} failed, ${unchanged} unchanged, ${skippedCount} skipped, ${deleted} removed`);

  return { jobId: job.id, total: final.total_files, processed, failed, deleted, unchanged, skipped: skippedCount };
}

async function indexOne(
  kbId: number,
  file: ScannedFile,
  rootPath: string,
  embedder: Awaited<ReturnType<typeof getEmbedder>>,
): Promise<void> {
  const bytes = await Bun.file(file.path).arrayBuffer();
  const hash = fingerprint(new Uint8Array(bytes));
  const parsed = await parseFile(file.path, file.type);
  const chunks = chunkText(parsed.text, parsed.pages, parsed.pageStartIndex);

  const [doc] = await sql`
    INSERT INTO documents (knowledge_base_id, file_path, file_name, file_type, file_hash, file_size, modification_time, indexing_status, metadata)
    VALUES (${kbId}, ${file.path}, ${file.name}, ${file.type}, ${hash}, ${file.size}, ${file.mtime}, 'processing', ${JSON.stringify({ ...parsed.metadata, rootPath })}::jsonb)
    ON CONFLICT (knowledge_base_id, file_path) DO UPDATE
      SET file_hash = EXCLUDED.file_hash, file_size = EXCLUDED.file_size,
          modification_time = EXCLUDED.modification_time, indexing_status = 'processing',
          metadata = EXCLUDED.metadata, indexed_at = NULL
    RETURNING id`;

  await sql`DELETE FROM document_chunks WHERE document_id = ${doc.id}`;

  if (chunks.length > 0) {
    const embeddings = await embedder.embed(chunks.map((c) => c.content));
    const rows = chunks.map((c, i) => ({
      documentId: Number(doc.id),
      index: c.index,
      content: c.content,
      page: c.page_number,
      section: c.section,
      tokens: c.token_count,
      vector: toVectorLiteral(embeddings[i]),
    }));
    await sql.begin(async (tx) => {
      for (const r of rows) {
        await tx`INSERT INTO document_chunks (document_id, chunk_index, content, page_number, section, token_count, embedding)
          VALUES (${r.documentId}, ${r.index}, ${r.content}, ${r.page}, ${r.section}, ${r.tokens}, ${r.vector}::vector)`;
      }
    });
  }

  await sql`UPDATE documents SET indexing_status = 'indexed', indexed_at = now() WHERE id = ${doc.id}`;
}

export async function getKnowledgeBaseStatus(kbId: number) {
  const [kb]: KnowledgeBase[] = await sql`SELECT * FROM knowledge_bases WHERE id = ${kbId}`;
  if (!kb) return null;
  const [counts] = await sql`
    SELECT count(*)::int AS docs,
      count(*) FILTER (WHERE indexing_status = 'indexed')::int AS indexed,
      count(*) FILTER (WHERE indexing_status = 'failed')::int AS failed,
      sum(total_files)::int AS total
    FROM documents, LATERAL (SELECT max(total_files) AS total_files FROM ingestion_jobs WHERE knowledge_base_id = ${kbId}) _j
    WHERE documents.knowledge_base_id = ${kbId}`;
  const [chunks] = await sql`
    SELECT count(*)::int AS chunks FROM document_chunks c
    JOIN documents d ON d.id = c.document_id WHERE d.knowledge_base_id = ${kbId}`;
  const [job] = await sql`
    SELECT * FROM ingestion_jobs WHERE knowledge_base_id = ${kbId} ORDER BY id DESC LIMIT 1`;
  return { knowledgeBase: kb, documents: counts, chunks: chunks?.chunks ?? 0, latestJob: job ?? null, model: config.groqModel };
}

export async function listKnowledgeBases(): Promise<KnowledgeBase[]> {
  return sql`SELECT * FROM knowledge_bases ORDER BY updated_at DESC`;
}

export async function getKnowledgeBaseByPath(rootPath: string): Promise<KnowledgeBase | null> {
  const rows: KnowledgeBase[] = await sql`SELECT * FROM knowledge_bases WHERE root_path = ${resolveRoot(rootPath)}`;
  return rows[0] ?? null;
}

export async function findOrCreateSession(kbId: number, title = "New session"): Promise<{ id: number; title: string }> {
  const [row]: { id: number; title: string }[] = await sql`
    INSERT INTO sessions (knowledge_base_id, title) VALUES (${kbId}, ${title}) RETURNING id, title`;
  return row;
}

export async function listSessions(kbId: number): Promise<Array<{ id: number; title: string; created_at: Date }>> {
  return sql`SELECT id, title, created_at FROM sessions WHERE knowledge_base_id = ${kbId} ORDER BY id DESC`;
}

export type { KnowledgeBase };
