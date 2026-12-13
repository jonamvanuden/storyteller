import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { DeepInfra, type ImageWait } from "../src/providers/deepinfra.js";
import { Production } from "../src/pipeline.js";
import { SCRIPT } from "./fake-deepinfra.js";

const PNG = Buffer.from("fakepng");
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const local = (o: object = {}) => loadConfig({ apiKey: "di", imageProvider: "local", imageBaseUrl: "https://ep.api.runpod.ai", imageApiKey: "rp", imageWaitPollMs: 1, ...o });

/** A fake RunPod endpoint: /ping answers from a script, images always work. */
function runpod(pings: (number | "hang")[]) {
  const seen = { pings: 0, images: 0, auth: [] as string[] };
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    // RunPod's status API is not available here (as with a key without serverless:read): generic messages
    if (url.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
    seen.auth.push(String((init.headers as Record<string, string>)?.Authorization ?? ""));
    if (url.endsWith("/ping")) {
      const next = pings[Math.min(seen.pings++, pings.length - 1)]!;
      if (next === "hang") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      return new Response(next === 204 ? null : "{}", { status: next });
    }
    seen.images++;
    return ok({ data: [{ b64_json: PNG.toString("base64") }] });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

describe("waiting for the RunPod image server", () => {
  it("reports 'no GPU' then 'loading', then draws once it is ready", async () => {
    const { fetchImpl, seen } = runpod(["hang", 502, 204, 204, 200]);
    const di = new DeepInfra(local(), fetchImpl);
    const states: (string | null)[] = [];
    di.onWait = (w) => states.push(w ? w.state : null);
    expect(await di.generateImage("p", "768x1344")).toEqual(PNG);
    expect(states).toEqual(["gpu", "gpu", "loading", "loading", null]);
    expect(seen.pings).toBe(5);
    expect(seen.images).toBe(1);
    expect(seen.auth[0]).toBe("Bearer rp"); // the ping uses the RunPod key
  });

  it("does not ping again while the server answered recently, and all parallel calls share one wait", async () => {
    const { fetchImpl, seen } = runpod([204, 200]);
    const di = new DeepInfra(local(), fetchImpl);
    await Promise.all([di.generateImage("a", "768x1344"), di.editImage(PNG, "b", "768x1344"), di.generateImage("c", "768x1344")]);
    expect(seen.pings).toBe(2);
    await di.generateImage("d", "768x1344");
    expect(seen.pings).toBe(2);
    expect(seen.images).toBe(4);
  });

  it("a server without /ping (404) is just used", async () => {
    const { fetchImpl, seen } = runpod([404]);
    const di = new DeepInfra(local(), fetchImpl);
    const states: unknown[] = [];
    di.onWait = (w) => states.push(w);
    await di.generateImage("p", "768x1344");
    expect(states).toEqual([]);
    expect(seen.images).toBe(1);
  });

  it("gives up after the configured wait with a clear message", async () => {
    const { fetchImpl, seen } = runpod(["hang"]);
    const di = new DeepInfra(local({ imageWaitMinutes: 0.0005 }), fetchImpl);
    await expect(di.generateImage("p", "768x1344")).rejects.toThrow(/not ready after .*no GPU worker came up.*Resume the film/);
    expect(seen.images).toBe(0);
  });

  it("a wrong RunPod key fails at once", async () => {
    const { fetchImpl } = runpod([401]);
    await expect(new DeepInfra(local(), fetchImpl).generateImage("p", "768x1344")).rejects.toThrow(/refused the key.*STORYTELLER_IMAGE_KEY/);
  });

  it("DeepInfra images never ping", async () => {
    const { fetchImpl, seen } = runpod([200]);
    await new DeepInfra(loadConfig({ apiKey: "di" }), fetchImpl).generateImage("p", "768x1344");
    expect(seen.pings).toBe(0);
  });

  it("a hung image request times out and is retried instead of blocking forever", async () => {
    let calls = 0;
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.endsWith("/ping")) return new Response("{}", { status: 200 });
      if (calls++ === 0)
        return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(local({ imageTimeoutMs: 50 }), fetchImpl);
    expect(await di.generateImage("p", "768x1344")).toEqual(PNG);
    expect(calls).toBe(2);
  });

  it("a stalled edit upload (RunPod ClientDisconnect) is cut off, the worker re-checked, and retried", async () => {
    let edits = 0, pings = 0;
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
      if (url.endsWith("/ping")) {
        pings++;
        return new Response("{}", { status: 200 });
      }
      edits++;
      // 1st: the upload stalls until we give up · 2nd: the connection drops · 3rd: works
      if (edits === 1) return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
      if (edits === 2) throw new TypeError("fetch failed");
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(local({ imageTimeoutMs: 50, editFallbackModel: "" }), fetchImpl);
    const retries: string[] = [];
    di.onImageRetry = (r) => retries.push(`${r.attempt}:${r.reason}`);
    expect(await di.editImage(PNG, "p", "768x1344")).toEqual(PNG);
    expect(edits).toBe(3);
    expect(retries).toEqual(["1:no answer after 0 s", "2:fetch failed"]);
    expect(pings).toBe(3); // once before drawing, then again before each retry
  }, 15_000);

  it("a warm worker gets 2 minutes per image by default, not 5", () => {
    expect(loadConfig({ apiKey: "k" }).imageTimeoutMs).toBe(120_000);
  });
});

describe("the film log and the studio status", () => {
  it("logs the wait and hands the live status to the studio", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-wait-"));
    const { fetchImpl } = runpod(["hang", 204, 200]);
    const cfg = { apiKey: "di", imageProvider: "local" as const, imageBaseUrl: "https://ep.api.runpod.ai", imageWaitPollMs: 1 };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    const prod = new Production(dir, cfg, fetchImpl, (m) => logs.push(m));
    const status: (ImageWait | null)[] = [];
    prod.onStatus = (w) => status.push(w);
    await prod.di.generateImage("p", "768x1344");
    expect(status.map((s) => s?.state ?? null)).toEqual(["gpu", "loading", null]);
    expect(logs.some((l) => l.includes("⏳ image server: waiting for a GPU worker"))).toBe(true);
    expect(logs.some((l) => l.includes("⏳ image server: worker is up, loading the models"))).toBe(true);
    expect(logs.some((l) => l.includes("✓ image server ready after"))).toBe(true);
  });

  it("the studio page shows the badge with a ticking timer", async () => {
    const { UI_HTML } = await import("../src/web/ui.js");
    expect(UI_HTML).toContain("Waiting for the image server");
    expect(UI_HTML).toContain("data-since");
  });
});

describe("storyteller-short: Klein on your PC", () => {
  it("says the PC's image server isn't answering (not 'waiting for a RunPod GPU')", async () => {
    let pings = 0;
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/ping")) {
        if (pings++ < 2) throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
        return new Response("{}", { status: 200 });
      }
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "di", imageProvider: "local", imageBaseUrl: "http://127.0.0.1:8000", imageWaitPollMs: 1 }), fetchImpl);
    const messages: string[] = [];
    di.onWait = (w) => w?.message && messages.push(w.message);
    await di.generateImage("p", "768x1344");
    expect(messages[0]).toBe("the image server on your PC (http://127.0.0.1:8000) is not answering: start Klein 4B there");
  });
});
