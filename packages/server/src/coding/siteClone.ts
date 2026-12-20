import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/**
 * Static website cloner: fetch pages, pull every same-origin asset they need
 * (css/js/img/font/media), store them in a folder and rewrite the HTML so the
 * copy opens offline. Cross-origin assets are left as absolute URLs, so a clone
 * opened with network still looks exactly like the original.
 *
 * Limits are explicit: pages to crawl, assets to fetch, bytes per file. It never
 * walks outside the destination folder.
 */

export type CloneOptions = {
  url: string;
  outDir: string;
  maxPages?: number;
  maxAssets?: number;
  maxBytesPerFile?: number;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
};

export type CloneResult = {
  outDir: string;
  pages: number;
  assets: number;
  bytes: number;
  failures: string[];
};

const REFERENCE_PATTERNS = [
  /<(?:a|area|form|link|script|img|source|video|audio|iframe|embed|object)\b[^>]*?\b(?:src|href|data-src|poster|action)\s*=\s*["']([^"'#]+)["']/gi,
  /srcset\s*=\s*["']([^"']+)["']/gi,
  /url\(\s*["']?([^"')]+)["']?\s*\)/gi,
];

const SKIP_PROTOCOL = /^(data:|mailto:|tel:|javascript:|blob:|#)/i;
const PAGE_EXTS = new Set(["html", "htm", "php", "asp", "aspx", "jsp"]);

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function safeSegment(segment: string): string {
  return segment.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "_";
}

function extensionOf(url: string): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(new URL(url).pathname);
  return match ? match[1].toLowerCase() : "";
}

function referenceKind(tagMatch: string): "page" | "asset" {
  return /^<(?:a|area|form)\b/i.test(tagMatch) ? "page" : "asset";
}

