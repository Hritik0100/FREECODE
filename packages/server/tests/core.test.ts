import { describe, test, expect } from "bun:test";
import { chunkText, estimateTokens } from "../src/ingestion/chunker";
import { reciprocalRankFusion, buildContext } from "../src/rag/retrieval";
import { getEmbedder, toVectorLiteral } from "../src/providers/embeddings";
import { parseCsvLine } from "../src/ingestion/parser";
import { fileTypeOf, fingerprint } from "../src/ingestion/scanner";
import type { Retrieved } from "../src/rag/retrieval";

describe("chunker", () => {
  test("splits into ordered chunks with unique indices", () => {
    const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: ${"lorem ipsum dolor sit amet ".repeat(20)}`).join("\n\n");
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((c, i) => expect(c.index).toBe(i));
  });

  test("hard-splits oversized paragraphs, keeps coverage", () => {
    const huge = "word ".repeat(5000);
    const chunks = chunkText(huge);
    const total = chunks.map((c) => c.content.length).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(huge.length - 900);
  });

  test("estimateTokens is never zero", () => {
    expect(estimateTokens("")).toBeGreaterThan(0);
  });

  test("tokenizer/flash churning is stable across runs", () => {
    const text = "alpha\n\nbeta gamma\n\ndelta";
    expect(chunkText(text)).toEqual(chunkText(text));
  });
});

function row(chunk_id: number): Retrieved {
  return {
    chunk_id, document_id: chunk_id, file_path: `/f${chunk_id}`, file_name: `f${chunk_id}.txt`,
    file_type: "txt", page_number: null, chunk_index: 0, content: `content ${chunk_id}`,
    vector_score: null, keyword_score: null, fused_score: 0,
  };
}

describe("reciprocal rank fusion", () => {
  test("items present in both rankings outrank single-engine hits", () => {
    const fused = reciprocalRankFusion([row(1), row(2), row(3)], [row(2), row(4), row(5)]);
    const s = (id: number) => fused.find((r) => r.chunk_id === id)!.fused_score;
    expect(s(2)).toBeGreaterThan(s(1));
    expect(s(2)).toBeGreaterThan(s(4));
    expect(fused[0].chunk_id).toBe(2);
  });

  test("deterministic for identical inputs", () => {
    const a = reciprocalRankFusion([row(1), row(2)], [row(3)]);
    const b = reciprocalRankFusion([row(1), row(2)], [row(3)]);
    expect(a.map((r) => r.chunk_id)).toEqual(b.map((r) => r.chunk_id));
  });
});

describe("context builder", () => {
  test("respects the character budget", () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i));
    const ctx = buildContext(rows, 1200);
    expect(ctx.length).toBeLessThanOrEqual(1300);
  });
});

describe("embeddings", () => {
  test("hash embedder is deterministic and normalized", async () => {
    const emb = getEmbedder();
    const [a, b] = await emb.embed(["database optimization", "database optimization"]);
    const [c] = await emb.embed(["completely different topic"]);
    expect(emb.dim).toBe(384);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    const norm = Math.sqrt(a.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  test("toVectorLiteral produces valid pgvector text", () => {
    expect(toVectorLiteral([1.2345678, -2])).toBe("[1.234568,-2.000000]");
  });
});

describe("csv parsing", () => {
  test("handles quoted delimiters", () => {
    expect(parseCsvLine('"a, b", c , "x""y"', ",")).toEqual(["a, b", " c ", " x\"y"]);
  });
});

describe("fingerprinting", () => {
  test("file types and content hashes", () => {
    expect(fileTypeOf("report.PDF")).toBe("pdf");
    expect(fileTypeOf("notes.md")).toBe("markdown");
    expect(fileTypeOf("main.py")).toBe("code");
    expect(fileTypeOf("unknown.xyz")).toBe("text");
    expect(fingerprint(new Uint8Array([1, 2, 3]))).toBe(fingerprint(new Uint8Array([1, 2, 3])));
    expect(fingerprint(new Uint8Array([1, 2, 3]))).not.toBe(fingerprint(new Uint8Array([1, 2, 4])));
  });
  test("assigns page numbers from pdf page list", () => {
    const page = (marker: string) => Array.from({ length: 40 }, (_, i) => marker + " line " + i + " filler words here").join("\n");
    const pages = [page("AAA"), page("BBB"), page("CCC")];
    const text = pages.join("\n\n");
    const chunks = chunkText(text, pages, 0);
    expect(chunks.length).toBeGreaterThan(2);
    const withPages = new Set(chunks.map((c) => c.page_number));
    expect(withPages.has(1)).toBe(true);
    expect(withPages.has(2)).toBe(true);
    expect(chunks[0].page_number).toBe(1);
  });
});
