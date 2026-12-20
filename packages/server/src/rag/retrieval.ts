import { sql } from "../db";
import { getEmbedder, toVectorLiteral } from "../providers/embeddings";

export type Retrieved = {
  chunk_id: number;
  document_id: number;
  file_path: string;
  file_name: string;
  file_type: string;
  page_number: number | null;
  chunk_index: number;
  content: string;
  vector_score: number | null;
  keyword_score: number | null;
  fused_score: number;
};

export type Citation = {
  ref: number;
  file_path: string;
  file_name: string;
  page_number: number | null;
  chunk_index: number;
  snippet: string;
  score: number;
};

export async function vectorSearch(kbId: number, embedding: number[], k = 8): Promise<Retrieved[]> {
  const vec = toVectorLiteral(embedding);
  return sql`
    SELECT c.id AS chunk_id, d.id AS document_id, d.file_path, d.file_name, d.file_type,
           c.page_number, c.chunk_index, c.content,
           1 - (c.embedding <=> ${vec}::vector) AS vector_score,
           1 - (c.embedding <=> ${vec}::vector) AS fused_score
    FROM document_chunks c
    JOIN documents d ON d.id = c.document_id
    WHERE d.knowledge_base_id = ${kbId} AND c.embedding IS NOT NULL
    ORDER BY c.embedding <=> ${vec}::vector
    LIMIT ${k}`;
}

export async function keywordSearch(kbId: number, query: string, k = 8): Promise<Retrieved[]> {
  return sql`
    SELECT c.id AS chunk_id, d.id AS document_id, d.file_path, d.file_name, d.file_type,
           c.page_number, c.chunk_index, c.content,
           ts_rank(c.content_tsv, websearch_to_tsquery('english', ${query})) AS keyword_score,
           ts_rank(c.content_tsv, websearch_to_tsquery('english', ${query})) AS fused_score
    FROM document_chunks c
    JOIN documents d ON d.id = c.document_id
    WHERE d.knowledge_base_id = ${kbId}
      AND c.content_tsv @@ websearch_to_tsquery('english', ${query})
    ORDER BY keyword_score DESC
    LIMIT ${k}`;
}

export function reciprocalRankFusion(
  vectorRows: Retrieved[],
  keywordRows: Retrieved[],
  k = 60,
): Retrieved[] {
  const map = new Map<number, Retrieved>();
  for (const r of [...vectorRows, ...keywordRows]) {
    if (!map.has(r.chunk_id)) map.set(r.chunk_id, { ...r, fused_score: 0 });
  }
  vectorRows.forEach((r, i) => {
    const e = map.get(r.chunk_id)!;
    e.fused_score += 1 / (k + i + 1);
    e.vector_score = r.vector_score;
  });
  keywordRows.forEach((r, i) => {
    const e = map.get(r.chunk_id)!;
    e.fused_score += 1 / (k + i + 1);
    e.keyword_score = r.keyword_score;
  });
  return Array.from(map.values()).sort((a, b) => b.fused_score - a.fused_score);
}

export async function hybridSearch(kbId: number, query: string, k = 8): Promise<Retrieved[]> {
  const embedder = getEmbedder();
  const [embedding] = await embedder.embed([query]);
  const [v, kw] = await Promise.all([
    vectorSearch(kbId, embedding, k),
    keywordSearch(kbId, query, k),
  ]);
  return reciprocalRankFusion(v, kw).slice(0, k);
}

export function toCitations(rows: Retrieved[]): Citation[] {
  return rows.map((r, i) => ({
    ref: i + 1,
    file_path: r.file_path,
    file_name: r.file_name,
    page_number: r.page_number,
    chunk_index: r.chunk_index,
    snippet: r.content.replaceAll("\n", " ").slice(0, 280),
    score: Number(r.fused_score.toFixed(4)),
  }));
}

export function buildContext(rows: Retrieved[], budgetChars = 12000): string {
  const parts: string[] = [];
  let used = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const body = r.content.length > 2500 ? `${r.content.slice(0, 2500)}…` : r.content;
    const part = `<<[${i + 1}] source: ${r.file_name}${r.page_number != null ? ` p.${r.page_number}` : ""}>>\n${body}`;
    if (used + part.length > budgetChars) break;
    used += part.length;
    parts.push(part);
  }
  return parts.join("\n\n");
}

export const _sql = sql;
