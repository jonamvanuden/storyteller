import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { firstSentence, sharpenHook } from "../src/directors/script-doctor.js";
import { Production } from "../src/pipeline.js";
import { DeepInfra } from "../src/providers/deepinfra.js";
import { createStudio } from "../src/web/server.js";
import { SCRIPT, fakeDeepInfra } from "./fake-deepinfra.js";

const HOOK = "The factory has been empty for years, but the machines still run.";
const REST = SCRIPT.replace(/^[\s\S]*?\.\s/, "");
const llm = (reply: object) =>
  (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("hook editor: the first sentence says it all", () => {
  it("finds the first sentence", () => {
    expect(firstSentence("Every night at 3:12, the same user logs in. Her name is Lena.")).toBe("Every night at 3:12, the same user logs in.");
    expect(firstSentence('"Lena says hi." Then the screen died.')).toBe('"Lena says hi."');
    expect(firstSentence("no full stop at all")).toBe("no full stop at all");
  });

  it("is on by default; STORYTELLER_HOOK=0 turns it off", () => {
    const before = process.env.STORYTELLER_HOOK;
    delete process.env.STORYTELLER_HOOK;
    expect(loadConfig({ apiKey: "k" }).hookRewrite).toBe(true);
    process.env.STORYTELLER_HOOK = "0";
    expect(loadConfig({ apiKey: "k" }).hookRewrite).toBe(false);
    process.env.STORYTELLER_HOOK = before;
  });

  it("returns the new script with the hook before → after", async () => {
    const di = new DeepInfra(loadConfig({ apiKey: "k" }), llm({ hook: HOOK, changed: true, script: `${HOOK} ${REST}` }));
    const r = await sharpenHook(di, SCRIPT);
    expect(r.changed).toBe(true);
    expect(r.before).toBe("In 2035, humanity no longer needed to work.");
    expect(r.after).toBe(HOOK);
    expect(r.script.endsWith(REST)).toBe(true);
  });

  it("keeps the author's script when the first line already hooks, or when the editor rewrote the whole story", async () => {
    const kept = await sharpenHook(new DeepInfra(loadConfig({ apiKey: "k" }), llm({ hook: "", changed: false, script: SCRIPT })), SCRIPT);
    expect(kept).toMatchObject({ changed: false, script: SCRIPT });
    const tooShort = await sharpenHook(new DeepInfra(loadConfig({ apiKey: "k" }), llm({ hook: HOOK, changed: true, script: `${HOOK} The end, nothing else here.` })), SCRIPT);
    expect(tooShort).toMatchObject({ changed: false, script: SCRIPT });
  });

  it("runs before the story analysis, keeps the original, logs before → after, and restores it when switched off", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", qa: false, engine: "ffmpeg" as const, musicMode: "none" as const, hookRewrite: true };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    const logs: string[] = [];
    await new Production(dir, cfg, fetchImpl, (m) => logs.push(m)).run({ to: "analyze" });
    expect(calls.chat.slice(0, 2)).toEqual(["hook", "analyst"]);
    expect(readFileSync(path.join(dir, "script.txt"), "utf8").trim()).toBe(`${HOOK} ${REST}`);
    expect(readFileSync(path.join(dir, "script.original.txt"), "utf8").trim()).toBe(SCRIPT);
    expect(logs.some((l) => l.includes(`🪝 hook: "In 2035, humanity no longer needed to work." → "${HOOK}"`))).toBe(true);

    // run again: not rewritten twice
    const n = calls.chat.filter((c) => c === "hook").length;
    await new Production(dir, cfg, fetchImpl, () => {}).run({ from: "analyze", to: "analyze" });
    expect(calls.chat.filter((c) => c === "hook").length).toBe(n);

    await new Production(dir, { ...cfg, hookRewrite: false }, fetchImpl, () => {}).run({ from: "analyze", to: "analyze" });
    expect(readFileSync(path.join(dir, "script.txt"), "utf8").trim()).toBe(SCRIPT);
    expect(existsSync(path.join(dir, "script.original.txt"))).toBe(false);
  });

  it("with the retention rewrite too: rewrite first, then sharpen the new opening, both from the original", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook2-"));
    const { fetchImpl, calls } = fakeDeepInfra();
    const cfg = { apiKey: "t", qa: false, engine: "ffmpeg" as const, musicMode: "none" as const, hookRewrite: true, retentionRewrite: true };
    await Production.create(dir, SCRIPT, cfg, fetchImpl);
    await new Production(dir, cfg, fetchImpl, () => {}).run({ to: "analyze" });
    expect(calls.chat.slice(0, 3)).toEqual(["doctor", "hook", "analyst"]);
    expect(readFileSync(path.join(dir, "script.txt"), "utf8").trim()).toBe(`${HOOK} ${SCRIPT}`); // "Watch closely." replaced by the hook
    // switching only the retention rewrite off redoes the hook from the original
    await new Production(dir, { ...cfg, retentionRewrite: false }, fetchImpl, () => {}).run({ from: "analyze", to: "analyze" });
    expect(readFileSync(path.join(dir, "script.txt"), "utf8").trim()).toBe(`${HOOK} ${REST}`);
    expect(readFileSync(path.join(dir, "script.original.txt"), "utf8").trim()).toBe(SCRIPT);
  });
});

describe("hook editor: studio", () => {
  it("has the toggle (on by default), saves it, and an edited script gets the hook again", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "st-hook-studio-"));
    const { fetchImpl } = fakeDeepInfra();
    const studio = createStudio({ projectsDir: dir, port: 0, host: "127.0.0.1", fetchImpl, baseConfig: { apiKey: "test", engine: "ffmpeg", qa: false } });
    const base = await studio.listen();
    try {
      const html = await (await fetch(base + "/")).text();
      expect(html).toContain("Sharpen the opening hook");
      expect(html).toContain('toggle("sHook", s.hookRewrite !== false');
      expect(html).toContain('hookRewrite: $("#sHook").checked');
      const a = await (await fetch(base + "/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "h", script: SCRIPT, settings: { hookRewrite: false } }) })).json();
      expect(JSON.parse(readFileSync(path.join(dir, a.id, "settings.json"), "utf8")).hookRewrite).toBe(false);
      // a project that had the hook applied: saving a new script makes it the source again
      const { writeFileSync } = await import("node:fs");
      writeFileSync(path.join(dir, a.id, "script.original.txt"), SCRIPT);
      writeFileSync(path.join(dir, a.id, "script.rewrite.json"), JSON.stringify({ retention: false, hook: true }));
      const r = await fetch(`${base}/api/projects/${a.id}/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ script: "My new story. It goes on." }) });
      expect(r.status).toBe(200);
      expect(existsSync(path.join(dir, a.id, "script.original.txt"))).toBe(false);
      expect(existsSync(path.join(dir, a.id, "script.rewrite.json"))).toBe(false);
    } finally {
      studio.close();
    }
  });
});
