import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MusicLibrary, generateTrack, matchByLabels, pickTrack, type Track } from "../src/music-library.js";
import { loadConfig } from "../src/config.js";
import { DeepInfra } from "../src/providers/deepinfra.js";
import { sanitize } from "../src/directors/storyboard-director.js";
import { Production } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { StoryBibleSchema, StoryboardSchema, StyleSchema } from "../src/types.js";
import { BIBLE, BOARD, SCRIPT, STYLE, fakeDeepInfra } from "./fake-deepinfra.js";

const bible = StoryBibleSchema.parse(BIBLE);
const style = StyleSchema.parse(STYLE);
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "st-lib-"));
const tone = (dir: string, name: string, seconds = 2) => {
  const f = path.join(dir, name);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=f=330:d=${seconds}`, f]);
  return f;
};

describe("music library: build and label", () => {
  it("imports, lists, relabels and removes tracks", async () => {
    const dir = tmp();
    const lib = new MusicLibrary(path.join(dir, "lib"));
    expect(await lib.list()).toEqual([]);
    const a = await lib.import(tone(dir, "Rain Piano.wav", 3), { tags: ["Calm", "rain", "calm"], mood: "melancholic" });
    expect(a).toMatchObject({ id: "rain-piano", title: "Rain Piano", mood: "melancholic", tags: ["calm", "rain"], source: "import", seconds: 3 });
    const b = await lib.import(tone(dir, "rain piano.wav"), {});
    expect(b.id).toBe("rain-piano-2"); // ids stay unique
    await lib.label("rain-piano-2", { title: "Night drone", tags: ["horror", "night"], mood: "dread" });
    const list = await lib.list();
    expect(list.map((t) => [t.id, t.title, t.tags])).toEqual([["rain-piano", "Rain Piano", ["calm", "rain"]], ["rain-piano-2", "Night drone", ["horror", "night"]]]);
    expect(await lib.remove("rain-piano")).toBe(true);
    expect((await lib.list()).map((t) => t.id)).toEqual(["rain-piano-2"]);
    expect(existsSync(path.join(dir, "lib", "rain-piano.wav"))).toBe(false);
    await expect(lib.import(path.join(dir, "notes.txt"), {})).rejects.toThrow(/not an audio file/);
  });

  it("makes a track from a label: the music director writes the prompt, ACE-Step makes up to 4 min", async () => {
    const dir = tmp();
    const { fetchImpl, calls } = fakeDeepInfra();
    const di = new DeepInfra(loadConfig({ apiKey: "k" }), fetchImpl);
    const t = await generateTrack(di, new MusicLibrary(dir), { title: "Dark horror drone", hint: "slow, eerie", tags: ["horror"], seconds: 999 });
    expect(calls.chat).toEqual(["music"]);
    expect(calls.music).toBe(1);
    expect(calls.musicBodies[0].duration).toBe(240);
    expect(t).toMatchObject({ id: "dark-horror-drone", source: "ai", tags: ["horror"] });
    expect(t.prompt).toMatch(/instrumental/);
    expect(existsSync(path.join(dir, t.file))).toBe(true);
  });
});

describe("music library: choosing a track for a film", () => {
  const tracks = [
    { id: "bright-ukulele", title: "Bright ukulele", mood: "cheerful", tags: ["comedy", "happy", "upbeat"] },
    { id: "night-drone", title: "Night drone", mood: "dread", tags: ["horror", "dark", "tense"] },
    { id: "factory-ambience", title: "Rusty machines", mood: "melancholic", tags: ["dystopian", "science", "fiction", "industrial", "automation"] },
  ].map((t) => ({ ...t, file: `${t.id}.wav`, prompt: "", seconds: 120, source: "ai" as const, created: "" })) as Track[];

  it("asks the music supervisor and keeps its choice", async () => {
    const { fetchImpl, calls } = fakeDeepInfra();
    const di = new DeepInfra(loadConfig({ apiKey: "k" }), fetchImpl);
    const r = await pickTrack(di, tracks, bible, style, null, null);
    expect(r).toMatchObject({ by: "llm", track: { id: "night-drone" } });
    expect(calls.chat).toEqual(["supervisor"]);
  });

  it("falls back to matching labels when the LLM fails or picks a non-existent id", async () => {
    const broken = { chatJSON: async () => ({ id: "nope", reason: "" }) } as unknown as DeepInfra;
    const r = await pickTrack(broken, tracks, bible, style, null, null);
    expect(r.by).toBe("labels");
    expect(r.track.id).toBe("factory-ambience"); // dystopian science fiction about automation
    expect(matchByLabels(tracks, "a happy comedy")?.id).toBe("bright-ukulele");
  });
});

describe("music stage in library mode", () => {
  const setup = async (cfgExtra: object) => {
    const dir = tmp();
    const libDir = path.join(dir, "library");
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", qa: false, engine: "ffmpeg" as const, musicMode: "library" as const, musicLibrary: libDir, ...cfgExtra };
    const film = path.join(dir, "film");
    await Production.create(film, SCRIPT, cfg, fetchImpl);
    const board = sanitize(StoryboardSchema.parse(BOARD), SCRIPT, bible);
    writeFileSync(path.join(film, "story-bible.json"), JSON.stringify(BIBLE));
    writeFileSync(path.join(film, "style.json"), JSON.stringify(STYLE));
    writeFileSync(path.join(film, "storyboard.json"), JSON.stringify(board));
    writeFileSync(path.join(film, "timeline.json"), JSON.stringify({ duration: 20, shots: board.shots.map((s, i) => ({ id: s.id, start: i * 3 })), music: null }));
    return { dir, film, libDir, fetchImpl, calls, cfg };
  };

  it("picks from the library: no new score, the track is copied into the film", async () => {
    const { dir, film, libDir, fetchImpl, calls, cfg } = await setup({});
    const lib = new MusicLibrary(libDir);
    await lib.import(tone(dir, "Happy.wav"), { tags: ["comedy"] });
    await lib.import(tone(dir, "Dread.wav"), { tags: ["horror", "dark"] });
    const logs: string[] = [];
    await new Production(film, cfg, fetchImpl, (m) => logs.push(m)).run({ from: "music", to: "music" });
    const music = JSON.parse(readFileSync(path.join(film, "music.json"), "utf8"));
    expect(music).toMatchObject({ mode: "library", file: "audio/music.wav", track: { id: "dread", title: "Dread" } });
    expect(readFileSync(path.join(film, "audio/music.wav"))).toEqual(readFileSync(path.join(libDir, "dread.wav")));
    expect(calls.music).toBe(0); // nothing paid to ACE-Step
    expect(logs.some((l) => l.includes('from your library (2 tracks): "Dread"'))).toBe(true);
  });

  it("with an empty library it makes an AI score once and saves it there, labelled", async () => {
    const { film, libDir, fetchImpl, calls, cfg } = await setup({});
    await new Production(film, cfg, fetchImpl, () => {}).run({ from: "music", to: "music" });
    expect(calls.music).toBe(1);
    expect(JSON.parse(readFileSync(path.join(film, "music.json"), "utf8")).mode).toBe("ai");
    const saved = await new MusicLibrary(libDir).list();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ title: "The Last Employee score", source: "film", mood: "melancholic" });
    expect(saved[0]!.tags).toEqual(expect.arrayContaining(["dystopian science fiction", "melancholic", "automation"]));
  });

  it("AI scores are saved to the library by default, and not when turned off", async () => {
    const on = await setup({ musicMode: "ai" });
    await new Production(on.film, on.cfg, on.fetchImpl, () => {}).run({ from: "music", to: "music" });
    expect(await new MusicLibrary(on.libDir).list()).toHaveLength(1);
    const off = await setup({ musicMode: "ai", saveScoresToLibrary: false });
    await new Production(off.film, off.cfg, off.fetchImpl, () => {}).run({ from: "music", to: "music" });
    expect(await new MusicLibrary(off.libDir).list()).toHaveLength(0);
  });
});

describe("music library in the studio", () => {
  const dir = tmp();
  const libDir = path.join(dir, "lib");
  const { fetchImpl } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: path.join(dir, "projects"), port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "t", musicLibrary: libDir } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());

  it("reports the library and accepts library mode per film", async () => {
    await new MusicLibrary(libDir).import(tone(dir, "Dread.wav"), { tags: ["horror"] });
    const h = await (await fetch(base + "/api/health")).json();
    expect(h.library).toMatchObject({ dir: libDir, count: 1, default: false });
    const r = await fetch(base + "/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ script: SCRIPT, settings: { musicMode: "library" } }) });
    const { id } = await r.json();
    expect(JSON.parse(readFileSync(path.join(dir, "projects", id, "settings.json"), "utf8")).musicMode).toBe("library");
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("From my music library");
  });
});
