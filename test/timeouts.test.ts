import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { DeepInfra, sleep } from "../src/providers/deepinfra.js";

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }))));
const REVIEW = z.object({ score: z.number() });

describe("DeepInfra calls have time limits", () => {
  it("a hanging chat is cut off and retried instead of waiting forever", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      if (calls++ === 0) return hang(init);
      return ok({ choices: [{ message: { content: "done" } }] });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "k", llmTimeoutMs: 50 }), fetchImpl);
    expect(await di.chat([{ role: "user", content: "x" }])).toBe("done");
    expect(calls).toBe(2);
  }, 10_000);

  it("the art check gives up on a hanging model and switches to the faster one (and stays there for a while)", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const model = JSON.parse(String(init!.body)).model as string;
      asked.push(model);
      if (model.includes("235B")) return hang(init); // like the 7-8 minute art checks
      return ok({ choices: [{ message: { content: JSON.stringify({ score: 8 }) } }] });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "k", quality: "high", visionTimeoutMs: 50 }), fetchImpl);
    const notes: string[] = [];
    di.onNote = (l) => notes.push(l);
    const PNG = Buffer.from("x");
    expect(await di.visionJSON("sys", ["shot", { label: "img", image: PNG }], REVIEW)).toEqual({ score: 8 });
    // the big model was tried twice (one retry), then the 30B answered
    expect(asked.filter((m) => m.includes("235B"))).toHaveLength(2);
    expect(asked.at(-1)).toBe("Qwen/Qwen3-VL-30B-A3B-Instruct");
    expect(notes.some((n) => n.includes("did not answer") && n.includes("Qwen3-VL-30B-A3B-Instruct"))).toBe(true);
    // the next check goes straight to the fallback, without waiting on the big model again
    const before = asked.length;
    await di.visionJSON("sys", ["shot 2", { label: "img", image: PNG }], REVIEW);
    expect(asked.slice(before)).toEqual(["Qwen/Qwen3-VL-30B-A3B-Instruct"]);
  }, 15_000);

  it("defaults: 90 s per art check, 5 min per LLM call, 30B as the art check's fallback", () => {
    const c = loadConfig({ apiKey: "k" });
    expect(c.visionTimeoutMs).toBe(90_000);
    expect(c.llmTimeoutMs).toBe(300_000);
    expect(c.qaFallbackModel).toBe("Qwen/Qwen3-VL-30B-A3B-Instruct");
    expect(c.keepWarmMaxSeconds).toBe(120);
  });
});

describe("keep-warm gives up when the reviews hang", () => {
  it("stops sending tiny images keepWarmMaxSeconds after the last real image", async () => {
    let tiny = 0;
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      if (url.startsWith("https://api.runpod.io/")) return new Response("{}", { status: 404 });
      if (url.endsWith("/ping")) return new Response("{}", { status: 200 });
      if (JSON.parse(String(init.body)).size === "256x256") tiny++;
      return ok({ data: [{ b64_json: Buffer.from("p").toString("base64") }] });
    }) as unknown as typeof fetch;
    const di = new DeepInfra(loadConfig({ apiKey: "k", imageProvider: "local", imageBaseUrl: "http://gpu:9000", keepWarmSeconds: 0.2, keepWarmMaxSeconds: 1.5 }), fetchImpl);
    await di.generateImage("real panel", "768x1344");
    di.keepWarm(true);
    await sleep(2600);
    const sent = tiny;
    expect(sent).toBeGreaterThanOrEqual(1);
    await sleep(2000); // the art check is still "hanging": no more tiny images
    di.keepWarm(false);
    expect(tiny).toBe(sent);
  }, 10_000);
});
