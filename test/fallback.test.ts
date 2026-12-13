import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { DeepInfra } from "../src/providers/deepinfra.js";
import { Production } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const PNG = Buffer.from("fakepng");
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const runpodCfg = (o: object = {}) =>
  ({ apiKey: "di_key", imageProvider: "local" as const, imageBaseUrl: "https://ep.api.runpod.ai", imageApiKey: "rp_key", imageWaitPollMs: 1, ...o });

/** RunPod answers /ping from a script; records where each image request went. */
function endpoints(pings: (number | "hang")[]) {
  const seen = { pings: 0, images: [] as { url: string; auth: string; model: string }[] };
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (url.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
    if (url.endsWith("/ping")) {
      const next = pings[Math.min(seen.pings++, pings.length - 1)]!;
      if (next === "hang") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      return new Response(next === 204 ? null : "{}", { status: next });
    }
    const auth = String((init.headers as Record<string, string>)?.Authorization ?? "");
    const model = init.body instanceof FormData ? String(init.body.get("model")) : JSON.parse(String(init.body)).model;
    seen.images.push({ url, auth, model });
    return ok({ data: [{ b64_json: PNG.toString("base64") }] });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

describe("no RunPod GPU: finish the run on DeepInfra", () => {
  it("switches after the configured minutes and stays switched for the rest of the run", async () => {
    const { fetchImpl, seen } = endpoints(["hang"]);
    const di = new DeepInfra(loadConfig(runpodCfg({ imageFallbackMinutes: 0.0005 })), fetchImpl);
    const fell: number[] = [];
    di.onFallback = (m) => fell.push(m);
    await di.generateImage("a", "768x1344");
    await di.editImage(PNG, "b", "768x1344");
    expect(fell).toEqual([0.0005]);
    expect(seen.images).toEqual([
      { url: "https://api.deepinfra.com/v1/openai/images/generations", auth: "Bearer di_key", model: "black-forest-labs/FLUX-2-klein-4b" },
      { url: "https://api.deepinfra.com/v1/images/edits", auth: "Bearer di_key", model: "black-forest-labs/FLUX-2-klein-4b" },
    ]);
    const pingsAfter = seen.pings;
    await di.generateImage("c", "768x1344");
    expect(seen.pings).toBe(pingsAfter); // no more waiting for RunPod
  });

  it("RunPod gets 7 art-check redraws per panel; a switch to DeepInfra drops back to the paid default", async () => {
    const cfg = loadConfig(runpodCfg({ quality: "high", imageFallbackMinutes: 0.0005 }));
    expect(cfg.qaRetries).toBe(7);
    expect(loadConfig({ apiKey: "k", quality: "high" }).qaRetries).toBe(3); // DeepInfra unchanged
    const { fetchImpl } = endpoints(["hang"]);
    const di = new DeepInfra(cfg, fetchImpl);
    await di.generateImage("a", "768x1344");
    expect(cfg.qaRetries).toBe(3);
  });

  it("does not switch while a worker is up and only loading the models", async () => {
    const { fetchImpl, seen } = endpoints([204, 204, 204, 200]);
    const di = new DeepInfra(loadConfig(runpodCfg({ imageFallbackMinutes: 0.0000001 })), fetchImpl);
    await di.generateImage("a", "768x1344");
    expect(seen.images[0]!.url).toBe("https://ep.api.runpod.ai/v1/images/generations");
  });

  it("is off by default (keeps waiting for RunPod)", () => {
    expect(loadConfig(runpodCfg()).imageFallbackMinutes).toBe(0);
  });

  it("the film log says so, and the film itself stays on RunPod", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-fallback-"));
    const { fetchImpl } = endpoints(["hang"]);
    const cfg = runpodCfg({ imageFallbackMinutes: 0.0005 });
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    await prod.di.generateImage("p", "768x1344");
    expect(prod.fellBack).toBe(true);
    expect(logs.some((l) => l.includes("↪ no RunPod GPU after 0.0005 min: this run finishes its images on DeepInfra"))).toBe(true);
    expect(new Production(dir, runpodCfg(), fetchImpl, () => {}).cfg.imageProvider).toBe("local");
  });
});

describe("studio: fallback setting and notifications", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-fallback-studio-"));
  const { fetchImpl } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "t" } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());

  it("saves the fallback minutes per film, clamped", async () => {
    const make = async (v: unknown) => {
      const r = await fetch(base + "/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ script: SCRIPT, settings: { imageProvider: "local", imageFallbackMinutes: v } }) });
      const { id } = (await r.json()) as { id: string };
      return JSON.parse(readFileSync(path.join(dir, id, "settings.json"), "utf8")).imageFallbackMinutes;
    };
    expect(await make(10)).toBe(10);
    expect(await make(99999)).toBe(600);
    expect(await make(-5)).toBe(0);
  });

  it("the page has the fallback field and the 🔔 notification toggle", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("finish this film's images on DeepInfra");
    expect(html).toContain('id="notifyBtn"');
    expect(html).toContain("new Notification(");
  });
});
