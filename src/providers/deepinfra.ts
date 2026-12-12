import type { z } from "zod";
import type { StorytellerConfig } from "../config.js";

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

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ContentPart[];
}

/**
 * One key, every modality: chat (directors), images (FLUX), reference-guided edits
 * (character consistency) and speech (the narrator).
 */
export class DeepInfra {
  private fetch: FetchLike;
  constructor(
    private cfg: StorytellerConfig,
    fetchImpl?: FetchLike,
  ) {
    this.fetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
    if (!cfg.apiKey) throw new Error("Missing DeepInfra key: set DEEPINFRA_API_KEY");
  }

  private url(path: string) {
    return this.cfg.baseUrl.replace(/\/$/, "") + path;
  }

  private async request(path: string, init: RequestInit, attempts = 4): Promise<Response> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await this.fetch(this.url(path), {
          ...init,
          headers: { Authorization: `Bearer ${this.cfg.apiKey}`, ...(init.headers ?? {}) },
        });
        if (res.ok) return res;
        const body = await res.text();
        const err = new DeepInfraError(`DeepInfra ${path} → HTTP ${res.status}: ${body.slice(0, 400)}`, res.status, body);
        if (res.status === 429 || res.status >= 500) {
          lastErr = err;
          await sleep(1000 * 2 ** i);
          continue;
        }
        throw err;
      } catch (e) {
        if (e instanceof DeepInfraError && e.status < 500 && e.status !== 429) throw e;
        lastErr = e;
        if (i < attempts - 1) await sleep(1000 * 2 ** i);
      }
    }
    throw lastErr;
  }

  async chat(messages: ChatMessage[], opts: { json?: boolean; temperature?: number; maxTokens?: number; model?: string } = {}) {
    const res = await this.request("/v1/openai/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: opts.model ?? this.cfg.llmModel,
        messages,
        temperature: opts.temperature ?? 0.7,
        max_tokens: opts.maxTokens ?? 8000,
        ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      }),
    });
    const data = (await res.json()) as { choices: { message: { content: string } }[] };
    return data.choices?.[0]?.message?.content ?? "";
  }

  /** Chat that must return JSON matching `schema`; retries with the validation error fed back. */
  async chatJSON<T extends z.ZodTypeAny>(
    system: string,
    user: string,
    schema: T,
    opts: { temperature?: number; attempts?: number } = {},
  ): Promise<z.infer<T>> {
    const messages: ChatMessage[] = [
      { role: "system", content: system + "\n\nRespond with a single JSON object only. No markdown, no commentary." },
      { role: "user", content: user },
    ];
    const attempts = opts.attempts ?? 3;
    let lastError = "";
    for (let i = 0; i < attempts; i++) {
      const raw = await this.chat(messages, { json: true, temperature: opts.temperature });
      try {
        const parsed = schema.safeParse(extractJson(raw));
        if (parsed.success) return parsed.data;
        lastError = parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
      } catch (e) {
        lastError = (e as Error).message;
      }
      messages.push({ role: "assistant", content: raw });
      messages.push({ role: "user", content: `That JSON was invalid (${lastError}). Return the corrected full JSON object.` });
    }
    throw new Error(`LLM did not return valid JSON after ${attempts} attempts: ${lastError}`);
  }

  /** Vision model that must answer JSON matching `schema`. Images are JPEG/PNG bytes, labelled in order. */
  async visionJSON<T extends z.ZodTypeAny>(
    system: string,
    parts: (string | { label: string; image: Buffer; mime?: string })[],
    schema: T,
    opts: { model?: string; attempts?: number } = {},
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
      const raw = await this.chat(messages, { temperature: 0.1, maxTokens: 800, model: opts.model ?? this.cfg.qaModel });
      try {
        const parsed = schema.safeParse(extractJson(raw));
        if (parsed.success) return parsed.data;
        lastError = parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ");
      } catch (e) {
        lastError = (e as Error).message;
      }
      messages.push({ role: "assistant", content: raw }, { role: "user", content: `Invalid JSON (${lastError}). Return only the corrected JSON object.` });
    }
    throw new Error(`vision model did not return valid JSON: ${lastError}`);
  }

  /** Text-to-image. Returns PNG/JPEG bytes. */
  async generateImage(prompt: string, size: string, model = this.cfg.imageModel): Promise<Buffer> {
    const res = await this.request("/v1/openai/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, prompt, size, n: 1, response_format: "b64_json" }),
    });
    return decodeImageResponse(await res.json());
  }

  /** Reference-guided generation: draws a new panel using `reference` for identity/style. */
  async editImage(reference: Buffer, prompt: string, size: string, model = this.cfg.editModel): Promise<Buffer> {
    try {
      return await this.editImageOnce(reference, prompt, size, model);
    } catch (e) {
      const fb = this.cfg.editFallbackModel;
      if (!fb || fb === model) throw e;
      return await this.editImageOnce(reference, prompt, fbSize(size), fb);
    }
  }

  private async editImageOnce(reference: Buffer, prompt: string, size: string, model: string): Promise<Buffer> {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", prompt);
    form.append("size", size);
    form.append("n", "1");
    form.append("response_format", "b64_json");
    form.append("image", new Blob([new Uint8Array(reference)], { type: "image/png" }), "reference.png");
    const res = await this.request("/v1/images/edits", { method: "POST", body: form });
    return decodeImageResponse(await res.json());
  }

  /** Instrumental score from a text brief. Tries the full parameter set, then a minimal body. */
  async generateMusic(prompt: string, seconds: number): Promise<Buffer> {
    const path = `/v1/inference/${this.cfg.musicModel}`;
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
      res = await this.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(full) });
    } catch (e) {
      if (!(e instanceof DeepInfraError) || e.status !== 422) throw e;
      res = await this.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(minimal) });
    }
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("json")) return Buffer.from(await res.arrayBuffer());
    const j = (await res.json()) as { audio?: string | null; url?: string };
    const audio = j.audio ?? j.url;
    if (!audio) throw new Error("music response had no audio");
    if (/^https?:\/\//.test(audio)) {
      const dl = await this.fetch(audio);
      if (!dl.ok) throw new Error(`could not download music: HTTP ${dl.status}`);
      return Buffer.from(await dl.arrayBuffer());
    }
    return Buffer.from(audio.replace(/^data:[^;]+;base64,/, ""), "base64");
  }

  /** The narrator. Returns WAV bytes. */
  async speak(text: string): Promise<Buffer> {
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

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
