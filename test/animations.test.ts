import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { ANIM_MANIFEST, motionPrompt, pickAnimatedShots, type Animations } from "../src/directors/animator.js";
import { editTimeline } from "../src/directors/film-editor.js";
import { Production } from "../src/pipeline.js";
import { DeepInfra } from "../src/providers/deepinfra.js";
import { ShotSchema, type Shot, type Timeline } from "../src/types.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "st-anim-"));
const ff = (args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { maxBuffer: 8 * 1024 * 1024 });
/** A real little MP4, like Wan's: 3.0625 s = 49 frames at 16 fps. */
function mp4(color = "blue", frames = 49) {
  const f = path.join(tmp, `clip-${color}-${frames}.mp4`);
  if (!existsSync(f)) ff(["-f", "lavfi", "-i", `color=c=${color}:s=96x160:r=16`, "-frames:v", String(frames), "-pix_fmt", "yuv420p", f]);
  return readFileSync(f);
}
const shot = (id: string, o: Partial<Shot> = {}): Shot => ShotSchema.parse({ id, visual: "a quiet street", ...o });
const probe = (f: string, entries: string) =>
  execFileSync("ffprobe", ["-v", "error", "-show_entries", entries, "-of", "default=nw=1:nk=1", f]).toString().trim();

