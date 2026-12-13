import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BatchRunner, BatchStore, defaultPhases, type Phase } from "../src/batch/index.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const LONG = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
// the fake storyboard covers SCRIPT, so the writer answers with it (a bit short: it retries, then keeps it)

/** The fake DeepInfra plus the two batch prompts: idea brainstorm and script writer. */
function fake(opts: { tooLong?: string } = {}) {
  const inner = fakeDeepInfra();
  const seen = { ideas: 0, scripts: [] as string[] };
  const reply = (o: unknown) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(o) } }] }), { headers: { "content-type": "application/json" } });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith("/chat/completions")) {
      const body = JSON.parse(String(init!.body));
      const sys = String(body.messages[0].content);
      const user = String(body.messages[1].content);
      if (sys.includes("You invent openings")) {
        const genre = /GENRE: (.*)/.exec(user)![1]!;
        const n = Number(/Write (\d+) ideas/.exec(user)![1]);
        seen.ideas++;
        return reply({ ideas: Array.from({ length: n }, (_, i) => ({ hook: `${genre} hook number ${i + 1}?`, premise: `It was the narrator all along (${genre} ${i + 1}).` })) });
      }
      if (sys.includes("You write the narration")) {
        const hook = /HOOK \(line 1, word for word\): (.*)/.exec(user)![1]!;
        seen.scripts.push(hook);
        return reply({ script: hook === opts.tooLong ? LONG(400) : SCRIPT });
      }
    }
    return inner.fetchImpl(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls: inner.calls, seen };
}

const BASE = { apiKey: "t", width: 360, height: 640, fps: 12, engine: "ffmpeg" as const, musicMode: "none" as const, pacing: "fast" as const, imageProvider: "deepinfra" as const };

describe("batch: ideas → pick → every phase over every short", () => {
  it("brainstorms, keeps your picks, runs phase by phase, one failing short doesn't stop the rest", async () => {
    const store = new BatchStore(mkdtempSync(path.join(os.tmpdir(), "st-batch-")));
    const { fetchImpl, calls, seen } = fake({ tooLong: "horror / ghost story hook number 1?" });
    const b0 = await store.create("Night shift", { qa: true, speechSpeed: 1 }, 20);
    const logs: string[] = [];
    const runner = new BatchRunner(store, b0.id, { fetchImpl, baseConfig: BASE, log: (m) => logs.push(m) });

    const withIdeas = await runner.brainstorm();
    expect(withIdeas.ideas).toHaveLength(20);
    expect(new Set(withIdeas.ideas.map((i) => i.genre)).size).toBe(10); // spread over the genres
    expect(withIdeas.ideas[0]!.id).toBe("i001");

    const pickIds = [withIdeas.ideas[0]!.id, withIdeas.ideas[2]!.id, withIdeas.ideas[5]!.id];
    const picked = await store.pick(b0.id, pickIds);
    expect(picked.items.map((i) => i.id)).toEqual(pickIds);
    expect(picked.state).toBe("ready");

    // which phase ran when: all of one phase before the next starts
    const order: string[] = [];
    const phases: Phase[] = defaultPhases().map((p) => ({ ...p, run: async (ctx) => { order.push(p.id); await p.run(ctx); } }));
    const done = await new BatchRunner(store, b0.id, { fetchImpl, baseConfig: BASE, phases, log: (m) => logs.push(m) }).run();

    expect(done.state).toBe("done");
    const ids = defaultPhases().map((p) => p.id);
    expect(order).toEqual(ids.flatMap((id) => (id === "script" ? [id, id, id] : [id, id]))); // the too-long one drops out after script
    const [bad, ...good] = done.items;
    expect(bad!.phases.script!.status).toBe("failed");
    expect(bad!.phases.script!.error).toMatch(/too long/);
    expect(bad!.phases.story).toBeUndefined();
    for (const it of good) {
      for (const id of ids) expect(it.phases[id]!.status).toBe("done");
      const dir = store.shortDir(done, it);
      expect(existsSync(path.join(dir, "renders/film.mp4"))).toBe(true);
      expect(readFileSync(path.join(dir, "script.txt"), "utf8").trim()).toBe(SCRIPT);
      const meta = JSON.parse(readFileSync(path.join(dir, "meta.json"), "utf8"));
      expect(meta).toEqual({ workingTitle: done.ideas.find((i) => i.id === it.ideaId)!.hook, batch: done.id });
      // the opener: 3 candidates judged, the best kept
      const qa = JSON.parse(readFileSync(path.join(dir, "shots/.qa/shot_001.json"), "utf8"));
      expect(qa.attempts).toHaveLength(3);
    }
    expect(calls.vision.filter((v) => v.shot === "shot_001")).toHaveLength(6); // 3 openers × 2 shorts, no redraws
    expect(seen.scripts.filter((h) => h === "horror / ghost story hook number 1?")).toHaveLength(3); // 3 tries at the length
    expect(logs.some((l) => l.includes("✓ batch done: 2/3 shorts rendered"))).toBe(true);

    // run again: everything is on disk, nothing is redone
    const before = { ...calls, chat: calls.chat.length };
    await new BatchRunner(store, b0.id, { fetchImpl, baseConfig: BASE, log: () => {} }).run();
    expect(calls.chat.length).toBe(before.chat);
    expect(calls.edit + calls.gen).toBe(before.edit + before.gen);
  }, 180_000);

  it("a phase can be skipped or tuned per batch", async () => {
    const store = new BatchStore(mkdtempSync(path.join(os.tmpdir(), "st-batch2-")));
    const { fetchImpl } = fake();
    const b = await store.create("tuned", {}, 10);
    const runner = new BatchRunner(store, b.id, { fetchImpl, baseConfig: BASE, log: () => {} });
    const ideas = await runner.brainstorm();
    await store.pick(b.id, [ideas.ideas[0]!.id]);
    const tuned = await store.get(b.id);
    for (const id of ["story", "storyboard", "cast", "opener", "panels", "narrate", "music", "render"]) tuned.phases[id] = { skip: true };
    await store.save(tuned);
    const out = await new BatchRunner(store, b.id, { fetchImpl, baseConfig: BASE, log: () => {} }).run();
    expect(Object.keys(out.items[0]!.phases)).toEqual(["script"]);
  });
});

