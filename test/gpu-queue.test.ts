import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { Production } from "../src/pipeline.js";
import { DeepInfra, sleep } from "../src/providers/deepinfra.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const PNG = Buffer.from("fakepng");
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("one queue for the GPU: it draws while the art check reviews", () => {
  it("on RunPod, the next panels are drawn while earlier ones are still being reviewed", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-queue-"));
    const inner = fakeDeepInfra();
    const events: string[] = [];
    let imagesInFlight = 0, maxImagesInFlight = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
      if (u === "http://gpu:9000/ping") return new Response("{}", { status: 200 });
      if (u.startsWith("http://gpu:9000/v1/images/")) {
        imagesInFlight++;
        maxImagesInFlight = Math.max(maxImagesInFlight, imagesInFlight);
        events.push("draw");
        await sleep(10);
        imagesInFlight--;
        const di = u.endsWith("/edits") ? "https://api.deepinfra.com/v1/images/edits" : "https://api.deepinfra.com/v1/openai/images/generations";
        return inner.fetchImpl(di, init);
      }
      if (u.endsWith("/chat/completions") && Array.isArray(JSON.parse(String(init!.body)).messages[1]?.content)) {
        await sleep(120); // the art check is much slower than a drawing
        events.push("reviewed");
      }
      return inner.fetchImpl(url, init);
    }) as typeof fetch;
    const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, engine: "ffmpeg" as const, musicMode: "none" as const, pacing: "fast" as const, imageProvider: "local" as const, imageBaseUrl: "http://gpu:9000", keepWarmSeconds: 0 };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, () => {}).run({ to: "cast" }); // cast + world: 4 references
    expect(maxImagesInFlight).toBe(1); // still one at a time on the GPU
    // all 4 references were drawn back to back, before the first review came back
    expect(events.slice(0, 4)).toEqual(["draw", "draw", "draw", "draw"]);

    events.length = 0;
    await new Production(dir, cfg, fetchImpl, () => {}).run({ to: "panels" });
    const firstReview = events.indexOf("reviewed");
    expect(events.slice(0, firstReview).filter((e) => e === "draw").length).toBeGreaterThanOrEqual(5); // 6 panels queued at once
  }, 30_000);
});

describe("keep-warm: tiny images only when the queue has run dry", () => {
  const local = (o: object = {}) => loadConfig({ apiKey: "k", imageProvider: "local", imageBaseUrl: "http://gpu:9000", ...o });
  function server(drawMs = 0) {
    const seen: { size: string; steps?: number }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
      if (url.endsWith("/ping")) return new Response("{}", { status: 200 });
      const b = init.body instanceof FormData ? { size: String(init.body.get("size")) } : JSON.parse(String(init.body));
      seen.push({ size: b.size, steps: b.steps });
      if (drawMs) await sleep(drawMs);
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  }

  it("sends a tiny 1-step 256 px image after the GPU has been idle for keepWarmSeconds, and stops when switched off", async () => {
    const { fetchImpl, seen } = server();
    const di = new DeepInfra(local({ keepWarmSeconds: 0.5 }), fetchImpl);
    await di.generateImage("panel", "768x1344");
    di.keepWarm(true);
    await sleep(2300);
    di.keepWarm(false);
    const tiny = seen.filter((s) => s.size === "256x256");
    expect(tiny.length).toBeGreaterThanOrEqual(1);
    expect(tiny.every((s) => s.steps === 1)).toBe(true);
    expect(di.keepWarmSent).toBe(tiny.length);
    const after = seen.length;
    await sleep(1500);
    expect(seen.length).toBe(after);
  }, 10_000);

  it("never while real images keep the GPU busy", async () => {
    const { fetchImpl, seen } = server(50);
    const di = new DeepInfra(local({ keepWarmSeconds: 1 }), fetchImpl);
    await di.generateImage("first", "768x1344");
    di.keepWarm(true);
    for (let i = 0; i < 8; i++) {
      await di.generateImage(`panel ${i}`, "768x1344");
      await sleep(250);
    }
    di.keepWarm(false);
    expect(seen.filter((s) => s.size === "256x256")).toHaveLength(0);
  }, 10_000);

  it("is off on DeepInfra and on your own PC (no idle timeout there); on for a RunPod URL", () => {
    expect(loadConfig({ apiKey: "k", imageProvider: "deepinfra" }).keepWarmSeconds).toBe(0);
    expect(local().keepWarmSeconds).toBe(0); // http://gpu:9000, a server on your PC
    expect(local({ imageBaseUrl: "https://abc123.api.runpod.ai" }).keepWarmSeconds).toBe(3);
    expect(local().panelConcurrency).toBeGreaterThanOrEqual(100);
  });
});
