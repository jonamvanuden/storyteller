import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Production, type Stage } from "../src/pipeline.js";
import { StoppedError } from "../src/providers/deepinfra.js";
import { explainProblem } from "../src/web/problems.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const cfg = { apiKey: "t", width: 360, height: 640, fps: 12, concurrency: 2, engine: "ffmpeg" as const, qa: false, musicMode: "none" as const, pacing: "fast" as const };

describe("problems are explained with the right buttons", () => {
  it("knows the common failures", () => {
    expect(explainProblem("image server not ready after 60 min (no GPU worker came up; last: no answer yet). Resume the film to try again.", { imageProvider: "local" }))
      .toMatchObject({ kind: "no-gpu", actions: ["keep-waiting", "use-deepinfra", "continue"] });
    expect(explainProblem("image server not ready after 60 min (worker still loading; last: HTTP 204)").title).toMatch(/never finished loading/);
    expect(explainProblem("image server refused the key (HTTP 401): check STORYTELLER_IMAGE_KEY").kind).toBe("runpod-key");
    expect(explainProblem("spawn ffmpeg ENOENT").kind).toBe("ffmpeg");
    expect(explainProblem("spawn ffprobe ENOENT").hint).toMatch(/brew install ffmpeg-full/);
    expect(explainProblem("Local image server /v1/images/edits → HTTP 502: bad gateway", { imageProvider: "local" })).toMatchObject({ kind: "runpod-down", actions: ["continue", "use-deepinfra"] });
    expect(explainProblem("The operation was aborted due to timeout", { imageProvider: "local" }).kind).toBe("runpod-down");
    expect(explainProblem("Missing DeepInfra key: set DEEPINFRA_API_KEY").kind).toBe("deepinfra-key");
    expect(explainProblem("DeepInfra /v1/openai/chat/completions → HTTP 402: insufficient balance").kind).toBe("deepinfra-credit");
    expect(explainProblem("DeepInfra /v1/openai/chat/completions → HTTP 503: overloaded").kind).toBe("deepinfra");
    expect(explainProblem("stopped by you").kind).toBe("stopped");
    expect(explainProblem("something odd")).toMatchObject({ kind: "other", actions: ["continue"] });
  });
});

describe("pipeline: stop and progress", () => {
  it("stops cleanly between steps and keeps what is finished", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-stop-"));
    const { fetchImpl } = fakeDeepInfra();
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, () => {});
    const seen: (Stage | null)[] = [];
    prod.onStage = (s) => {
      seen.push(s);
      if (s === "cast") prod.stop();
    };
    await expect(prod.run()).rejects.toBeInstanceOf(StoppedError);
    expect(seen).toEqual(["analyze", "style", "storyboard", "cast"]);
    expect(existsSync(path.join(dir, "storyboard.json"))).toBe(true);
    expect(existsSync(path.join(dir, "world.json"))).toBe(false);
  });

  it("counts how far the many-file steps got", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-count-"));
    const { fetchImpl } = fakeDeepInfra();
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const prod = new Production(dir, cfg, fetchImpl, () => {});
    await prod.run({ to: "storyboard" });
    let st = Object.fromEntries((await prod.status()).map((s) => [s.stage, s]));
    expect(st.cast!.count).toEqual({ done: 0, total: 2 });
    expect(st.world!.count).toEqual({ done: 0, total: 2 });
    expect(st.panels!.count).toEqual({ done: 0, total: 6 });
    expect(st.narrate!.count).toEqual({ done: 0, total: 5 }); // the silent shot needs no voice
    await prod.run({ to: "panels" });
    st = Object.fromEntries((await prod.status()).map((s) => [s.stage, s]));
    expect(st.cast).toMatchObject({ done: true, count: { done: 2, total: 2 } });
    expect(st.panels).toMatchObject({ done: true, count: { done: 6, total: 6 } });
    expect(st.analyze!.count).toBeUndefined();
  });
});

describe("studio: status, stop, explained errors", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-flow-"));
  const slow = fakeDeepInfra({ imageDelayMs: 400 });
  const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl: slow.fetchImpl, baseConfig: cfg });
  const broken = fakeDeepInfra({ imageStatus: 401 });
  const studio2 = createStudio({ projectsDir: path.join(dir, "b"), port: 0, host: "127.0.0.1", fetchImpl: broken.fetchImpl, baseConfig: cfg });
  let base = "";
  let base2 = "";
  beforeAll(async () => {
    base = await studio.listen();
    base2 = await studio2.listen();
  });
  afterAll(() => {
    studio.close();
    studio2.close();
  });
  const post = (b: string, p: string, body: unknown = {}) =>
    fetch(b + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));
  const info = async (b: string, id: string) => (await (await fetch(`${b}/api/projects/${id}`)).json()) as any;
  const until = async (b: string, id: string, ok: (i: any) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const x = await info(b, id);
      if (ok(x)) return x;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("timeout");
  };

  it("health tells the page how steps depend on each other", async () => {
    const h = await (await fetch(base + "/api/health")).json();
    expect(h.depends.panels).toEqual(["storyboard", "cast", "world"]);
  });

  it("shows the running step and stops on request, keeping the finished work", async () => {
    const { data } = await post(base, "/api/projects", { name: "stop me", script: SCRIPT, settings: {}, start: true });
    const running = await until(base, data.id, (x) => x.job.stage === "cast");
    expect(running.job).toMatchObject({ running: true, outcome: null });
    expect(running.job.startedAt).toBeGreaterThan(0);
    expect((await post(base, `/api/projects/${data.id}/stop`)).status).toBe(200);
    const stopped = await until(base, data.id, (x) => !x.job.running);
    expect(stopped.job).toMatchObject({ outcome: "stopped", problem: { kind: "stopped" } });
    expect(stopped.stages.find((s: any) => s.stage === "storyboard").done).toBe(true);
    expect((await post(base, `/api/projects/${data.id}/stop`)).status).toBe(409); // nothing running now
  });

  it("explains a failure and offers the fix", async () => {
    const { data } = await post(base2, "/api/projects", { name: "broken", script: SCRIPT, settings: {}, start: true });
    const failed = await until(base2, data.id, (x) => !x.job.running && x.job.outcome);
    expect(failed.job.outcome).toBe("failed");
    expect(failed.job.problem).toMatchObject({ kind: "deepinfra-key", actions: ["continue"] });
    expect(failed.job.stage).toBe("cast"); // where it stopped
    expect(failed.imageProvider).toBe("deepinfra");
  });
});
