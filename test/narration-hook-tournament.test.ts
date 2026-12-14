import { describe, expect, it } from "vitest";
import { narrationUnits, DirectedBoardSchema, hydrateNarration, storyboard, assertNarration } from "../src/directors/storyboard-director.js";
import { evaluateHook, HOOK_QA_VERSION, type QAReport } from "../src/directors/continuity-supervisor.js";
import { StoryBibleSchema, StyleSchema } from "../src/types.js";
import { Production } from "../src/pipeline.js";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SCRIPT, BIBLE, STYLE, fakeDeepInfra } from "./fake-deepinfra.js";

const script = 'Our AI talks to a dead woman every night at 2:06. She is gone. She is gone. "Hello," it said.';
const board = (groups: string[][]) => DirectedBoardSchema.parse({ shots: groups.map((sentenceIds) => ({
  id: "x", visual: "An illustration of this beat.", sentenceIds, narration: "THIS MODEL TEXT MUST BE IGNORED",
})) });

describe("immutable narration IDs", () => {
  it("reconstructs the exact words, punctuation and order, including repeated sentences and silent beats", () => {
    const units = narrationUnits(script);
    expect(units[0]!.text).toBe("Our AI talks to a dead woman every night at 2:06.");
    expect(units[1]!.text).toBe(units[2]!.text);
    expect(units[1]!.id).not.toBe(units[2]!.id);
    const result = hydrateNarration(board([["S001"], [], ["S002","S003"], ["S004"]]), script);
    expect(result.shots[0]!.narration).toBe(units[0]!.text);
    expect(result.shots[1]!.narration).toBe("");
    expect(result.shots[2]!.narration).toBe("She is gone. She is gone.");
    expect(() => assertNarration(result.shots, script)).not.toThrow();
  });
  it("rejects omitted, duplicated, reordered, unknown and leading silent IDs", () => {
    for (const groups of [
      [["S001","S002","S004"]], [["S001","S002","S002","S004"]],
      [["S001","S003","S002","S004"]], [["S001","S002","S003","S999"]],
      [[], ["S001","S002","S003","S004"]],
    ]) expect(() => hydrateNarration(board(groups), script)).toThrow("Invalid sentence IDs");
  });
  it("retry receives exact missing ID; original text is reconstructed even when the LLM adds bogus narration", async () => {
    const prompts: string[] = [];
    const di = { chatJSON: async (_sys: string, user: string) => {
      prompts.push(user);
      return prompts.length === 1 ? board([["S001","S002","S004"]]) : board([["S001"],["S002","S003","S004"]]);
    } };
    const result = await storyboard(di as any, script, StoryBibleSchema.parse(BIBLE), StyleSchema.parse(STYLE));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("missing: S003");
    expect(() => assertNarration(result.shots, script)).not.toThrow();
  });
});

const criteria = { identity: 10, content: 10, style: 10, anatomy: 10, composition: 10, storytelling: 10 };
const hookCriteria = { premise: 10, evidence: 10, distinctiveness: 10, emotionalImpact: 10, curiosity: 10, thumbnail: 10 };
const perfect = { score: 10, issues: [] as string[], notes: "", fix: "", redraw: "", criteria, hookCriteria,
  visibleEvidence: "Visible deceased presence communicating through the AI.", genericPremise: false, missingPremiseEvidence: false };
describe("opening-frame tournament", () => {
  it("rejects a technically perfect generic laptop shot and weak emotional impact", () => {
    expect(evaluateHook(perfect).pass).toBe(true);
    const generic = evaluateHook({ ...perfect, visibleEvidence: "An empty chair and a laptop.", genericPremise: true, missingPremiseEvidence: true });
    expect(generic.pass).toBe(false);
    expect(generic.issues).toContain("generic_premise");
    expect(generic.issues).toContain("missing_impossible_visual");
    expect(evaluateHook({ ...perfect, hookCriteria: { ...hookCriteria, emotionalImpact: 5 } }).pass).toBe(false);
  });
  it("generates three different concepts even if the first passes, excludes generic candidates, and compares actual eligible variants", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-tournament-"));
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { shot_001: [
      { score: 10, issues: [] },
      { score: 10, issues: [], genericPremise: true, missingPremiseEvidence: true },
      { score: 10, issues: [] },
    ] } });
    const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qa: true, qaRetries: 4, pacing: "fast" as const };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, () => {}).run({ to: "panels" });
    const report = JSON.parse(readFileSync(path.join(dir, "shots/.qa/shot_001.json"), "utf8")) as QAReport;
    expect(report.version).toBe(HOOK_QA_VERSION);
    expect(report.passed).toBe(true);
    expect(report.attempts.map((a) => a.strategy)).toEqual(["hook-concept","hook-concept","hook-concept","hook-polish","hook-polish"]);
    expect(new Set(report.attempts.slice(0,3).map((a) => a.concept!.visual)).size).toBe(3);
    expect(report.attempts[1]!.review!.pass).toBe(false);
    expect(calls.hookPlans).toBe(1);
    expect(calls.hookRanks).toEqual([[1,3],[1,3,4,5]]);
    expect(report.chosen).toBe(5);
    expect(report.ranking?.method).toBe("vision");
    expect(readFileSync(path.join(dir,"shots/shot_001.png")).equals(readFileSync(path.join(dir,report.attempts[4]!.file)))).toBe(true);
  }, 120_000);
  it("automatically starts another hook tournament when every initial candidate is rejected", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-continue-"));
    const generic = { score: 10, issues: [], genericPremise: true, missingPremiseEvidence: true };
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { shot_001: Array.from({ length: 5 }, () => generic) } });
    const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qa: true, qaRetries: 0, pacing: "fast" as const };
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, (line) => logs.push(line)).run({ to: "panels" });
    const report = JSON.parse(readFileSync(path.join(dir, "shots/.qa/shot_001.json"), "utf8")) as QAReport;
    expect(report.passed).toBe(true);
    expect(report.attempts).toHaveLength(10);
    expect(report.attempts.map((a) => a.attempt)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    expect(report.attempts.slice(0, 5).every((a) => !a.review?.pass)).toBe(true);
    expect(report.chosen).toBeGreaterThan(5);
    expect(calls.vision.filter((v) => v.shot === "shot_001")).toHaveLength(10);
    expect(logs.some((line) => line.includes("shot_001: still below standard") && line.includes("automatically continuing"))).toBe(true);
  }, 120_000);

});
