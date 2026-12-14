import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { Production } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const KEYS = ["STORYTELLER_IMAGE_PROVIDER", "STORYTELLER_IMAGE_URL", "STORYTELLER_IMAGE_KEY", "STORYTELLER_LOCAL_URL", "STORYTELLER_LOCAL_KEY", "STORYTELLER_RUNPOD_URL", "STORYTELLER_RUNPOD_KEY", "STORYTELLER_IMAGE_SERVER"];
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

  it("the image server (your PC, or a RunPod URL) is the default; STORYTELLER_IMAGE_PROVIDER can still override", () => {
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
    // always available (your PC at localhost:8000 unless STORYTELLER_IMAGE_URL says otherwise)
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

  it("the UI has the Image generation dropdown (LOCAL / RUNPOD / DEEPINFRA) and sends it", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('id="sImageGen"');
    expect(html).toContain("LOCAL: Klein 4B on my PC");
    expect(html).toContain("RUNPOD: my Klein endpoint");
    expect(html).toContain("DEEPINFRA: paid per image");
    expect(html).toContain('imageProvider: $("#sImageGen").value === "deepinfra" ? "deepinfra" : "local"');
    expect(html).toContain('imageServer: $("#sImageGen").value === "runpod" ? "runpod"');
  });

  it("saves the image server per film, drops nonsense, and reports both servers", async () => {
    process.env.STORYTELLER_LOCAL_URL = "http://127.0.0.1:8000";
    process.env.STORYTELLER_RUNPOD_URL = RUNPOD;
    const h = await (await fetch(base + "/api/health")).json();
    expect(h.imageServers).toEqual({ pc: "http://127.0.0.1:8000", runpod: RUNPOD, default: "pc" });
    const a = await post("/api/projects", { name: "rp server", script: SCRIPT, settings: { imageProvider: "local", imageServer: "runpod" } });
    expect(JSON.parse(readFileSync(path.join(dir, a.data.id, "settings.json"), "utf8")).imageServer).toBe("runpod");
    const b = await post("/api/projects", { name: "rp server bad", script: SCRIPT, settings: { imageProvider: "local", imageServer: "evil" } });
    expect(JSON.parse(readFileSync(path.join(dir, b.data.id, "settings.json"), "utf8")).imageServer).toBeUndefined();
    const info = await (await fetch(`${base}/api/projects/${a.data.id}`)).json();
    expect(info.imageProvider).toBe("local");
    expect(info.imageServer).toBe("runpod");
  });
});

describe("Image generation: LOCAL / RUNPOD / DEEPINFRA", () => {
  it("LOCAL and RUNPOD each use their own URL and key", () => {
    process.env.STORYTELLER_LOCAL_URL = "http://127.0.0.1:8000";
    process.env.STORYTELLER_RUNPOD_URL = RUNPOD;
    process.env.STORYTELLER_RUNPOD_KEY = "rp_key";
    const pc = loadConfig({ apiKey: "di", imageProvider: "local", imageServer: "pc" });
    expect(pc.imageBaseUrl).toBe("http://127.0.0.1:8000");
    expect(pc.imageApiKey).toBe("");
    expect(pc.keepWarmSeconds).toBe(0);
    const rp = loadConfig({ apiKey: "di", imageProvider: "local", imageServer: "runpod" });
    expect(rp.imageBaseUrl).toBe(RUNPOD);
    expect(rp.imageApiKey).toBe("rp_key");
    expect(rp.keepWarmSeconds).toBe(3);
    const di = loadConfig({ apiKey: "di", imageProvider: "deepinfra", imageServer: "runpod" });
    expect(di.imageBaseUrl).toBe("https://api.deepinfra.com");
    expect(di.imageApiKey).toBe("di");
  });

  it("old .env with only STORYTELLER_IMAGE_URL keeps working: a RunPod URL is the RunPod server, anything else your PC", () => {
    process.env.STORYTELLER_IMAGE_URL = RUNPOD;
    process.env.STORYTELLER_IMAGE_KEY = "rp_key";
    const rp = loadConfig({ apiKey: "di", imageProvider: "local" });
    expect(rp.imageServer).toBe("runpod");
    expect(rp.imageBaseUrl).toBe(RUNPOD);
    const pc = loadConfig({ apiKey: "di", imageProvider: "local", imageServer: "pc" });
    expect(pc.imageBaseUrl).toBe("http://127.0.0.1:8000"); // the RunPod URL is not your PC
    process.env.STORYTELLER_IMAGE_URL = "http://192.168.1.5:8000";
    const lan = loadConfig({ apiKey: "di", imageProvider: "local" });
    expect(lan.imageServer).toBe("pc");
    expect(lan.imageBaseUrl).toBe("http://192.168.1.5:8000");
    expect(lan.imageApiKey).toBe("rp_key"); // STORYTELLER_IMAGE_KEY still goes with STORYTELLER_IMAGE_URL
  });

  it("RUNPOD without a URL stops before anything runs or is deleted, with a clear message", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-rp-nourl-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const prod = await Production.create(path.join(dir, "f"), SCRIPT, { apiKey: "di", engine: "ffmpeg", qa: false, imageProvider: "local", imageServer: "runpod" }, fetchImpl);
    await expect(prod.run({ log: () => {} })).rejects.toThrow(/STORYTELLER_RUNPOD_URL/);
    expect(calls.chat.length + calls.gen + calls.edit).toBe(0);
  });

  it("the film log says where images are drawn", async () => {
    const { imageGenLabel } = await import("../src/pipeline.js");
    expect(imageGenLabel({ imageProvider: "deepinfra", imageServer: "pc", imageBaseUrl: "https://api.deepinfra.com" })).toBe("DeepInfra (paid per image)");
    expect(imageGenLabel({ imageProvider: "local", imageServer: "pc", imageBaseUrl: "http://127.0.0.1:8000" })).toBe("Local PC (http://127.0.0.1:8000)");
    expect(imageGenLabel({ imageProvider: "local", imageServer: "runpod", imageBaseUrl: RUNPOD })).toBe(`RunPod (${RUNPOD})`);
  });
});
