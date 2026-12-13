import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { createStudio } from "../src/web/server.js";
import { StylePresets } from "../src/style-presets.js";
import { presetSlot } from "../src/directors/panel-artist.js";
import { StyleSchema } from "../src/types.js";
import { SCRIPT, STYLE, fakeDeepInfra } from "./fake-deepinfra.js";

const PNG = (n: number) => Buffer.from(`png-${n}`);
const style = StyleSchema.parse({ ...STYLE, name: "Ink & Red", promptPrefix: "manga illustration, ink and red" });

/** A preset with 3 approved references. */
async function frozenPreset(dir: string) {
  const store = new StylePresets(dir);
  const p = await store.create("Ink & Red", "gritty ink, red screens", "manga", style);
  for (let i = 1; i <= 5; i++) await store.addSample(p.id, PNG(i));
  await store.approve(p.id, ["samples/sample-2.png", "samples/sample-4.png", "samples/sample-5.png"]);
  return { store, id: p.id };
}

describe("style preset store", () => {
  it("draws samples, approves exactly 3 and freezes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-presets-"));
    const store = new StylePresets(dir);
    const p = await store.create("Ink & Red", "gritty ink", "manga", style);
    expect(p.id).toBe("ink-red");
    for (let i = 1; i <= 4; i++) await store.addSample(p.id, PNG(i));
    await expect(store.approve(p.id, ["samples/sample-1.png", "samples/sample-2.png"])).rejects.toThrow(/exactly 3/);
    await expect(store.approve(p.id, ["samples/sample-1.png", "samples/sample-2.png", "samples/nope.png"])).rejects.toThrow(/not a sample/);
    const frozen = await store.approve(p.id, ["samples/sample-3.png", "samples/sample-1.png", "samples/sample-4.png"]);
    expect(frozen.refs).toEqual(["ref-1.png", "ref-2.png", "ref-3.png"]);
    expect(readFileSync(path.join(dir, p.id, "ref-1.png"))).toEqual(PNG(3)); // in the order picked
    expect(frozen.approvedAt).toBeTruthy();
    await expect(store.addSample(p.id, PNG(9))).rejects.toThrow(/frozen/);
    await expect(store.approve(p.id, ["samples/sample-1.png", "samples/sample-2.png", "samples/sample-3.png"])).rejects.toThrow(/frozen/);
  });

  it("the 4th reference: the character, or the location for wide / establishing shots", () => {
    const char = { id: "kai", name: "Kai", prompt: "", master: "characters/kai/master.png" };
    const loc = { id: "room", name: "Room", prompt: "", reference: "locations/room.png" };
    const shot = (shotType: string) => ({ shotType }) as any;
    expect(presetSlot(shot("closeup"), [char], loc)).toMatchObject({ kind: "character" });
    expect(presetSlot(shot("wide"), [char], loc)).toMatchObject({ kind: "location" });
    expect(presetSlot(shot("establishing"), [], loc)).toMatchObject({ kind: "location" });
    expect(presetSlot(shot("wide"), [char], undefined)).toMatchObject({ kind: "character" });
    expect(presetSlot(shot("insert"), [], undefined)).toBeNull();
  });
});

