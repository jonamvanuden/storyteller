import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { evaluatePanel, maxPanelAttempts, nextMode, planRepair, PANEL_QA_VERSION, type QAReport, type Attempt } from "../src/directors/continuity-supervisor.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qaRetries: 4, pacing: "fast" as const };
const criteria = { identity: 9, content: 9, style: 9, anatomy: 9, composition: 9, storytelling: 9 };
const raw = { score: 9, issues: [] as string[], notes: "", fix: "", redraw: "", criteria };
const report = (dir: string, id: string) => JSON.parse(readFileSync(path.join(dir, "shots/.qa/" + id + ".json"), "utf8")) as QAReport;
const panel = (dir: string, id: string) => path.join(dir, "shots/" + id + ".png");

describe("strict panel QA", () => {
  it("rejects every critical defect and a low dimension even with a high overall score", () => {
    expect(evaluatePanel(raw).pass).toBe(true);
    for (const issue of ["anatomy", "wrong_content", "text_artifacts", "style mismatch", "unexpected_issue"]) {
      expect(evaluatePanel({ ...raw, issues: [issue] }).pass).toBe(false);
    }
    expect(evaluatePanel({ ...raw, criteria: { ...criteria, identity: 8 } }).pass).toBe(false);
    expect(evaluatePanel({ ...raw, criteria: { ...criteria, content: 7 } }).pass).toBe(false);
    expect(evaluatePanel({ ...raw, score: 7 }).pass).toBe(false);
  });

  it("selects different strategies and does not stop at three identical defects", () => {
    expect(nextMode("sheet", ["multi_panel"], true)).toBe("single-ref");
    expect(nextMode("text", ["style_mismatch"], false)).toBe("style-ref");
    const a: Attempt = { attempt: 1, file: "x", mode: "sheet", strategy: "initial",
      review: evaluatePanel({ ...raw, score: 8, issues: ["anatomy"], fix: "Correct the hand." }) };
    expect(planRepair([a], true, false, false).strategy).toBe("repair");
    const b: Attempt = { ...a, review: evaluatePanel({ ...raw, issues: ["wrong_content"], redraw: "A simpler view of the same event." }) };
    expect(planRepair([b, b, b], true, false, false)).toMatchObject({ strategy: "reframe", visual: "A simpler view of the same event." });
    expect(planRepair([b, b, b], true, true, true).strategy).toBe("escalate");
  });

  it("actually edits a candidate, reframes after repeated failure, and publishes only passing panels", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-qa-"));
    const anatomy = { score: 8, issues: ["anatomy"], fix: "Correct the malformed hand." };
    const wrong = { score: 8, issues: ["wrong_content"], redraw: "A simple view of the original propaganda billboard." };
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: {
      shot_003: [anatomy],
      shot_002: [wrong, wrong, wrong, wrong],
    } });
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, () => {});
    await prod.run({ to: "panels" });
    const repaired = report(dir, "shot_003");
    expect(repaired.version).toBe(PANEL_QA_VERSION);
    expect(repaired.passed).toBe(true);
    expect(repaired.attempts.map((a) => a.strategy)).toEqual(["initial", "repair"]);
    expect(calls.prompts.some((p) => p.kind === "edit" && p.prompt.includes("Edit this existing panel"))).toBe(true);
    const reframed = report(dir, "shot_002");
    expect(reframed.passed).toBe(true);
    expect(reframed.attempts).toHaveLength(5);
    expect(reframed.attempts[3]!.strategy).toBe("reframe");
    expect(calls.prompts.some((p) => p.prompt.includes("A simple view of the original propaganda billboard."))).toBe(true);
    expect(readFileSync(panel(dir, "shot_002")).equals(readFileSync(path.join(dir, reframed.attempts[4]!.file)))).toBe(true);
    expect(existsSync(path.join(dir, "shots/.done"))).toBe(true);
  }, 120_000);

  it("automatically continues exhausted quality rounds without approval, keeping all attempt history", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-block-"));
    const wrong = { score: 9, issues: ["wrong_content"] };
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { shot_002: [wrong, wrong, wrong] } });
    const limited = { ...cfg, qaRetries: 2 };
    await Production.create(dir, SCRIPT, limited, fetchImpl);
    const prod = new Production(dir, limited, fetchImpl, () => {});
    await prod.run({ to: "panels" });
    const repaired = report(dir, "shot_002");
    expect(repaired.passed).toBe(true);
    expect(repaired.attempts.map((a) => a.attempt)).toEqual([1, 2, 3, 4]);
    expect(repaired.attempts[3]!.fix).toContain("New repair round");
    expect(repaired.chosen).toBe(4);
    expect(calls.vision.filter((v) => v.shot === "shot_002")).toHaveLength(4);
    expect(calls.vision.filter((v) => v.shot === "shot_003")).toHaveLength(1);
    expect(existsSync(panel(dir, "shot_003"))).toBe(true);
    expect(existsSync(path.join(dir, "shots/.done"))).toBe(true);
    const before = calls.vision.length;
    await prod.run({ to: "panels" });
    expect(calls.vision.length).toBe(before);
  }, 120_000);

  it("never redraws forever: after the attempt cap the best-scoring attempt goes into the film", async () => {
    expect(maxPanelAttempts({})).toBe(20); // default
    expect(maxPanelAttempts({ maxPanelAttempts: 5 })).toBe(5);
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-cap-"));
    const bad = (score: number) => ({ score, issues: ["anatomy"] });
    // never passes; attempt 2 is the best (8 - 2 for its issue)
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { shot_002: [bad(6), bad(8), bad(5), bad(7), bad(6), bad(9), bad(9), bad(9)] } });
    const capped = { ...cfg, qaRetries: 2, maxPanelAttempts: 5 };
    await Production.create(dir, SCRIPT, capped, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, capped, fetchImpl, (l) => logs.push(l)).run({ to: "panels" });
    const r = report(dir, "shot_002");
    expect(r.passed).toBe(false);
    expect(r.bestOf).toBe(true);
    expect(r.attempts).toHaveLength(5); // round 1: 3, round 2 capped at 2
    expect(calls.vision.filter((v) => v.shot === "shot_002")).toHaveLength(5);
    expect(r.chosen).toBe(2);
    expect(readFileSync(panel(dir, "shot_002")).equals(readFileSync(path.join(dir, r.attempts[1]!.file)))).toBe(true);
    expect(logs.some((l) => l.includes("⚑ shot_002: 5/5 attempts used; keeping the best one, attempt 2 (score 8, anatomy)"))).toBe(true);
    expect(existsSync(path.join(dir, "shots/.done"))).toBe(true); // the film goes on
  }, 120_000);

  it("saves every try as soon as it is reviewed, so the Studio shows it live", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-live-"));
    const bad = { score: 6, issues: ["anatomy"] };
    const { fetchImpl } = fakeDeepInfra({ reviews: { shot_002: [bad, bad] } });
    const seen: { attempts: number; inProgress?: boolean; chosen: number }[] = [];
    const prod = new Production(dir, cfg, fetchImpl, (l) => {
      // the line logged when the next try starts: by then the previous try must be on disk
      if (l.startsWith("[QA shot_002 attempt ") && existsSync(path.join(dir, "shots/.qa/shot_002.json"))) {
        const r = report(dir, "shot_002");
        seen.push({ attempts: r.attempts.length, inProgress: r.inProgress, chosen: r.chosen });
      }
    });
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await prod.run({ to: "panels" });
    // written after each try, before the round ends (checked when tries 2, 3 start, and after each review)
    expect(seen.filter((x) => x.inProgress).map((x) => x.attempts)).toEqual(expect.arrayContaining([1, 2]));
    const done = report(dir, "shot_002");
    expect(done.passed).toBe(true);
    expect(done.inProgress).toBeUndefined(); // the final report replaces the snapshot
  }, 120_000);

  it("stops between repair rounds and resumes without discarding previous rejected attempts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-stop-"));
    const wrong = { score: 9, issues: ["wrong_content"] };
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { shot_002: [wrong, wrong, wrong] } });
    const limited = { ...cfg, qaRetries: 2, panelConcurrency: 1 };
    await Production.create(dir, SCRIPT, limited, fetchImpl);
    const prod = new Production(dir, limited, fetchImpl, (line) => {
      if (line.includes("shot_002: still below standard")) prod.stop();
    });
    await expect(prod.run({ to: "panels" })).rejects.toThrow("stopped by you");
    const rejected = report(dir, "shot_002");
    expect(rejected.passed).toBe(false);
    expect(rejected.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
    expect(existsSync(panel(dir, "shot_002"))).toBe(false);
    expect(existsSync(panel(dir, "shot_001"))).toBe(true);
    const before = calls.vision.filter((v) => v.shot === "shot_001").length;
    await new Production(dir, limited, fetchImpl, () => {}).run({ to: "panels" });
    const accepted = report(dir, "shot_002");
    expect(accepted.passed).toBe(true);
    expect(accepted.attempts.map((a) => a.attempt)).toEqual([1, 2, 3, 4]);
    expect(calls.vision.filter((v) => v.shot === "shot_001").length).toBe(before);
  }, 120_000);

  it("rechecks a legacy panel on resume without redrawing an acceptable image", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-legacy-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, () => {});
    await prod.run({ to: "panels" });
    const r = report(dir, "shot_002");
    delete r.version;
    writeFileSync(path.join(dir, "shots/.qa/shot_002.json"), JSON.stringify(r));
    const images = calls.gen + calls.edit;
    const before = calls.vision.length;
    await prod.run({ to: "panels" });
    expect(calls.gen + calls.edit).toBe(images);
    expect(calls.vision.slice(before).map((v) => v.shot)).toEqual(["shot_002"]);
    expect(report(dir, "shot_002").attempts[0]!.strategy).toBe("recheck");
  }, 120_000);

  it("does not mark unchecked images passed when vision is unavailable", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-strict-down-"));
    const { fetchImpl } = fakeDeepInfra({ visionDown: true });
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await expect(new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "panels" })).rejects.toThrow("Image generation or QA unavailable");
    for (let i = 1; i <= 6; i++) {
      const id = "shot_00" + i;
      expect(existsSync(panel(dir, id))).toBe(false);
      expect(report(dir, id).passed).toBe(false);
      expect(report(dir, id).attempts).toHaveLength(1);
    }
    expect(logs.some((l) => l.includes("retrying review"))).toBe(true);
  }, 120_000);
});
