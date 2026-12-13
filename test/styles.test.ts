import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { DeepInfra } from "../src/providers/deepinfra.js";
import { directArt } from "../src/directors/art-director.js";
import { dynamize } from "../src/directors/film-editor.js";
import { ART_STYLES } from "../src/styles.js";
import { Production } from "../src/pipeline.js";
import { StoryBibleSchema, StoryboardSchema, StyleSchema } from "../src/types.js";
import { BIBLE, BOARD, SCRIPT, STYLE, fakeDeepInfra } from "./fake-deepinfra.js";

const bible = StoryBibleSchema.parse(BIBLE);

describe("art styles", () => {
  it("every style is complete", () => {
    expect(Object.keys(ART_STYLES)).toEqual(["manga", "stick", "comic", "anime", "storybook", "noir", "pixel", "custom"]);
    for (const a of Object.values(ART_STYLES)) {
      expect(a.label && a.description && a.medium && a.direction && a.qaRule).toBeTruthy();
      expect(a.colorModes.length).toBeGreaterThan(0);
    }
  });

  it("art director enforces the chosen style's lead and colour modes", async () => {
    const { fetchImpl } = fakeDeepInfra(); // returns a manga style with an accent colour
    const di = new DeepInfra(loadConfig({ apiKey: "t" }), fetchImpl);
    const stick = await directArt(di, bible, null, "stick");
    expect(stick.artStyle).toBe("stick");
    expect(stick.promptPrefix.startsWith("simple stick figure drawing")).toBe(true);
    expect(stick.avoid).toMatch(/realistic anatomy/);
    const anime = await directArt(di, bible, null, "anime");
    expect(anime.colorMode).toBe("color"); // monochrome+accent not allowed for anime
    const custom = await directArt(di, bible, "claymation with soft studio light", "custom");
    expect(custom.promptPrefix.startsWith("claymation with soft studio light")).toBe(true);
  });

  it("editor adds texture that fits the style", () => {
    const board = StoryboardSchema.parse(BOARD).shots;
    const fx = (artStyle: string, colorMode = "monochrome") =>
      dynamize(board, { bible, style: StyleSchema.parse({ ...STYLE, colorMode, artStyle }) }).flatMap((s) => s.effects);
    expect(fx("manga")).toContain("halftone");
    expect(fx("stick")).not.toContain("halftone");
    expect(fx("stick")).not.toContain("grain");
    expect(fx("pixel")).not.toContain("grain");
    expect(fx("noir")).toContain("grain");
    expect(fx("noir")).not.toContain("halftone");
    expect(fx("comic", "color")).toContain("halftone");
    expect(fx("anime", "color")).not.toContain("halftone");
  });
});

describe("verbose logging", () => {
  it("logs every API call with model and timing, step summaries and a final report", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-log-"));
    const { fetchImpl } = fakeDeepInfra();
    const cfg = { apiKey: "t", qa: true, qaRetries: 0, engine: "ffmpeg" as const, musicMode: "none" as const, pacing: "fast" as const, artStyle: "stick" };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    await prod.run({ to: "timeline" });
    const text = logs.join("\n");
    expect(text).toMatch(/🎬 .* · art style Stick figures · quality medium/);
    expect(text).toMatch(/▶ \[1\/10\] analyze: reading the script/);
    expect(text).toMatch(/🧠 story analysis · Qwen3-235B-A22B-Instruct-2507 · .*s/);
    expect(text).toMatch(/👤 Daniel \(protagonist, 34\)/);
    expect(text).toMatch(/🖼 portrait Daniel · FLUX-1-dev · 1024x1024/);
    expect(text).toMatch(/🎨 shot_003 sheet \(Daniel\) · FLUX.1-Kontext-dev/);
    expect(text).toMatch(/👁 art check shot_00\d · Qwen3-VL-30B/);
    expect(text).toMatch(/✓ shot_00\d: art check passed \(9\/10\)/);
    expect(text).toMatch(/#001 · beat +establishing · slowPushIn/);
    expect(text).toMatch(/🎙 shot_001 · Kokoro-82M/);
    expect(text).toMatch(/0:00\.0 #001 .*→/);
    expect(text).toMatch(/✓ \[8\/10\] timeline done in/);
    // 6 panel checks + 4 reference checks (2 portraits, 2 backgrounds)
    expect(text).toMatch(/📊 🧠 3 llm · 👁 10 vision · 🖼 \d+ image · 🎨 \d+ edit · 🎙 5 voice/);
    expect(prod.stats.calls.voice).toBe(5);
    expect(JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")).artStyle).toBe("stick");
  }, 120_000);
});
