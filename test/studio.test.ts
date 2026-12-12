import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStudio } from "../src/web/server.js";
import { parseEnv } from "../src/env.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

describe("parseEnv", () => {
  it("parses comments, quotes, export and inline comments", () => {
    expect(
      parseEnv(`# c\nDEEPINFRA_API_KEY=abc123\nexport A="x # y"\nB='q'\nC=v # note\n\nbad line\r\nD=`),
    ).toEqual({ DEEPINFRA_API_KEY: "abc123", A: "x # y", B: "q", C: "v", D: "" });
  });
});

describe("web studio", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "st-studio-"));
  const { fetchImpl, calls } = fakeDeepInfra();
  const studio = createStudio({
    projectsDir: dir,
    port: 0,
    host: "127.0.0.1",
    fetchImpl,
    baseConfig: { apiKey: "test", fps: 12, concurrency: 2 },
  });
  let base = "";
  beforeAll(async () => {
    base = await studio.listen();
  });
  afterAll(() => studio.close());

  const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(base + p, {
      method: init.method ?? "GET",
      headers: { "content-type": "application/json" },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  const waitIdle = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const { data } = await api(`/api/projects/${id}`);
      if (!data.job.running) return data;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("timeout");
  };

  it("serves the UI", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain("Storyteller Studio");
  });

  it("creates, directs, serves the film, redraws one shot", async () => {
    const created = await api("/api/projects", {
      method: "POST",
      body: { name: "Last Employee", script: SCRIPT, settings: { width: 360, height: 640, styleHint: "noir manga", bogus: 1 }, start: true },
    });
    expect(created.status).toBe(201);
    const id = created.data.id;
    expect(id).toBe("last-employee");

    const busy = await api(`/api/projects/${id}/run`, { method: "POST", body: {} });
    expect(busy.status).toBe(409);

    const info = await waitIdle(id);
    expect(info.job.error).toBeNull();
    expect(info.stages.every((s: any) => s.done)).toBe(true);
    expect(info.settings).toEqual({ width: 360, height: 640, styleHint: "noir manga" });
    expect(info.files["renders/film.mp4"]).toBeTypeOf("number");
    expect(info.files["characters/daniel/master.png"]).toBeTypeOf("number");
    expect(info.timeline.width).toBe(360);

    const ranged = await fetch(`${base}/files/${id}/renders/film.mp4`, { headers: { range: "bytes=0-99" } });
    expect(ranged.status).toBe(206);
    expect((await ranged.arrayBuffer()).byteLength).toBe(100);
    expect((await fetch(`${base}/files/${id}/../../etc/passwd`)).status).toBe(404);

    const list = await api("/api/projects");
    expect(list.data[0]).toMatchObject({ id, title: "The Last Employee", hasFilm: true });

    const before = { edit: calls.edit, speech: calls.speech };
    const r = await api(`/api/projects/${id}/shots/shot_003`, { method: "POST", body: { visual: "Daniel kneels at the gate", narration: "Daniel stood outside the factory" } });
    expect(r.status).toBe(202);
    const after = await waitIdle(id);
    expect(after.job.error).toBeNull();
    expect(after.storyboard.shots[2].visual).toBe("Daniel kneels at the gate");
    expect(calls.edit).toBe(before.edit + 1);
    expect(calls.speech).toBe(before.speech + 1);
    expect(after.files["renders/film.mp4"]).toBeTypeOf("number");
  }, 240_000);

  it("rejects bad ids and empty scripts", async () => {
    expect((await api("/api/projects/..%2F..")).status).toBe(400);
    expect((await api("/api/projects", { method: "POST", body: { script: "  " } })).status).toBe(400);
  });
});
