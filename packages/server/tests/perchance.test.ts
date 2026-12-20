import { describe, expect, test } from "bun:test";
import { inferStyle, repoStyleFor, resolveResolution, styledPrompt } from "../src/coding/perchance";
import { codingToolSpecs } from "../src/coding/tools";
import { formatElapsed, turnFooter } from "../src/coding/runtime";

describe("perchance styles", () => {
  test("explicit style wins and appends its recipe once", () => {
    const a = styledPrompt("a fox in snow", "3d");
    expect(a.styleName).toBe("3d");
    expect(a.prompt).toContain("a fox in snow, polished 3D render");
    const b = styledPrompt(a.prompt, "3d");
    expect(b.prompt).toBe(a.prompt);
  });

  test("style is inferred from prompt keywords", () => {
    expect(inferStyle("cute anime girl with a camera").name).toBe("anime");
    expect(inferStyle("minimal logo mark for a coffee brand").name).toBe("logo");
    expect(inferStyle("wide cinematic background of mountains").name).toBe("background");
    expect(inferStyle("a plain chair").name).toBe("none");
  });

  test("negative prompts merge with the style avoid-list", () => {
    const s = styledPrompt("anime portrait", undefined, "blurry faces");
    expect(s.negativePrompt).toContain("blurry faces");
    expect(s.negativePrompt).toContain("photorealistic");
  });

  test("shapes map to embed resolutions", () => {
    expect(resolveResolution("landscape")).toBe("768x512");
    expect(resolveResolution("portrait")).toBe("512x768");
    expect(resolveResolution("nonsense")).toBe("768x768");
  });
});

describe("vendored perchance-api styles", () => {
  test("my style names map to generator-page presets", () => {
    expect(repoStyleFor("anime")).toBe("Painted Anime Plus");
    expect(repoStyleFor("3d")).toBe("3D Disney Character");
    expect(repoStyleFor("logo")).toBe("Flat Style Logo");
    expect(repoStyleFor("photorealistic")).toBe("Realistic images");
    expect(repoStyleFor("unknown-style")).toBe("𝗡𝗼 𝘀𝘁𝘆𝗹𝗲");
  });
});

describe("generate_image registration", () => {
  test("tool is advertised; pure aliases stay hidden from specs", () => {
    const names = codingToolSpecs(false).map((s) => s.function.name);
    expect(names).toContain("generate_image");
    expect(names).not.toContain("find_files");
    expect(names).not.toContain("run_terminal_command");
    expect(names).not.toContain("think_deeply");
    expect(names).not.toContain("end_turn");
  });
});

describe("elapsed formatting", () => {
  test("seconds under a minute, m:ss after", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(42_000)).toBe("42s");
    expect(formatElapsed(65_000)).toBe("1m 05s");
    expect(formatElapsed(754_000)).toBe("12m 34s");
  });

  test("footer carries time, steps and tokens", () => {
    const f = turnFooter(65_000, 12, 400_000, 50_000);
    expect(f).toContain("1m 05s");
    expect(f).toContain("12 tool steps");
    expect(f).toContain("450.0k tokens");
    // Million-scale uses the same M format as the TUI (never "3425k").
    expect(turnFooter(65_000, 3, 3_400_000, 25_000)).toContain("~3.4M tokens");
  });
});
