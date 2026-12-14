import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStudio, filmDownloadFilename } from "../src/web/server.js";
import { parseEnv } from "../src/env.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("parseEnv", () => {
  it("parses comments, quotes, export and inline comments", () => {
    expect(
      parseEnv(`# c\nDEEPINFRA_API_KEY=abc123\nexport A="x # y"\nB='q'\nC=v # note\n\nbad line\r\nD=`),
    ).toEqual({ DEEPINFRA_API_KEY: "abc123", A: "x # y", B: "q", C: "v", D: "" });
  });
});

describe("film download filenames", () => {
  it("uses the working title with a safe MP4 extension", () => {
    expect(filmDownloadFilename("Last Employee")).toBe("Last Employee.mp4");
    expect(filmDownloadFilename("AI: Über die Zukunft?")).toBe("AI_ Über die Zukunft_.mp4");
    expect(filmDownloadFilename("My film.mpg")).toBe("My film.mp4");
    expect(filmDownloadFilename("CON")).toBe("_CON.mp4");
    expect(filmDownloadFilename("...", "old-project")).toBe("old-project.mp4");
  });
});

describe("web studio", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-studio-"));
  const { fetchImpl, calls } = fakeDeepInfra({ musicRejectsFullBody: true });
  const studio = createStudio({
    projectsDir: dir,
    port: 0,
    host: "127.0.0.1",
    fetchImpl,
    baseConfig: { apiKey: "test", fps: 12, concurrency: 2, engine: "ffmpeg", qa: false, pacing: "fast" },
  });
  let base = "";
  beforeAll(async () => {
    base = await studio.listen();
  });
  afterAll(() => studio.close());

  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(base + p, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json" },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  const waitIdle = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const { data } = await api(`/api/projects/${id}`);
      if (!data.job) throw new Error("project info failed: " + JSON.stringify(data).slice(0, 300));
      if (!data.job.running) return data;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("timeout");
  };

  it("serves the UI", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("Storyteller Studio");
  });

  it("publishes and persists defaults for new films, preserving explicit overrides", async () => {
    const defaults = { speechSpeed: 1.2, retentionRewrite: true, hookRewrite: true, musicVolume: 0.5 };
    const health = await api("/api/health");
    expect(health.data.newFilmDefaults).toEqual(defaults);
    const created = await api("/api/projects", { method: "POST", body: { name: "Defaults", script: SCRIPT, start: false } });
    const id = created.data.id;
    expect((await api(`/api/projects/${id}`)).data.settings).toEqual(defaults);
    await api(`/api/projects/${id}`, { method: "DELETE" });
    const custom = { speechSpeed: 0.9, retentionRewrite: false, hookRewrite: false, musicVolume: 0 };
    const overridden = await api("/api/projects", { method: "POST", body: { name: "Overrides", script: SCRIPT, settings: custom, start: false } });
    expect((await api(`/api/projects/${overridden.data.id}`)).data.settings).toEqual(custom);
    await api(`/api/projects/${overridden.data.id}`, { method: "DELETE" });
  });

  it("creates, directs, serves the film, redraws one shot", async () => {
    const created = await api("/api/projects", {
      method: "POST",
      body: { name: "Last Employee", script: SCRIPT, settings: { width: 360, height: 640, styleHint: "noir manga", retentionRewrite: false, hookRewrite: false, speechSpeed: 1, musicVolume: 0.35, bogus: 1 }, start: true },
    });
    expect(created.status).toBe(201);
    const id = created.data.id;
    expect(id).toBe("last-employee");

    const busy = await api(`/api/projects/${id}/run`, { method: "POST", body: {} });
    expect(busy.status).toBe(409);

    const info = await waitIdle(id);
    expect(info.job.error).toBeNull();
    expect(info.stages.every((s: any) => s.done)).toBe(true);
    expect(info.settings).toEqual({ width: 360, height: 640, styleHint: "noir manga", retentionRewrite: false, hookRewrite: false, speechSpeed: 1, musicVolume: 0.35 });
    expect(info.files["renders/film.mp4"]).toBeTypeOf("number");
    expect(info.files["characters/daniel/master.png"]).toBeTypeOf("number");
    expect(info.timeline.width).toBe(360);

    // AI score: music director brief + ACE-Step (falls back to minimal body after 422)
    expect(calls.chat).toEqual(["analyst", "art", "storyboard", "music"]);
    expect(calls.music).toBe(1);
    expect(calls.musicBodies[0]).toHaveProperty("duration");
    expect(calls.musicBodies[1]).not.toHaveProperty("duration");
    expect(calls.musicBodies[1].lyrics).toBe("[instrumental]");
    expect(info.music).toMatchObject({ mode: "ai", file: "audio/music.wav", mood: "melancholic" });
    expect(info.files["audio/music.wav"]).toBeTypeOf("number");

    const ranged = await fetch(`${base}/files/${id}/renders/film.mp4`, { headers: { range: "bytes=0-99" } });
    expect(ranged.status).toBe(206);
    expect((await ranged.arrayBuffer()).byteLength).toBe(100);
    expect(ranged.headers.get("content-disposition")).toBeNull();
    expect(info.downloadFilename).toBe("Last Employee.mp4");
    const download = await fetch(`${base}/files/${id}/renders/film.mp4?download=1`, { headers: { range: "bytes=0-99" } });
    expect(download.status).toBe(206);
    expect(download.headers.get("content-type")).toBe("video/mp4");
    expect(download.headers.get("content-disposition")).toContain('filename="Last Employee.mp4"');
    expect(download.headers.get("content-disposition")).toContain("filename*=UTF-8''Last%20Employee.mp4");
    expect((await download.arrayBuffer()).byteLength).toBe(100);
    expect((await fetch(`${base}/files/${id}/../../etc/passwd`)).status).toBe(404);

    // the player streams the film under its working title, so the browser's own "Download" saves "Last Employee.mp4"
    const named = `${base}/film/${id}/${encodeURIComponent("Last Employee.mp4")}`;
    const inline = await fetch(named, { headers: { range: "bytes=0-99" } });
    expect(inline.status).toBe(206);
    expect(inline.headers.get("content-type")).toBe("video/mp4");
    expect(inline.headers.get("content-disposition")).toBeNull();
    expect((await inline.arrayBuffer()).byteLength).toBe(100);
    const named1 = await fetch(named + "?download=1");
    expect(named1.headers.get("content-disposition")).toContain('filename="Last Employee.mp4"');
    await named1.arrayBuffer();
    expect((await fetch(`${base}/film/..%2F..%2Fetc/passwd`)).status).toBe(400); // bad project id
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("function filmUrl(info)");
    expect(html).toContain("⬇ Download ${esc(name)}");

    const list = await api("/api/projects");
    expect(list.data[0]).toMatchObject({ id, title: "The Last Employee", hasFilm: true });

    const before = { edit: calls.edit, speech: calls.speech };
    const r = await api(`/api/projects/${id}/shots/shot_003`, { method: "POST", body: { visual: "Daniel kneels at the gate", narration: "Daniel stood outside the factory" } });
    expect(r.status).toBe(202);
    const after = await waitIdle(id);
    expect(after.job.error).toBeNull();
    expect(after.storyboard.shots[2].visual).toBe("Daniel kneels at the gate");
    expect(calls.edit).toBe(before.edit + 1);
    expect(calls.speech).toBe(before.speech + 1);
    expect(calls.music).toBe(1); // redrawing a shot keeps the score
    expect(after.files["renders/film.mp4"]).toBeTypeOf("number");

    // upload own track → replaces the AI score
    const { execFileSync } = await import("node:child_process");
    const track = path.join(dir, "mine.mp3");
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=330:d=2", track]);
    const { readFileSync } = await import("node:fs");
    const up = await fetch(`${base}/api/projects/${id}/music`, { method: "POST", headers: { "x-filename": "mine.mp3" }, body: readFileSync(track) });
    expect(up.status).toBe(201);
    let st = (await api(`/api/projects/${id}`)).data;
    expect(st.settings).toMatchObject({ musicMode: "file", music: "music/upload.mp3" });
    expect(st.files["renders/film.mp4"]).toBeUndefined();
    expect(st.music).toBeNull();
    await api(`/api/projects/${id}/run`, { method: "POST", body: {} });
    st = await waitIdle(id);
    expect(st.job.error).toBeNull();
    expect(st.music).toMatchObject({ mode: "file", file: "music/upload.mp3" });
    expect(st.files["renders/film.mp4"]).toBeTypeOf("number");
    expect(calls.music).toBe(1);

    // switch to no music via settings
    const set = await api(`/api/projects/${id}/settings`, { method: "PUT", body: { musicMode: "none" } });
    expect(set.data.musicChanged).toBe(true);
    st = (await api(`/api/projects/${id}`)).data;
    expect(st.settings.music).toBeUndefined();
    expect(st.settings.width).toBe(360); // settings are merged, not replaced
    expect((await fetch(`${base}/api/projects/${id}/music`, { method: "POST", headers: { "x-filename": "x.exe" }, body: "x" })).status).toBe(400);
  }, 240_000);

  it("rejects bad ids and empty scripts", async () => {
    expect((await api("/api/projects/..%2F..")).status).toBe(400);
    expect((await api("/api/projects", { method: "POST", body: { script: "  " } })).status).toBe(400);
  });
});