/** The fake DeepInfra plus your PC's video route; `failFor` makes that shot's first clip fail. */
function withVideo(opts: { failFor?: string } = {}) {
  const fake = fakeDeepInfra();
  const videos: { url: string; auth: string | null; body: any }[] = [];
  let failed = false;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (String(url).includes("/v1/videos/generations")) {
      const body = JSON.parse(String(init.body));
      videos.push({ url: String(url), auth: new Headers(init.headers).get("authorization"), body });
      if (opts.failFor && !failed && body.prompt.includes(opts.failFor)) {
        failed = true;
        return new Response(JSON.stringify({ error: { message: "CUDA out of memory" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ data: [{ b64_json: mp4().toString("base64") }], seconds: 3.062, fps: 16, frames: 49 }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return fake.fetchImpl(url as never, init as never);
  }) as typeof fetch;
  return { ...fake, fetchImpl, videos };
}

describe("Add animations: which shots", () => {
  it("always shot 1, then the most dynamic shot of each part of the rest, spread over the film", () => {
    const shots = Array.from({ length: 9 }, (_, i) => shot(`shot_00${i + 1}`));
    shots[2] = shot("shot_003", { camera: "crashZoom", effects: ["speedLines"] });
    shots[7] = shot("shot_008", { visual: "she runs through the rain", characters: ["mia"] });
    shots[3] = shot("shot_004", { camera: "impactZoom" }); // same half as shot 3, lower score
    expect(pickAnimatedShots(shots, 3).map((s) => s.id)).toEqual(["shot_001", "shot_003", "shot_008"]);
    // ties: the middle of each part
    const flat = Array.from({ length: 9 }, (_, i) => shot(`shot_00${i + 1}`));
    expect(pickAnimatedShots(flat, 3).map((s) => s.id)).toEqual(["shot_001", "shot_003", "shot_007"]);
    expect(pickAnimatedShots(flat.slice(0, 2), 3).map((s) => s.id)).toEqual(["shot_001", "shot_002"]);
    expect(pickAnimatedShots(flat, 0)).toEqual([]);
  });

  it("the motion prompt says what moves, keeps the camera still and the drawing unchanged", () => {
    const p = motionPrompt(shot("shot_001", { visual: "Daniel at the factory gate.", acting: "fists clenched", effects: ["rain"] }), { name: "Ink Noir" } as never);
    expect(p).toContain("Daniel at the factory gate. fists clenched");
    expect(p).toContain("rain keeps falling");
    expect(p).toContain("the camera stays still");
    expect(p).toContain("keep the exact drawing style");
    expect(p).toContain("Ink Noir");
  });
});

describe("Add animations: the call to Wan on your PC", () => {
  it("is off by default; on, it goes to the local server (same address as the images), 3 × 3 s at 480x832", () => {
    const c = loadConfig({ apiKey: "di" });
    expect(c.animate).toBe(false);
    expect([c.animateCount, c.animateSeconds, c.animateSize, c.animateBaseUrl]).toEqual([3, 3, "480x832", "http://127.0.0.1:8000"]);
    expect(loadConfig({ apiKey: "di", width: 1920, height: 1080 }).animateSize).toBe("832x480");
    process.env.STORYTELLER_LOCAL_VIDEO_URL = "http://127.0.0.1:9200";
    try {
      expect(loadConfig({ apiKey: "di" }).animateBaseUrl).toBe("http://127.0.0.1:9200");
    } finally {
      delete process.env.STORYTELLER_LOCAL_VIDEO_URL;
    }
  });

  it("sends the panel and the prompt to POST /v1/videos/generations without the DeepInfra key", async () => {
    const { fetchImpl, videos } = withVideo();
    const di = new DeepInfra(loadConfig({ apiKey: "di_key", animateBaseUrl: "http://127.0.0.1:8000" }), fetchImpl);
    const r = await di.animateImage(Buffer.from("PNG"), "she turns", { seconds: 3, size: "480x832" });
    expect(r.video.equals(mp4())).toBe(true);
    expect(r.seconds).toBe(3.062);
    expect(videos).toHaveLength(1);
    expect(videos[0]!.url).toBe("http://127.0.0.1:8000/v1/videos/generations");
    expect(videos[0]!.auth).toBeNull();
    expect(videos[0]!.body).toEqual({ prompt: "she turns", image: "data:image/png;base64," + Buffer.from("PNG").toString("base64"), size: "480x832", seconds: 3 });
  });
});

describe("Add animations: the edit", () => {
  it("an animated shot plays its clip, holds its last frame and lasts at least as long as the clip", () => {
    const board = { shots: [shot("shot_001", { narration: "Hi.", minDuration: 1 }), shot("shot_002", { minDuration: 1 })] };
    const clips = [{ shotId: "shot_001", file: "audio/shot_001.wav", duration: 1.2 }, { shotId: "shot_002", file: null, duration: 0 }];
    const cfg = loadConfig({ apiKey: "x" });
    const anim = [{ shotId: "shot_001", file: "shots/anim/shot_001.mp4", hold: "shots/anim/shot_001.last.png", seconds: 3.062, prompt: "p" }];
    const tl = editTimeline("p", board, clips, cfg, { animations: anim });
    expect(tl.shots[0]).toMatchObject({ video: "shots/anim/shot_001.mp4", hold: "shots/anim/shot_001.last.png", videoSeconds: 3.062, duration: 3.062, image: "shots/shot_001.png" });
    expect(tl.shots[1]!.video).toBeUndefined();
    expect(tl.shots[1]!.start).toBe(3.062);
    expect(editTimeline("p", board, clips, cfg).shots[0]!.video).toBeUndefined();
  });
});

describe("Add animations: a whole film", () => {
  it("makes 3 clips right after the panels, edits them in, retries a failed one on Resume, and drops them when switched off", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-anim-film-"));
    const music = path.join(dir, "music.wav");
    ff(["-f", "lavfi", "-i", "sine=f=440:d=3", music]);
    const { fetchImpl, videos, calls } = withVideo({ failFor: "Daniel from behind" });
    const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 2, music, engine: "ffmpeg" as const, qa: false, pacing: "fast" as const, animate: true };
    const logs: string[] = [];
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    const out = await prod.run();
    expect(out && existsSync(out)).toBe(true);

    const board = JSON.parse(readFileSync(path.join(dir, "storyboard.json"), "utf8"));
    const picked = pickAnimatedShots(board.shots, 3).map((s) => s.id);
    expect(picked[0]).toBe("shot_001");
    expect(videos).toHaveLength(3);
    expect(videos.every((v) => v.url === "http://127.0.0.1:8000/v1/videos/generations" && v.body.size === "480x832" && v.body.seconds === 3)).toBe(true);
    const m = JSON.parse(readFileSync(path.join(dir, ANIM_MANIFEST), "utf8")) as Animations;
    expect(m.picked).toEqual(picked);
    const failedId = m.failed.map((f) => f.shotId);
    expect(failedId).toHaveLength(1);
    expect(m.failed[0]!.error).toContain("CUDA out of memory");
    expect(m.clips.map((c) => c.shotId)).toEqual(picked.filter((id) => !failedId.includes(id)));
    expect(logs.some((l) => l.includes("no animation") && l.includes("stays a still"))).toBe(true);
    expect(logs.some((l) => l.includes("ffmpeg renderer shows animated shots as stills"))).toBe(true);
    let tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")) as Timeline;
    expect(tl.shots.filter((s) => s.video).map((s) => s.id)).toEqual(m.clips.map((c) => c.shotId));
    for (const s of tl.shots.filter((x) => x.video)) {
      expect(s.duration).toBeGreaterThanOrEqual(3);
      expect(existsSync(path.join(dir, s.hold!))).toBe(true);
      expect(probe(path.join(dir, s.hold!), "stream=width")).toBe("96");
    }
    const dur = parseFloat(probe(out!, "format=duration"));
    expect(Math.abs(dur - tl.duration)).toBeLessThan(0.35);

    // Resume: only the failed clip is made again; panels and narration are not redrawn
    const before = { gen: calls.gen, edit: calls.edit, speech: calls.speech };
    await prod.run();
    expect(videos).toHaveLength(4);
    expect({ gen: calls.gen, edit: calls.edit, speech: calls.speech }).toEqual(before);
    tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")) as Timeline;
    expect(tl.shots.filter((s) => s.video).map((s) => s.id)).toEqual(picked);
    // a finished film with all clips: Resume does nothing
    await prod.run();
    expect(videos).toHaveLength(4);

    // switched off: re-edited without the clips, nothing generated
    const off = new Production(dir, { ...cfg, animate: false }, fetchImpl, (m) => logs.push(m));
    await off.run();
    expect(videos).toHaveLength(4);
    tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")) as Timeline;
    expect(tl.shots.some((s) => s.video)).toBe(false);
    expect(existsSync(path.join(dir, "renders/film.mp4"))).toBe(true);
  }, 240_000);

  it("ticked on a finished film: makes only the clips and re-renders", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-anim-late-"));
    const music = path.join(dir, "music.wav");
    ff(["-f", "lavfi", "-i", "sine=f=440:d=3", music]);
    const { fetchImpl, videos, calls } = withVideo();
    const cfg = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 2, music, engine: "ffmpeg" as const, qa: false, pacing: "fast" as const };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, () => {}).run();
    expect(videos).toHaveLength(0);
    const before = { gen: calls.gen, edit: calls.edit, speech: calls.speech, chat: calls.chat.length };
    await new Production(dir, { ...cfg, animate: true }, fetchImpl, () => {}).run();
    expect(videos).toHaveLength(3);
    expect({ gen: calls.gen, edit: calls.edit, speech: calls.speech, chat: calls.chat.length }).toEqual(before);
    const tl = JSON.parse(readFileSync(path.join(dir, "timeline.json"), "utf8")) as Timeline;
    expect(tl.shots[0]!.video).toBe("shots/anim/shot_001.mp4");
    expect(tl.shots.filter((s) => s.video)).toHaveLength(3);
  }, 240_000);
});

