import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ACT_MAX_SECONDS, actRequestSeconds, joinActs, planActs } from "../src/directors/music-director.js";
import { sanitize } from "../src/directors/storyboard-director.js";
import { mediaDuration } from "../src/engine/ffmpeg.js";
import { Production } from "../src/pipeline.js";
import { StoryBibleSchema, StoryboardSchema } from "../src/types.js";
import { BIBLE, BOARD, SCRIPT, STYLE, fakeDeepInfra } from "./fake-deepinfra.js";

describe("planActs", () => {
  it("keeps short films as one piece", () => {
    expect(planActs(200, [0, 50, 100])).toEqual([{ start: 0, end: 200 }]);
  });
  it("splits long films into acts the music model can make, on shot cuts", () => {
    const starts = Array.from({ length: 160 }, (_, i) => i * 4.5 + 0.3);
    const acts = planActs(720, starts);
    expect(acts.length).toBe(4); // a 12-minute film: about one act per 3–4 minutes
    expect(acts[0]!.start).toBe(0);
    expect(acts.at(-1)!.end).toBe(720);
    for (let i = 0; i < acts.length; i++) {
      if (i) expect(acts[i]!.start).toBe(acts[i - 1]!.end);
      if (i) expect(starts).toContain(acts[i]!.start); // changes land on a cut
      expect(actRequestSeconds(acts, i)).toBeLessThanOrEqual(ACT_MAX_SECONDS);
    }
    expect(planActs(600, starts).length).toBe(3);
  });
});

describe("joinActs", () => {
  it("crossfades the acts into one track", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-acts-"));
    const files = [220, 330, 440].map((f, i) => {
      const out = path.join(dir, `a${i}.wav`);
      execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=f=${f}:d=10`, out]);
      return out;
    });
    const out = path.join(dir, "music.wav");
    await joinActs(files, out, 4);
    expect(await mediaDuration(out)).toBeCloseTo(30 - 2 * 4, 0);
  });
});

describe("music stage on a long film", () => {
  it("writes one brief per act, makes each act, and joins them", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-acts-run-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", qa: false, engine: "ffmpeg" as const };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const board = sanitize(StoryboardSchema.parse(BOARD), SCRIPT, StoryBibleSchema.parse(BIBLE));
    writeFileSync(path.join(dir, "story-bible.json"), JSON.stringify(BIBLE));
    writeFileSync(path.join(dir, "style.json"), JSON.stringify(STYLE));
    writeFileSync(path.join(dir, "storyboard.json"), JSON.stringify(board));
    // a 10-minute film: 6 shots of 100 s
    const shots = board.shots.map((s, i) => ({ id: s.id, start: i * 100, duration: 100 }));
    writeFileSync(path.join(dir, "timeline.json"), JSON.stringify({ duration: 600, shots, music: null }));
    await new Production(dir, cfg, fetchImpl, () => {}).run({ from: "music", to: "music" });

    const music = JSON.parse(readFileSync(path.join(dir, "music.json"), "utf8"));
    expect(calls.chat).toEqual(["music"]); // one brief call for all acts
    expect(calls.music).toBe(3);
    expect(music.acts.map((a: any) => a.mood)).toEqual(["act 1", "act 2", "act 3"]);
    expect(music.acts.map((a: any) => a.start)).toEqual([0, 200, 400]); // on shot cuts
    expect(calls.musicBodies.every((b: any) => b.duration <= ACT_MAX_SECONDS)).toBe(true);
    expect(music.file).toBe("audio/music.wav");
    expect(existsSync(path.join(dir, "audio/music.wav"))).toBe(true);
    expect(existsSync(path.join(dir, "audio/score/act_3.wav"))).toBe(true);
  });
});
