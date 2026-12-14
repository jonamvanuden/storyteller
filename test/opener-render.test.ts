import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAss } from "../src/engine/render.js";
import { openingAccent, openingHeartbeat, resolveOpener } from "../src/remotion/opener.js";
import type { Timeline, TimelineShot } from "../src/types.js";

const OPEN = "Our AI talks to a dead woman every night at 3:12.";
const shot = (id: string, start: number, caption: string): TimelineShot => ({
  id, start, caption, duration: 2, speech: 1.8, image: "panel.png", audio: null,
  camera: "static", effects: [], transition: "cut", shotType: "closeup",
});
const legacy: Timeline = {
  projectId: "legacy", width: 360, height: 640, fps: 12, duration: 4, music: null,
  title: "UNWANTED STORY TITLE", hook: "UNWANTED HOOK QUESTION",
  shots: [shot("shot_001", 0, OPEN + " Unwanted remaining sentence."), shot("shot_002", 2, "Normal second caption.")],
};
const options = { captions: true, titleCard: true };
const w = legacy.width, h = legacy.height;
const events = (ass: string) => ass.match(/^Dialogue:.*$/gm) ?? [];
const ff = (args: string[], cwd?: string) =>
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd, maxBuffer: 8 * 1024 * 1024 });
function pixels(file: string) {
  return ff(["-i", file, "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
}
function changes(a: Buffer, b: Buffer, fromY: number, toY: number) {
  let n = 0;
  for (let i = fromY * w * 3; i < toY * w * 3; i++) if (Math.abs(a[i]! - b[i]!) > 8) n++;
  return n;
}
function redPixels(a: Buffer) {
  let n = 0;
  for (let i = 0; i < a.length; i += 3) if (a[i]! > 110 && a[i]! > a[i + 1]! * 1.6 && a[i]! > a[i + 2]! * 1.6) n++;
  return n;
}
function assertOnlyTop(a: Buffer, b: Buffer) {
  expect(changes(a, b, 0, Math.floor(h * 0.6))).toBeGreaterThan(100);
  expect(changes(a, b, Math.floor(h * 0.6), h)).toBe(0);
}

describe("opening narration renderer (legacy timeline without opener)", () => {
  it("starts at readable size, pulses twice, and resolves a visible accent from old style descriptions", () => {
    expect(openingHeartbeat(0, 100)).toBe(1);
    expect(openingHeartbeat(10, 100)).toBeCloseTo(1.07);
    expect(openingHeartbeat(23, 100)).toBe(1);
    expect(openingHeartbeat(34, 100)).toBeCloseTo(1.045);
    expect(openingHeartbeat(51, 100)).toBe(1);
    expect(openingHeartbeat(110, 100)).toBeCloseTo(1.07);
    expect(openingAccent("deep crimson red")).toBe("#e2322b");
    expect(openingAccent("#0af")).toBe("#00aaff");
    expect(openingAccent("#000000")).toBe("#e2322b");
  });
  it("uses the first sentence only, not title, hook, stale opener, or remaining first caption", () => {
    expect(resolveOpener(legacy)).toBe(OPEN);
    expect(resolveOpener({ ...legacy, opener: "stale" })).toBe(OPEN);
    expect(resolveOpener({ ...legacy, shots: [shot("silent", 0, ""), legacy.shots[1]!] })).toBeUndefined();
    const [opening, second] = events(buildAss(legacy, options));
    expect(events(buildAss(legacy, options))).toHaveLength(2);
    expect(opening).toMatch(/^Dialogue: 0,0:00:00\.00,0:00:02\.00,Opening,,0,0,0,,\{/);
    expect(opening?.replace(/\{[^}]*\}/g, "")).toBe("Dialogue: 0,0:00:00.00,0:00:02.00,Opening,,0,0,0,," + OPEN.toUpperCase());
    expect(second).toContain("Narrator,,0,0,0,,Normal second caption.");
    expect(events(buildAss(legacy, { captions: false, titleCard: true }))).toEqual([opening]);
    expect(events(buildAss(legacy, { captions: true, titleCard: false }))[0]).toContain("Unwanted remaining sentence.");
    expect(events(buildAss(legacy, { captions: false, titleCard: false }))).toEqual([]);
  });

  it("renders real FFmpeg frames: only the opening at frame 0, normal captions in shot 2", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-opener-ffmpeg-"));
    try {
      writeFileSync(path.join(dir, "overlay.ass"), buildAss(legacy, options));
      const reference = { ...legacy, title: undefined, hook: undefined, shots: [{ ...legacy.shots[0]!, caption: OPEN }, legacy.shots[1]!] };
      writeFileSync(path.join(dir, "reference.ass"), buildAss(reference, options));
      function frame(at: number, subtitle?: string) {
        const input = ["-f", "lavfi", "-i", "color=c=0x303030:s=360x640:r=12:d=4"];
        const filters = subtitle ? ["-vf", "subtitles=" + subtitle] : [];
        return ff([...input, ...filters, "-ss", String(at), "-frames:v", "1", "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], dir);
      }
      const opening = frame(0, "overlay.ass");
      expect(opening.equals(frame(0, "reference.ass"))).toBe(true);
      assertOnlyTop(opening, frame(0));
      expect(redPixels(opening)).toBeGreaterThan(50);
      expect(changes(opening, frame(1 / 12, "overlay.ass"), 0, h)).toBeGreaterThan(100);
      assertOnlyTop(frame(23 / 12, "overlay.ass"), frame(23 / 12));
      expect(changes(frame(2, "overlay.ass"), frame(2), 0, h)).toBe(0);
      expect(changes(frame(2.5, "overlay.ass"), frame(2.5), 0, Math.floor(h * 0.6))).toBe(0);
      expect(changes(frame(2.5, "overlay.ass"), frame(2.5), Math.floor(h * 0.6), h)).toBeGreaterThan(100);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});

describe.skipIf(!process.env.STORYTELLER_BROWSER)("actual Remotion composition", () => {
  it("renders frame zero with exactly the opening and no title, hook or bottom caption; ends at shot 2", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-opener-remotion-"));
    const publicDir = path.join(dir, "public");
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(publicDir);
      ff(["-f", "lavfi", "-i", "color=c=0x303030:s=360x640", "-frames:v", "1", "-threads", "1", path.join(publicDir, "panel.png")]);
      const { bundle } = await import("@remotion/bundler");
      const { selectComposition, renderStill } = await import("@remotion/renderer");
      const serveUrl = await bundle({
        entryPoint: fileURLToPath(new URL("../src/remotion/index.tsx", import.meta.url)),
        publicDir,
        webpackOverride: (c) => ({ ...c, resolve: { ...c.resolve, extensionAlias: { ".js": [".tsx", ".ts", ".js"] } } }),
      });
      const browserExecutable = process.env.STORYTELLER_BROWSER!;
      async function frame(name: string, at: number, timeline: Timeline, captions: boolean, titleCard: boolean) {
        const inputProps = { timeline, captions, titleCard, music: null, musicVolume: 0.35 };
        const composition = await selectComposition({ serveUrl, id: "Film", inputProps, browserExecutable });
        const output = path.join(dir, name + ".png");
        await renderStill({ composition, serveUrl, inputProps, browserExecutable, frame: at, output, imageFormat: "png" });
        return pixels(output);
      }
      const opening = await frame("opening", 0, legacy, true, true);
      const reference = { ...legacy, title: undefined, hook: undefined, shots: [{ ...legacy.shots[0]!, caption: OPEN }, legacy.shots[1]!] };
      expect(opening.equals(await frame("reference", 0, reference, false, true))).toBe(true);
      assertOnlyTop(opening, await frame("no-overlays", 0, legacy, false, false));
      expect(redPixels(opening)).toBeGreaterThan(50);
      const beat = await frame("heartbeat", 1, legacy, true, true);
      expect(changes(opening, beat, 0, Math.floor(h * 0.6))).toBeGreaterThan(100);
      const lastOpening = await frame("last-opening", 23, legacy, true, true);
      assertOnlyTop(lastOpening, await frame("last-plain", 23, legacy, false, false));
      const second = await frame("second", 24, legacy, true, true);
      expect(second.equals(await frame("second-no-opening", 24, legacy, true, false))).toBe(true);
      const secondMid = await frame("second-mid", 36, legacy, true, true);
      const secondPlain = await frame("second-plain", 36, legacy, false, false);
      expect(changes(secondMid, secondPlain, Math.floor(h * 0.6), h)).toBeGreaterThan(100);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 180_000);
});
