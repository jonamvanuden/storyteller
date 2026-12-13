import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("studio: no quality dropdown, always the best models", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-models-"));
  const inner = fakeDeepInfra();
  const chatModels: string[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/chat/completions")) chatModels.push(JSON.parse(String(init!.body)).model);
    return inner.fetchImpl(url, init);
  }) as typeof fetch;
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg" } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());
  const post = (p: string, body: unknown) =>
    fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => (await r.json()) as any);

  it("the page has no quality dropdown and lists the models instead", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).not.toContain("sQuality");
    expect(html).toContain("modelsInfo()");
    const h = (await (await fetch(base + "/api/health")).json()) as any;
    expect(h.models).toMatchObject({
      llm: "deepseek-ai/DeepSeek-V3.1",
      image: "black-forest-labs/FLUX-2-klein-4b",
      qa: "Qwen/Qwen3-VL-235B-A22B-Instruct",
      qaFallback: "Qwen/Qwen3-VL-30B-A3B-Instruct",
    });
  });

  it("quality is no longer saved, and an old film's saved quality is ignored", async () => {
    const { id } = await post("/api/projects", { name: "q", script: SCRIPT, settings: { quality: "low" } });
    expect(JSON.parse(readFileSync(path.join(dir, id, "settings.json"), "utf8")).quality).toBeUndefined();
    // an old film that saved "low" still gets the best models when it runs
    writeFileSync(path.join(dir, id, "settings.json"), JSON.stringify({ quality: "low" }));
    const r = await fetch(`${base}/api/projects/${id}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: "analyze" }) });
    expect(r.status).toBe(202);
    for (let i = 0; i < 100 && !chatModels.length; i++) await new Promise((res) => setTimeout(res, 50));
    expect(chatModels[0]).toBe("deepseek-ai/DeepSeek-V3.1"); // high, not low's Llama
  });
});
