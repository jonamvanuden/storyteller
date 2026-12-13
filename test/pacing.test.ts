import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { enforceBudget, shotBudget } from "../src/directors/pacing.js";
import { dynamize } from "../src/directors/film-editor.js";
import { Production } from "../src/pipeline.js";
import { ShotSchema, type Shot } from "../src/types.js";
import { normalizeText } from "../src/util.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const HEIST = `One of these four people is going to betray the others tonight. And it's the last one you'd suspect. Ten years ago, they robbed the Hoshino Bank and walked away with forty million yen. They swore one thing: never meet again. Ren was the planner. Silver glasses, a scar across his chin, and a secret he never told the others. Mika drove the car. Short red hair, hidden under a black cap. She was the only one who saw what happened in the vault. Old Taro cracked the safe with hands that never shook. Until that night. And Yuki, barely nineteen, kept watch from the rooftop. She swore she saw nothing. Then, last week, a letter arrived for each of them. Same handwriting. Same address. The abandoned train station at the edge of the city. But here's the thing. None of them sent it. They came one by one, through the rain, and stood under the broken clock. Nobody spoke. Because all four of them were thinking about the same thing: the fifth bag of money that disappeared that night. Ren remembered the alarms. The cash on the wet asphalt. And Taro, kneeling over something he wasn't supposed to find. Then footsteps. A fifth figure stepped out of the shadows. It was the detective who had chased them for ten years. And Yuki walked over and stood right beside him. "Hello, Dad," she said. But the detective wasn't looking at Yuki. He was looking at Mika. Because the letter in her pocket wasn't from him either.`;

/** What the LLM did before: one shot per sentence fragment plus silent beats → 31 shots. */
function thirtyOneShots(): Shot[] {
  const parts = HEIST.match(/[^.!?]+[.!?]+["”]?/g)!.map((x) => x.trim());
  const shots: Shot[] = [];
  parts.forEach((p, i) => {
    shots.push(ShotSchema.parse({ id: "x", narration: p, visual: `v${i}`, loop: i === 0 ? "hook" : i === parts.length - 1 ? "cliffhanger" : i % 3 === 0 ? "closeOpen" : "open" }));
    if (i % 6 === 5 && i < parts.length - 1) shots.push(ShotSchema.parse({ id: "x", narration: "", visual: `silent${i}`, loop: "beat" }));
  });
  return shots;
}

describe("shot budget", () => {
  it("normal ≈ 4.5 s per shot, fast ≈ 2.8, slow ≈ 7, max-shots caps", () => {
    const n = shotBudget(HEIST, "normal", null);
    const f = shotBudget(HEIST, "fast", null);
    const s = shotBudget(HEIST, "slow", null);
    expect(n.narrationSeconds).toBeGreaterThan(80);
    expect(n.target).toBeGreaterThanOrEqual(18);
    expect(n.target).toBeLessThanOrEqual(24);
    expect(f.target).toBeGreaterThan(n.target);
    expect(s.target).toBeLessThan(n.target);
    expect(shotBudget(HEIST, "normal", 12)).toMatchObject({ target: 12, max: 12 });
  });

  it("merges an over-cut storyboard down to budget, keeping hook, cliffhanger and every word", () => {
    const shots = thirtyOneShots();
    expect(shots.length).toBeGreaterThanOrEqual(31);
    const budget = shotBudget(HEIST, "normal", null);
    const out = enforceBudget(shots, budget);
    expect(out.length).toBeLessThanOrEqual(budget.max);
    expect(out[0]!.loop).toBe("hook");
    expect(out.at(-1)!.loop).toBe("cliffhanger");
    expect(out.filter((x) => !x.narration).length).toBeLessThanOrEqual(budget.silentMax);
    expect(normalizeText(out.map((x) => x.narration).join(" "))).toBe(normalizeText(shots.map((x) => x.narration).join(" ")));
    expect(out.map((x) => x.id)).toEqual(out.map((_, i) => `shot_${String(i + 1).padStart(3, "0")}`));
    expect(enforceBudget(shots, shotBudget(HEIST, "normal", 10)).length).toBeLessThanOrEqual(10);
  });
});

describe("loop treatment in the editor", () => {
  it("hooks grab, reveals pull back, cliffhangers creep in and hold", () => {
    const base = { narration: "x", visual: "v", camera: "static", transition: "cut" };
    const shots = [
      ShotSchema.parse({ ...base, id: "shot_001", loop: "hook", shotType: "closeup" }),
      ShotSchema.parse({ ...base, id: "shot_002", loop: "closeOpen", shotType: "medium" }),
      ShotSchema.parse({ ...base, id: "shot_003", loop: "close", shotType: "wide", camera: "panLeft" }),
      ShotSchema.parse({ ...base, id: "shot_004", loop: "cliffhanger", shotType: "medium", camera: "panRight", minDuration: 1 }),
    ];
    const out = dynamize(shots);
    expect(out[0]!.camera).toBe("crashZoom");
    expect(out[0]!.transition).toBe("cut"); // the film opens hard on the hook: no flash, no fade
    expect(out[1]!.camera).toBe("slowPullOut");
    expect(out[2]!.transition).toBe("flash");
    expect(out[3]!.camera).toBe("slowPushIn");
    expect(out[3]!.minDuration).toBeGreaterThanOrEqual(2.5);
    expect(out[3]!.effects).toContain("vignette");
  });
});

describe("retention rewrite", () => {
  it("rewrites into loop format, keeps the original, restores it when switched off", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-rewrite-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", qa: false, engine: "ffmpeg" as const, musicMode: "none" as const, retentionRewrite: true };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, () => {}).run({ to: "storyboard" });
    expect(calls.chat[0]).toBe("doctor");
    expect(readFileSync(path.join(dir, "script.txt"), "utf8")).toMatch(/^Watch closely\. In 2035/);
    expect(readFileSync(path.join(dir, "script.original.txt"), "utf8").trim()).toBe(SCRIPT);

    const off = { ...cfg, retentionRewrite: false };
    await new Production(dir, off, fetchImpl, () => {}).run({ from: "analyze", to: "analyze" });
    expect(readFileSync(path.join(dir, "script.txt"), "utf8").trim()).toBe(SCRIPT);
    expect(existsSync(path.join(dir, "script.original.txt"))).toBe(false);
  });
});
