import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DeepInfra, type ImageWait } from "../src/providers/deepinfra.js";
import { RunPodStatus, describeWait, endpointIdFromUrl, type WorkerSummary } from "../src/providers/runpod-status.js";
import { explainProblem } from "../src/web/problems.js";

const PNG = Buffer.from("fakepng");
const sum = (o: Partial<WorkerSummary>): WorkerSummary => ({ running: 0, idle: 0, initializing: 0, throttled: 0, unhealthy: 0, total: 0, gpu: null, dataCenter: null, ...o });
const api = (summary: Partial<WorkerSummary>, workers: object[] = []) =>
  new Response(JSON.stringify({ summary: { running: 0, idle: 0, initializing: 0, throttled: 0, unhealthy: 0, total: 0, ...summary }, workers }), { status: 200 });

describe("what RunPod says, in words", () => {
  it("reads the endpoint id from the URL", () => {
    expect(endpointIdFromUrl("https://9854g4mcbm142v.api.runpod.ai")).toBe("9854g4mcbm142v");
    expect(endpointIdFromUrl("http://127.0.0.1:8000")).toBeNull();
  });

  it("explains each situation", () => {
    expect(describeWait(sum({}), "none")).toEqual({ state: "gpu", message: "RunPod: no GPU available right now, waiting for one" });
    expect(describeWait(sum({ throttled: 1, total: 1 }), "none")?.message).toMatch(/host has no free GPU \(throttled\)/);
    expect(describeWait(sum({ initializing: 1, total: 1, gpu: "NVIDIA GeForce RTX 4090", dataCenter: "EU-RO-1" }), "none")).toEqual({
      state: "starting",
      message: "RunPod: worker starting (NVIDIA GeForce RTX 4090, EU-RO-1) (pulling the image, booting)",
    });
    expect(describeWait(sum({ running: 1, total: 1 }), "loading")?.state).toBe("loading");
    expect(describeWait(sum({ running: 1, total: 1 }), "none")?.message).toMatch(/starting the image server/);
    expect(describeWait(sum({ unhealthy: 1, total: 1 }), "none")?.state).toBe("unhealthy");
    expect(describeWait(null, "none")).toBeNull();
  });

  it("tries the console id, then the ep_ form, and remembers the one that works", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return url.endsWith("/ep_abc/workers") ? api({ throttled: 1, total: 1 }) : new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    const st = new RunPodStatus(fetchImpl, "k", "abc");
    expect((await st.summary())?.throttled).toBe(1);
    await st.summary();
    expect(urls).toEqual(["https://api.runpod.io/v2/serverless/abc/workers", "https://api.runpod.io/v2/serverless/ep_abc/workers", "https://api.runpod.io/v2/serverless/ep_abc/workers"]);
  });

  it("stops asking when the key has no read access", async () => {
    let n = 0;
    const fetchImpl = (async () => (n++, new Response("{}", { status: 403 }))) as unknown as typeof fetch;
    const st = new RunPodStatus(fetchImpl, "k", "abc");
    expect(await st.summary()).toBeNull();
    expect(await st.summary()).toBeNull();
    expect(n).toBe(1);
  });
});

describe("a film waiting on RunPod shows RunPod's own reason", () => {
  /** /ping script + RunPod worker summaries over time */
  function endpoint(steps: { ping: number | "hang"; workers: Partial<WorkerSummary>; gpu?: string }[]) {
    let i = 0;
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const step = steps[Math.min(i, steps.length - 1)]!;
      if (url.startsWith("https://api.runpod.io/v2/serverless/")) {
        expect((init.headers as Record<string, string>).Authorization).toBe("Bearer rp");
        i++; // one round = /ping, then the status lookup
        return api(step.workers, step.gpu ? [{ status: "INITIALIZING", gpuTypeId: step.gpu, dataCenterId: "EU-RO-1" }] : []);
      }
      if (url.endsWith("/ping")) {
        if (step.ping === "hang") throw Object.assign(new Error("t"), { name: "TimeoutError" });
        return new Response(step.ping === 204 ? null : "{}", { status: step.ping });
      }
      return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] }), { status: 200 });
    }) as unknown as typeof fetch;
    return fetchImpl;
  }
  const cfg = (o: object = {}) => loadConfig({ apiKey: "di", imageProvider: "local", imageBaseUrl: "https://abc.api.runpod.ai", imageApiKey: "rp", imageWaitPollMs: 1, ...o });

  it("no GPU → throttled → starting on a 4090 → loading → ready", async () => {
    const fetchImpl = endpoint([
      { ping: "hang", workers: {} },
      { ping: "hang", workers: { throttled: 1, total: 1 } },
      { ping: "hang", workers: { initializing: 1, total: 1 }, gpu: "NVIDIA GeForce RTX 4090" },
      { ping: 204, workers: { running: 1, total: 1 } },
      { ping: 200, workers: { running: 1, total: 1 } },
    ]);
    const di = new DeepInfra(cfg(), fetchImpl);
    const seen: (ImageWait | null)[] = [];
    di.onWait = (w) => seen.push(w);
    await di.generateImage("p", "768x1344");
    expect(seen.map((w) => w && `${w.state}: ${w.message}`)).toEqual([
      "gpu: RunPod: no GPU available right now, waiting for one",
      "gpu: RunPod: a worker is assigned, but its host has no free GPU (throttled)",
      "starting: RunPod: worker starting (NVIDIA GeForce RTX 4090, EU-RO-1) (pulling the image, booting)",
      "loading: RunPod worker is up: loading the models",
      null,
    ]);
  });

  it("gives up with RunPod's reason, and the problem card says so", async () => {
    const thr = new DeepInfra(cfg({ imageWaitMinutes: 0.0005 }), endpoint([{ ping: "hang", workers: { throttled: 1, total: 1 } }]));
    const err = await thr.generateImage("p", "768x1344").catch((e: Error) => e.message);
    expect(err).toMatch(/no GPU worker came up: RunPod: a worker is assigned, but its host has no free GPU \(throttled\)/);
    expect(explainProblem(String(err), { imageProvider: "local" }).title).toBe("RunPod has no free GPU for your worker");

    const sick = new DeepInfra(cfg({ imageWaitMinutes: 0.0005 }), endpoint([{ ping: "hang", workers: { unhealthy: 1, total: 1 } }]));
    const err2 = await sick.generateImage("p", "768x1344").catch((e: Error) => e.message);
    expect(err2).toMatch(/worker unhealthy/);
    expect(explainProblem(String(err2), { imageProvider: "local" })).toMatchObject({ title: "The RunPod worker is unhealthy", actions: ["use-deepinfra", "continue"] });
  });

  it("falls back to DeepInfra on 'no GPU' or 'throttled', not while a worker is starting", async () => {
    const starting = new DeepInfra(cfg({ imageFallbackMinutes: 0.0000001 }), endpoint([
      { ping: "hang", workers: { initializing: 1, total: 1 } },
      { ping: "hang", workers: { initializing: 1, total: 1 } },
      { ping: 200, workers: { running: 1, total: 1 } },
    ]));
    let fell = 0;
    starting.onFallback = () => fell++;
    await starting.generateImage("p", "768x1344");
    expect(fell).toBe(0);
  });
});
