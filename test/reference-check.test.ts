import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { locationPrompt, masterPortraitPrompt, panelPrompt, withoutPanelWords } from "../src/prompts.js";
import type { ReferenceReport } from "../src/directors/reference-check.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qaRetries: 2, pacing: "fast" as const };

describe("prompts never name what they don't want (Klein has no negative prompt)", () => {
  it("cleans panel words out of the style text", () => {
    expect(withoutPanelWords("manga panel, dark seinen style, cinematic composition")).toBe("manga illustration, dark seinen style, cinematic composition");
    expect(withoutPanelWords("photorealism, 3d render, text, speech bubbles, watermark, multiple panels")).toBe("photorealism, 3d render, text, watermark");
    expect(withoutPanelWords("comic-page layout with gutters")).toBe("comic illustration layout with");
  });

  it("reference and panel prompts contain no panel / page-layout words", () => {
    const style = { name: "S", promptPrefix: "manga panel, dark seinen style", colorMode: "monochrome", lineWork: "ink", shading: "screentones", lighting: "", avoid: "photorealism, speech bubbles, multiple panels" } as any;
    const prompts = [
      masterPortraitPrompt(style, { id: "kai", name: "Kai", appearance: "messy brown hair", outfit: "hoodie" } as any),
      locationPrompt(style, { id: "room", name: "Bedroom", description: "small teen bedroom" } as any),
      panelPrompt(style, { id: "shot_001", shotType: "closeup", visual: "Kai at the mirror", effects: [], loop: "hook" } as any, [], undefined, "text"),
    ];
    for (const p of prompts) expect(p).not.toMatch(/\bpanels?\b|page layout|gutter|speech bubble|split screen/i);
    expect(prompts[1]).toMatch(/empty, deserted place/);
  });
});

describe("cast and world references get the art check too", () => {
  it("a background that comes out as a comic page is redrawn with the fix; the best one becomes the reference", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-ref-"));
    const { fetchImpl, calls } = fakeDeepInfra({
      reviews: { "location:automated_factory": [{ score: 3, issues: ["multi_panel", "text_artifacts"], fix: "One full-frame picture of the empty factory floor." }] },
    });
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    await prod.run({ to: "world" });

    expect(calls.refChecks.filter((k) => k.startsWith("portrait:")).length).toBeGreaterThan(0);
    expect(calls.refChecks.filter((k) => k === "location:automated_factory")).toHaveLength(2);
    const report = JSON.parse(readFileSync(path.join(dir, "locations/.qa/automated_factory.json"), "utf8")) as ReferenceReport;
    expect(report.passed).toBe(true);
    expect(report.chosen).toBe(2);
    expect(report.attempts[1]!.fix).toContain("One full-frame picture of the empty factory floor.");
    expect(readFileSync(path.join(dir, "locations/automated_factory.png")).equals(readFileSync(path.join(dir, "locations/.qa/automated_factory-a2.png")))).toBe(true);
    const redraw = calls.prompts.filter((p) => p.prompt.includes("One full-frame picture of the empty factory floor."));
    expect(redraw).toHaveLength(1);
    expect(redraw[0]!.prompt).toContain("Exactly ONE single full-frame picture");
    expect(logs.some((l) => l.includes("↻ background") && l.includes("multi_panel"))).toBe(true);
    expect(logs.some((l) => l.includes("✓ background") && l.includes("fixed on attempt 2"))).toBe(true);
  });

  it("with the art check off, references are drawn once and not checked", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-ref-off-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const off = { ...cfg, qa: false };
    await Production.create(dir, SCRIPT, off, fetchImpl);
    await new Production(dir, off, fetchImpl, () => {}).run({ to: "world" });
    expect(calls.refChecks).toHaveLength(0);
    expect(existsSync(path.join(dir, "locations/.qa"))).toBe(false);
  });
});