export async function cloneSite(options: CloneOptions): Promise<CloneResult> {
  const start = new URL(options.url);
  const outDir = resolve(options.outDir);
  const maxPages = Math.max(1, Math.min(options.maxPages ?? 1, 50));
  const maxAssets = Math.max(0, Math.min(options.maxAssets ?? 300, 2000));
  const maxBytes = Math.max(64_000, Math.min(options.maxBytesPerFile ?? 5_000_000, 25_000_000));
  const origin = start.origin;
  const timeout = () => options.signal ?? AbortSignal.timeout(25_000);

  const localPaths = new Map<string, string>(); // key -> path inside outDir
  const visited = new Set<string>();
  const pages: { url: URL; key: string; html: string }[] = [];
  const assets = new Map<string, URL>();
  const failures: string[] = [];
  const queue: URL[] = [];
  const queued = new Set<string>();
  let bytes = 0;

  const keyOf = (url: URL) => url.origin + url.pathname + url.search;

  const localPathFor = (url: URL, kind: "page" | "asset"): string => {
    const key = keyOf(url);
    const known = localPaths.get(key);
    if (known !== undefined && known !== "") return known;
    let pathname = decodeURIComponent(url.pathname);
    const ext = extensionOf(url.href);
    if (kind === "page" ? !PAGE_EXTS.has(ext) : !ext) {
      pathname = pathname.endsWith("/") ? `${pathname}index.${kind === "page" ? "html" : "bin"}` : `${pathname}/index.${kind === "page" ? "html" : "bin"}`;
    }
    const path = pathname.split("/").filter(Boolean).map(safeSegment).join("/") || `index.${kind === "page" ? "html" : "bin"}`;
    localPaths.set(key, path);
    return path;
  };

  const enqueuePage = (url: URL) => {
    const key = keyOf(url);
    if (queued.has(key) || visited.has(key) || queue.length + visited.size >= maxPages) return;
    queued.add(key);
    queue.push(url);
  };

  const references = (text: string, base: URL): { url: URL; kind: "page" | "asset" }[] => {
    const found: { url: URL; kind: "page" | "asset" }[] = [];
    for (const pattern of REFERENCE_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text))) {
        const raw = decodeEntities(match[1]).trim().split(",")[0].trim().split(/\s+/)[0];
        if (!raw || SKIP_PROTOCOL.test(raw)) continue;
        let url: URL;
        try {
          url = new URL(raw, base);
        } catch {
          continue;
        }
        if (!["http:", "https:"].includes(url.protocol)) continue;
        if (url.origin !== origin) continue; // keep CDN links absolute
        found.push({ url, kind: referenceKind(match[0]) });
      }
    }
    return found;
  };

  const fetchAsset = async (url: URL): Promise<void> => {
    if (assets.size >= maxAssets) return;
    const key = keyOf(url);
    if (localPaths.has(key)) return;
    localPaths.set(key, ""); // reserve: duplicate references fetch once
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; FREECODE clone_site)" }, signal: timeout(), redirect: "follow" });
      if (!res.ok) {
        failures.push(`${url.href} → HTTP ${res.status}`);
        localPaths.delete(key);
        return;
      }
      const buffer = new Uint8Array(await res.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        failures.push(`${url.href} → ${buffer.byteLength} bytes over limit`);
        localPaths.delete(key);
        return;
      }
      const path = localPathFor(url, "asset");
      await mkdir(dirname(join(outDir, path)), { recursive: true });
      await writeFile(join(outDir, path), buffer);
      bytes += buffer.byteLength;
      assets.set(key, url);
      options.onProgress?.(`[clone] asset ${path} (${Math.round(buffer.byteLength / 1024)} KB)`);
    } catch (err) {
      failures.push(`${url.href} → ${(err as Error).message}`);
      localPaths.delete(key);
    }
  };

  const pool = async <T>(items: T[], limit: number, run: (item: T) => Promise<void>) => {
    let index = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (index < items.length) {
          const item = items[index++];
          await run(item);
        }
      }),
    );
  };

  enqueuePage(start);

  while (queue.length && pages.length < maxPages) {
    const url = queue.shift()!;
    const key = keyOf(url);
    queued.delete(key);
    if (visited.has(key)) continue;
    visited.add(key);
    let html: string;
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; FREECODE clone_site)" }, signal: timeout(), redirect: "follow" });
      if (!res.ok) {
        failures.push(`${url.href} → HTTP ${res.status}`);
        continue;
      }
      html = await res.text();
    } catch (err) {
      failures.push(`${url.href} → ${(err as Error).message}`);
      continue;
    }
    pages.push({ url, key, html });
    localPathFor(url, "page");
    options.onProgress?.(`[clone] page ${pages.length}: ${url.pathname || "/"}`);

    const refs = references(html, url);
    const newAssets: URL[] = [];
    const seenAsset = new Set<string>();
    for (const ref of refs) {
      if (ref.kind === "asset") {
        const assetKey = keyOf(ref.url);
        if (!seenAsset.has(assetKey)) {
          seenAsset.add(assetKey);
          newAssets.push(ref.url);
        }
      } else {
        enqueuePage(ref.url);
      }
    }
    await pool(newAssets, 8, fetchAsset);
  }

  // Assets referenced by downloaded CSS (fonts, background images).
  for (const [key] of [...assets]) {
    if (!/\.css($|\?)/i.test(key)) continue;
    const path = localPaths.get(key);
    if (!path) continue;
    const css = await Bun.file(join(outDir, path)).text().catch(() => "");
    const nested = references(css, new URL(key)).filter((ref) => ref.kind === "asset").map((ref) => ref.url);
    await pool(nested, 8, fetchAsset);
  }

  /** Rewrite every reference that resolves to a cloned file into a local path. */
  const rewrite = (text: string, filePath: string, base: URL): string => {
    let out = text;
    for (const pattern of REFERENCE_PATTERNS) {
      out = out.replace(pattern, (match, group: string) => {
        const raw = decodeEntities(group).trim();
        if (!raw || SKIP_PROTOCOL.test(raw)) return match;
        const first = raw.split(",")[0].trim().split(/\s+/)[0];
        let url: URL;
        try {
          url = new URL(first, base);
        } catch {
          return match;
        }
        const target = localPaths.get(keyOf(url));
        if (!target) return match;
        // HTML/CSS URLs always use forward slashes, including on Windows.
        const rel = (relative(dirname(filePath), target) || basename(target)).split(sep).join("/");
        return match.split(group).join(rel);
      });
    }
    return out;
  };

  // CSS keeps its url(...) references working from the cloned file.
  for (const [key] of [...assets]) {
    if (!/\.css($|\?)/i.test(key)) continue;
    const path = localPaths.get(key);
    if (!path) continue;
    const file = join(outDir, path);
    const css = await Bun.file(file).text().catch(() => null);
    if (css === null) continue;
    const next = rewrite(css, path, new URL(key));
    if (next !== css) await writeFile(file, next);
  }

  let written = 0;
  for (const page of pages) {
    const path = localPaths.get(page.key);
    if (!path) continue;
    const file = join(outDir, path);
    await mkdir(dirname(file), { recursive: true });
    const html = rewrite(page.html, path, page.url);
    await writeFile(file, html);
    bytes += Buffer.byteLength(html);
    written += 1;
  }

  return { outDir, pages: written, assets: assets.size, bytes, failures: [...new Set(failures)].slice(0, 20) };
}
