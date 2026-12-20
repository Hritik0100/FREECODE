/**
 * Minimal Chrome DevTools Protocol client for the in-app browser pane.
 *
 * The pane mirrors the SAME headless Chrome that browser-use drives for the
 * agent (`/api/coding/browser` reports its DevTools endpoint), so a sign-in the
 * user performs in the pane is a sign-in for the agent too.
 */

export type BrowserPageInfo = { url: string; title: string; loading: boolean };

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type CdpTarget = { id?: string; type?: string; url?: string; title?: string; webSocketDebuggerUrl?: string };

/** A Chrome tab the pane could show, ranked by "is this the one in use". */
export type BrowserTargetInfo = {
  id: string;
  url: string;
  title: string;
  wsUrl: string;
  visible: boolean;
  chars: number;
  score: number;
};

const MODIFIER = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

export type PaneCells = { cols: number; rows: number };

export type BrowserField = {
  index: number;
  tag: string;
  type: string;
  label: string;
  value: string;
  focused: boolean;
};

export type BrowserLine = { text: string; kind: "heading" | "link" | "text" };

export type BrowserText = {
  title: string;
  url: string;
  text: string;
  lines: BrowserLine[];
  fields: BrowserField[];
  visible?: boolean;
};

/** One run of equally styled terminal cells in a rendered page row. */
export type BrowserRun = { text: string; fg: string; bg: string; underline: boolean };

/**
 * The page snapped onto the terminal's cell grid, the way Browsh does it: every
 * character the browser lays out becomes a cell (same column and row as on the
 * page), with the page's own colours. This keeps the layout (sidebars, columns,
 * nav bars) while the glyphs stay real, sharp terminal text.
 */
export type BrowserGrid = {
  cols: number;
  rows: number;
  charW: number;
  cellH: number;
  /** The tab is the one the browser shows (other tabs are hidden). */
  visible: boolean;
  readyState: string;
  /** Anti-bot interstitial (Google "unusual traffic", Cloudflare, …). */
  blocked: boolean;
  /** Non-blank cells painted; 0 means the page has nothing to draw. */
  glyphs: number;
  lines: BrowserRun[][];
};

/**
 * Shared by the page dump and focusField so field numbers always agree.
 * Inputs come first, then buttons, then links: on a login page alt+1 is the
 * email box, and links like "Sign in" stay reachable further down the list.
 */
const FIELD_LIST = `(() => {
  const sel = 'input,textarea,select,button,a[href]';
  // Toggles and file pickers cannot be typed into, so they would only push the
  // email/password boxes down the alt+N list on a login page.
  const untypeable = new Set(['hidden', 'checkbox', 'radio', 'file', 'range', 'color']);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (r.width <= 0 || r.height <= 0 || s.visibility === 'hidden' || s.display === 'none') return false;
    return !(el.tagName === 'INPUT' && untypeable.has((el.type || '').toLowerCase()));
  };
  const rank = (el) => {
    if (el.tagName === 'A') return 2;
    if (el.tagName === 'BUTTON') return 1;
    if (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button')) return 1;
    return 0;
  };
  return [...document.querySelectorAll(sel)].filter(visible).sort((a, b) => rank(a) - rank(b));
})()`;

/**
 * Readable page dump: walks the main content and keeps one entry per block, so
 * headings, links and paragraphs stay distinguishable when the pane draws them
 * as terminal text (which is sharp everywhere, unlike a pixel preview).
 */
const TEXT_LINES = `(() => {
  const skip = /^(SCRIPT|STYLE|NOSCRIPT|SVG|IFRAME|CANVAS|TEMPLATE|VIDEO|AUDIO|IMG|PICTURE)$/;
  const junk = 'script,style,noscript,template,svg,iframe,canvas,video,audio,img,picture';
  const out = [];
  const seen = new Set();
  let visits = 0;
  const flat = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const add = (text, kind) => {
    const t = flat(text);
    if (!t || out.length >= 400) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text: t.slice(0, 600), kind });
  };
  // Text a node owns, ignoring nested blocks (a list item's own line keeps its text).
  const ownText = (el, blocks) => {
    const clone = el.cloneNode(true);
    const originalKids = [...el.children];
    [...clone.children].forEach((kid, index) => {
      if (!originalKids[index] || blocks.includes(originalKids[index])) kid.remove();
    });
    clone.querySelectorAll(junk).forEach((n) => n.remove());
    return flat(clone.textContent);
  };
  const clean = (el) => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll(junk).forEach((n) => n.remove());
    return flat(clone.textContent);
  };
  const isBlock = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    return !/^inline/.test(s.display) && s.display !== 'contents';
  };
  const walk = (el) => {
    if (out.length >= 400 || visits++ > 5000 || el.nodeType !== 1 || skip.test(el.tagName)) return;
    // Menus and sidebars (table of contents, language picker, site tools) are
    // navigation, not the page you are reading.
    if (el.tagName === 'NAV' || el.tagName === 'ASIDE') return;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'navigation' || role === 'complementary') return;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return;
    if (/^H[1-6]$/.test(el.tagName)) return add(clean(el), 'heading');
    if (el.tagName === 'A' || el.tagName === 'BUTTON') {
      const t = clean(el);
      if (t) add(t, el.tagName === 'A' ? 'link' : 'text');
      return;
    }
    const kids = [...el.children].filter((kid) => !skip.test(kid.tagName) && isBlock(kid));
    if (!kids.length) return add(clean(el), 'text');
    add(ownText(el, kids), 'text');
    for (const kid of kids) walk(kid);
  };
  const root = document.querySelector('main, article, [role="main"]') || document.body;
  if (root) walk(root);
  return JSON.stringify(out);
})()`;

