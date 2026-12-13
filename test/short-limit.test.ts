import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { assertShort, shortLength } from "../src/directors/pacing.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}.`).join(" ");

describe("storyteller-short: 20-60 second films only", () => {
  it("measures the script at the narration speed", () => {
    expect(shortLength(words(130)).tooLong).toBe(false); // 50 s
    expect(shortLength(words(200)).tooLong).toBe(true); // 77 s
    expect(shortLength(words(200), 1.4).tooLong).toBe(false); // 55 s at speed 1.4
    expect(shortLength(words(30)).tooShort).toBe(true);
    expect(() => assertShort(words(200))).toThrow(/too long for a short: about 77 s .* cut about 44 words/);
  });

  it("the pipeline refuses a long script before spending anything on images", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-short-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", engine: "ffmpeg" as const, musicMode: "none" as const, qa: false };
    await Production.create(dir, words(300), cfg, fetchImpl);
    await expect(new Production(dir, cfg, fetchImpl, () => {}).run()).rejects.toThrow(/too long for a short/);
    expect(calls.gen + calls.edit).toBe(0);
  });

  it("a normal short logs its length", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-short-ok-"));
    const { fetchImpl } = fakeDeepInfra();
    const cfg = { apiKey: "t", engine: "ffmpeg" as const, musicMode: "none" as const, qa: false };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "analyze" });
    expect(logs.some((l) => /⏱ script: \d+ words ≈ \d+ s at narration speed 1/.test(l))).toBe(true);
  });

  describe("studio", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-short-studio-"));
    const { fetchImpl } = fakeDeepInfra();
    const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg" } });
    let base = "";
    beforeAll(async () => (base = await studio.listen()));
    afterAll(() => studio.close());
    const post = (p: string, body: unknown) =>
      fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));

    it("refuses to create or save a script over 60 s, and counts live in the page", async () => {
      const long = await post("/api/projects", { name: "long", script: words(200) });
      expect(long.status).toBe(400);
      expect(long.data.error).toMatch(/too long for a short/);
      // the same script fits at narration speed 1.4
      expect((await post("/api/projects", { name: "fast", script: words(200), settings: { speechSpeed: 1.4 } })).status).toBe(201);
      const ok = await post("/api/projects", { name: "ok", script: SCRIPT });
      expect(ok.status).toBe(201);
      const save = await fetch(`${base}/api/projects/${ok.data.id}/script`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ script: words(250) }) });
      expect(save.status).toBe(400);
      expect(readFileSync(path.join(dir, ok.data.id, "script.txt"), "utf8").trim()).toBe(SCRIPT.trim());
      const html = await (await fetch(base + "/")).text();
      expect(html).toContain("function shortMeter(");
      expect(html).toContain("20–60 seconds");
    });
  });
});
