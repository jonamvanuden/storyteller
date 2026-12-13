import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { stuckOn, type Review } from "../src/directors/continuity-supervisor.js";
import { analyzeStory, castable } from "../src/directors/story-analyst.js";
import { masterPortraitPrompt } from "../src/prompts.js";
import type { ReferenceReport } from "../src/directors/reference-check.js";
import { BIBLE, SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const rev = (issues: string[], pass = false): Review => ({ score: pass ? 9 : 5, issues, notes: "", fix: "", hard: [], pass });

describe("stop redrawing when the same problem keeps coming back", () => {
  it("is stuck when one problem shows up in each of the last 3 failed reviews", () => {
    // the Narrator from the 3:07 run: blood (wrong_character) every time, other issues coming and going
    expect(stuckOn([rev(["wrong_character", "style_mismatch"]), rev(["wrong_character", "style_mismatch"]), rev(["wrong_character", "anatomy"])])).toEqual(["wrong_character"]);
    // the Silhouetted Figure: style_mismatch in all three
    expect(stuckOn([rev(["wrong_character", "style_mismatch", "anatomy"]), rev(["style_mismatch"]), rev(["wrong_character", "style_mismatch", "anatomy"])])).toEqual(["style_mismatch"]);
  });
  it("keeps trying while the problems change, or before 3 tries", () => {
    expect(stuckOn([rev(["multi_panel"]), rev(["style_mismatch"]), rev(["anatomy"])])).toEqual([]);
    expect(stuckOn([rev(["wrong_character"]), rev(["wrong_character"])])).toEqual([]);
    expect(stuckOn([rev(["anatomy"]), rev(["anatomy"]), rev([], true)])).toEqual([]);
  });

  it("a portrait with the same problem 3 times stops at 3 draws, not 8", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-stuck-"));
    const blood = { score: 6, issues: ["wrong_character"], fix: "No blood." };
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { "portrait:daniel": [blood, blood, blood, blood, blood, blood, blood, blood] } });
    const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qaRetries: 7 };
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "cast" });
    expect(calls.refChecks.filter((k) => k === "portrait:daniel")).toHaveLength(3);
    const report = JSON.parse(readFileSync(path.join(dir, "characters/daniel/.qa/master.json"), "utf8")) as ReferenceReport;
    expect(report.attempts).toHaveLength(3);
    expect(logs.some((l) => l.includes("⚠ portrait Daniel: wrong_character 3 times in a row"))).toBe(true);
  });
});

describe("portraits are drawn clean", () => {
  const daniel = BIBLE.characters[0]!;
  it("asks for a clean, unhurt character so a horror style can't add blood to the reference", () => {
    const style = { name: "S", promptPrefix: "psychological horror style, gritty", colorMode: "monochrome", lineWork: "ink", shading: "", lighting: "", avoid: "" } as any;
    expect(masterPortraitPrompt(style, { ...daniel, appearance: "tired eyes, messy hair" })).toMatch(/Clean and unhurt/);
    // unless the character's own look has wounds or scars
    expect(masterPortraitPrompt(style, daniel)).not.toMatch(/Clean and unhurt/); // "scar above left eyebrow"
    expect(masterPortraitPrompt(style, { ...daniel, appearance: "bandaged arm, bruised cheek" })).not.toMatch(/Clean and unhurt/);
  });
});

describe("no portraits for presences without a fixed look", () => {
  const base = { id: "x", role: "", age: 30, personality: "", outfit: "" };
  it("silhouettes, shadows and unseen voices are not cast; real people (stubble included) are", () => {
    expect(castable({ ...base, name: "Silhouetted Figure", appearance: "Shadowy, indistinct humanoid form, featureless" } as any)).toBe(false);
    expect(castable({ ...base, name: "The Whisperer", role: "disembodied voice on the monitor", appearance: "never seen" } as any)).toBe(false);
    expect(castable({ ...base, name: "Narrator", appearance: "tired eyes with dark circles, five o'clock shadow, unkempt hair" } as any)).toBe(true);
    expect(castable({ ...base, name: "Ghost girl", appearance: "translucent pale girl, long wet black hair, white dress" } as any)).toBe(true);
  });
  it("the story analyst drops them from the cast and says so", async () => {
    const figure = { ...base, id: "figure", name: "Silhouetted Figure", role: "supernatural presence", appearance: "shadowy, featureless form" };
    const di = { chatJSON: async () => ({ ...BIBLE, characters: [...BIBLE.characters, figure] }) } as any;
    const { bible, uncast } = await analyzeStory(di, "x");
    expect(bible.characters.map((c) => c.id)).toEqual(["daniel", "father"]);
    expect(uncast.map((c) => c.name)).toEqual(["Silhouetted Figure"]);
  });
});
