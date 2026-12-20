/** @jsxImportSource @opentui/react */
import { useEffect, useRef, useState } from "react";
import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import { RGBA, StyledText, TextAttributes } from "@opentui/core";
import { colors, shortPath } from "./theme";
import {
  BrowserSession,
  type BrowserGrid,
  type BrowserPageInfo,
  type BrowserTargetInfo,
  type BrowserText,
  type PaneCells,
} from "./browser";

/** Coalesce screencast frames so the terminal repaints at a readable rate. */
const FRAME_INTERVAL_MS = 220;

/**
 * `browse` is the Browsh-style view: the page's real characters snapped onto the
 * cell grid, so layout and colours survive but the text stays sharp. `text`
 * reflows the page into one readable column, `image` streams raw pixels.
 */
export type BrowserMode = "browse" | "image" | "text";

const colorCache = new Map<string, RGBA>();
function color(hex: string): RGBA {
  let parsed = colorCache.get(hex);
  if (!parsed) {
    try {
      parsed = RGBA.fromHex(hex);
    } catch {
      parsed = RGBA.fromInts(255, 255, 255, 255);
    }
    colorCache.set(hex, parsed);
  }
  return parsed;
}

/** Pack one grid row into a single styled text node (one span per colour run). */
function rowText(runs: BrowserGrid["lines"][number]): StyledText {
  return new StyledText(
    runs.map((run) => ({
      __isChunk: true as const,
      text: run.text,
      fg: color(run.fg),
      bg: color(run.bg),
      attributes: run.underline ? TextAttributes.UNDERLINE : 0,
    })),
  );
}

/**
 * One tab is painted at a time. A browser task opens, switches and closes tabs,
 * so the pane's tab goes hidden and the pane would keep showing an empty page
 * (the "blank white page"). Re-attach as soon as the browser moves on.
 */
async function activePageMoved(cdp: string, session: BrowserSession): Promise<boolean> {
  const meta = session.gridMeta;
  // Our tab is the visible one and it has something on it: stay put.
  if (meta && meta.visible && meta.glyphs > 0) return false;
  let target: BrowserTargetInfo | null = null;
  try {
    target = await BrowserSession.pickTarget(cdp, 2_500);
  } catch {
    return false;
  }
  if (!target || !target.id || target.id === session.targetId) return false;
  if (target.score <= 0) return false;
  // Move to the tab the browser shows now, or — if ours is hidden and draws
  // nothing at all — to any tab that actually has a page on it.
  if (target.visible) return true;
  return !meta?.visible && (meta?.glyphs ?? 0) === 0;
}

function relativePosition(event: TuiMouseEvent): { rx: number; ry: number } | null {
  // currentTarget is the box with the handler; target may be the image inside it.
  const target = event.currentTarget ?? event.target;
  if (!target) return null;
  const width = target.width || 1;
  const height = target.height || 1;
  const rx = (event.x - target.x) / width;
  const ry = (event.y - target.y) / height;
  if (rx < 0 || rx > 1.02 || ry < 0 || ry > 1.02) return null;
  return { rx: Math.max(0, Math.min(1, rx)), ry: Math.max(0, Math.min(1, ry)) };
}

/**
 * The agent's browser, on the right of the chat.
 *
 * `image` mode streams DevTools screencast frames and is only worth using on a
 * terminal that can paint real pixels. `text` mode renders the page's readable
 * body plus numbered form fields, which is what makes signing in possible on a
 * block-only terminal: alt+N focuses a field, then you just type.
 *
 * The DevTools connection lives here so frames never re-render the chat; the
 * parent only receives the session handle for keystrokes.
 */