describe("Add animations: studio", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-anim-studio-"));
  const { fetchImpl } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg", qa: false } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());
  const post = (p: string, body: unknown) =>
    fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));

  it("has the checkbox, saves it per film and re-edits when it changes", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('toggle("sAnimate", s.animate === true, "Add animations"');
    expect(html).toContain('animate: $("#sAnimate").checked');
    const created = await post("/api/projects", { name: "anim", script: SCRIPT, settings: { animate: true } });
    expect(created.status).toBeLessThan(300);
    const id = created.data.id;
    const settings = () => JSON.parse(readFileSync(path.join(dir, id, "settings.json"), "utf8"));
    expect(settings().animate).toBe(true);
    mkdirSync(path.join(dir, id, "renders"), { recursive: true });
    for (const f of ["timeline.json", "renders/film.mp4"]) execFileSync("touch", [path.join(dir, id, f)]);
    expect((await post(`/api/projects/${id}/settings`, { animate: false })).status).toBe(200);
    expect(settings().animate).toBe(false);
    expect(existsSync(path.join(dir, id, "timeline.json"))).toBe(false);
    expect(existsSync(path.join(dir, id, "renders/film.mp4"))).toBe(false);
  });
});

describe.skipIf(!process.env.STORYTELLER_BROWSER)("Add animations: Remotion", () => {
  it("plays the clip from the start of the shot, then holds its last frame", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-anim-remotion-"));
    const publicDir = path.join(dir, "public");
    try {
      mkdirSync(path.join(publicDir, "shots/anim"), { recursive: true });
      ff(["-f", "lavfi", "-i", "color=c=0x808080:s=360x640", "-frames:v", "1", path.join(publicDir, "panel.png")]);
      // red for the first second, then blue: the hold is blue
      ff(["-f", "lavfi", "-i", "color=c=red:s=96x160:r=16:d=1", "-f", "lavfi", "-i", "color=c=blue:s=96x160:r=16:d=2.0625",
        "-filter_complex", "[0][1]concat=n=2:v=1[v]", "-map", "[v]", "-pix_fmt", "yuv420p", path.join(publicDir, "shots/anim/a.mp4")]);
      ff(["-f", "lavfi", "-i", "color=c=blue:s=96x160", "-frames:v", "1", path.join(publicDir, "shots/anim/a.last.png")]);
      const tl: Timeline = {
        projectId: "a", width: 360, height: 640, fps: 12, duration: 5, music: null,
        shots: [{ id: "shot_001", start: 0, duration: 5, image: "panel.png", audio: null, camera: "static", effects: [], transition: "cut", caption: "", speech: 0, shotType: "medium",
          video: "shots/anim/a.mp4", videoSeconds: 3.062, hold: "shots/anim/a.last.png" }],
      };
      const { bundle } = await import("@remotion/bundler");
      const { selectComposition, renderStill } = await import("@remotion/renderer");
      const serveUrl = await bundle({
        entryPoint: fileURLToPath(new URL("../src/remotion/index.tsx", import.meta.url)),
        publicDir,
        webpackOverride: (c) => ({ ...c, resolve: { ...c.resolve, extensionAlias: { ".js": [".tsx", ".ts", ".js"] } } }),
      });
      const browserExecutable = process.env.STORYTELLER_BROWSER!;
      const center = async (at: number, timeline: Timeline) => {
        const inputProps = { timeline, captions: false, titleCard: false, music: null, musicVolume: 0.35 };
        const composition = await selectComposition({ serveUrl, id: "Film", inputProps, browserExecutable });
        const output = path.join(dir, `f${at}-${timeline.shots[0]!.video ? "v" : "s"}.png`);
        await renderStill({ composition, serveUrl, inputProps, browserExecutable, frame: at, output, imageFormat: "png" });
        const px = ff(["-i", output, "-vf", "crop=2:2:179:319", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
        return [px[0]!, px[1]!, px[2]!];
      };
      const red = (c: number[]) => c[0]! > 150 && c[2]! < 90;
      const blue = (c: number[]) => c[2]! > 150 && c[0]! < 90;
      expect(red(await center(6, tl))).toBe(true); // 0.5 s: the clip plays
      expect(blue(await center(24, tl))).toBe(true); // 2 s: still the clip, now blue
      expect(blue(await center(48, tl))).toBe(true); // 4 s: the clip is over, its last frame holds
      const still = await center(6, { ...tl, shots: [{ ...tl.shots[0]!, video: undefined, hold: undefined, videoSeconds: undefined }] });
      expect(red(still) || blue(still)).toBe(false); // no clip: the grey panel
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