/**
 * Browsh-style page grid, built inside the page.
 *
 * The page is forced into one monospace grid (`html *` font/size/line-height),
 * then every laid-out character is placed at its own cell using the range's
 * client rectangles, so text keeps the page's columns and rows instead of being
 * reflowed. Boxes are painted from their background colours and pictures get a
 * hatch, so the layout still reads like a browser. Colours come from computed
 * styles; no screenshot and no image decoding are involved.
 */
function gridScript(fit: PaneCells | null): string {
  return `(() => {
  const FIT = ${fit ? JSON.stringify({ cols: Math.max(1, Math.round(fit.cols)), rows: Math.max(1, Math.round(fit.rows)) }) : "null"};
  const FONT_SIZE = 15;
  const LINE = 20;
  const STYLE_ID = 'freecode-grid-style';
  const MEASURE_ID = 'freecode-grid-measure';
  const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;

  const viewW = window.innerWidth;
  const viewH = window.innerHeight;
  // Natural view: the user's own browser keeps its real window, so the page is
  // NOT resized. Instead the forced monospace font is scaled until one glyph is
  // exactly one pane cell wide: the layout (and its breakpoints) stay the
  // user's own, while every cell still maps to one character.
  const fitCols = FIT !== null ? Math.max(1, FIT.cols | 0) : 0;
  const fitRows = FIT !== null ? Math.max(1, FIT.rows | 0) : 0;
  const cellW = fitCols > 0 ? Math.max(2, viewW / fitCols) : 0;
  const cellH = fitRows > 0 ? Math.max(4, viewH / fitRows) : LINE;
  // Natural view keeps the page's own font metrics: enlarging them to one glyph
  // per cell would redecorate the user's real browser window. The fixed grid is
  // mapped proportionally onto the pane cells instead (lossy on very wide
  // pages — /agent-browser zoom fit gives back the crisp one-char-per-cell
  // view when the site allows it).
  const fitFont = FONT_SIZE;
  const fitLine = LINE;

  let style = document.getElementById(STYLE_ID);
  if (style === null) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(style);
  }
  const rule = (spacing) =>
    'html *{font-family:Menlo,Monaco,Consolas,"DejaVu Sans Mono","Liberation Mono",monospace !important;' +
    'font-size:' + fitFont.toFixed(2) + 'px !important;line-height:' + fitLine.toFixed(2) + 'px !important;' +
    'letter-spacing:' + spacing.toFixed(2) + 'px !important;font-style:normal !important}' +
    'sup,sub{vertical-align:baseline !important}';
  if (style.textContent !== rule(0)) {
    style.textContent = rule(0);
    // Force the new font grid through layout now, otherwise this frame would
    // measure the page with its old typography.
    void document.body.offsetHeight;
  }

  let measureBox = document.getElementById(MEASURE_ID);
  if (measureBox === null) {
    measureBox = document.createElement('span');
    measureBox.id = MEASURE_ID;
    measureBox.textContent = 'MMMMMMMMMMMMMMMMMMMM';
    measureBox.style.cssText = 'position:fixed;left:-9999px;top:0;white-space:pre;visibility:hidden;';
    (document.body || document.documentElement).appendChild(measureBox);
  }
  const charW = Math.max(4, measureBox.getBoundingClientRect().width / 20);
  const mapW = FIT !== null ? cellW : charW;
  const mapH = FIT !== null ? cellH : LINE;
  const cols = FIT !== null ? fitCols : Math.max(1, Math.floor(viewW / charW));
  const rows = FIT !== null ? fitRows : Math.max(1, Math.floor(viewH / LINE));

  const parseColor = (value) => {
    if (!value) return null;
    const text = String(value).replace(/\\s+/g, '');
    if (text.charAt(0) === '#') return text.length === 9 ? text.slice(0, 7) : text;
    const match = /^rgba?\\(([^)]+)\\)$/.exec(text);
    if (match === null) return null;
    const parts = match[1].split(',').map(Number);
    if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
    const alpha = parts.length > 3 ? parts[3] : 1;
    if (alpha <= 0.02) return null;
    const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return '#' + hex(parts[0]) + hex(parts[1]) + hex(parts[2]);
  };

  const bodyStyle = getComputedStyle(document.body || document.documentElement);
  const pageBg = parseColor(bodyStyle.backgroundColor) || '#ffffff';
  const pageFg = parseColor(bodyStyle.color) || '#111111';
  const luminance = (() => {
    const value = parseInt(pageBg.length === 7 ? pageBg.slice(1) : 'ffffff', 16);
    return ((value >> 16) + ((value >> 8) & 255) + (value & 255)) / (3 * 255);
  })();
  // Form fields sit on the page background in most CSS; a tint keeps them visible.
  const fieldTint = luminance > 0.6 ? '#e9ecf2' : '#2a2f3a';

  const cells = new Array(cols * rows);
  const at = (x, y) => {
    const index = y * cols + x;
    let cell = cells[index];
    if (cell === undefined) {
      cell = { ch: ' ', fg: null, bg: pageBg, u: false };
      cells[index] = cell;
    }
    return cell;
  };

  // Rounded, not floored: a 20px box that starts at y=172 is cell 9, so text on
  // the row above keeps its row instead of being overwritten by the box.
  const span = (start, end, total, size) => {
    const from = Math.max(0, Math.round(start / size));
    const to = Math.min(total - 1, Math.max(from, Math.round(end / size) - 1));
    return [from, to];
  };
  const fill = (rect, bg, hatch) => {
    const [x0, x1] = span(rect.left, rect.right, cols, mapW);
    const [y0, y1] = span(rect.top, rect.bottom, rows, mapH);
    if (x1 < x0 || y1 < y0) return;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const cell = at(x, y);
        if (bg !== null) cell.bg = bg;
        if (hatch !== null && cell.ch === ' ') {
          cell.ch = hatch;
          cell.fg = cell.fg || '#9aa0aa';
        }
      }
    }
  };

  const hidden = (style) =>
    style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0;

  // 1. Boxes and pictures: gives nav bars, cards, buttons and media their shape.
  const elements = document.querySelectorAll('body *');
  const limit = Math.min(elements.length, 3000);
  for (let index = 0; index < limit; index++) {
    const el = elements[index];
    const tag = el.tagName;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|VIDEO|AUDIO|IFRAME|CANVAS)$/.test(tag)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 3 || rect.height < 3) continue;
    if (rect.bottom < 0 || rect.top > viewH || rect.right < 0 || rect.left > viewW) continue;
    const style = getComputedStyle(el);
    if (hidden(style)) continue;
    const media = tag === 'IMG' || tag === 'PICTURE' || tag === 'svg';
    const background = parseColor(style.backgroundColor);
    const picture = media || (style.backgroundImage !== 'none' && rect.width > 24 && rect.height > 24);
    if (background === null && !picture) continue;
    fill(rect, background, picture ? '\u2591' : null);
  }

  // 2. Text: one cell per character, at the page's own position.
  const bgCache = new WeakMap();
  const backgroundOf = (el) => {
    const chain = [];
    let node = el;
    let found = null;
    while (node && node.nodeType === 1) {
      if (bgCache.has(node)) {
        found = bgCache.get(node);
        break;
      }
      chain.push(node);
      const bg = parseColor(getComputedStyle(node).backgroundColor);
      if (bg !== null) {
        found = bg;
        break;
      }
      node = node.parentElement;
    }
    if (found === null) found = pageBg;
    for (const item of chain) bgCache.set(item, found);
    return found;
  };

  const range = document.createRange();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let guard = 0;
  let node;
  while ((node = walker.nextNode()) !== null && guard++ < 8000) {
    const parent = node.parentElement;
    if (parent === null) continue;
    const raw = node.textContent;
    if (raw === null || raw.trim().length === 0) continue;
    if (parent.closest('script,style,noscript,template,svg,head,title,textarea') !== null) continue;
    const box = parent.getBoundingClientRect();
    if (box.bottom < 0 || box.top > viewH || box.right < 0 || box.left > viewW) continue;
    const style = getComputedStyle(parent);
    if (hidden(style)) continue;
    const fg = parseColor(style.color) || pageFg;
    const bg = backgroundOf(parent);
    const underline = parent.tagName === 'A' || String(style.textDecorationLine || '').includes('underline');
    range.selectNodeContents(node);
    const rects = range.getClientRects();
    const chars = Array.from(raw.replace(/[\\t\\n\\r ]+/g, ' '));
    let cursor = 0;
    for (const rect of rects) {
      if (rect.width <= 0 || rect.height <= 0 || cursor >= chars.length) continue;
      const row = Math.round(rect.top / mapH);
      let col = Math.round(rect.left / mapW);
      // A rect only holds so many characters; without this cap the tail of a
      // long line would spill into the next line's cells and overlap it.
      const capacity = Math.max(1, Math.round(rect.width / mapW));
      let placed = 0;
      while (cursor < chars.length && placed < capacity) {
        const ch = chars[cursor];
        if (placed === 0 && ch === ' ') {
          cursor++;
          continue;
        }
        if (col >= cols) break;
        if (row >= 0 && row < rows) {
          const cell = at(col, row);
          cell.ch = ch;
          cell.fg = fg;
          cell.bg = bg;
          cell.u = underline;
        }
        col += WIDE.test(ch) ? 2 : 1;
        cursor++;
        placed++;
      }
      while (cursor < chars.length && chars[cursor] === ' ') cursor++;
    }
  }

  // 3. Form controls: their text is not a DOM text node, so paint the value (or
  // the placeholder) into the field's own box and show the box itself.
  for (const field of document.querySelectorAll('input,textarea,select')) {
    const type = (field.type || '').toLowerCase();
    if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'checkbox' || type === 'radio') continue;
    const rect = field.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom < 0 || rect.top > viewH || rect.right < 0 || rect.left > viewW) continue;
    const style = getComputedStyle(field);
    if (hidden(style)) continue;
    const own = parseColor(style.backgroundColor);
    const bg = own && own.toLowerCase() !== pageBg.toLowerCase() ? own : fieldTint;
    fill(rect, bg, null);
    // A box outline, because most sites draw inputs with a border and no fill;
    // without it a text-only page shows a label above a blank line.
    const [x0, x1] = span(rect.left, rect.right, cols, mapW);
    const [y0, y1] = span(rect.top, rect.bottom, rows, mapH);
    const border = parseColor(style.borderTopColor) || '#b6bac3';
    const frame = (x, y, ch) => {
      if (x < 0 || x >= cols || y < 0 || y >= rows) return;
      const cell = at(x, y);
      cell.ch = ch;
      cell.fg = border;
      cell.bg = bg;
    };
    // The tinted fill already marks the field, so only taller boxes get a frame.
    if (x1 > x0 + 2 && y1 > y0 + 1) {
      for (let x = x0 + 1; x < x1; x++) {
        frame(x, y0, '\u2500');
        frame(x, y1, '\u2500');
      }
      for (let y = y0 + 1; y < y1; y++) {
        frame(x0, y, '\u2502');
        frame(x1, y, '\u2502');
      }
      frame(x0, y0, '\u250c');
      frame(x1, y0, '\u2510');
      frame(x0, y1, '\u2514');
      frame(x1, y1, '\u2518');
    }
    const value = field.tagName === 'SELECT' ? (field.selectedOptions[0] || {}).text || '' : field.value || field.placeholder || '';
    if (!value) continue;
    const typed = field.tagName === 'SELECT' || Boolean(field.value);
    const fg = typed ? parseColor(style.color) || pageFg : '#7b8290';
    const row = y1 > y0 ? Math.min(y1, (y0 + y1 + 1) >> 1) : y0;
    let col = Math.max(x0 + 2, Math.round((rect.left + 6) / mapW));
    for (const ch of Array.from(String(value).replace(/[\\t\\n\\r ]+/g, ' '))) {
      if (col >= cols) break;
      if (row >= 0 && row < rows) {
        const cell = at(col, row);
        cell.ch = ch;
        cell.fg = fg;
        cell.bg = bg;
        cell.u = false;
      }
      col += WIDE.test(ch) ? 2 : 1;
    }
  }

  // 4. Pack cells into runs so the terminal only gets a handful of spans per row.
  const lines = [];
  let glyphs = 0;
  for (let y = 0; y < rows; y++) {
    const runs = [];
    for (let x = 0; x < cols; x++) {
      const cell = cells[y * cols + x] || { ch: ' ', fg: pageFg, bg: pageBg, u: false };
      const ch = cell.ch === '' ? ' ' : cell.ch;
      if (ch !== ' ') glyphs++;
      const fg = cell.fg || pageFg;
      const bg = cell.bg || pageBg;
      const last = runs.length > 0 ? runs[runs.length - 1] : null;
      if (last !== null && last.fg === fg && last.bg === bg && last.underline === cell.u) last.text += ch;
      else runs.push({ text: ch, fg, bg, underline: cell.u });
    }
    lines.push(runs);
  }
  const bodyText = document.body ? document.body.innerText || '' : '';
  const blocked = /unusual traffic|not a robot|just a moment|checking your browser|verify you are human|attention required|access denied|enable javascript and cookies/i.test(
    document.title + ' ' + bodyText.slice(0, 4000),
  );
  return JSON.stringify({
    cols,
    rows,
    charW,
    cellH: mapH,
    visible: document.visibilityState === 'visible',
    readyState: document.readyState,
    blocked,
    glyphs,
    lines,
  });
})()`;
}

