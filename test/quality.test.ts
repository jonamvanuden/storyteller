import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, QUALITY_PRESETS } from "../src/config.js";
import { Production } from "../src/pipeline.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("quality presets", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("medium is the default", () => {
    const c = loadConfig({});
    expect(c.quality).toBe("medium");
    expect(c.llmModel).toBe(QUALITY_PRESETS.medium.llmModel);
    expect(c.qa).toBe(true);
  });

  it("low = cheap, no art check; high = FLUX.2 Klein 4B with strict check", () => {
    const low = loadConfig({ quality: "low" });
    expect(low.imageModel).toBe("black-forest-labs/FLUX-1-schnell");
    expect(low.qa).toBe(false);
    const high = loadConfig({ quality: "high" });
    expect(high.imageModel).toBe("black-forest-labs/FLUX-2-klein-4b");
    expect(high.editModel).toBe("black-forest-labs/FLUX-2-klein-4b");
    expect(high.editFallbackModel).toBe("black-forest-labs/FLUX.1-Kontext-dev");
    expect(high.qaRetries).toBe(3);
    expect(high.imageSize).toBe("768x1344");
    expect(loadConfig({ quality: "high", width: 1920, height: 1080 }).imageSize).toBe("1344x768");
    for (const p of Object.values(QUALITY_PRESETS))
      for (const size of Object.values(p.sizes)) for (const n of size.split("x").map(Number)) expect(n % 32).toBe(0);
  });

  it("env and explicit options override the preset", () => {
    process.env.STORYTELLER_IMAGE_MODEL = "my/model";
    process.env.STORYTELLER_QUALITY = "high";
    expect(loadConfig({}).imageModel).toBe("my/model");
    expect(loadConfig({}).quality).toBe("high");
    expect(loadConfig({ quality: "low", qa: true }).qa).toBe(true);
  });

  it("high quality falls back from Klein 4B to Kontext when edits are rejected", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-quality-"));
    const { fetchImpl, calls } = fakeDeepInfra({ rejectEditModel: "black-forest-labs/FLUX-2-klein-4b" });
    const cfg = { apiKey: "t", quality: "high" as const, qa: false, engine: "ffmpeg" as const, musicMode: "none" as const, concurrency: 1, pacing: "fast" as const };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, () => {}).run({ to: "panels" });
    expect(calls.genModels.every((m) => m.startsWith("black-forest-labs/FLUX-2-klein-4b@"))).toBe(true);
    expect(calls.editModels).toContain("black-forest-labs/FLUX-2-klein-4b@768x1344");
    expect(calls.editModels).toContain("black-forest-labs/FLUX.1-Kontext-dev@768x1344");
    // every rejected FLUX.2 edit was retried on Kontext, none dropped to text-only
    const pro = calls.editModels.filter((m) => m.includes("klein-4b")).length;
    const kontext = calls.editModels.filter((m) => m.includes("Kontext")).length;
    expect(kontext).toBe(pro);
  }, 120_000);
});
