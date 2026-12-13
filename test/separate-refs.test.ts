import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production } from "../src/pipeline.js";
import { separateRefs } from "../src/directors/panel-artist.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const base = { apiKey: "test", width: 360, height: 640, fps: 12, concurrency: 1, engine: "ffmpeg" as const, musicMode: "none" as const, pacing: "fast" as const, qa: false };

/** The fake DeepInfra, plus a RunPod Klein worker at http://gpu:9000 that records the reference images it gets. */
function withRunpod() {
  const inner = fakeDeepInfra();
  const edits: { images: number; prompt: string }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
    if (u === "http://gpu:9000/ping") return new Response("{}", { status: 200 });
    if (u === "http://gpu:9000/v1/images/generations") return inner.fetchImpl("https://api.deepinfra.com/v1/openai/images/generations", init);
    if (u === "http://gpu:9000/v1/images/edits") {
      const form = init!.body as FormData;
      edits.push({ images: form.getAll("image").length, prompt: String(form.get("prompt")) });
      return inner.fetchImpl("https://api.deepinfra.com/v1/images/edits", init);
    }
    return inner.fetchImpl(url, init);
  }) as typeof fetch;
  return { fetchImpl, edits, calls: inner.calls };
}

describe("references sent apart to your own Klein server (no glued model sheet)", () => {
  it("RunPod: each character and the location go as separate images, named image 1, 2, ... in the prompt", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-refs-"));
    const cfg = { ...base, imageProvider: "local" as const, imageBaseUrl: "http://gpu:9000" };
    const { fetchImpl, edits } = withRunpod();
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "panels" });

    expect(edits.length).toBeGreaterThan(0);
    // a shot with Daniel in the factory: 2 images, Daniel first, then the location
    const withLoc = edits.find((e) => /image 2 is the Automated factory/.test(e.prompt));
    expect(withLoc?.images).toBe(2);
    expect(withLoc!.prompt).toMatch(/Reference images: image 1 is (Daniel|Father)/);
    expect(withLoc!.prompt).not.toMatch(/model sheet|left to right|\bpanels?\b/i);
    expect(logs.some((l) => /refs×\d/.test(l))).toBe(true);
  });

  it("DeepInfra keeps the one-image model sheet", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-refs-di-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    await Production.create(dir, SCRIPT, base, fetchImpl);
    await new Production(dir, base, fetchImpl, () => {}).run({ to: "panels" });
    expect(calls.prompts.some((p) => p.kind === "edit" && /model sheet showing, left to right/.test(p.prompt))).toBe(true);
  });

  it("never more than Klein's 4 references: 3 characters + the location", () => {
    const c = (id: string) => ({ id, name: id, prompt: id, master: `characters/${id}/master.png` });
    const loc = { id: "l", name: "Room", prompt: "room", reference: "locations/l.png" };
    const r = separateRefs([c("a"), c("b"), c("c"), c("d")], loc);
    expect(r.files).toEqual(["characters/a/master.png", "characters/b/master.png", "characters/c/master.png", "locations/l.png"]);
    expect(separateRefs([c("a"), c("b"), c("c"), c("d"), c("e")], undefined).files).toHaveLength(4);
  });
});