/** Read one tab's visibility and text volume over a throwaway connection. */
function probePage(wsUrl: string, timeoutMs: number): Promise<{ visible: boolean; chars: number } | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let socket: WebSocket | null = null;
    const done = (value: { visible: boolean; chars: number } | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // already gone
      }
      resolve(value);
    };
    timer = setTimeout(() => done(null), timeoutMs);
    try {
      socket = new WebSocket(wsUrl);
    } catch {
      done(null);
      return;
    }
    socket.onopen = () => {
      socket?.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression:
              "JSON.stringify({ v: document.visibilityState, n: document.body ? (document.body.innerText || '').length : 0 })",
            returnByValue: true,
          },
        }),
      );
    };
    socket.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: { result?: { value?: string } } };
        if (message.id !== 1) return;
        const raw = message.result?.result?.value;
        const parsed = raw ? (JSON.parse(raw) as { v?: string; n?: number }) : {};
        done({ visible: parsed.v === "visible", chars: Math.max(0, Number(parsed.n ?? 0)) });
      } catch {
        done(null);
      }
    };
    socket.onerror = () => done(null);
    socket.onclose = () => done(null);
  });
}

export class BrowserSession {
  private socket: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private viewportCache: { width: number; height: number; at: number } | null = null;
  private infoTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private cells: PaneCells | null = null;
  private sharp = false;
  /** True when the page was left at the user's own window size (attached Chrome). */
  natural = false;
  private frameHandler: ((frame: Uint8Array) => void) | null = null;
  private streaming = false;

