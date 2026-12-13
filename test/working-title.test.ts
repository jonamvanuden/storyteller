import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStudio } from "../src/web/server.js";
import { BIBLE, SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("working title vs the AI's title", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-wt-"));
  const { fetchImpl } = fakeDeepInfra();
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg", qa: false } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());
  const post = (p: string, body: unknown) =>
    fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => (await r.json()) as any);
  const list = async () => {
    const r = (await (await fetch(base + "/api/projects")).json()) as any;
    if (!Array.isArray(r)) throw new Error(JSON.stringify(r));
    return r as any[];
  };

  it("keeps what you typed (the folder is only its slug) and adds the AI title once the script is analysed", async () => {
    const { id } = await post("/api/projects", { name: "Drama: the Drawer", script: SCRIPT });
    expect(id).not.toBe("Drama: the Drawer");
    let p = (await list()).find((x) => x.id === id);
    expect(p).toMatchObject({ workingTitle: "Drama: the Drawer", aiTitle: null });
    // the story analyst names the film
    writeFileSync(path.join(dir, id, "story-bible.json"), JSON.stringify({ ...BIBLE, title: "Rate Your Face" }));
    p = (await list()).find((x) => x.id === id);
    expect(p).toMatchObject({ workingTitle: "Drama: the Drawer", aiTitle: "Rate Your Face" });
    const info = (await (await fetch(`${base}/api/projects/${id}`)).json()) as any;
    expect(info.workingTitle).toBe("Drama: the Drawer");
  });

  it("films without a typed title (and older films) show their folder name as working title", async () => {
    const { id } = await post("/api/projects", { script: SCRIPT });
    expect((await list()).find((x) => x.id === id).workingTitle).toBe(id);
  });

  it("the page shows the working title above the AI title", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('class="wtitle" title="Working title"');
    expect(html).toContain('class="wt" title="Working title"');
  });
});
