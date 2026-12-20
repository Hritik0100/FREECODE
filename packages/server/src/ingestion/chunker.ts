import { config } from "../config";

export type Chunk = {
  index: number;
  content: string;
  page_number: number | null;
  section: string | null;
  token_count: number;
};

type ChunkWithOffset = Chunk & { start: number; end: number };

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function chunkText(
  text: string,
  pages: string[] = [],
  pageStartIndex: number | null = null,
): Chunk[] {
  const paragraphs = splitParagraphs(text);
  const target = config.chunkTargetChars;
  const overlap = config.chunkOverlapChars;
  const chunks: ChunkWithOffset[] = [];

  const pageStarts = computePageStarts(text, pages, pageStartIndex);

  let buffer = "";
  let bufferStart = 0;
  let cursor = 0;
  let textCursor = 0;
  let section = "";

  const flush = () => {
    if (!buffer.trim()) return;
    chunks.push({
      index: chunks.length,
      content: buffer.trim(),
      page_number: null,
      section: section || null,
      token_count: estimateTokens(buffer),
      start: bufferStart,
      end: cursor,
    });
    if (buffer.length > overlap) {
      let tail = buffer.slice(-overlap);
      const cut = tail.indexOf(" ");
      if (cut > 0) tail = tail.slice(cut + 1);
      buffer = tail;
      bufferStart = Math.max(0, cursor - tail.length);
    } else {
      buffer = "";
      bufferStart = cursor;
    }
  };

  for (const para of paragraphs) {
    const headingMatch = para.match(/^(#{1,6}\s+.+)$/m);
    if (headingMatch) section = headingMatch[1].replace(/^#+\s*/, "").slice(0, 80);

    const idx = text.indexOf(para, textCursor);
    const paraStart = idx >= 0 ? idx : textCursor;
    textCursor = (idx >= 0 ? idx : textCursor) + para.length;

    if (buffer === "") bufferStart = paraStart;
    cursor = paraStart;

    if (para.length > target * 2) {
      for (const piece of hardSplit(para, target)) {
        buffer += (buffer ? "\n" : "") + piece;
        cursor += piece.length;
        if (buffer.length >= target) flush();
      }
    } else {
      buffer += (buffer ? "\n\n" : "") + para;
      cursor += para.length;
      if (buffer.length >= target) flush();
    }
  }
  flush();

  const final = chunks as Array<ChunkWithOffset & { start: number; end: number }>;
  if (pageStartIndex !== null && pages.length > 1 && pageStarts.length > 1) {
    for (const chunk of final) {
      const mid = (chunk.start + chunk.end) / 2;
      const midRel = text.indexOf(chunk.content.slice(0, 40), Math.max(0, chunk.start - 200));
      const anchor = midRel >= 0 ? midRel : mid;
      let page = 0;
      for (let p = pageStarts.length - 1; p >= 0; p--) {
        if (pageStarts[p] <= anchor) {
          page = p;
          break;
        }
      }
      chunk.page_number = page + pageStartIndex + 1;
    }
  }
  return final.map(({ start: _s, end: _e, ...c }) => c);
}

function splitParagraphs(text: string): string[] {
  const paras: string[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const t = block.trim();
    if (t) paras.push(t);
  }
  return paras.length ? paras : [text.trim()];
}

function hardSplit(paragraph: string, target: number): string[] {
  const sentences = paragraph.split(/(?<=[.!?])\s+/);
  const pieces: string[] = [];
  let buf = "";
  for (const s of sentences) {
    if (s.length > target) {
      if (buf) { pieces.push(buf); buf = ""; }
      for (let i = 0; i < s.length; i += target) pieces.push(s.slice(i, i + target));
      continue;
    }
    buf += (buf ? " " : "") + s;
    if (buf.length >= target) { pieces.push(buf); buf = ""; }
  }
  if (buf) pieces.push(buf);
  return pieces;
}

function computePageStarts(text: string, pages: string[], pageStartIndex: number | null): number[] {
  if (pageStartIndex === null || pages.length < 2) return [];
  const starts: number[] = [];
  let cursor = 0;
  for (const page of pages) {
    const idx = text.indexOf(page, cursor);
    if (idx === -1) { starts.push(cursor); cursor += page.length; continue; }
    starts.push(idx);
    cursor = idx + page.length + 2;
  }
  return starts;
}