  /** The tab this session paints, and what the last grid said about it. */
  targetId = "";
  gridMeta: { visible: boolean; glyphs: number } | null = null;

  info: BrowserPageInfo = { url: "", title: "", loading: false };
  onChange?: (info: BrowserPageInfo) => void;
  onGone?: (reason: string) => void;

  private constructor(private readonly cdpHttp: string) {}

  /**
   * Pick the tab worth painting: the one the browser is actually showing, with
   * real content. Everything else is stale or empty (a background tab the agent
   * left behind, `about:blank`, a closed tab still listed for a moment).
   */
  static async pickTarget(cdpHttp: string, timeoutMs = 6_000): Promise<BrowserTargetInfo | null> {
    const base = cdpHttp.replace(/\/+$/, "");
    const response = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`DevTools endpoint returned ${response.status}`);
    const targets = (await response.json()) as CdpTarget[];
    const pages = targets.filter(
      (target) => target.type === "page" && target.webSocketDebuggerUrl && !/^(devtools|chrome-extension):/i.test(target.url ?? ""),
    );
    if (pages.length === 0) {
      const fallback =
        targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl) ??
        targets.find((target) => target.webSocketDebuggerUrl);
      if (!fallback?.webSocketDebuggerUrl) return null;
      return {
        id: fallback.id ?? "",
        url: fallback.url ?? "",
        title: fallback.title ?? "",
        wsUrl: fallback.webSocketDebuggerUrl,
        visible: false,
        chars: 0,
        score: -1,
      };
    }
    // One tab needs no probing; several do, because only the active tab reports
    // `visibilityState: visible` and that is what the user expects to see.
    const probed =
      pages.length === 1
        ? [{ target: pages[0], meta: null as { visible: boolean; chars: number } | null }]
        : await Promise.all(
            pages.slice(0, 6).map(async (target) => ({
              target,
              meta: await probePage(target.webSocketDebuggerUrl!, 2_500),
            })),
          );
    const ranked = probed.map(({ target, meta }) => {
      const url = target.url ?? "";
      const blank = url === "" || url === "about:blank";
      const score =
        (/^https?:/i.test(url) ? 30 : 0) +
        (meta?.visible ? 40 : 0) +
        Math.min(20, Math.round((meta?.chars ?? 0) / 200)) +
        (target.title && target.title !== "about:blank" ? 5 : 0) -
        (blank ? 15 : 0);
      return {
        id: target.id ?? "",
        url,
        title: target.title ?? "",
        wsUrl: target.webSocketDebuggerUrl!,
        visible: meta?.visible ?? false,
        chars: meta?.chars ?? 0,
        score,
      } satisfies BrowserTargetInfo;
    });
    // Highest score wins; ties keep Chrome's order (newest tab first).
    let best = ranked[0];
    for (const candidate of ranked.slice(1)) if (candidate.score > best.score) best = candidate;
    return best;
  }

  /** Attach to the tab the agent is using (`cdpHttp` = http://127.0.0.1:PORT). */
  static async attach(cdpHttp: string, timeoutMs = 8_000): Promise<BrowserSession> {
    const base = cdpHttp.replace(/\/+$/, "");
    const target = await BrowserSession.pickTarget(base, timeoutMs);
    if (!target) throw new Error("browser has no debuggable page");
    const session = new BrowserSession(base);
    await session.open(target.wsUrl, timeoutMs);
    session.targetId = target.id;
    return session;
  }

  private open(url: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(url);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // already gone
        }
        reject(new Error("DevTools connection timed out"));
      }, timeoutMs);
      socket.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        void (async () => {
          try {
            await this.send("Page.enable");
            await this.send("Runtime.enable");
            void this.refreshInfo();
          } catch {
            // Events are optional; screenshots still work without them.
          }
          resolve();
        })();
      };
      socket.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("cannot reach the browser DevTools socket"));
      };
      socket.onclose = () => {
        this.closed = true;
        for (const item of this.pending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error("browser connection closed"));
        }
        this.pending.clear();
        this.onGone?.("browser connection closed");
      };
      socket.onmessage = (event) => this.handleMessage(String(event.data));
    });
  }

  private handleMessage(raw: string): void {
    let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const item = this.pending.get(message.id);
      if (!item) return;
      this.pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error.message || "DevTools call failed"));
      else item.resolve(message.result ?? {});
      return;
    }
    const method = message.method ?? "";
    if (method === "Page.screencastFrame") {
      const params = message.params ?? {};
      const sessionId = typeof params.sessionId === "number" ? params.sessionId : null;
      if (sessionId !== null) {
        void this.send("Page.screencastFrameAck", { sessionId }, 4_000).catch(() => undefined);
      }
      const data = typeof params.data === "string" ? params.data : "";
      if (data && this.frameHandler) {
        this.frameHandler(new Uint8Array(Buffer.from(data, "base64")));
      }
      return;
    }
    if (method.startsWith("Page.") || method === "Runtime.executionContextCreated") {
      const params = message.params ?? {};
      if (method === "Page.frameNavigated") {
        const frame = (params.frame ?? {}) as { url?: string; parentId?: string };
        if (!frame.parentId && frame.url) this.updateInfo({ url: frame.url, loading: true });
      } else if (method === "Page.loadEventFired") {
        this.updateInfo({ loading: false });
        void this.refreshInfo();
      } else if (method === "Page.frameStartedLoading") {
        this.updateInfo({ loading: true });
      } else if (method === "Page.navigatedWithinDocument") {
        const url = typeof params.url === "string" ? params.url : "";
        if (url) this.updateInfo({ url });
        void this.refreshInfo();
      }
      if (this.infoTimer) clearTimeout(this.infoTimer);
      this.infoTimer = setTimeout(() => {
        this.infoTimer = null;
        void this.refreshInfo();
      }, 400);
    }
  }

  private updateInfo(patch: Partial<BrowserPageInfo>): void {
    this.info = { ...this.info, ...patch };
    this.viewportCache = null;
    this.onChange?.(this.info);
  }

  /** Read the page URL + title with one round-trip. */
  async refreshInfo(): Promise<BrowserPageInfo> {
    try {
      const result = (await this.send(
        "Runtime.evaluate",
        { expression: "JSON.stringify({ url: location.href, title: document.title })", returnByValue: true },
        6_000,
      )) as { result?: { value?: string } };
      const value = result.result?.value;
      if (typeof value === "string") {
        const parsed = JSON.parse(value) as { url?: string; title?: string };
        this.info = {
          url: parsed.url ?? this.info.url,
          title: parsed.title ?? this.info.title,
          loading: this.info.loading,
        };
        this.onChange?.(this.info);
      }
    } catch {
      // A navigating page can reject the eval; the next poll fixes it.
    }
    return this.info;
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("browser connection is not open"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket?.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async viewport(): Promise<{ width: number; height: number }> {
    const cached = this.viewportCache;
    if (cached && Date.now() - cached.at < 5_000) return cached;
    try {
      const metrics = (await this.send("Page.getLayoutMetrics")) as {
        cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
        layoutViewport?: { clientWidth?: number; clientHeight?: number };
      };
      const view = metrics.cssLayoutViewport ?? metrics.layoutViewport ?? {};
      const width = Math.max(200, Math.round(view.clientWidth ?? 1280));
      const height = Math.max(200, Math.round(view.clientHeight ?? 800));
      this.viewportCache = { width, height, at: Date.now() };
      return { width, height };
    } catch {
      return { width: 1280, height: 800 };
    }
  }

  /**
   * Shape the page to the pane's aspect ratio and pixel budget.
   *
   * Without it a 1280x800 page is letterboxed inside a tall pane and then
   * downscaled, which is why the thumbnail looked blurry. Resizing the viewport
   * means every screenshot pixel lands on a real page pixel.
   */
  /**
   * Text view of the page for terminals without graphics: the readable body,
   * plus numbered form fields so an email/password login is possible with
   * nothing but the keyboard.
   */
  async pageText(): Promise<BrowserText | null> {
    const expression = `(() => {
      const all = ${FIELD_LIST};
      const fields = all.slice(0, 12).map((el, i) => ({
        index: i + 1,
        tag: el.tagName.toLowerCase(),
        type: (el.type || '').toLowerCase(),
        label: (el.placeholder || el.getAttribute('aria-label') || el.getAttribute('name') || el.innerText || '')
          .replace(/\\s+/g, ' ').trim().slice(0, 48),
        value: typeof el.value === 'string' ? el.value.slice(0, 48) : '',
        focused: el === document.activeElement,
      }));
      const lines = JSON.parse(${TEXT_LINES});
      const text = (document.body ? document.body.innerText : '')
        .replace(/\\n{2,}/g, '\\n')
        .replace(/[ \\t]{2,}/g, ' ')
        .trim();
      return JSON.stringify({
        title: document.title,
        url: location.href,
        text,
        lines,
        fields,
        visible: document.visibilityState === 'visible',
      });
    })()`;
    try {
      const result = (await this.send("Runtime.evaluate", { expression, returnByValue: true }, 10_000)) as {
        result?: { value?: string };
      };
      const value = result.result?.value;
      if (!value) return null;
      const page = JSON.parse(value) as BrowserText;
      this.gridMeta = { visible: page.visible === true, glyphs: page.text.length };
      return page;
    } catch {
      return null;
    }
  }

  /**
   * Browsh-style grid: the page's own characters placed on terminal cells.
   * Pass `fit` to map a page that was NOT resized to the pane (the user's own
   * browser keeps its real window size) proportionally onto those cells.
   */
  async pageGrid(fit: PaneCells | null = null): Promise<BrowserGrid | null> {
    try {
      const result = (await this.send("Runtime.evaluate", { expression: gridScript(fit), returnByValue: true }, 20_000)) as {
        result?: { value?: string };
      };
      const value = result.result?.value;
      if (!value) return null;
      const grid = JSON.parse(value) as BrowserGrid;
      this.gridMeta = { visible: grid.visible, glyphs: grid.glyphs };
      // Load events can be missed (a tab we attached to mid-flight), so the page
      // itself also says whether it is still loading.
      const loading = grid.readyState === "loading";
      if (this.info.loading !== loading) this.updateInfo({ loading });
      return grid;
    } catch {
      return null;
    }
  }

  /**
   * Size the page so a CSS pixel is exactly one cell: `cols * charW` wide and
   * `rows * cellH` tall. Then every character the browser lays out lines up
   * with a terminal cell and no scaling happens.
   */
  async configureGrid(cells: PaneCells, charW = 9, cellH = 20, natural = false): Promise<void> {
    this.cells = { cols: cells.cols, rows: cells.rows };
    this.sharp = false;
    this.natural = natural;
    if (natural) {
      // The user's own browser keeps its window: never override its metrics,
      // otherwise their page is squashed into the pane's grid.
      await this.send("Emulation.clearDeviceMetricsOverride", {}, 5_000).catch(() => undefined);
      this.viewportCache = null;
      return;
    }
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: Math.max(120, Math.round(cells.cols * charW)),
      height: Math.max(120, Math.round(cells.rows * cellH)),
      deviceScaleFactor: 1,
      mobile: false,
    });
    this.viewportCache = null;
  }

  /** Put the page's own styling back (leaving the grid view). */
  async clearGrid(): Promise<void> {
    try {
      await this.send(
        "Runtime.evaluate",
        {
          expression:
            "(() => { document.getElementById('freecode-grid-style')?.remove(); document.getElementById('freecode-grid-measure')?.remove(); return true; })()",
          returnByValue: true,
        },
        5_000,
      );
    } catch {
      // the page may be mid-navigation
    }
  }

  /**
   * Activate whatever has focus: links and buttons get a real click (Enter does
   * nothing on an <a>), inputs and everything else fall back to a key press.
   */
  async activateFocused(): Promise<boolean> {
    const expression = `(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return false;
      const clickable = el.tagName === 'A' || el.tagName === 'BUTTON' ||
        el.tagName === 'SUMMARY' || (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button'));
      if (!clickable) return false;
      el.click();
      return true;
    })()`;
    try {
      const result = (await this.send("Runtime.evaluate", { expression, returnByValue: true }, 8_000)) as {
        result?: { value?: boolean };
      };
      return result.result?.value === true;
    } catch {
      return false;
    }
  }

  /** Focus the Nth listed form field, scrolling it into view. */
  async focusField(index: number): Promise<boolean> {
    const expression = `(() => {
      const all = ${FIELD_LIST};
      const el = all[${Math.max(1, Math.floor(index)) - 1}];
      if (!el) return '';
      el.focus();
      el.scrollIntoView({ block: 'center' });
      return el.tagName.toLowerCase();
    })()`;
    try {
      const result = (await this.send("Runtime.evaluate", { expression, returnByValue: true }, 8_000)) as {
        result?: { value?: string };
      };
      return Boolean(result.result?.value);
    } catch {
      return false;
    }
  }

  async configure(cells: PaneCells, sharp = this.sharp): Promise<void> {
    const cols = Math.max(20, Math.round(cells.cols));
    const rows = Math.max(6, Math.round(cells.rows));
    this.cells = { cols, rows };
    this.sharp = sharp;
    // One cell is ~2 page pixels tall, so this keeps the rendered aspect ratio.
    const width = 960;
    const height = Math.round((width * rows * 2) / cols);
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: Math.max(360, Math.min(2400, height)),
      deviceScaleFactor: 1,
      mobile: false,
    });
    this.viewportCache = null;
    if (this.streaming) await this.startFrames(this.frameHandler ?? undefined);
  }

  /** Stream frames whenever the page changes (no polling, no idle cost). */
  async startFrames(onFrame?: (frame: Uint8Array) => void): Promise<void> {
    if (onFrame) this.frameHandler = onFrame;
    const cols = this.cells?.cols ?? 80;
    const rows = this.cells?.rows ?? 40;
    // Kitty/Sixel terminals paint real pixels, so ask for a much bigger frame;
    // block terminals can only ever show one pixel per cell column.
    const scale = this.sharp ? 12 : 4;
    await this.send(
      "Page.startScreencast",
      {
        format: "jpeg",
        quality: this.sharp ? 82 : 72,
        maxWidth: Math.min(2400, cols * scale),
        maxHeight: Math.min(2400, rows * scale * 2),
        everyNthFrame: 1,
      },
      15_000,
    );
    this.streaming = true;
  }

  async stopFrames(): Promise<void> {
    this.streaming = false;
    this.frameHandler = null;
    await this.send("Page.stopScreencast", {}, 5_000).catch(() => undefined);
  }

  /** One-shot PNG frame (used by tests and manual captures). */
  async screenshot(maxWidth = 900): Promise<Uint8Array | null> {
    const { width, height } = await this.viewport();
    const scale = Math.max(0.12, Math.min(1, maxWidth / width));
    const result = (await this.send(
      "Page.captureScreenshot",
      {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: false,
        clip: { x: 0, y: 0, width, height, scale },
      },
      25_000,
    )) as { data?: string };
    if (!result.data) return null;
    return new Uint8Array(Buffer.from(result.data, "base64"));
  }

  async navigate(url: string): Promise<void> {
    const target = /^[a-z]+:\/\//i.test(url) ? url : `https://${url}`;
    await this.send("Page.navigate", { url: target }, 25_000);
    this.updateInfo({ url: target, loading: true });
  }

  async reload(): Promise<void> {
    await this.send("Page.reload", {}, 15_000);
    this.updateInfo({ loading: true });
  }

  async back(): Promise<void> {
    await this.send("Runtime.evaluate", { expression: "history.back()" }, 6_000).catch(() => undefined);
  }

  async forward(): Promise<void> {
    await this.send("Runtime.evaluate", { expression: "history.forward()" }, 6_000).catch(() => undefined);
  }

  /** Click at a 0..1 position inside the rendered page. */
  async click(rx: number, ry: number, button: "left" | "right" = "left"): Promise<void> {
    const { width, height } = await this.viewport();
    const x = Math.max(0, Math.min(width - 1, rx * width));
    const y = Math.max(0, Math.min(height - 1, ry * height));
    const buttons = button === "left" ? 1 : 2;
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      buttons,
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      buttons: 0,
      clickCount: 1,
    });
  }

  /** Scroll the page under a 0..1 position (positive delta scrolls down). */
  async scroll(rx: number, ry: number, deltaY: number): Promise<void> {
    const { width, height } = await this.viewport();
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Math.max(0, Math.min(width - 1, rx * width)),
      y: Math.max(0, Math.min(height - 1, ry * height)),
      deltaX: 0,
      deltaY,
      buttons: 0,
    });
  }

  async typeText(text: string): Promise<void> {
    if (!text) return;
    await this.send("Input.insertText", { text }, 8_000);
  }

  async press(name: string, modifiers: { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean } = {}): Promise<boolean> {
    const spec = KEYS[name.toLowerCase()];
    if (!spec) return false;
    let mask = 0;
    if (modifiers.alt) mask |= MODIFIER.alt;
    if (modifiers.ctrl) mask |= MODIFIER.ctrl;
    if (modifiers.shift) mask |= MODIFIER.shift;
    if (modifiers.meta) mask |= MODIFIER.meta;
    const base = { key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode, modifiers: mask };
    await this.send("Input.dispatchKeyEvent", { type: spec.text ? "keyDown" : "rawKeyDown", ...base, text: spec.text });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    return true;
  }

  /**
   * Leave the page as it was: drop the forced grid CSS and the pane-sized
   * viewport, so a tab we stop painting behaves normally for the agent again.
   */
  async detach(): Promise<void> {
    await this.stopFrames().catch(() => undefined);
    await this.clearGrid().catch(() => undefined);
    await this.send("Emulation.clearDeviceMetricsOverride", {}, 2_000).catch(() => undefined);
    this.close();
  }

  close(): void {
    this.closed = true;
    this.streaming = false;
    this.frameHandler = null;
    void this.send("Emulation.clearDeviceMetricsOverride", {}, 3_000).catch(() => undefined);
    if (this.infoTimer) clearTimeout(this.infoTimer);
    try {
      this.socket?.close();
    } catch {
      // already closed
    }
    this.socket = null;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get endpoint(): string {
    return this.cdpHttp;
  }
}
