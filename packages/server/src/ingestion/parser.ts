export type ParsedDoc = {
  text: string;
  pages: string[];
  pageStartIndex: number | null;
  metadata: Record<string, unknown>;
};

export async function parseFile(path: string, type: string): Promise<ParsedDoc> {
  const meta = { parsedAs: type };
  if (type === "pdf") return parsePdf(path);
  if (type === "csv" || type === "tsv") return parseCsv(path, type === "tsv" ? "\t" : ",", meta);
  if (type === "json" || type === "jsonl") return parseJson(path, meta);
  return parseText(path, meta);
}

async function parseText(path: string, metadata: Record<string, unknown>): Promise<ParsedDoc> {
  const text = await Bun.file(path).text();
  return { text, pages: [], pageStartIndex: null, metadata };
}

async function parsePdf(path: string): Promise<ParsedDoc> {
  const buf = Buffer.from(await Bun.file(path).arrayBuffer());
  const mod = (await import("pdf-parse")) as unknown as {
    default: (b: Buffer, opts?: Record<string, unknown>) => Promise<{ text: string; numpages: number }>;
  };
  const pages: string[] = [];
  const out = await mod.default(buf, {
    pagerender: (pageData: { getTextContent: (o?: unknown) => Promise<{ items: Array<{ str?: string; transform?: number[] }> }> }) =>
      pageData.getTextContent({ normalizeWhitespace: true, disableCombineTextItems: false }).then((tc: { items: Array<{ str?: string; transform?: number[] }> }) => {
        let lastY = -1000;
        let text = "";
        for (const item of tc.items ?? []) {
          const y = item.transform?.[5];
          if (typeof y === "number" && text && y !== lastY) text += "\n";
          text += item.str ?? "";
          if (typeof y === "number") lastY = y;
        }
        pages.push(text.trim());
        return text;
      }),
  });
  const clean = pages.map((p) => p.trim()).filter(Boolean);
  const multi = clean.length > 1;
  return {
    text: multi ? clean.join("\n\n") : out.text,
    pages: clean,
    pageStartIndex: multi ? 0 : null,
    metadata: { numpages: out.numpages, parsedAs: "pdf", realPages: multi ? clean.length : 1 },
  };
}
async function parseCsv(path: string, delimiter: string, metadata: Record<string, unknown>): Promise<ParsedDoc> {
  const raw = await Bun.file(path).text();
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { text: "", pages: [], pageStartIndex: null, metadata };
  const header = lines[0].split(delimiter).map((h) => h.trim().replace(/^"|"$/g, ""));
  const rows: string[] = [];
  for (const line of lines.slice(1, 5000)) {
    const cells = parseCsvLine(line, delimiter);
    if (cells.length === 0) continue;
    if (cells.length === 1 && header.length > 1) continue;
    const parts = header.map((h, i) => (cells[i] !== undefined && cells[i] !== "" ? `${h}: ${cells[i].trim()}` : null)).filter(Boolean);
    rows.push(parts.join(" | "));
  }
  const schema = `${lines[0].split(delimiter).length} columns: ${header.join(", ")}`;
  return {
    text: [schema, "", ...rows].join("\n"),
    pages: [],
    pageStartIndex: null,
    metadata: { ...metadata, rowCount: rows.length, columns: header },
  };
}

export function parseCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; } else inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current);
      current = "";
    } else current += ch;
  }
  cells.push(current);
  return cells;
}

function splitJsonStream(raw: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === "{" || c === "[") {
      if (depth === 0 && start < 0) start = i;
      depth++;
    } else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0 && start >= 0) {
        tokens.push(raw.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return tokens;
}

async function parseJson(path: string, metadata: Record<string, unknown>): Promise<ParsedDoc> {
  const raw = await Bun.file(path).text();
  const texts: string[] = [];
  let objects = 0;
  const pushed = (data: unknown) => { objects++; texts.push(JSON.stringify(data)); };
  if (path.endsWith("jsonl")) {
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      pushed(JSON.parse(line));
    }
  } else {
    try {
      pushed(JSON.parse(raw));
    } catch {
      // concatenated / streamed JSON objects -> split into balanced top-level
      // values and parse each one; fall back to raw text if none parse
      const tokens = splitJsonStream(raw);
      let ok = 0;
      for (const token of tokens) {
        try { pushed(JSON.parse(token)); ok++; } catch { /* skip leading/trailing noise */ }
      }
      if (ok === 0) {
        return {
          text: raw.slice(0, 2_000_000),
          pages: [],
          pageStartIndex: null,
          metadata: { ...metadata, note: "unparseable json", bytes: raw.length },
        };
      }
    }
  }
  metadata = { ...metadata, jsonObjects: objects };
  const text = texts.join("\n\n").slice(0, 2_000_000);
  return { text, pages: [], pageStartIndex: null, metadata };
}
