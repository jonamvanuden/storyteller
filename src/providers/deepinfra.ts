import type { z } from "zod";
import { RunPodStatus, describeWait, endpointIdFromUrl, type WaitState } from "./runpod-status.js";
import { isRunpodUrl, type StorytellerConfig } from "../config.js";

export type FetchLike = typeof fetch;

export class DeepInfraError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: string,
  ) {
    super(message);
  }
}

export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

/** One API call, for logging and the cost summary. */
export interface CallEvent {
  kind: "llm" | "vision" | "image" | "edit" | "voice" | "music" | "video";
  model: string;
  label: string;
  ms: number;
  ok: boolean;
  tokensIn?: number;
  tokensOut?: number;
  /** Cost reported by DeepInfra, when it reports one. */
  cost?: number;
  note?: string;
  error?: string;
}

/** Text-only request snapshot. Never dump credentials, binary images or data URLs. */
export function describePromptRequest(body: RequestInit["body"]): string {
  const clean = (s: string) => s.replace(/data:[^,\s"]+;base64,[A-Za-z0-9+/=_-]+/g, "[embedded image omitted]");
  if (typeof body === "string") {
    try {
      return JSON.stringify(JSON.parse(body), (key, value) => {
        if (/^(authorization|api[_-]?key|token|b64_json)$/i.test(key)) return "[redacted]";
        if (key === "image_url") return "[image supplied; see preceding label]";
        return typeof value === "string" ? clean(value) : value;
      }, 2);
    } catch { return clean(body); }
  }
  if (body instanceof FormData) {
    const fields: Record<string, unknown> = {};
    const references: { field: string; bytes: number; type: string }[] = [];
    body.forEach((value, key) => {
      if (typeof value !== "string") references.push({ field: key, bytes: value.size, type: value.type });
      else fields[key] = /^(authorization|api[_-]?key|token)$/i.test(key) ? "[redacted]" : clean(value);
    });
    return JSON.stringify({ ...fields, references }, null, 2);
  }
  return "[no text body]";
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentPart[];
}

/**
 * One key, every modality: chat (directors), images (FLUX), reference-guided edits
 * (character consistency) and speech (the narrator).
 */
/** Thrown when the user stops a run: everything finished so far stays saved. */
export class StoppedError extends Error {
  constructor() {
    super("stopped by you");
    this.name = "StoppedError";
  }
}

/** What the image server is doing while we wait for it (RunPod: no GPU yet, or the worker is loading models). */
export interface ImageWait {
  /** gpu: no GPU yet / throttled · starting: worker booting · loading: models loading · unhealthy: worker broken */
  state: WaitState;
  /** RunPod's own account of it, when its API answers (e.g. "RunPod: no GPU available right now") */
  message?: string;
  /** ms epoch when the wait started */
  since: number;
  /** last thing the server said, for the log */
  detail: string;
}

export class DeepInfra {
  private fetch: FetchLike;
  /** Called once when a run gives up on the image server and finishes its images on DeepInfra. */
  onFallback: (minutes: number) => void = () => {};
  /** Called while image calls wait for the image server, and with null once it is ready. */
  onWait: (w: ImageWait | null) => void = () => {};
  /** A line for the film log (e.g. the art check switched to its fallback model). */
  onNote: (line: string) => void = () => {};
  private visionMainDownUntil = 0;
  /** Called when an image request stalled or dropped and is about to be retried. */
  onImageRetry: (info: { label: string; attempt: number; reason: string }) => void = () => {};
  private imageReadyAt = 0;
  /** When the last image call finished (keep-warm measures the GPU's idle time from here). */
  private lastImageAt = 0;
  /** When the last REAL image call finished (keep-warm gives up some time after this). */
  private lastRealImageAt = 0;
  private warmTimer: ReturnType<typeof setInterval> | null = null;
  private warming = false;
  /** Tiny keep-warm images sent this run. */
  keepWarmSent = 0;
  private runpod: RunPodStatus | null | undefined;

  /** RunPod worker status for the image endpoint, if it is a RunPod endpoint (else null). */
  private runpodStatus(): RunPodStatus | null {
    if (this.runpod !== undefined) return this.runpod;
    const id = process.env.STORYTELLER_RUNPOD_ENDPOINT_ID || endpointIdFromUrl(this.cfg.imageBaseUrl);
    this.runpod = id && this.cfg.imageApiKey ? new RunPodStatus(this.fetch, this.cfg.imageApiKey, id) : null;
    return this.runpod;
  }
  private stopped = false;
  private traceSequence = 0;
  private nextTrace(label: string) {
    return "#" + String(++this.traceSequence).padStart(4, "0") + " " + label;
  }

  /** Stop: no new API calls start; the one in flight finishes, then the run ends with StoppedError. */
  stop() {
    this.stopped = true;
    this.keepWarm(false);
  }
  private checkStopped() {
    if (this.stopped) throw new StoppedError();
  }
  private imageReadyWait: Promise<void> | null = null;
  /** Called after every API call (success or failure). */
  onEvent: (e: CallEvent) => void = () => {};
  constructor(
    private cfg: StorytellerConfig,
    fetchImpl?: FetchLike,
  ) {
    this.fetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.imageSlots = new Semaphore(Math.max(1, cfg.imageConcurrency || 1));
    this.visionSlots = new Semaphore(Math.max(1, cfg.visionConcurrency || 4));
    if (!cfg.apiKey) throw new Error("Missing DeepInfra key: set DEEPINFRA_API_KEY");
  }

  private url(path: string, base = this.cfg.baseUrl) {
    return base.replace(/\/$/, "") + path;
  }

  /** Limits concurrent image/edit calls (a local GPU draws one at a time). */
  private imageSlots: Semaphore;
  private visionSlots: Semaphore;

  private async request(
    path: string,
    init: RequestInit,
    attempts = 4,
    target: { base: string; key: string; name: string; timeoutMs?: number; beforeRetry?: (attempt: number, err: unknown) => Promise<void> } = { base: this.cfg.baseUrl, key: this.cfg.apiKey, name: "DeepInfra" },
    trace?: string,
  ): Promise<Response> {
    let lastErr: unknown;
    // every call has a time limit: a DeepInfra model that hangs (seen: an art check stuck 8 minutes) is cut off and retried
    const timeoutMs = target.timeoutMs ?? this.defaultTimeout(path);
    for (let i = 0; i < attempts; i++) {
      this.checkStopped();
      const attempt = trace ? `[CALL ${trace} · HTTP attempt ${i + 1}/${attempts}]` : undefined;
      if (attempt) this.onNote(attempt + " REQUEST · " + target.name + " " + path + "\n" + describePromptRequest(init.body));
      try {
        const res = await this.fetch(this.url(path, target.base), {
          ...init,
          ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
          headers: { ...(target.key ? { Authorization: `Bearer ${target.key}` } : {}), ...(init.headers ?? {}) },
        });
        if (attempt) this.onNote(attempt + " HTTP " + res.status);
        if (res.ok) return res;
        const body = await res.text();
        if (attempt) this.onNote(attempt + " ERROR BODY\n" + describePromptRequest(body));
        const err = new DeepInfraError(`${target.name} ${path} → HTTP ${res.status}: ${body.slice(0, 400)}`, res.status, body);
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
          await sleep(1000 * 2 ** i);
          continue;
        }
        throw err;
      } catch (e) {
        if (e instanceof StoppedError) throw e;
        if (attempt && !(e instanceof DeepInfraError)) this.onNote(attempt + " ERROR " + (e as Error).message);
        if (e instanceof DeepInfraError && e.status < 500 && e.status !== 429) throw e;
        lastErr = e;
        if (i < attempts - 1) {
          await sleep(1000 * 2 ** i);
          // e.g. RunPod: the request stalled or the connection dropped; check the worker is still up first
          if (target.beforeRetry) await target.beforeRetry(i + 1, e);
        }
      }
    }
    throw lastErr;
  }

  /** Time limit per DeepInfra call type (ms). */
  private defaultTimeout(path: string): number {
    const c = this.cfg;
    if (path.includes("/chat/completions")) return c.llmTimeoutMs ?? 300_000;
    if (c.musicModel && path.includes(c.musicModel)) return 600_000; // a long score takes minutes
    if (path.includes("/audio/speech") || (c.ttsModel && path.includes(c.ttsModel))) return 120_000;
    if (path.includes("/images/")) return 180_000;
    return 300_000;
  }

  private async timed<T>(kind: CallEvent["kind"], model: string, label: string, fn: () => Promise<{ value: T } & Partial<CallEvent>>): Promise<T> {
    const t = Date.now();
    try {
      const { value, ...extra } = await fn();
      this.onEvent({ kind, model, label, ms: Date.now() - t, ok: true, ...extra });
      return value;
    } catch (e) {
      this.onEvent({ kind, model, label, ms: Date.now() - t, ok: false, error: (e as Error).message.slice(0, 160) });
      throw e;
    }
  }

  async chat(messages: ChatMessage[], opts: { json?: boolean; temperature?: number; maxTokens?: number; model?: string; label?: string; kind?: "llm" | "vision"; timeoutMs?: number; attempts?: number } = {}) {
    const model = opts.model ?? this.cfg.llmModel;
    const trace = this.nextTrace(opts.label ?? "chat");
    return this.timed(opts.kind ?? "llm", model, opts.label ?? "chat", async () => {
    const res = await this.request("/v1/openai/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        temperature: opts.temperature ?? 0.7,
        max_tokens: opts.maxTokens ?? 8000,
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      }),
    }, opts.attempts ?? 4, { base: this.cfg.baseUrl, key: this.cfg.apiKey, name: "DeepInfra", timeoutMs: opts.timeoutMs }, trace);
    const data = (await res.json()) as {
      choices: { message: { content: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; estimated_cost?: number };
    };
    const output = data.choices?.[0]?.message?.content ?? "";
    this.onNote(`[CALL ${trace}] MODEL RESPONSE\n${output}`);
    return {
      value: output,
      tokensIn: data.usage?.prompt_tokens,
      tokensOut: data.usage?.completion_tokens,
      cost: data.usage?.estimated_cost,
    };
    });
  }

  /** Chat that must return JSON matching `schema`; retries with the validation error fed back. */
  async chatJSON<T extends z.ZodTypeAny>(
    system: string,
    user: string,
    schema: T,
    opts: { temperature?: number; attempts?: number; label?: string } = {},
  ): Promise<z.infer<T>> {
    const messages: ChatMessage[] = [
      { role: "system", content: system + "\n\nRespond with a single JSON object only. No markdown, no commentary." },
      { role: "user", content: user },
    ];
    const attempts = opts.attempts ?? 3;
    let lastError = "";
    for (let i = 0; i < attempts; i++) {
      const raw = await this.chat(messages, { json: true, temperature: opts.temperature, label: (opts.label ?? "chat") + (i ? ` (retry ${i})` : "") });
      try {
        const parsed = schema.safeParse(extractJson(raw));
        if (parsed.success) return parsed.data;
        lastError = parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
      } catch (e) {
        lastError = (e as Error).message;
      }
      this.onNote(`[JSON VALIDATION ${opts.label ?? "chat"} · attempt ${i + 1}] REJECTED: ${lastError}`);
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `That JSON was invalid (${lastError}). Return the corrected full JSON object.` });
    }
    throw new Error(`LLM did not return valid JSON after ${attempts} attempts: ${lastError}`);
  }

  /** Vision model that must answer JSON matching `schema`. Images are JPEG/PNG bytes, labelled in order. */
  /** Art checks run in parallel (while the GPU draws the next images), a few at a time. */
  async visionJSON<T extends z.ZodTypeAny>(
    system: string,
    parts: (string | { label: string; image: Buffer; mime?: string })[],
    schema: T,
    opts: { model?: string; attempts?: number; label?: string } = {},
  ): Promise<z.infer<T>> {
    return this.visionSlots.run(async () => {
      const main = opts.model ?? this.cfg.qaModel;
      const fb = this.cfg.qaFallbackModel;
      const canFall = Boolean(fb && fb !== main);
      const fbOpts = { ...opts, model: fb, label: `${opts.label ?? "vision"} (fallback model)` };
      // the big model failed recently: go straight to the faster one for a while instead of waiting on it again
      if (canFall && Date.now() < this.visionMainDownUntil) return this.visionJSONOnce(system, parts, schema, fbOpts);
      try {
        return await this.visionJSONOnce(system, parts, schema, { ...opts, model: main });
      } catch (e) {
        if (!canFall || e instanceof StoppedError) throw e;
        this.visionMainDownUntil = Date.now() + VISION_FALLBACK_MS;
        this.onNote(`  ↪ art check: ${shortName(main)} did not answer (${(e as Error).message.slice(0, 80)}); using ${shortName(fb!)} for the next ${VISION_FALLBACK_MS / 60_000} min`);
        return this.visionJSONOnce(system, parts, schema, fbOpts);
      }
    });
  }

  private async visionJSONOnce<T extends z.ZodTypeAny>(
    system: string,
    parts: (string | { label: string; image: Buffer; mime?: string })[],
    schema: T,
    opts: { model?: string; attempts?: number; label?: string } = {},
  ): Promise<z.infer<T>> {
    const content: ContentPart[] = [];
    for (const p of parts) {
      if (typeof p === "string") content.push({ type: "text", text: p });
      else {
        content.push({ type: "text", text: p.label });
        content.push({ type: "image_url", image_url: { url: `data:${p.mime ?? "image/jpeg"};base64,${p.image.toString("base64")}` } });
      }
    }
    const messages: ChatMessage[] = [
      { role: "system", content: system + "\n\nRespond with a single JSON object only. No markdown, no commentary." },
      { role: "user", content },
    ];
    let lastError = "";
    for (let i = 0; i < (opts.attempts ?? 2); i++) {
      // a review normally takes 15-20 s: cut it off after cfg.visionTimeoutMs, one retry
      const raw = await this.chat(messages, { temperature: 0.1, maxTokens: 800, model: opts.model ?? this.cfg.qaModel, kind: "vision", label: opts.label ?? "vision", timeoutMs: this.cfg.visionTimeoutMs ?? 90_000, attempts: 2 });
      try {
        const parsed = schema.safeParse(extractJson(raw));
        if (parsed.success) return parsed.data;
        lastError = parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
      } catch (e) {
        lastError = (e as Error).message;
      }
      this.onNote(`[JSON VALIDATION ${opts.label ?? "vision"} · attempt ${i + 1}] REJECTED: ${lastError}`);
      messages.push({ role: "assistant", content: raw }, { role: "user", content: `Invalid JSON (${lastError}). Return only the corrected JSON object.` });
    }
    throw new Error(`vision model did not return valid JSON: ${lastError}`);
  }

  /** Image server: DeepInfra (cloud) or a local OpenAI-compatible server. */
  private get imageTarget() {
    const local = this.cfg.imageProvider === "local";
    return {
      base: this.cfg.imageBaseUrl || this.cfg.baseUrl,
      key: this.cfg.imageApiKey,
      name: local ? "Local image server" : "DeepInfra",
      genPath: local ? "/v1/images/generations" : "/v1/openai/images/generations",
      editPath: "/v1/images/edits",
      // A warm worker answers in 1–3 s, so a request that hangs has stalled on the way (seen on RunPod: the
      // upload stops mid-body and the worker logs ClientDisconnect). Cut it off early and retry.
      attempts: local ? 3 : 4,
      timeoutMs: local ? this.cfg.imageTimeoutMs : undefined,
      // before each retry: make sure a worker is up again (it may have scaled down or been replaced)
      beforeRetry: local ? (attempt: number, err: unknown) => this.beforeImageRetry(attempt, err) : undefined,
    };
  }

  /**
   * Local/RunPod image server: before drawing, make sure it is up, and report what it is doing while we wait.
   * GET /ping → 200 ready · 204 worker up, loading models · 5xx / timeout / no answer → no worker yet (waiting
   * for a GPU) · 404 → the server has no health check, assume ready. Waits up to cfg.imageWaitMinutes.
   * One shared wait for all parallel image calls; skipped while the server answered recently.
   */
  private async ensureImageServer(): Promise<void> {
    if (this.cfg.imageProvider !== "local") return;
    if (Date.now() - this.imageReadyAt < READY_TTL_MS) return;
    this.imageReadyWait ??= this.waitForImageServer().finally(() => (this.imageReadyWait = null));
    return this.imageReadyWait;
  }

  private async beforeImageRetry(attempt: number, err: unknown) {
    const e = err as Error;
    const reason =
      e?.name === "TimeoutError" || e?.name === "AbortError"
        ? `no answer after ${Math.round(this.cfg.imageTimeoutMs / 1000)} s`
        : e instanceof DeepInfraError
          ? `HTTP ${e.status}`
          : (e?.message || String(err)).slice(0, 80);
    this.onImageRetry({ label: "image", attempt, reason });
    this.imageReadyAt = 0; // re-check /ping instead of trusting the last answer
    await this.ensureImageServer();
  }

  /** For the rest of this run, draw on DeepInfra (the film's own setting is not changed). */
  private switchToCloud() {
    const c = this.cfg;
    c.imageProvider = "deepinfra";
    c.imageBaseUrl = c.baseUrl;
    c.imageApiKey = c.apiKey;
    c.imageModel = c.fallbackImageModel;
    c.editModel = c.fallbackImageModel;
    // the extra RunPod redraws would now be paid DeepInfra images
    if (c.qaRetriesCloud !== undefined) c.qaRetries = Math.min(c.qaRetries, c.qaRetriesCloud);
    this.imageSlots = new Semaphore(3);
  }

  private async waitForImageServer(): Promise<void> {
    const since = Date.now();
    const deadline = since + this.cfg.imageWaitMinutes * 60_000;
    let waited = false;
    for (;;) {
      if (this.stopped) {
        if (waited) this.onWait(null);
        throw new StoppedError();
      }
      let state: ImageWait["state"] = "gpu";
      let detail = "";
      try {
        const res = await this.fetch(this.url("/ping", this.imageTarget.base), {
          headers: this.cfg.imageApiKey ? { Authorization: `Bearer ${this.cfg.imageApiKey}` } : {},
          signal: AbortSignal.timeout(PING_TIMEOUT_MS),
        });
        if (res.status === 200 || res.status === 404 || res.status === 405) {
          this.imageReadyAt = Date.now();
          if (waited) this.onWait(null);
          return;
        }
        if (res.status === 401 || res.status === 403) {
          throw new DeepInfraError(`image server refused the key (HTTP ${res.status}): check STORYTELLER_IMAGE_KEY`, res.status, "");
        }
        if (res.status === 204) state = "loading";
        detail = `HTTP ${res.status}`;
        if (res.status >= 500) detail += ` ${(await res.text().catch(() => "")).slice(0, 120)}`.trimEnd();
      } catch (e) {
        if (e instanceof DeepInfraError) throw e;
        detail = (e as Error).name === "TimeoutError" ? "no answer yet" : (e as Error).message.slice(0, 120);
      }
      // RunPod can tell us why: no GPU, throttled, starting, unhealthy
      let message: string | undefined;
      const told = describeWait((await this.runpodStatus()?.summary()) ?? null, state === "loading" ? "loading" : "none");
      if (told) {
        state = told.state;
        message = told.message;
      } else if (!isRunpodUrl(this.imageTarget.base)) {
        // a server on your own PC: there is no GPU queue, it is either not started yet or still loading Klein
        message =
          state === "loading"
            ? `Klein on your PC is loading the models (${this.imageTarget.base})`
            : `the image server on your PC (${this.imageTarget.base}) is not answering: start Klein 4B there`;
      }
      const fallback = this.cfg.imageFallbackMinutes;
      if (fallback > 0 && state === "gpu" && Date.now() - since > fallback * 60_000) {
        this.switchToCloud();
        this.onWait(null);
        this.onFallback(fallback);
        return;
      }
      if (Date.now() > deadline) {
        this.onWait(null);
        const why = { gpu: "no GPU worker came up", loading: "worker still loading", starting: "worker still starting", unhealthy: "worker unhealthy" }[state];
        throw new Error(`image server not ready after ${this.cfg.imageWaitMinutes} min (${why}${message ? `: ${message}` : ""}; last: ${detail}). Resume the film to try again.`);
      }
      waited = true;
      this.onWait({ state, since, detail, ...(message ? { message } : {}) });
      await sleep(this.cfg.imageWaitPollMs);
    }
  }

  private async imageCall<T>(fn: () => Promise<T>): Promise<T> {
    return this.imageSlots.run(async () => {
      try {
        return await fn();
      } finally {
        this.lastImageAt = this.lastRealImageAt = Date.now();
      }
    });
  }

  /**
   * RunPod scales a worker down after its idle timeout (5 s by default). Image stages queue ALL their drawings at
   * once, so the GPU draws the next image while earlier ones are in the art check, and never idles while there is
   * real work. Only at the END of a stage, when everything left is waiting for a review (which may still ask for a
   * redraw), can it go idle: then, after cfg.keepWarmSeconds without an image call, a tiny 1-step 256 px image
   * (a fraction of a second of GPU time) keeps the worker alive. The pipeline turns this on for image stages only.
   */
  keepWarm(on: boolean) {
    const c = this.cfg;
    if (!on || c.imageProvider !== "local" || !(c.keepWarmSeconds > 0)) {
      if (this.warmTimer) clearInterval(this.warmTimer);
      this.warmTimer = null;
      return;
    }
    if (this.warmTimer) return;
    this.warmTimer = setInterval(() => void this.warmTick(), 1000);
    (this.warmTimer as { unref?: () => void }).unref?.();
  }

  private async warmTick() {
    const c = this.cfg;
    if (this.stopped || this.warming || c.imageProvider !== "local" || this.imageSlots.busy || this.imageReadyWait) return;
    if (!this.imageReadyAt) return; // the worker has not come up in this run yet: ensureImageServer handles that
    if (Date.now() - this.lastImageAt < c.keepWarmSeconds * 1000) return;
    // a review that hangs must not keep a paid GPU alive: give up after keepWarmMaxSeconds without real work
    if (Date.now() - this.lastRealImageAt > (c.keepWarmMaxSeconds ?? 120) * 1000) return;
    this.warming = true;
    try {
      const t = this.imageTarget;
      await this.fetch(this.url(t.genPath, t.base), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(t.key ? { Authorization: `Bearer ${t.key}` } : {}) },
        body: JSON.stringify({ model: c.imageModel, prompt: "keep warm", size: "256x256", n: 1, steps: 1, response_format: "b64_json" }),
        signal: AbortSignal.timeout(30_000),
      });
      this.keepWarmSent++;
    } catch {
      // best effort: a real image call will notice a dead worker and wait properly
    } finally {
      this.lastImageAt = Date.now();
      this.warming = false;
    }
  }

  /** Text-to-image. Returns PNG/JPEG bytes. */
  async generateImage(prompt: string, size: string, modelOverride?: string, label = "image"): Promise<Buffer> {
    await this.ensureImageServer();
    // resolved after the wait: a run that fell back to DeepInfra must use the DeepInfra model name
    const model = modelOverride ?? this.cfg.imageModel;
    const t = this.imageTarget;
    const trace = this.nextTrace(label);
    return this.imageCall(() =>
      this.timed("image", model, label, async () => {
        const res = await this.request(
          t.genPath,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, prompt, size, n: 1, response_format: "b64_json" }) },
          t.attempts,
          t,
          trace,
        );
        const value = await this.decodeImage(await res.json());
        this.onNote(`[CALL ${trace}] IMAGE RESPONSE · ${value.length} bytes decoded`);
        return { value, note: this.cfg.imageProvider === "local" ? `${size} local` : size };
      }),
    );
  }

  /** Reference-guided generation: draws a new panel using `reference` for identity/style. */
  /**
   * Reference-guided generation. `reference` is one image, or (for your own RunPod / local Klein server) up to 4
   * separate references in order, which the prompt calls "image 1", "image 2", ...
   */
  async editImage(reference: Buffer | Buffer[], prompt: string, size: string, modelOverride?: string, label = "edit"): Promise<Buffer> {
    await this.ensureImageServer();
    const model = modelOverride ?? this.cfg.editModel;
    const t = this.imageTarget;
    try {
      return await this.imageCall(() =>
        this.timed("edit", model, label, async () => ({ value: await this.editImageOnce(reference, prompt, size, model, t, label), note: size })),
      );
    } catch (e) {
      if (e instanceof StoppedError) throw e;
      const fb = this.cfg.editFallbackModel;
      if (!fb || (fb === model && this.cfg.imageProvider !== "local")) throw e;
      // The fallback is a DeepInfra model (e.g. Kontext), also when the main images run locally.
      const cloud = { base: this.cfg.baseUrl, key: this.cfg.apiKey, name: "DeepInfra", editPath: "/v1/images/edits", attempts: 4 };
      return await this.timed("edit", fb, `${label} (fallback)`, async () => ({ value: await this.editImageOnce(reference, prompt, fbSize(size), fb, cloud, `${label} (fallback)`), note: fbSize(size) }));
    }
  }

  /** Explicit quality escalation; never send a cloud model ID to a local server. */
  async editImageOnFallback(reference: Buffer, prompt: string, size: string, label = "quality escalation"): Promise<Buffer> {
    const model = this.cfg.editFallbackModel;
    if (!model) throw new Error("No quality escalation model configured");
    const cloud = { base: this.cfg.baseUrl, key: this.cfg.apiKey, name: "DeepInfra", editPath: "/v1/images/edits", attempts: 4 };
    return this.imageCall(() => this.timed("edit", model, label, async () => ({ value: await this.editImageOnce(reference, prompt, fbSize(size), model, cloud, label), note: fbSize(size) })));
  }

  private async editImageOnce(
    reference: Buffer | Buffer[],
    prompt: string,
    size: string,
    model: string,
    t: { base: string; key: string; name: string; editPath: string; attempts: number; timeoutMs?: number; beforeRetry?: (attempt: number, err: unknown) => Promise<void> },
    label: string,
  ): Promise<Buffer> {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", prompt);
    form.append("size", size);
    form.append("n", "1");
    form.append("response_format", "b64_json");
    // several references are only sent to your own Klein server; DeepInfra gets the first (the main character)
    const refs = Array.isArray(reference) ? (t.name === "DeepInfra" ? reference.slice(0, 1) : reference) : [reference];
    refs.forEach((r, i) => form.append("image", new Blob([new Uint8Array(r)], { type: "image/png" }), `reference-${i + 1}.png`));
    const trace = this.nextTrace(label);
    const res = await this.request(t.editPath, { method: "POST", body: form }, t.attempts, t, trace);
    const value = await this.decodeImage(await res.json());
    this.onNote(`[CALL ${trace}] IMAGE RESPONSE · ${value.length} bytes decoded`);
    return value;
  }

  /** b64 (DeepInfra) or a URL (some local servers). */
  private async decodeImage(json: unknown): Promise<Buffer> {
    const d = json as { data?: { b64_json?: string | null; url?: string | null }[] };
    const url = d.data?.[0]?.url;
    if (!d.data?.[0]?.b64_json && url) {
      if (url.startsWith("data:")) return Buffer.from(url.replace(/^data:[^;]+;base64,/, ""), "base64");
      const abs = /^https?:\/\//.test(url) ? url : this.url(url, this.cfg.imageBaseUrl || this.cfg.baseUrl);
      const dl = await this.fetch(abs);
      if (!dl.ok) throw new Error(`could not download image: HTTP ${dl.status}`);
      return Buffer.from(await dl.arrayBuffer());
    }
    return decodeImageResponse(json);
  }

  /** Instrumental score from a text brief. Tries the full parameter set, then a minimal body. */
  async generateMusic(prompt: string, seconds: number, label = "score"): Promise<Buffer> {
    return this.timed("music", this.cfg.musicProvider === "local" ? "ACE-Step 1.5 (your PC)" : this.cfg.musicModel, label, async () => {
      const r = await this.generateMusicRaw(prompt, seconds);
      return { value: r.audio, cost: r.cost, note: `${Math.round(seconds)}s requested` };
    });
  }

  private async generateMusicRaw(prompt: string, seconds: number): Promise<{ audio: Buffer; cost?: number }> {
    const path = `/v1/inference/${this.cfg.musicModel}`;
    // local: ACE-Step 1.5 in ComfyUI behind your Klein server (same DeepInfra-style API, no key, no cost)
    const target =
      this.cfg.musicProvider === "local"
        ? { base: this.cfg.musicBaseUrl, key: "", name: "music server on your PC", timeoutMs: 900_000 }
        : { base: this.cfg.baseUrl, key: this.cfg.apiKey, name: "DeepInfra" };
    const attempts = this.cfg.musicProvider === "local" ? 2 : 4;
    const full = {
      prompt,
      lyrics: "[instrumental]",
      instrumental: true,
      duration: Math.round(seconds),
      response_format: "mp3",
    };
    const minimal = { prompt, lyrics: "[instrumental]", response_format: "mp3" };
    let res: Response;
    try {
      res = await this.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(full) }, attempts, target);
    } catch (e) {
      if (!(e instanceof DeepInfraError) || e.status !== 422) throw e;
      res = await this.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(minimal) }, attempts, target);
    }
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("json")) return { audio: Buffer.from(await res.arrayBuffer()) };
    const j = (await res.json()) as { audio?: string | null; url?: string; inference_status?: { cost?: number } };
    const audio = j.audio ?? j.url;
    const cost = j.inference_status?.cost || undefined;
    if (!audio) throw new Error("music response had no audio");
    if (/^https?:\/\//.test(audio)) {
      const dl = await this.fetch(audio);
      if (!dl.ok) throw new Error(`could not download music: HTTP ${dl.status}`);
      return { audio: Buffer.from(await dl.arrayBuffer()), cost };
    }
    return { audio: Buffer.from(audio.replace(/^data:[^;]+;base64,/, ""), "base64"), cost };
  }

  /**
   * "Add animations": one short clip from a panel (frame 0 = the panel) with Wan 2.2 14B image-to-video on your PC
   * (the serverless_klein4b server, POST /v1/videos/generations). No key, no cost. Returns MP4 bytes.
   */
  async animateImage(image: Buffer, prompt: string, opts: { seconds: number; size: string; seed?: number; label?: string }): Promise<{ video: Buffer; seconds: number }> {
    const label = opts.label ?? "animation";
    return this.timed("video", "Wan 2.2 14B I2V (your PC)", label, async () => {
      const target = { base: this.cfg.animateBaseUrl, key: "", name: "video server on your PC", timeoutMs: this.cfg.animateTimeoutMs };
      const body = { prompt, image: `data:image/png;base64,${image.toString("base64")}`, size: opts.size, seconds: opts.seconds, ...(opts.seed !== undefined ? { seed: opts.seed } : {}) };
      const res = await this.request("/v1/videos/generations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, 2, target);
      const j = (await res.json()) as { data?: { b64_json?: string }[]; seconds?: number };
      const b64 = j.data?.[0]?.b64_json;
      if (!b64) throw new Error("video response had no clip");
      const seconds = Number(j.seconds) > 0 ? Number(j.seconds) : opts.seconds;
      return { value: { video: Buffer.from(b64, "base64"), seconds }, note: `${opts.size} · ${seconds.toFixed(1)}s` };
    });
  }

  /** The narrator. Returns WAV bytes. */
  async speak(text: string, label = "narration"): Promise<Buffer> {
    return this.timed("voice", this.cfg.ttsModel, label, async () => ({ value: await this.speakRaw(text), note: `${text.length} chars` }));
  }

  private async speakRaw(text: string): Promise<Buffer> {
    try {
      const res = await this.request("/v1/openai/audio/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.cfg.ttsModel,
          input: text,
          voice: this.cfg.voice,
          response_format: "wav",
          speed: this.cfg.speechSpeed,
        }),
      });
      return await decodeAudioResponse(res);
    } catch (e) {
      if (!(e instanceof DeepInfraError) || e.status >= 500) throw e;
      // Fallback: native inference endpoint.
      const res = await this.request(`/v1/inference/${this.cfg.ttsModel}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, preset_voice: [this.cfg.voice], output_format: "wav" }),
      });
      return await decodeAudioResponse(res);
    }
  }
}

/** Kontext-class models want ~1MP; map the high-res sizes back. */
function fbSize(size: string) {
  const [w, h] = size.split("x").map(Number);
  if (!w || !h) return size;
  return w < h ? "768x1344" : w > h ? "1344x768" : "1024x1024";
}

export function extractJson(raw: string): unknown {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1]!.trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("no JSON object in response");
  return JSON.parse(s.slice(start, end + 1));
}

function decodeImageResponse(json: unknown): Buffer {
  const d = json as { data?: { b64_json?: string | null }[]; images?: string[] };
  const b64 = d.data?.[0]?.b64_json ?? d.images?.[0];
  if (!b64) throw new Error("image response had no data");
  return Buffer.from(b64.replace(/^data:[^;]+;base64,/, ""), "base64");
}

async function decodeAudioResponse(res: Response): Promise<Buffer> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    const j = (await res.json()) as { audio?: string; data?: string };
    const b64 = j.audio ?? j.data;
    if (!b64) throw new Error("speech response had no audio");
    return Buffer.from(b64.replace(/^data:[^;]+;base64,/, ""), "base64");
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Tiny FIFO semaphore. */
export class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(private max: number) {}
  /** Something is running or waiting. */
  get busy() {
    return this.active > 0 || this.queue.length > 0;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

/** A server that answered within this window is assumed still up (RunPod keeps an idle worker ~60 s). */
const READY_TTL_MS = 45_000;
/** After the main art-check model fails, use the fallback model this long before trying the main one again. */
const VISION_FALLBACK_MS = 5 * 60_000;
const shortName = (m: string) => m.split("/").pop() ?? m;
const PING_TIMEOUT_MS = 15_000;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
