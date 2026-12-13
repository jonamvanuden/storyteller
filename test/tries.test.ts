import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("storyboard: every try of a panel, with the art check's verdict", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "st-tries-"));
  const film = path.join(root, "film");
  mkdirSync(path.join(film, "shots", ".qa"), { recursive: true });
  writeFileSync(path.join(film, "script.txt"), SCRIPT);
  for (const n of [1, 2]) execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", path.join(film, "shots", ".qa", `shot_001-a${n}.png`)]);
  writeFileSync(
    path.join(film, "shots", ".qa", "shot_001.json"),
    JSON.stringify({
      shotId: "shot_001", passed: true, chosen: 2, score: 8,
      attempts: [
        { attempt: 1, mode: "sheet", file: "shots/.qa/shot_001-a1.png", review: { score: 4, pass: false, issues: ["multi_panel"], notes: "Two panels.", fix: "", hard: [] } },
        { attempt: 2, mode: "single-ref", file: "shots/.qa/shot_001-a2.png", fix: "Exactly ONE image.", review: { score: 8, pass: true, issues: [], notes: "Good.", fix: "", hard: [] } },
        { attempt: 3, mode: "text", file: "shots/.qa/missing.png", error: "edit failed", review: null },
      ],
    }),
  );
  const studio = createStudio({ projectsDir: root, port: 0, host: "127.0.0.1", fetchImpl: fakeDeepInfra().fetchImpl, baseConfig: { apiKey: "t" } });
  let base = "";
  beforeAll(async () => (base = await studio.listen()));
  afterAll(() => studio.close());

  it("sends each try with its picture and verdict; the pictures are served", async () => {
    const info = (await (await fetch(`${base}/api/projects/film`)).json()) as any;
    const qa = info.qa.shot_001;
    expect(qa).toMatchObject({ chosen: 2, attempts: 3 });
    expect(qa.tries[0]).toMatchObject({ n: 1, file: "shots/.qa/shot_001-a1.png", score: 4, pass: false, issues: ["multi_panel"], notes: "Two panels.", mode: "sheet" });
    expect(qa.tries[1]).toMatchObject({ n: 2, pass: true, fix: "Exactly ONE image." });
    expect(qa.tries[2]).toMatchObject({ n: 3, file: null, error: "edit failed" }); // a try without a picture is listed, not shown
    expect(qa.tries[0].v).toBeGreaterThan(0);
    const img = await fetch(`${base}/files/film/${qa.tries[0].file}?v=${qa.tries[0].v}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
  });

  it("the page has the ‹ › try browser", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("tryStep(");
    expect(html).toContain("✗ rejected");
  });
});