describe("a film in a style preset", () => {
  it("uses the frozen style (no art director) and draws everything from the 3 style images (+ character or location)", async () => {
    const presetsDir = mkdtempSync(path.join(os.tmpdir(), "st-presets-film-"));
    const { id } = await frozenPreset(presetsDir);
    const inner = fakeDeepInfra();
    const edits: { images: number; prompt: string; label: string }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
      if (u === "http://gpu:9000/ping") return new Response("{}", { status: 200 });
      if (u === "http://gpu:9000/v1/images/generations") return inner.fetchImpl("https://api.deepinfra.com/v1/openai/images/generations", init);
      if (u === "http://gpu:9000/v1/images/edits") {
        const form = init!.body as FormData;
        edits.push({ images: form.getAll("image").length, prompt: String(form.get("prompt")), label: "" });
        return inner.fetchImpl("https://api.deepinfra.com/v1/images/edits", init);
      }
      return inner.fetchImpl(url, init);
    }) as typeof fetch;
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-preset-proj-"));
    const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, engine: "ffmpeg" as const, musicMode: "none" as const, qa: false, pacing: "fast" as const, imageProvider: "local" as const, imageBaseUrl: "http://gpu:9000", stylePresetsDir: presetsDir, stylePreset: id };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "panels" });

    expect(inner.calls.chat).not.toContain("art"); // the preset replaces the AI art director
    expect(JSON.parse(readFileSync(path.join(dir, "style.json"), "utf8")).promptPrefix).toBe("manga illustration, ink and red");
    expect(readFileSync(path.join(dir, "style-refs/ref-1.png"))).toEqual(PNG(2)); // the film keeps its own copy
    expect(logs.some((l) => l.includes('style preset "Ink & Red" (frozen, 3 reference images)'))).toBe(true);
    expect(inner.calls.gen).toBe(0); // nothing drawn from text alone
    // portraits + backgrounds: the 3 style images; panels: 3 + the character or location (or 3 when neither)
    const refs = edits.filter((e) => /Character reference portrait|Background art/.test(e.prompt));
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((e) => e.images === 3 && e.prompt.startsWith("Images 1-3 show this film's ART STYLE ONLY"))).toBe(true);
    const panels = edits.filter((e) => !/Character reference portrait|Background art/.test(e.prompt));
    expect(panels.length).toBe(6);
    expect(panels.every((e) => e.prompt.startsWith("Images 1-3 show this film's ART STYLE ONLY"))).toBe(true);
    expect(panels.some((e) => e.images === 4 && /Image 4 is (Daniel|Father): keep their face/.test(e.prompt))).toBe(true);
    expect(panels.some((e) => e.images === 4 && /Image 4 is the (Automated factory|Industrial city): use it for the setting/.test(e.prompt))).toBe(true);
  }, 60_000);

  it("refuses a preset whose 3 references aren't approved yet", async () => {
    const presetsDir = mkdtempSync(path.join(os.tmpdir(), "st-presets-open-"));
    const p = await new StylePresets(presetsDir).create("Draft", "x", "manga", style);
    const { fetchImpl } = fakeDeepInfra();
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-preset-draft-"));
    const cfg = { apiKey: "t", engine: "ffmpeg" as const, musicMode: "none" as const, qa: false, stylePresetsDir: presetsDir, stylePreset: p.id };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await expect(new Production(dir, cfg, fetchImpl, () => {}).run({ to: "style" })).rejects.toThrow(/approve 3 samples on the Styles page/);
  });
});

describe("studio: Styles page", () => {
  const projects = mkdtempSync(path.join(os.tmpdir(), "st-styles-studio-"));
  const presetsDir = mkdtempSync(path.join(os.tmpdir(), "st-styles-lib-"));
  const { fetchImpl, calls } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: projects, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg", stylePresetsDir: presetsDir } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());
  const call = (p: string, method: string, body?: unknown) =>
    fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));

  it("create → the art director writes the style once → 6 samples drawn → approve 3 → frozen and offered to films", async () => {
    const created = await call("/api/styles", "POST", { name: "Ink & Red", description: "gritty ink, red screens", artStyle: "manga" });
    expect(created.status).toBe(201);
    const id = created.data.id;
    expect(calls.chat).toContain("art");
    let p = created.data;
    for (let i = 0; i < 100 && (p.job?.running || p.samples.length < 6); i++) {
      await new Promise((r) => setTimeout(r, 30));
      p = (await call(`/api/styles/${id}`, "GET")).data;
    }
    expect(p.samples).toHaveLength(6);
    expect(p.job.error).toBeNull();
    const img = await fetch(base + p.sampleUrls[0].url);
    expect(img.status).toBe(200);
    // not offered to films before it is approved
    expect((await call("/api/health", "GET")).data.stylePresets).toEqual([]);
    expect((await call(`/api/styles/${id}/approve`, "POST", { pick: [p.samples[0]] })).status).toBe(400);
    const ok = await call(`/api/styles/${id}/approve`, "POST", { pick: [p.samples[1], p.samples[3], p.samples[5]] });
    expect(ok.status).toBe(200);
    expect(ok.data.refUrls).toHaveLength(3);
    expect((await call(`/api/styles/${id}/samples`, "POST", {})).status).toBe(409); // frozen
    const presets = (await call("/api/health", "GET")).data.stylePresets;
    expect(presets).toEqual([{ id, name: "Ink & Red", refs: [`/style-files/${id}/ref-1.png`, `/style-files/${id}/ref-2.png`, `/style-files/${id}/ref-3.png`] }]);
    // a film picks it in its settings
    const film = await call("/api/projects", "POST", { name: "in style", script: SCRIPT, settings: { stylePreset: id } });
    expect(JSON.parse(readFileSync(path.join(projects, film.data.id, "settings.json"), "utf8")).stylePreset).toBe(id);
    // and the page has it
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("function showStyles(");
    expect(html).toContain('id="sPreset"');
    expect((await call(`/api/styles/${id}`, "DELETE")).status).toBe(200);
    expect(existsSync(path.join(presetsDir, id))).toBe(false);
  }, 30_000);
});
