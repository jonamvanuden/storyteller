import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DeepInfra } from "../src/providers/deepinfra.js";

const PNG = Buffer.from("fakepng");
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const ENV_KEYS = ["STORYTELLER_IMAGE_PROVIDER", "STORYTELLER_IMAGE_URL", "STORYTELLER_LOCAL_IMAGE_MODEL", "STORYTELLER_IMAGE_KEY", "STORYTELLER_IMAGE_CONCURRENCY", "STORYTELLER_IMAGE_MODEL", "STORYTELLER_EDIT_MODEL", "STORYTELLER_EDIT_FALLBACK_MODEL"];
afterEach(() => {
  ENV_KEYS.forEach((k) => delete process.env[k]);
  process.env.STORYTELLER_IMAGE_PROVIDER = "deepinfra"; // the test default (test/setup-env.ts)
});

describe("image provider config", () => {
  it("defaults to DeepInfra with the preset models", () => {
    const c = loadConfig({ apiKey: "k", quality: "high" });
    expect(c.imageProvider).toBe("deepinfra");
    expect(c.imageModel).toBe("black-forest-labs/FLUX-2-klein-4b");
    expect(c.imageBaseUrl).toBe("https://api.deepinfra.com");
  });
  it("local via env: own url, one model for both, no cloud fallback, one at a time", () => {
    process.env.STORYTELLER_IMAGE_PROVIDER = "local";
    process.env.STORYTELLER_IMAGE_URL = "http://gpu:9000";
    const c = loadConfig({ quality: "high" });
    expect(c.imageProvider).toBe("local");
    expect(c.imageBaseUrl).toBe("http://gpu:9000");
    expect(c.imageModel).toBe("flux2-klein-4b");
    expect(c.editModel).toBe("flux2-klein-4b");
    expect(c.editFallbackModel).toBe("");
    expect(c.imageConcurrency).toBe(1);
    expect(c.imageApiKey).toBe("");
  });
  it("local via override (CLI) picks local defaults too", () => {
    const c = loadConfig({ imageProvider: "local" });
    expect(c.imageBaseUrl).toBe("http://127.0.0.1:8000");
    expect(c.imageModel).toBe("flux2-klein-4b");
  });
});

describe("local image routing", () => {
  it("sends generations and edits to the local server without the DeepInfra key; chat stays on DeepInfra", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get("authorization");
      calls.push({ url, auth });
      if (url.includes("chat/completions")) return ok({ choices: [{ message: { content: "hi" } }] });
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "secret", imageProvider: "local", imageBaseUrl: "http://gpu:9000" }), fetchImpl);
    expect(await di.generateImage("a cat", "768x1344")).toEqual(PNG);
    expect(await di.editImage(PNG, "the cat again", "768x1344")).toEqual(PNG);
    await di.chat([{ role: "user", content: "x" }]);
    // one readiness check first (the server answered, so no second ping), also without the DeepInfra key
    expect(calls[0]).toEqual({ url: "http://gpu:9000/ping", auth: null });
    expect(calls[1]).toEqual({ url: "http://gpu:9000/v1/images/generations", auth: null });
    expect(calls[2]).toEqual({ url: "http://gpu:9000/v1/images/edits", auth: null });
    expect(calls[3]!.url).toBe("https://api.deepinfra.com/v1/openai/chat/completions");
    expect(calls[3]!.auth).toBe("Bearer secret");
    expect(calls).toHaveLength(4);
  });

  it("downloads url responses", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/out/1.png")) return new Response(new Uint8Array(PNG), { status: 200 });
      return ok({ data: [{ url: "/out/1.png" }] });
    }) as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "k", imageProvider: "local", imageBaseUrl: "http://gpu:9000" }), fetchImpl);
    expect(await di.generateImage("a cat", "1024x1024")).toEqual(PNG);
  });

  it("queues image calls one at a time for a local GPU", async () => {
    let active = 0;
    let peak = 0;
    const fetchImpl = (async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "k", imageProvider: "local" }), fetchImpl);
    await Promise.all([1, 2, 3, 4].map((i) => di.generateImage(`p${i}`, "1024x1024")));
    expect(peak).toBe(1);
  });

  it("a failed local edit falls back to DeepInfra only when a fallback model is set", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.startsWith("http://gpu:9000")) return new Response("no edits here", { status: 404 });
      return ok({ data: [{ b64_json: PNG.toString("base64") }] });
    }) as typeof fetch;
    const base = { apiKey: "k", imageProvider: "local" as const, imageBaseUrl: "http://gpu:9000" };
    await expect(new DeepInfra(loadConfig(base), fetchImpl).editImage(PNG, "x", "768x1344")).rejects.toThrow(/Local image server/);
    const di = new DeepInfra(loadConfig({ ...base, editFallbackModel: "black-forest-labs/FLUX.1-Kontext-dev" }), fetchImpl);
    expect(await di.editImage(PNG, "x", "768x1344")).toEqual(PNG);
    expect(urls.at(-1)).toBe("https://api.deepinfra.com/v1/images/edits");
  });
});
