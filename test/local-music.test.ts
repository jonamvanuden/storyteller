import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { DeepInfra } from "../src/providers/deepinfra.js";
import { musicGenLabel } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const MP3 = Buffer.from("ID3localmp3");
const KEYS = ["STORYTELLER_MUSIC_PROVIDER", "STORYTELLER_LOCAL_MUSIC_URL", "STORYTELLER_LOCAL_URL", "STORYTELLER_IMAGE_URL"];
afterEach(() => {
  KEYS.forEach((k) => delete process.env[k]);
  process.env.STORYTELLER_MUSIC_PROVIDER = "deepinfra"; // the test default (test/setup-env.ts)
});

describe("Music generation: LOCAL (ACE-Step on your PC) / DEEPINFRA", () => {
  it("defaults to your PC, at the same server as the images; STORYTELLER_MUSIC_PROVIDER=deepinfra opts out", () => {
    delete process.env.STORYTELLER_MUSIC_PROVIDER;
    const c = loadConfig({ apiKey: "di" });
    expect(c.musicProvider).toBe("local");
    expect(c.musicBaseUrl).toBe("http://127.0.0.1:8000");
    process.env.STORYTELLER_LOCAL_URL = "http://127.0.0.1:9000";
    expect(loadConfig({ apiKey: "di" }).musicBaseUrl).toBe("http://127.0.0.1:9000");
    process.env.STORYTELLER_LOCAL_MUSIC_URL = "http://127.0.0.1:9100";
    expect(loadConfig({ apiKey: "di" }).musicBaseUrl).toBe("http://127.0.0.1:9100");
    process.env.STORYTELLER_MUSIC_PROVIDER = "deepinfra";
    expect(loadConfig({ apiKey: "di" }).musicProvider).toBe("deepinfra");
    expect(loadConfig({ apiKey: "di", musicProvider: "local" }).musicProvider).toBe("local"); // the film's choice wins
  });

  it("LOCAL sends DeepInfra's ACE-Step body to your PC, without the DeepInfra key", async () => {
    const seen: { url: string; auth: string | null; body: any }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ audio: MP3.toString("base64"), inference_status: { cost: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "di_key", musicProvider: "local", musicBaseUrl: "http://127.0.0.1:8000" }), fetchImpl);
    const audio = await di.generateMusic("dark synthwave, tense", 47);
    expect(audio.equals(MP3)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("http://127.0.0.1:8000/v1/inference/ACE-Step/acestep-v15-xl-sft");
    expect(seen[0]!.auth).toBeNull();
    expect(seen[0]!.body).toMatchObject({ prompt: "dark synthwave, tense", lyrics: "[instrumental]", instrumental: true, duration: 47, response_format: "mp3" });
  });

  it("DEEPINFRA still goes to DeepInfra with the key", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      urls.push(url + " " + new Headers(init.headers).get("authorization"));
      return new Response(JSON.stringify({ audio: MP3.toString("base64") }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "di_key", musicProvider: "deepinfra" }), fetchImpl);
    await di.generateMusic("lofi", 30);
    expect(urls).toEqual(["https://api.deepinfra.com/v1/inference/ACE-Step/acestep-v15-xl-sft Bearer di_key"]);
  });

  it("the film log says where the score is composed", () => {
    expect(musicGenLabel({ musicProvider: "local", musicBaseUrl: "http://127.0.0.1:8000" })).toBe("Local PC, ACE-Step 1.5 (http://127.0.0.1:8000)");
    expect(musicGenLabel({ musicProvider: "deepinfra", musicBaseUrl: "http://127.0.0.1:8000" })).toBe("DeepInfra (paid per score)");
  });
});

describe("Music generation: studio", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-music-"));
  const { fetchImpl } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg", qa: false } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());
  const post = (p: string, body: unknown) =>
    fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));

  it("has the dropdown, saves the choice per film and drops nonsense", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('id="sMusicGen"');
    expect(html).toContain("LOCAL: ACE-Step 1.5 on my PC");
    expect(html).toContain("DEEPINFRA: paid per score");
    expect(html).toContain('musicProvider: $("#sMusicGen")?.value === "deepinfra" ? "deepinfra" : "local"');
    delete process.env.STORYTELLER_MUSIC_PROVIDER;
    const h = await (await fetch(base + "/api/health")).json();
    expect(h.music).toEqual({ default: "local", url: "http://127.0.0.1:8000" });
    const a = await post("/api/projects", { name: "music local", script: SCRIPT, settings: { musicProvider: "local" } });
    expect(JSON.parse(readFileSync(path.join(dir, a.data.id, "settings.json"), "utf8")).musicProvider).toBe("local");
    const b = await post("/api/projects", { name: "music bad", script: SCRIPT, settings: { musicProvider: "evil" } });
    expect(JSON.parse(readFileSync(path.join(dir, b.data.id, "settings.json"), "utf8")).musicProvider).toBeUndefined();
    const info = await (await fetch(`${base}/api/projects/${a.data.id}`)).json();
    expect(info.musicProvider).toBe("local");
  });
});
