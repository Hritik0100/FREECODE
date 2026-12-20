import { describe, expect, test } from "bun:test";
import { diffSummary, lineDiff } from "../src/coding/diff";

describe("lineDiff", () => {
  test("shows changed lines with context", () => {
    const before = ["a", "b", "c", "d", "e"].join("\n");
    const after = ["a", "b", "X", "d", "e"].join("\n");
    const diff = lineDiff("src/file.ts", before, after);
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
    expect(diff.truncated).toBe(false);
    expect(diff.lines.map((l) => `${l.type}:${l.text}`)).toEqual([
      "ctx:a",
      "ctx:b",
      "del:c",
      "add:X",
      "ctx:d",
      "ctx:e",
    ]);
  });

  test("new file is all additions", () => {
    const diff = lineDiff("new.ts", "", "hello\nworld");
    expect(diff.deletions).toBe(0);
    expect(diff.additions).toBe(2);
    expect(diff.lines.every((l) => l.type === "add")).toBe(true);
  });

  test("deleted file is all deletions", () => {
    const diff = lineDiff("gone.ts", "one\ntwo", "");
    expect(diff.additions).toBe(0);
    expect(diff.deletions).toBe(2);
  });

  test("caps output and flags truncation", () => {
    const before = Array.from({ length: 300 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 300 }, (_, i) => `new ${i}`).join("\n");
    const diff = lineDiff("big.ts", before, after);
    expect(diff.truncated).toBe(true);
    expect(diff.lines.length).toBeLessThanOrEqual(80);
    expect(diff.additions).toBe(300);
    expect(diff.deletions).toBe(300);
  });

  test("survives very large files without hanging", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
    const diff = lineDiff("huge.ts", big, big.replace("line 2500", "CHANGED"));
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
  });

  test("diffSummary formats counts", () => {
    const diff = lineDiff("f.ts", "a\nb", "a\nc\nd");
    expect(diffSummary(diff)).toBe("+2 -1");
  });
});
