import { sql, EMBEDDING_DIM } from "../db";
import { config } from "../config";

export type Embedder = {
  embed(texts: string[]): Promise<number[][]>;
  dim: number;
};

class HashEmbedder implements Embedder {
  dim = EMBEDDING_DIM;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.one(t));
  }

  private one(text: string): number[] {
    const vec = new Float32Array(this.dim);
    const tokens = text.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
    for (const token of tokens) {
      for (const g of grams(token)) {
        const h = hashString(g) % this.dim;
        const sign = (hashString(g) >>> 31) === 1 ? -1 : 1;
        vec[h] += sign * 1;
      }
    }
    for (let i = 0; i < tokens.length; i++) {
      const h = hashString(tokens[i]) % this.dim;
      vec[h] += 1;
    }
    return normalize(Array.from(vec));
  }
}

const SUFFIX = [1, 2, 3];
function grams(token: string): string[] {
  const out: string[] = [];
  for (const n of SUFFIX) {
    for (let i = 0; i + n <= token.length; i++) out.push(token.slice(i, i + n));
  }
  return out;
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => v / norm);
}

class TransformersEmbedder implements Embedder {
  dim = EMBEDDING_DIM;
  private pipe: ((texts: string[]) => Promise<Array<{ embedding: number[] }>>) | null = null;

  async embed(texts: string[]): Promise<number[][]> {
    if (!this.pipe) {
      const { pipeline } = await import("@huggingface/transformers");
      this.pipe = (await pipeline("feature-extraction", config.embeddingModel)) as never;
    }
    const out = await this.pipe(texts);
    return out.map((r) => normalize(r.embedding.slice(0, this.dim)));
  }
}

export function getEmbedder(): Embedder {
  if (config.embeddingProvider === "local") return new TransformersEmbedder();
  return new HashEmbedder();
}

export function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((v) => v.toFixed(6)).join(",")}]`;
}
