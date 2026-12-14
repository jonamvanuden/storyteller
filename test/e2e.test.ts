import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import type { Timeline } from "../src/types.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const probe = (f: string, entries: string) =>
  execFileSync("ffprobe", ["-v", "error", "-show_entries", entries, "-of", "default=nw=1:nk=1", f]).toString().trim();

describe("full production with a fake DeepInfra", () => {
  it("script → film.mp4, resumable, single-shot regen", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-e2e-"));
    const music = path.join(dir, "music.wav");
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=3", music]);

    const { fetchImpl, calls } = fakeDeepInfra({ failEditOnce: true });
    const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 2, music, engine: "ffmpeg" as const, qa: false, pacing: "fast" as const };
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    const out = await prod.run();

    expect(out && existsSync(out)).toBe(true);
    expect(calls.chat).toEqual(["analyst", "art", "storyboard"]);
    // 2 characters + 2 locations + panels without characters (3) + 1 fallback after failed edit
    expect(calls.gen).toBe(2 + 2 + 3 + 1);
    expect(calls.edit).toBe(3);
    expect(calls.speech).toBe(5); // silent shot is not narrated
    expect(calls.music).toBe(0); // own track supplied
    expect(JSON.parse(readFileSync(path.join(dir, "music.json"), "utf8"))).toMatchObject({ mode: "file", file: music });
    expect(logs.some((l) => l.includes("reference edit failed"))).toBe(true);

    const tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")) as Timeline;
    expect(tl.shots).toHaveLength(6);
    expect(tl.music).toBeNull(); // timeline no longer decides music; render resolves it
    const dur = parseFloat(probe(out!, "format=duration"));
    expect(Math.abs(dur - tl.duration)).toBeLessThan(0.35);
    expect(probe(out!, "stream=width")).toContain("360");
    expect(probe(out!, "stream=codec_type")).toContain("audio");
    expect(readFileSync(path.join(dir, "renders/captions.ass"), "utf8")).toContain("not a single human");

    // A render-only rebuild of a pre-opener project must not rewrite timeline or call any AI.
    delete tl.opener;
    const timelineFile = path.join(dir, "timeline.json");
    const legacy = JSON.stringify(tl);
    writeFileSync(timelineFile, legacy);
    const before = { ...calls, chat: [...calls.chat] };
    await prod.run({ from: "render" });
    expect(calls).toEqual(before);
    expect(readFileSync(timelineFile, "utf8")).toBe(legacy);
    const firstEvent = readFileSync(path.join(dir, "renders/captions.ass"), "utf8").match(/^Dialogue:.*$/m);
    expect(firstEvent?.[0]).toContain("0:00:00.00");
    expect(firstEvent?.[0]).toContain("Opening");
    expect(firstEvent?.[0]).toContain(tl.shots[0]!.caption.toUpperCase());

    // resumable: nothing is re-generated
    await prod.run();
    expect(calls.gen).toBe(before.gen);
    expect(calls.chat).toHaveLength(3);

    // regenerate one shot only
    await prod.regenerateShot("3");
    expect(calls.edit).toBe(before.edit + 1);
    expect(calls.gen).toBe(before.gen);
    expect(calls.chat).toHaveLength(3);
    expect(existsSync(out!)).toBe(true);
  }, 240_000);
});

describe.skipIf(!process.env.STORYTELLER_BROWSER)("remotion engine", () => {
  it("renders the dynamic film with Remotion", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-remotion-"));
    const { fetchImpl } = fakeDeepInfra();
    const cfg = { apiKey: "test", width: 270, height: 480, fps: 15, concurrency: 2, engine: "remotion" as const, browser: process.env.STORYTELLER_BROWSER!, qa: false, pacing: "fast" as const };
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const out = await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run();
    expect(logs.filter((l) => l.includes("falling back"))).toEqual([]);
    const tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")) as Timeline;
    const dur = parseFloat(probe(out!, "format=duration"));
    expect(Math.abs(dur - tl.duration)).toBeLessThan(0.25);
    expect(probe(out!, "stream=codec_type")).toContain("audio");
  }, 400_000);
});
