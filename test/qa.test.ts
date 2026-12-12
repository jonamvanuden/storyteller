import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { nextMode, type QAReport } from "../src/directors/continuity-supervisor.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qaRetries: 2, pacing: "fast" as const };

describe("nextMode", () => {
  it("picks a strategy from the problem", () => {
    expect(nextMode("sheet", ["multi_panel"], true)).toBe("single-ref");
    expect(nextMode("sheet", ["duplicate_character"], true)).toBe("single-ref");
    expect(nextMode("text", ["multi_panel"], false)).toBe("text");
    expect(nextMode("text", ["style_mismatch"], false)).toBe("style-ref");
    expect(nextMode("sheet", ["photorealistic"], true)).toBe("style-ref");
    expect(nextMode("sheet", ["anatomy"], true)).toBe("sheet");
  });
});

describe("continuity supervisor", () => {
  it("detects off panels, rewrites the prompt, redraws with a better strategy, keeps the best", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-qa-"));
    const { fetchImpl, calls } = fakeDeepInfra({
      reviews: {
        // Daniel shot comes back as a comic page → single-ref redraw passes
        shot_003: [{ score: 4, issues: ["multi_panel"], fix: "One full-bleed image of Daniel only." }],
        // old-man-style problem: no characters, wrong style three times, 2nd is least bad
        shot_002: [
          { score: 3, issues: ["style_mismatch"], fix: "Flat black ink with grey screentones like the references." },
          { score: 6, issues: ["style_mismatch"], fix: "Thicker ink outlines." },
          { score: 4, issues: ["style mismatch"] },
        ],
      },
    });
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    await prod.run({ to: "panels" });

    // 6 shots reviewed once + 1 redraw for shot_003 + 2 redraws for shot_002
    expect(calls.vision).toHaveLength(6 + 1 + 2);
    expect(calls.vision.every((v) => v.model === "Qwen/Qwen3-VL-30B-A3B-Instruct")).toBe(true); // medium preset
    expect(calls.vision.find((v) => v.shot === "shot_003")!.images).toBeGreaterThanOrEqual(2); // ref(s) + candidate

    const r3 = JSON.parse(readFileSync(path.join(dir, "shots/.qa/shot_003.json"), "utf8")) as QAReport;
    expect(r3.passed).toBe(true);
    expect(r3.attempts.map((a) => a.mode)).toEqual(["sheet", "single-ref"]);
    expect(r3.attempts[1]!.fix).toContain("One full-bleed image of Daniel only.");

    const r2 = JSON.parse(readFileSync(path.join(dir, "shots/.qa/shot_002.json"), "utf8")) as QAReport;
    expect(r2.passed).toBe(false);
    expect(r2.attempts.map((a) => a.mode)).toEqual(["text", "style-ref", "style-ref"]);
    expect(r2.chosen).toBe(2);
    expect(r2.attempts[2]!.review!.hard).toEqual(["style_mismatch"]); // "style mismatch" normalised
    expect(readFileSync(path.join(dir, "shots/shot_002.png")).equals(readFileSync(path.join(dir, "shots/.qa/shot_002-a2.png")))).toBe(true);

    // the reviewer's fix and the single-panel rule reach the next prompt
    const fixed = calls.prompts.filter((p) => p.prompt.includes("Flat black ink with grey screentones"));
    expect(fixed).toHaveLength(1);
    expect(fixed[0]!.kind).toBe("edit"); // style-ref redraw uses the style anchor
    expect(fixed[0]!.prompt).toMatch(/ONLY for its art style/);
    const panelPrompts = calls.prompts.filter((p) => !/Character reference portrait|Background art/.test(p.prompt));
    expect(panelPrompts).toHaveLength(6 + 1 + 2);
    expect(panelPrompts.every((p) => /single full-bleed/.test(p.prompt))).toBe(true);

    expect(logs.some((l) => l.includes("↻ shot_003: multi_panel"))).toBe(true);
    expect(logs.some((l) => l.includes("✓ shot_003: fixed on attempt 2"))).toBe(true);
    expect(logs.some((l) => l.includes("⚠ shot_002: still off after 3 attempts"))).toBe(true);

    // rejection counts
    expect(prod.stats.qa).toMatchObject({ panels: 6, passedFirst: 4, rejected: 4, redraws: 3, fixed: 1, belowStandard: ["shot_002"], reasons: { style_mismatch: 3, multi_panel: 1 } });
    expect(logs).toContain("  🔎 art check: 6 panels checked · 4 passed first time · 4 images rejected · 3 redraws · 1 fixed · 1 kept below standard (shot_002) · reasons: style_mismatch 3, multi_panel 1");
    expect(JSON.parse(readFileSync(path.join(dir, "shots/.qa/summary.json"), "utf8")).rejected).toBe(4);
  }, 120_000);

  it("never blocks the film when the vision model is unavailable", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-qa-down-"));
    const { fetchImpl, calls } = fakeDeepInfra({ visionDown: true });
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "panels" });
    for (let i = 1; i <= 6; i++) expect(existsSync(path.join(dir, `shots/shot_00${i}.png`))).toBe(true);
    expect(calls.gen + calls.edit).toBe(4 + 6); // no redraws
    expect(logs.filter((l) => l.includes("QA check unavailable"))).toHaveLength(6);
  }, 120_000);
});