export function BrowserPane({
  cdp,
  sessionRef,
  focused,
  width,
  cells,
  mode,
  attached,
  natural,
  cut,
  onFocus,
  onWheel,
  onCut,
  onRestore,
}: {
  cdp: string | null;
  sessionRef: { current: BrowserSession | null };
  focused: boolean;
  width: number | `${number}%`;
  cells: PaneCells;
  mode: BrowserMode;
  /** The bridge borrowed the user's own Chrome instead of the pane's browser. */
  attached: boolean;
  /** Leave the page at the browser's real window size (no grid resize). */
  natural: boolean;
  /** Collapsed to a one-line strip: the browser keeps running. */
  cut: boolean;
  onFocus: () => void;
  onWheel: (rx: number, ry: number, delta: number) => void;
  onCut: () => void;
  onRestore: () => void;
}) {
  const [frame, setFrame] = useState<Uint8Array | null>(null);
  const [page, setPage] = useState<BrowserText | null>(null);
  const [grid, setGrid] = useState<BrowserGrid | null>(null);
  const [info, setInfo] = useState<BrowserPageInfo>({ url: "", title: "", loading: false });
  const [error, setError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const cellsRef = useRef(cells);
  cellsRef.current = cells;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  const appliedCharW = useRef(0);

  const frameSlot = useRef<{ pending: Uint8Array | null; timer: ReturnType<typeof setTimeout> | null; last: number }>({
    pending: null,
    timer: null,
    last: 0,
  });
  const pushFrame = (incoming: Uint8Array) => {
    const slot = frameSlot.current;
    slot.pending = incoming;
    if (slot.timer) return;
    const wait = Math.max(0, FRAME_INTERVAL_MS - (Date.now() - slot.last));
    slot.timer = setTimeout(() => {
      slot.timer = null;
      if (!slot.pending) return;
      const next = slot.pending;
      slot.pending = null;
      slot.last = Date.now();
      setImageError(null);
      setFrame(next);
    }, wait);
  };
  const pushFrameRef = useRef(pushFrame);
  pushFrameRef.current = pushFrame;

  // Attach (and re-attach after the agent's Chrome restarts or swaps tabs).
  useEffect(() => {
    if (!cdp) {
      setFrame(null);
      setPage(null);
      setError("no browser yet — /agent-browser to start one");
      return;
    }
    let cancelled = false;
    let session: BrowserSession | null = null;

    void (async () => {
      while (!cancelled) {
        try {
          session = await BrowserSession.attach(cdp);
          if (cancelled) {
            session.close();
            return;
          }
          let dropped = false;
          session.onChange = (next) => {
            if (!cancelled) setInfo(next);
          };
          session.onGone = () => {
            dropped = true;
          };
          sessionRef.current = session;
          setError(null);
          setInfo(session.info);
          if (modeRef.current === "browse") await session.configureGrid(cellsRef.current, 9, 20, naturalRef.current);
          else await session.configure(cellsRef.current, modeRef.current === "image");
          if (modeRef.current === "image") await session.startFrames((next) => pushFrameRef.current(next));
          let lastFollow = Date.now();
          while (!cancelled && !dropped) {
            if (Date.now() - lastFollow > 2_500) {
              lastFollow = Date.now();
              if (await activePageMoved(cdp, session)) {
                // Give the tab we were painting its own styling back before
                // moving on to the one the agent is using now.
                await session.detach().catch(() => undefined);
                dropped = true;
                break;
              }
            }
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
          session.close();
          if (sessionRef.current === session) sessionRef.current = null;
          session = null;
          if (!cancelled) setError("reconnecting to the browser…");
        } catch (err) {
          if (session) {
            session.close();
            if (sessionRef.current === session) sessionRef.current = null;
            session = null;
          }
          if (!cancelled) setError((err as Error).message);
        }
        if (!cancelled) await new Promise((resolve) => setTimeout(resolve, 1_500));
      }
    })();

    return () => {
      cancelled = true;
      const slot = frameSlot.current;
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = null;
      slot.pending = null;
      if (sessionRef.current === session) sessionRef.current = null;
      // Leave the page as it was: the forced grid CSS and viewport are only ours.
      if (session) void session.detach().catch(() => undefined);
      setFrame(null);
      setPage(null);
    };
  }, [cdp, sessionRef]);

  // Resize: reshape the page instead of stretching a stale screenshot.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (mode === "browse") {
      void session.configureGrid(cells, appliedCharW.current || 9, 20, natural).catch(() => undefined);
      return;
    }
    void session.clearGrid().catch(() => undefined);
    void session.configure(cells, mode === "image").catch(() => undefined);
  }, [cells.cols, cells.rows, mode, natural, sessionRef]); // eslint-disable-line react-hooks/exhaustive-deps

  // The page reports its real monospace advance; a non-9px advance needs one
  // re-shape so one character still equals one terminal column.
  useEffect(() => {
    const session = sessionRef.current;
    const charW = grid?.charW ?? 0;
    if (!session || mode !== "browse" || natural || charW <= 0) return;
    if (Math.abs(charW - (appliedCharW.current || 9)) < 0.2) return;
    appliedCharW.current = charW;
    void session.configureGrid(cells, charW, grid?.cellH ?? 20).catch(() => undefined);
  }, [grid?.charW, grid?.cellH, mode, sessionRef]); // eslint-disable-line react-hooks/exhaustive-deps

  // Screen mode: chrome pushes a frame whenever the page changes.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (mode === "image") {
      void session.startFrames((next) => pushFrameRef.current(next)).catch(() => undefined);
    } else {
      void session.stopFrames().catch(() => undefined);
    }
  }, [mode, sessionRef]);

  // Browse mode: poll the page grid (colours + layout) a little under once a second.
  useEffect(() => {
    if (mode !== "browse") {
      setGrid(null);
      return;
    }
    let cancelled = false;
    let lastSeen = "";
    const tick = async () => {
      const session = sessionRef.current;
      if (!session) return;
      // Natural mode: the page was not resized, so map it onto the pane cells.
      const data = await session.pageGrid(naturalRef.current ? cellsRef.current : null);
      if (!data) return;
      const key = JSON.stringify(data);
      if (key === lastSeen) return;
      lastSeen = key;
      if (!cancelled) setGrid(data);
    };
    void tick();
    // Snappier repaint than the old one-second poll; the listener skips work
    // when the page is hidden and drops unchanged frames.
    const timer = setInterval(() => void tick(), 600);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [mode, cdp, sessionRef]);

  // Text mode: poll the readable page so field values and errors stay current.
  useEffect(() => {
    if (mode !== "text") {
      setPage(null);
      return;
    }
    let cancelled = false;
    let lastSeen = "";
    const tick = async () => {
      const session = sessionRef.current;
      if (!session) return;
      const data = await session.pageText();
      if (!data) return;
      const key = JSON.stringify(data);
      if (key === lastSeen) return;
      lastSeen = key;
      if (!cancelled) setPage(data);
    };
    void tick();
    const timer = setInterval(() => void tick(), 900);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [mode, cdp, sessionRef]);

  const address = info.url && info.url !== "about:blank" ? shortPath(info.url, 72) : "about:blank";
  const fields = page?.fields ?? [];
  const hasFields = fields.length > 0;

  const handleMouseDown = (event: TuiMouseEvent) => {
    // Text mode reflows the page, so a pixel click has nowhere to land; the
    // numbered fields are the way to interact there.
    if (mode === "text") {
      onFocus();
      return;
    }
    const at = relativePosition(event);
    if (!at) return;
    event.preventDefault();
    event.stopPropagation();
    onFocus();
    const session = sessionRef.current;
    if (!session) return;
    void session
      .click(at.rx, at.ry, event.button === 2 ? "right" : "left")
      .then(() => session.refreshInfo())
      .catch(() => undefined);
  };

  // Cut: the pane folds into a small strip so the chat gets the screen back,
  // while the browser keeps running (the agent and its logins stay untouched).
  if (cut) {
    return (
      <box
        style={{
          width: 24,
          flexShrink: 0,
          flexDirection: "column",
          border: true,
          borderColor: colors.border,
          backgroundColor: colors.surface,
        }}
        onMouseDown={(event: TuiMouseEvent) => {
          event.preventDefault();
          event.stopPropagation();
          onRestore();
        }}
      >
        <text content="▣ browser" fg={colors.orange} style={{ flexShrink: 0 }} />
        <text content={info.loading ? "running…" : "cut"} fg={colors.faint} style={{ flexShrink: 0 }} />
        <text content={"click to\nrestore"} fg={colors.dim} wrapMode="word" style={{ flexShrink: 0 }} />
      </box>
    );
  }

  return (
    <box
      style={{
        width,
        flexShrink: 0,
        flexDirection: "column",
        border: true,
        borderColor: focused ? colors.orange : colors.border,
        backgroundColor: colors.surface,
      }}
    >
      <box
        style={{
          flexDirection: "row",
          paddingLeft: 1,
          paddingRight: 1,
          backgroundColor: colors.surfaceAlt,
          flexShrink: 0,
        }}
      >
        <text content={focused ? "◉ " : "○ "} fg={focused ? colors.orange : colors.dim} style={{ flexShrink: 0 }} />
        <text
          content={info.loading ? "browser · loading" : `browser · ${mode}`}
          fg={focused ? colors.orange : colors.dim}
          style={{ flexShrink: 0 }}
        />
        <text
          content={attached ? (natural ? " · your chrome" : " · your chrome (fit)") : " · agent chrome"}
          fg={colors.faint}
          style={{ flexShrink: 0 }}
        />
        <text content={`  ${address}`} fg={colors.cyan} wrapMode="none" style={{ flexShrink: 1 }} />
        <box
          style={{ flexShrink: 0, paddingLeft: 1 }}
          onMouseDown={(event: TuiMouseEvent) => {
            event.preventDefault();
            event.stopPropagation();
            onCut();
          }}
        >
          <text content="✂ cut" fg={colors.dim} />
        </box>
      </box>

      <box
        style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, flexDirection: "column" }}
        onMouseDown={handleMouseDown}
        onMouseScroll={(event: TuiMouseEvent) => {
          if (mode === "text") return;
          const at = relativePosition(event);
          if (!at) return;
          event.preventDefault();
          onWheel(at.rx, at.ry, event.scroll?.direction === "up" ? -320 : 320);
        }}
      >
        {mode === "browse" ? (
          <box style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, flexDirection: "column", backgroundColor: colors.surface }}>
            {grid?.blocked ? (
              <text
                content="⚠ this site is blocking the automated browser · /agent-browser reload, or open the site directly"
                fg={colors.orange}
                wrapMode="word"
                style={{ flexShrink: 0 }}
              />
            ) : null}
            {grid && grid.glyphs > 0 ? (
              grid.lines.map((runs, index) => (
                <text key={`row-${index}`} content={rowText(runs)} wrapMode="none" style={{ flexShrink: 0 }} />
              ))
            ) : (
              <text
                content={
                  error
                    ? `◌ ${error}`
                    : grid && grid.readyState !== "loading"
                      ? "◌ nothing to paint — this tab is empty or draws with images"
                      : "◌ painting the page…"
                }
                fg={error ? colors.red : colors.dim}
                wrapMode="word"
              />
            )}
          </box>
        ) : mode === "text" ? (
          <scrollbox style={{ flexGrow: 1, flexShrink: 1, minHeight: 0 }} focused={false} stickyScroll stickyStart="top">
            <box style={{ flexDirection: "column", paddingLeft: 1, paddingRight: 1 }}>
              {hasFields ? (
                <box style={{ flexDirection: "column", marginBottom: 1 }}>
                  <text content="form fields · alt+N to focus · tab next · enter submit" fg={colors.faint} />
                  {fields.map((field) => (
                    <text
                      key={`f-${field.index}-${field.label}`}
                      content={`${field.focused ? "▸" : " "} ${field.index}. ${field.tag}${field.type ? `:${field.type}` : ""}  ${field.label}${field.value ? ` = ${field.value}` : ""}`}
                      fg={field.focused ? colors.orange : colors.text}
                    />
                  ))}
                </box>
              ) : null}
              {error
                ? error.split("\n").map((line, index) => (
                    <text key={`e-${index}`} content={line || " "} fg={colors.red} wrapMode="word" />
                  ))
                : (page?.lines?.length ?? 0) > 0
                  ? page!.lines.map((line, index) => (
                      <text
                        key={`l-${index}`}
                        content={line.kind === "link" ? `→ ${line.text}` : line.text}
                        fg={line.kind === "heading" ? colors.orange : line.kind === "link" ? colors.cyan : colors.text}
                        wrapMode="word"
                      />
                    ))
                  : (page?.text ?? "reading the page…").split("\n").map((line, index) => (
                      <text
                        key={`t-${index}-${line.slice(0, 10)}`}
                        content={line || " "}
                        fg={colors.text}
                        wrapMode="word"
                      />
                    ))}
            </box>
          </scrollbox>
        ) : (
          <box style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, alignItems: "center", justifyContent: "center" }}>
            {frame && !imageError ? (
              <image
                source={frame}
                fit="fit"
                style={{ flexGrow: 1, alignSelf: "stretch" }}
                onLoad={() => setImageError(null)}
                onError={(err: unknown) => setImageError(err instanceof Error ? err.message : String(err))}
              />
            ) : (
              <text
                content={
                  error
                    ? `◌ ${error}`
                    : imageError
                      ? `◌ this terminal cannot draw images: ${imageError}`
                      : "◌ waiting for the browser…"
                }
                fg={error ? colors.red : colors.dim}
                wrapMode="word"
              />
            )}
          </box>
        )}
      </box>

      <box style={{ flexDirection: "row", paddingLeft: 1, paddingRight: 1, flexShrink: 0 }}>
        <text
          content={
            focused
              ? `typing → browser${hasFields ? " · alt+N field" : ""} · esc back · ctrl+o switch`
              : mode === "browse"
                ? `${info.title ? shortPath(info.title, 28) : "browse"} · ctrl+o type · ✂ cut`
                : mode === "text"
                  ? "ctrl+o to type in the page · alt+N selects a field"
                  : info.title
                    ? shortPath(info.title, 48)
                    : "click the page to sign in · ctrl+o switch"
          }
          fg={focused ? colors.dim : colors.faint}
          wrapMode="none"
        />
      </box>
    </box>
  );
}
