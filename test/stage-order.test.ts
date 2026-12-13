import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEPENDS_ON, Production, STAGES, downstreamOf } from "../src/pipeline.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("stage order", () => {
  it("storyboards before any image step, so all GPU work runs back to back", () => {
    expect(STAGES).toEqual(["analyze", "style", "storyboard", "cast", "world", "panels", "narrate", "timeline", "music", "render"]);
    // every dependency comes earlier in the list, so one pass in order always works
    for (const s of STAGES) for (const d of DEPENDS_ON[s]) expect(STAGES.indexOf(d)).toBeLessThan(STAGES.indexOf(s));
  });

  it("the storyboard never depends on images", () => {
    expect(DEPENDS_ON.storyboard).toEqual(["analyze", "style"]);
  });
});

describe("re-running a stage removes only what depends on it", () => {
  it("knows the dependants", () => {
    expect(downstreamOf("storyboard")).toEqual(["storyboard", "panels", "narrate", "timeline", "music", "render"]);
    expect(downstreamOf("cast")).toEqual(["cast", "panels", "timeline", "render"]);
    expect(downstreamOf("world")).toEqual(["world", "panels", "timeline", "render"]);
    expect(downstreamOf("panels")).toEqual(["panels", "timeline", "render"]);
    expect(downstreamOf("narrate")).toEqual(["narrate", "timeline", "render"]);
    expect(downstreamOf("music")).toEqual(["music", "render"]);
    expect(downstreamOf("analyze")).toEqual([...STAGES]);
  });

  const project = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-order-"));
    const files = [
      "script.txt", "story-bible.json", "style.json", "storyboard.json", "cast.json", "world.json", "narration.json",
      "timeline.json", "music.json", "characters/kai/master.png", "locations/bedroom.png", "shots/shot_001.png",
      "audio/shot_001.wav", "audio/music.wav", "audio/score/act_1.wav", "renders/film.mp4",
    ];
    for (const f of files) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      writeFileSync(path.join(dir, f), "x");
    }
    writeFileSync(path.join(dir, "panels.marker"), "");
    return { dir, has: (f: string) => existsSync(path.join(dir, f)) };
  };

  it("re-running the storyboard keeps the character portraits and backgrounds", async () => {
    const { dir, has } = project();
    await new Production(dir, { apiKey: "k" }, fakeDeepInfra().fetchImpl, () => {}).invalidate("storyboard");
    for (const kept of ["story-bible.json", "style.json", "cast.json", "world.json", "characters/kai/master.png", "locations/bedroom.png"]) expect(has(kept), kept).toBe(true);
    for (const gone of ["storyboard.json", "shots/shot_001.png", "audio/shot_001.wav", "timeline.json", "music.json", "audio/music.wav", "renders/film.mp4"]) expect(has(gone), gone).toBe(false);
  });

  it("redrawing the cast keeps the storyboard, the narration and the score", async () => {
    const { dir, has } = project();
    await new Production(dir, { apiKey: "k" }, fakeDeepInfra().fetchImpl, () => {}).invalidate("cast");
    for (const kept of ["storyboard.json", "world.json", "locations/bedroom.png", "audio/shot_001.wav", "music.json", "audio/music.wav"]) expect(has(kept), kept).toBe(true);
    for (const gone of ["cast.json", "characters/kai/master.png", "shots/shot_001.png", "timeline.json", "renders/film.mp4"]) expect(has(gone), gone).toBe(false);
  });

  it("re-narrating removes only the voice clips, not the score next to them", async () => {
    const { dir, has } = project();
    await new Production(dir, { apiKey: "k" }, fakeDeepInfra().fetchImpl, () => {}).invalidate("narrate");
    expect(has("audio/shot_001.wav")).toBe(false);
    for (const kept of ["audio/music.wav", "audio/score/act_1.wav", "music.json", "shots/shot_001.png"]) expect(has(kept), kept).toBe(true);
  });
});

describe("a full run", () => {
  it("writes the storyboard before the first image, and resumes cleanly from storyboard", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-order-run-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, concurrency: 2, engine: "ffmpeg" as const, qa: false, musicMode: "none" as const, pacing: "fast" as const };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "panels" });
    const at = (s: string) => logs.findIndex((l) => l.startsWith(`▶ [`) && l.includes(` ${s}:`));
    expect(at("storyboard")).toBeGreaterThan(-1);
    expect(at("storyboard")).toBeLessThan(at("cast"));
    // the backgrounds are drawn in the cast stage's queue (the GPU works while portraits are reviewed), so the
    // world stage, still between cast and panels, finds them done
    expect(logs.some((l) => l.includes("drawing the backgrounds alongside, in the same queue"))).toBe(true);
    const world = logs.findIndex((l) => l.includes("world: already done, reusing"));
    expect(at("cast")).toBeLessThan(world);
    expect(world).toBeLessThan(at("panels"));
    // the storyboard is finished before the first image call (🖼/🎨 call lines: portrait, background, shot)
    const firstImage = logs.findIndex((l) => /^\s+(🖼|🎨) (portrait|background|shot_)/.test(l));
    expect(firstImage).toBeGreaterThan(-1);
    expect(logs.findIndex((l) => l.includes("✓ [3/10] storyboard"))).toBeLessThan(firstImage);

    // re-direct from the storyboard: portraits and backgrounds are reused, not redrawn
    const imagesBefore = calls.gen + calls.edit;
    const portraits = calls.prompts.filter((p) => /Character reference portrait|Background art/.test(p.prompt)).length;
    const logs2: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs2.push(m)).run({ from: "storyboard", to: "panels" });
    expect(logs2.some((l) => l.includes("cast: already done, reusing"))).toBe(true);
    expect(logs2.some((l) => l.includes("world: already done, reusing"))).toBe(true);
    expect(calls.prompts.filter((p) => /Character reference portrait|Background art/.test(p.prompt)).length).toBe(portraits);
    expect(calls.gen + calls.edit).toBeGreaterThan(imagesBefore); // panels were redrawn
  });
});
