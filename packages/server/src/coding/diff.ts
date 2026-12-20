export type DiffLine = { type: "add" | "del" | "ctx"; text: string; oldLine?: number; newLine?: number };

export type FileDiff = {
  path: string;
  additions: number;
  deletions: number;
  truncated: boolean;
  lines: DiffLine[];
};

const CONTEXT_LINES = 2;
const MAX_DIFF_LINES = 80;
const MAX_LCS_CELLS = 4_000_000;

type Op = { type: DiffLine["type"]; text: string; oldLine?: number; newLine?: number };

/** LCS-based ops for two line arrays (only called on the trimmed middle). */
function lcsOps(a: string[], b: string[]): Op[] {
  const rows = a.length;
  const cols = b.length;
  if (rows * cols > MAX_LCS_CELLS) {
    return [
      ...a.map((text): Op => ({ type: "del", text })),
      ...b.map((text): Op => ({ type: "add", text })),
    ];
  }
  const widths = cols + 1;
  const table = new Int32Array((rows + 1) * widths);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      table[i * widths + j] = a[i] === b[j]
        ? table[(i + 1) * widths + j + 1] + 1
        : Math.max(table[(i + 1) * widths + j], table[i * widths + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (a[i] === b[j]) {
      ops.push({ type: "ctx", text: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * widths + j] >= table[i * widths + j + 1]) {
      ops.push({ type: "del", text: a[i] });
      i++;
    } else {
      ops.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < rows) ops.push({ type: "del", text: a[i++] });
  while (j < cols) ops.push({ type: "add", text: b[j++] });
  return ops;
}

/**
 * Unified-style line diff for UI display: changed hunks with a couple of
 * context lines, capped at MAX_DIFF_LINES rendered lines. Very large changes
 * degrade to capped del/add blocks instead of an O(n*m) blowup.
 */
export function lineDiff(path: string, before: string | null, after: string | null): FileDiff {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = [
    ...a.slice(0, start).map((text): Op => ({ type: "ctx", text })),
    ...lcsOps(a.slice(start, endA), b.slice(start, endB)),
    ...a.slice(endA).map((text): Op => ({ type: "ctx", text })),
  ];
  const additions = ops.filter((o) => o.type === "add").length;
  const deletions = ops.filter((o) => o.type === "del").length;

  const include = new Array<boolean>(ops.length).fill(false);
  for (const [k, op] of ops.entries()) {
    if (op.type === "ctx") continue;
    for (let m = Math.max(0, k - CONTEXT_LINES); m <= Math.min(ops.length - 1, k + CONTEXT_LINES); m++) {
      include[m] = true;
    }
  }
  const selected = ops.filter((_, k) => include[k]);
  const truncated = selected.length > MAX_DIFF_LINES;

  // Assign 1-based line numbers over the FULL op stream (selection-safe).
  let oldNo = 1;
  let newNo = 1;
  for (const op of ops) {
    if (op.type === "ctx") {
      op.oldLine = oldNo++;
      op.newLine = newNo++;
    } else if (op.type === "del") {
      op.oldLine = oldNo++;
    } else {
      op.newLine = newNo++;
    }
  }

  return {
    path,
    additions,
    deletions,
    truncated,
    lines: selected.slice(0, MAX_DIFF_LINES).map((op) => ({ type: op.type, text: op.text, oldLine: op.oldLine, newLine: op.newLine })),
  };
}

/** Compact counts label like opencode: `+12 -3`. */
export function diffSummary(diff: FileDiff): string {
  return `+${diff.additions} -${diff.deletions}`;
}
