import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { hookLine } from "../src/directors/film-editor.js";
import { HOOK_EXTRA_RETRIES, isHookShot } from "../src/directors/continuity-supervisor.js";
import { hookClause } from "../src/prompts.js";
import { StoryboardSchema, StyleSchema, type Shot } from "../src/types.js";
import { SCRIPT, STYLE, fakeDeepInfra } from "./fake-deepinfra.js";

const shot = (o: Partial<Shot>) => StoryboardSchema.parse({ shots: [{ id: "shot_001", visual: "v", ...o }] }).shots[0]!;

describe("the first shot: premise + question + readable text", () => {
  it("1. the storyboard director is told shot 1 must show the premise, pose one question, and get hookText", async () => {
    const { fetchImpl } = fakeDeepInfra();
    const systems: string[] = [];
    const spy = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/chat/completions")) systems.push(JSON.parse(String(init!.body)).messages[0].content);
      return fetchImpl(url, init);
    }) as typeof fetch;
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-"));
    const cfg = { apiKey: "t", engine: "ffmpeg" as const, musicMode: "none" as const, qa: false };
    await Production.create(dir, SCRIPT, cfg, spy);
    await new Production(dir, cfg, spy, () => {}).run({ to: "storyboard" });
    const sb = systems.find((s) => s.includes("RETENTION"))!;
    expect(sb).toMatch(/THE MOST IMPORTANT SHOT/);
    expect(sb).toMatch(/PREMISE/);
    expect(sb).toMatch(/"hookText"/);
    expect(sb).toMatch(/TOP of the frame calm and dark/);
  });

  it("2. the hook line: the director's hookText, else the shot's question; uppercase, at most 8 words", () => {
    expect(hookLine(shot({ hookText: "Who is it talking to?", question: "why" }))).toBe("WHO IS IT TALKING TO?");
    expect(hookLine(shot({ question: "Why does the monitor whisper?" }))).toBe("WHY DOES THE MONITOR WHISPER?");
    expect(hookLine(shot({ hookText: "one two three four five six seven eight nine ten" }))).toBe("ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT…");
    expect(hookLine(shot({}))).toBeUndefined();
  });

  it("2. the timeline carries the hook line and the film log shows it", async () => {
    const { fetchImpl } = fakeDeepInfra();
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-tl-"));
    const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, engine: "ffmpeg" as const, musicMode: "none" as const, qa: false, pacing: "fast" as const };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "timeline" });
    const tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8"));
    expect(tl.hook).toBe("WHO STILL WORKS HERE?");
    expect(logs).toContain('  🪝 hook text on the first image: "WHO STILL WORKS HERE?"');
  }, 60_000);

  it("3 + 4. the renderer shows only the opening narration from frame 0", () => {
    const film = readFileSync(path.join(__dirname, "../src/remotion/Film.tsx"), "utf8");
    expect(film).not.toContain("hook={timeline.hook}");
    expect(film).toContain("<OpeningOverlay text={opener}");
    expect(film).toContain("!(titleCard && l.from === 0)");
    expect(film).not.toContain("spring({ frame: f - 4"); // no slam-in from nothing
    expect(film).toMatch(/const first = l\.from === 0;/);
    expect(film).toMatch(/shown = first \? words\.length/);
  });

  it("the hook panel prompt asks for the premise at a glance and calm space for the title", () => {
    const style = StyleSchema.parse(STYLE);
    const h = hookClause(style);
    expect(h).toMatch(/what this story is about/);
    expect(h).toMatch(/top fifth of the frame dark and calm/);
  });

  it("5. shot 1 gets the stricter hook check and more redraws", async () => {
    expect(isHookShot(shot({ loop: "hook" }))).toBe(true);
    expect(isHookShot({ ...shot({}), id: "shot_002", loop: "open" })).toBe(false);
    const weak = { score: 5, issues: ["weak_hook"], fix: "Show the glowing monitor at 3:07 in the empty nursery." };
    const { fetchImpl, calls } = fakeDeepInfra({ reviews: { shot_001: [weak, { score: 5, issues: ["anatomy"] }, weak, { score: 5, issues: ["anatomy"] }] } });
    const systems: string[] = [];
    const spy = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/chat/completions")) {
        const b = JSON.parse(String(init!.body));
        if (Array.isArray(b.messages[1]?.content) && String(b.messages[1].content[0]?.text ?? "").includes("SHOT shot_001")) systems.push(b.messages[0].content);
      }
      return fetchImpl(url, init);
    }) as typeof fetch;
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-qa-"));
    const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, qaRetries: 2, pacing: "fast" as const };
    await Production.create(dir, SCRIPT, cfg, spy);
    const logs: string[] = [];
    await new Production(dir, cfg, spy, (m) => logs.push(m)).run({ to: "panels" });
    // 4 failed reviews + passing concept and a polish attempt within the configured budget
    expect(calls.vision.filter((v) => v.shot === "shot_001")).toHaveLength(6);
    expect(2 + HOOK_EXTRA_RETRIES).toBeGreaterThanOrEqual(4);
    expect(systems[0]).toMatch(/THIS IS SHOT 1, THE HOOK/);
    expect(systems[0]).toMatch(/weak_hook/);
    expect(logs.some((l) => l.includes("✓ shot_001: hook tournament winner"))).toBe(true);
  }, 60_000);
});
