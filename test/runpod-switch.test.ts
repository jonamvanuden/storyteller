import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { Production } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const KEYS = ["STORYTELLER_IMAGE_PROVIDER", "STORYTELLER_IMAGE_URL", "STORYTELLER_IMAGE_KEY"];
const RUNPOD = "https://abc123.api.runpod.ai";
afterEach(() => {
  KEYS.forEach((k) => delete process.env[k]);
  process.env.STORYTELLER_IMAGE_PROVIDER = "deepinfra"; // the test default (test/setup-env.ts)
});

describe("RunPod image switch: config", () => {
  it("a RunPod URL in .env does not hijack DeepInfra projects", () => {
    process.env.STORYTELLER_IMAGE_URL = RUNPOD;
    process.env.STORYTELLER_IMAGE_KEY = "rp_key";
    const off = loadConfig({ apiKey: "di_key", imageProvider: "deepinfra", quality: "high" });
    expect(off.imageBaseUrl).toBe("https://api.deepinfra.com");
    expect(off.imageApiKey).toBe("di_key");
    expect(off.imageModel).toBe("black-forest-labs/FLUX-2-klein-4b");
    const on = loadConfig({ apiKey: "di_key", imageProvider: "local" });
    expect(on.imageBaseUrl).toBe(RUNPOD);
    expect(on.imageApiKey).toBe("rp_key");
    expect(on.apiKey).toBe("di_key"); // story, voice, music stay on DeepInfra
  });

  it("storyteller-short: the image server (your PC, or a RunPod URL) is the default; STORYTELLER_IMAGE_PROVIDER can still override", () => {
    delete process.env.STORYTELLER_IMAGE_PROVIDER;
    const pc = loadConfig({ apiKey: "di_key" }); // nothing set: Klein on your PC
    expect(pc.imageProvider).toBe("local");
    expect(pc.imageBaseUrl).toBe("http://127.0.0.1:8000");
    process.env.STORYTELLER_IMAGE_URL = RUNPOD;
    process.env.STORYTELLER_IMAGE_KEY = "rp_key";
    const on = loadConfig({ apiKey: "di_key" });
    expect(on.imageProvider).toBe("local");
    expect(on.imageBaseUrl).toBe(RUNPOD);
    process.env.STORYTELLER_IMAGE_PROVIDER = "deepinfra";
    expect(loadConfig({ apiKey: "di_key" }).imageProvider).toBe("deepinfra");
  });

  it("the project setting wins over the .env default, both ways", async () => {
    process.env.STORYTELLER_IMAGE_URL = RUNPOD;
    process.env.STORYTELLER_IMAGE_PROVIDER = "local";
    const { fetchImpl } = fakeDeepInfra();
    const mk = async (settings: object | null) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "st-rp-"));
      await Production.create(dir, SCRIPT, { apiKey: "k" }, fetchImpl);
      if (settings) (await import("node:fs")).writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings));
      return new Production(dir, { apiKey: "k" }, fetchImpl, () => {}).cfg;
    };
    expect((await mk({ imageProvider: "deepinfra" })).imageBaseUrl).toBe("https://api.deepinfra.com");
    expect((await mk({ imageProvider: "local" })).imageBaseUrl).toBe(RUNPOD);
    expect((await mk(null)).imageProvider).toBe("local"); // no setting: the .env default
  });
});

describe("RunPod image switch: studio", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-rp-studio-"));
  const { fetchImpl } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg", qa: false } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());
  const post = (p: string, body: unknown) =>
    fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));

  it("tells the UI whether RunPod is configured and the default", async () => {
    // storyteller-short: always available (your PC at localhost:8000 unless STORYTELLER_IMAGE_URL says otherwise)
    delete process.env.STORYTELLER_IMAGE_PROVIDER;
    let h = await (await fetch(base + "/api/health")).json();
    expect(h.runpod).toEqual({ configured: true, default: true, url: "http://127.0.0.1:8000" });
    process.env.STORYTELLER_IMAGE_URL = RUNPOD;
    h = await (await fetch(base + "/api/health")).json();
    expect(h.runpod).toEqual({ configured: true, default: true, url: RUNPOD });
    process.env.STORYTELLER_IMAGE_PROVIDER = "deepinfra"; // explicit opt-out
    h = await (await fetch(base + "/api/health")).json();
    expect(h.runpod).toEqual({ configured: true, default: false, url: RUNPOD });
  });

  it("saves the checkbox per film and drops nonsense values", async () => {
    const a = await post("/api/projects", { name: "rp on", script: SCRIPT, settings: { imageProvider: "local" } });
    expect(a.status).toBe(201);
    expect(JSON.parse(readFileSync(path.join(dir, a.data.id, "settings.json"), "utf8")).imageProvider).toBe("local");
    const b = await post("/api/projects", { name: "rp bad", script: SCRIPT, settings: { imageProvider: "evil" } });
    expect(JSON.parse(readFileSync(path.join(dir, b.data.id, "settings.json"), "utf8")).imageProvider).toBeUndefined();
    // switch it off later from the Settings panel
    const off = await post(`/api/projects/${a.data.id}/settings`, { imageProvider: "deepinfra" });
    expect(off.status).toBe(200);
    expect(JSON.parse(readFileSync(path.join(dir, a.data.id, "settings.json"), "utf8")).imageProvider).toBe("deepinfra");
  });

  it("the UI has the checkbox and sends it", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("Use RunPod image gen");
    expect(html).toContain('imageProvider: $("#sRunpod")?.checked ? "local" : "deepinfra"');
  });
});