describe("studio: Batch page", () => {
  it("create → brainstorm → tick → run → shorts with opener and MP4", async () => {
    const { createStudio } = await import("../src/web/server.js");
    const root = mkdtempSync(path.join(os.tmpdir(), "st-batch-studio-"));
    const { fetchImpl } = fake();
    const studio = createStudio({ projectsDir: path.join(root, "p"), port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { ...BASE, batchesDir: path.join(root, "b") } });
    const base = await studio.listen();
    const call = (p: string, method = "GET", body?: unknown) =>
      fetch(base + p, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, data: (await r.json()) as any }));
    const until = async (id: string, ok: (b: any) => boolean) => {
      for (let i = 0; i < 600; i++) {
        const b = (await call(`/api/batches/${id}`)).data;
        if (ok(b)) return b;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("timeout");
    };
    try {
      expect((await call("/api/batches", "POST", { name: "" })).status).toBe(400);
      const created = await call("/api/batches", "POST", { name: "Studio run", ideaCount: 10, settings: { speechSpeed: 1, musicMode: "none", imageProvider: "deepinfra" } });
      expect(created.status).toBe(201);
      const id = created.data.id;
      const ideas = await until(id, (b) => !b.busy && b.ideas.length === 10);
      expect((await call(`/api/batches/${id}/run`, "POST", {})).status).toBe(400); // nothing ticked
      await call(`/api/batches/${id}/pick`, "POST", { ids: [ideas.ideas[3].id] });
      expect((await call(`/api/batches/${id}/run`, "POST", {})).status).toBe(202);
      const done = await until(id, (b) => !b.busy && b.state === "done");
      expect(done.shorts).toHaveLength(1);
      expect(done.progress.every((p: any) => p.done === 1)).toBe(true);
      expect((await fetch(base + done.shorts[0].film)).status).toBe(200);
      expect((await fetch(base + done.shorts[0].opener)).status).toBe(200);
      expect((await fetch(base + `/batch-files/${id}/../../etc/passwd`)).status).toBe(404);
      expect((await call("/api/batches")).data[0]).toMatchObject({ id, rendered: 1, shorts: 1 });
      const html = await (await fetch(base + "/")).text();
      expect(html).toContain("function showBatches(");
      expect((await call(`/api/batches/${id}`, "DELETE")).status).toBe(200);
    } finally {
      studio.close();
    }
  }, 120_000);
});
