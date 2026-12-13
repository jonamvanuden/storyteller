import { defaultImageProvider, loadConfig } from "../config.js";
import { MusicLibrary } from "../music-library.js";
import http from "node:http";
import { createReadStream, existsSync, promises as fs, statSync } from "node:fs";
import path from "node:path";
import { DEPENDS_ON, Production, STAGES, type Stage } from "../pipeline.js";
import { explainProblem } from "./problems.js";
import { ScriptTooLongError, assertShort } from "../directors/pacing.js";
import { SAMPLE_COUNT, SAMPLE_SUBJECTS, StylePresets, samplePrompt, type StylePreset } from "../style-presets.js";
import { createBatchRoutes } from "./batch-routes.js";
import { DeepInfra } from "../providers/deepinfra.js";
import { directArt } from "../directors/art-director.js";
import { Project } from "../project.js";
import { QUALITY_PRESETS, type StorytellerConfig } from "../config.js";
import type { FetchLike } from "../providers/deepinfra.js";
import { UI_HTML } from "./ui.js";
import { ART_STYLES } from "../styles.js";

export interface StudioOptions {
  projectsDir: string;
  port: number;
  host: string;
  /** For tests: inject a fake DeepInfra. */
  fetchImpl?: FetchLike;
  /** Extra config applied to every production (e.g. tests shrink the video). */
  baseConfig?: Partial<StorytellerConfig>;
}

interface Job {
  running: boolean;
  task: string;
  logs: string[];
  error: string | null;
  /** image server status while a film waits for it (RunPod GPU / model loading) */
  wait: { state: string; since: number; detail: string } | null;
  /** the stage running now */
  stage: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** how the last run ended */
  outcome: "finished" | "stopped" | "failed" | null;
  stopping: boolean;
  prod: Production | null;
  listeners: Set<http.ServerResponse>;
}

const SETTING_KEYS = ["styleHint", "voice", "speechSpeed", "width", "height", "motion", "captions", "targetSeconds", "musicVolume", "musicMode", "musicHint", "engine", "titleCard", "qa", "pacing", "maxShots", "retentionRewrite", "artStyle", "imageProvider", "imageFallbackMinutes", "stylePreset"] as const;
const MUSIC_KEYS = ["musicMode", "musicHint", "music"] as const;
const AUDIO_EXT = [".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"];

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".mp4": "video/mp4",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

export function createStudio(opts: StudioOptions) {
  const root = path.resolve(opts.projectsDir);
  const jobs = new Map<string, Job>();

  const job = (id: string) => {
    let j = jobs.get(id);
    if (!j) jobs.set(id, (j = { running: false, task: "", logs: [], error: null, wait: null, stage: null, startedAt: null, finishedAt: null, outcome: null, stopping: false, prod: null, listeners: new Set() }));
    return j;
  };

  const emit = (id: string, event: string, data: unknown) => {
    const j = job(id);
    if (event === "log") {
      j.logs.push(String(data));
      if (j.logs.length > 2000) j.logs.splice(0, j.logs.length - 2000);
    }
    for (const res of j.listeners) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const projectDir = (id: string) => {
    if (!/^[a-z0-9][a-z0-9-_]{0,80}$/i.test(id)) throw new HttpError(400, "bad project id");
    return path.join(root, id);
  };

  const production = (id: string) =>
    // the studio has no quality choice: every film uses the best model set (overrides an old film's saved quality)
    new Production(projectDir(id), { quality: STUDIO_QUALITY, ...opts.baseConfig }, opts.fetchImpl, (m) => emit(id, "log", m));

  /** Runs one task per project in the background, streaming its log. */
  const start = (id: string, task: string, fn: (p: Production) => Promise<unknown>) => {
    const j = job(id);
    if (j.running) throw new HttpError(409, `busy: ${j.task}`);
    Object.assign(j, { running: true, task, error: null, stage: null, startedAt: Date.now(), finishedAt: null, outcome: null, stopping: false });
    emit(id, "state", { running: true, task });
    const p = production(id);
    j.prod = p;
    p.onStatus = (w) => {
      j.wait = w;
      emit(id, "wait", w);
    };
    p.onStage = (s) => {
      j.stage = s;
      emit(id, "state", { running: true, task, stage: s });
    };
    fn(p)
      .then(() => {
        j.outcome = "finished";
        emit(id, "log", `✓ ${task} finished`);
      })
      .catch((e: Error) => {
        j.error = e.message;
        j.outcome = e.name === "StoppedError" ? "stopped" : "failed";
        emit(id, "log", e.name === "StoppedError" ? "■ stopped by you · everything finished so far is saved" : `✗ ${e.message}`);
      })
      .finally(() => {
        j.running = false;
        j.wait = null;
        j.prod = null;
        j.stopping = false;
        j.finishedAt = Date.now();
        emit(id, "state", { running: false, task, error: j.error });
      });
  };

  async function projectInfo(id: string) {
    const dir = projectDir(id);
    if (!existsSync(path.join(dir, "script.txt"))) throw new HttpError(404, "no such project");
    const p = new Project(dir);
    const read = async (f: string) => (p.has(f) ? p.readJson<unknown>(f).catch(() => null) : null);
    const prod = production(id);
    const j = job(id);
    const files = await listFiles(dir);
    return {
      id,
      workingTitle: await workingTitle(p, id),
      script: await p.readText("script.txt"),
      originalScript: p.has("script.original.txt") ? await p.readText("script.original.txt") : null,
      settings: await read("settings.json"),
      stages: await prod.status(),
      bible: await read("story-bible.json"),
      style: await read("style.json"),
      cast: await read("cast.json"),
      world: await read("world.json"),
      storyboard: await read("storyboard.json"),
      timeline: await read("timeline.json"),
      music: await read("music.json"),
      qa: await readQa(dir),
      qaSummary: existsSync(path.join(dir, "shots", ".qa", "summary.json")) ? JSON.parse(await fs.readFile(path.join(dir, "shots", ".qa", "summary.json"), "utf8")) : null,
      files,
      job: {
        running: j.running,
        task: j.task,
        error: j.error,
        wait: j.wait,
        stage: j.stage,
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        outcome: j.outcome,
        stopping: j.stopping,
        fellBack: Boolean(j.prod?.fellBack),
        problem: j.error ? explainProblem(j.error, { imageProvider: prod.cfg.imageProvider }) : null,
      },
      imageProvider: prod.cfg.imageProvider,
    };
  }

  async function listProjects() {
    if (!existsSync(root)) return [];
    const entries = await fs.readdir(root, { withFileTypes: true });
    const out = [];
    for (const e of entries) {
      if (!e.isDirectory() || !existsSync(path.join(root, e.name, "script.txt"))) continue;
      const p = new Project(path.join(root, e.name));
      const bible = p.has("story-bible.json") ? await p.readJson<{ title?: string }>("story-bible.json").catch(() => null) : null;
      const st = await production(e.name).status();
      out.push({
        id: e.name,
        workingTitle: await workingTitle(p, e.name),
        // the title the story analyst gave the film (null until the script was analysed)
        aiTitle: bible?.title ?? null,
        title: bible?.title ?? e.name,
        done: st.filter((s) => s.done).length,
        total: st.length,
        hasFilm: p.has("renders/film.mp4"),
        running: job(e.name).running,
        mtime: statSync(path.join(root, e.name)).mtimeMs,
      });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  // ─── Style presets: describe a style, draw samples on the image server, approve 3, frozen ───────────
  const batches = createBatchRoutes(opts);
  const presets = () => new StylePresets(loadConfig(opts.baseConfig ?? {}).stylePresetsDir);
  const styleJobs = new Map<string, { running: boolean; drawn: number; total: number; error: string | null }>();
  const presetView = (p: StylePreset) => ({
    ...p,
    sampleUrls: p.samples.map((s) => ({ rel: s, url: `/style-files/${p.id}/${s}` })),
    refUrls: p.refs.map((r) => `/style-files/${p.id}/${r}`),
    job: styleJobs.get(p.id) ?? null,
  });
  /** Draws SAMPLE_COUNT samples in the background (on the film image server: your PC's Klein by default). */
  const drawSamples = (id: string) => {
    const j = { running: true, drawn: 0, total: SAMPLE_COUNT, error: null as string | null };
    styleJobs.set(id, j);
    void (async () => {
      try {
        const p = await presets().get(id);
        const cfg = loadConfig({ quality: STUDIO_QUALITY, ...opts.baseConfig });
        const di = new DeepInfra(cfg, opts.fetchImpl);
        // one after another: the GPU draws one at a time anyway, and the preset file is updated per sample
        for (const [i, subject] of SAMPLE_SUBJECTS.slice(0, SAMPLE_COUNT).entries()) {
          const png = await di.generateImage(samplePrompt(p.style, subject), cfg.imageSize, undefined, `style sample ${i + 1}`);
          await presets().addSample(id, png);
          j.drawn++;
        }
      } catch (e) {
        j.error = (e as Error).message.slice(0, 300);
      } finally {
        j.running = false;
      }
    })();
  };

  async function handleStyles(req: http.IncomingMessage, res: http.ServerResponse, rest: string[], method: string) {
    const [id, action] = rest;
    if (id) await presets().get(id).catch(() => { throw new HttpError(404, `no such style preset: ${id}`); });
    if (!id) {
      if (method === "GET") return json(res, (await presets().list()).map(presetView));
      if (method === "POST") {
        const body = await readBody(req);
        const name = String(body.name ?? "").trim();
        const description = String(body.description ?? "").trim();
        const artStyle = ART_STYLES[String(body.artStyle ?? "manga")] ? String(body.artStyle ?? "manga") : "manga";
        if (!name) throw new HttpError(400, "give the style a name");
        if (!description) throw new HttpError(400, "describe the look you want");
        // the art director writes the style text once; it is frozen with the preset
        const cfg = loadConfig({ quality: STUDIO_QUALITY, ...opts.baseConfig });
        const di = new DeepInfra(cfg, opts.fetchImpl);
        const bible = { title: name, logline: "", genre: "short-form narrated stories", setting: "varied", tone: "", themes: [], narrator: { persona: "", gender: "neutral" as const }, characters: [], locations: [], emotionalArc: [] };
        const style = await directArt(di, bible, description, artStyle);
        const p = await presets().create(name, description, artStyle, { ...style, name });
        drawSamples(p.id);
        return json(res, presetView(await presets().get(p.id)), 201);
      }
    }
    if (id && !action && method === "GET") return json(res, presetView(await presets().get(id)));
    if (id && !action && method === "DELETE") {
      await presets().remove(id);
      styleJobs.delete(id);
      return json(res, { ok: true });
    }
    if (id && action === "samples" && method === "POST") {
      const p = await presets().get(id);
      if (p.approvedAt) throw new HttpError(409, "this style is frozen");
      if (styleJobs.get(id)?.running) throw new HttpError(409, "already drawing samples");
      drawSamples(id);
      return json(res, presetView(p), 202);
    }
    if (id && action === "approve" && method === "POST") {
      const body = await readBody(req);
      const pick = Array.isArray(body.pick) ? body.pick.map(String) : [];
      try {
        return json(res, presetView(await presets().approve(id, pick)));
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    throw new HttpError(404, "not found");
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(UI_HTML);
    }

    if (parts[0] === "files" && parts[1] && method === "GET") {
      const dir = projectDir(parts[1]);
      const file = path.resolve(dir, parts.slice(2).join("/"));
      if (!file.startsWith(dir + path.sep) || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "not found");
      return serveFile(req, res, file);
    }

    if (parts[0] === "style-files" && parts[1] && method === "GET") {
      const file = presets().file(parts[1], parts.slice(2).join("/"));
      if (!existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "not found");
      return serveFile(req, res, file);
    }

    if (parts[0] === "batch-files" && parts[1] && method === "GET") return serveFile(req, res, batches.file(parts[1], parts.slice(2).join("/")));

    if (parts[0] !== "api") throw new HttpError(404, "not found");
    if (parts[1] === "batches") return batches.handle(req, res, parts.slice(2), method);

    if (parts[1] === "styles") return handleStyles(req, res, parts.slice(2), method);

    if (parts[1] === "health")
      return json(res, {
        ok: true,
        key: Boolean(process.env.DEEPINFRA_API_KEY || process.env.DEEPINFRA_TOKEN),
        // "Use RunPod image gen": your own Klein endpoint (STORYTELLER_IMAGE_URL / STORYTELLER_IMAGE_KEY in .env)
        // storyteller-short: Klein 4B on your own PC is the image server (STORYTELLER_IMAGE_URL, default localhost:8000)
        runpod: { configured: true, default: defaultImageProvider() === "local", url: process.env.STORYTELLER_IMAGE_URL || "http://127.0.0.1:8000" },
        library: await (async () => {
          const c = loadConfig(opts.baseConfig ?? {});
          const tracks = await new MusicLibrary(c.musicLibrary).list();
          return { dir: c.musicLibrary, count: tracks.length, default: c.musicMode === "library" };
        })(),
        stages: STAGES,
        depends: DEPENDS_ON,
        artStyles: Object.values(ART_STYLES).map((a) => ({ id: a.id, label: a.label, description: a.description })),
        // approved (frozen) style presets a film can use
        stylePresets: (await presets().list()).filter((p) => p.approvedAt).map((p) => ({ id: p.id, name: p.name, refs: p.refs.map((r) => `/style-files/${p.id}/${r}`) })),
        // the models every studio film uses
        models: (() => {
          const c = loadConfig({ ...(opts.baseConfig ?? {}), quality: STUDIO_QUALITY });
          return { llm: c.llmModel, image: QUALITY_PRESETS[STUDIO_QUALITY].imageModel, qa: c.qaModel, qaFallback: c.qaFallbackModel, tts: c.ttsModel, music: c.musicModel };
        })(),
      });

    if (parts[1] === "projects" && parts.length === 2) {
      if (method === "GET") return json(res, await listProjects());
      if (method === "POST") {
        const body = await readBody(req);
        const script = String(body.script ?? "").trim();
        if (!script) throw new HttpError(400, "script is empty");
        tooLongForShort(script, body.settings);
        const id = uniqueId(root, slug(String(body.name || script.split(/\s+/).slice(0, 5).join(" "))));
        const p = await Project.create(projectDir(id), script);
        await p.writeJson("settings.json", pickSettings(body.settings));
        // the folder name is a slug of it; keep what was typed to show above the AI's title
        const typed = String(body.name ?? "").trim();
        if (typed) await p.writeJson("meta.json", { workingTitle: typed.slice(0, 120) });
        if (body.start) start(id, "full production", (prod) => prod.run());
        return json(res, { id }, 201);
      }
    }

    const id = parts[2];
    if (parts[1] === "projects" && id) {
      const action = parts[3];
      if (!action && method === "GET") return json(res, await projectInfo(id));
      if (!action && method === "DELETE") {
        if (job(id).running) throw new HttpError(409, "busy");
        await fs.rm(projectDir(id), { recursive: true, force: true });
        jobs.delete(id);
        return json(res, { ok: true });
      }

      if (action === "events" && method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const j = job(id);
        res.write(`event: hello\ndata: ${JSON.stringify({ logs: j.logs.slice(-300), running: j.running, task: j.task })}\n\n`);
        j.listeners.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 20000);
        req.on("close", () => {
          clearInterval(ping);
          j.listeners.delete(res);
        });
        return;
      }

      if (action === "music" && method === "POST") {
        const p = new Project(projectDir(id));
        if (!p.has("script.txt")) throw new HttpError(404, "no such project");
        if (job(id).running) throw new HttpError(409, "busy");
        const name = String(req.headers["x-filename"] ?? "track.mp3");
        const ext = path.extname(name).toLowerCase();
        if (!AUDIO_EXT.includes(ext)) throw new HttpError(400, `unsupported audio type ${ext || "(none)"}`);
        const data = await readRaw(req, 60_000_000);
        if (!data.length) throw new HttpError(400, "empty file");
        await p.remove("music");
        const rel = `music/upload${ext}`;
        await p.write(rel, data);
        const old = p.has("settings.json") ? await p.readJson<Record<string, unknown>>("settings.json") : {};
        await p.writeJson("settings.json", { ...old, musicMode: "file", music: rel });
        await production(id).invalidate("music");
        return json(res, { ok: true, file: rel }, 201);
      }

      if (method !== "POST" && method !== "PUT") throw new HttpError(405, "method not allowed");
      const body = await readBody(req);
      const p = new Project(projectDir(id));
      if (!p.has("script.txt")) throw new HttpError(404, "no such project");

      switch (action) {
        case "script": {
          if (job(id).running) throw new HttpError(409, "busy");
          tooLongForShort(String(body.script ?? ""), p.has("settings.json") ? await p.readJson<Record<string, unknown>>("settings.json") : {});
          await p.write("script.txt", String(body.script ?? "").trim() + "\n");
          await p.remove("script.original.txt"); // the saved text becomes the new source
          return json(res, { ok: true, note: "re-run from analyze to apply" });
        }
        case "settings": {
          const old = p.has("settings.json") ? await p.readJson<Record<string, unknown>>("settings.json") : {};
          const next: Record<string, unknown> = { ...old, ...pickSettings(body) };
          for (const k of ["styleHint", "musicHint", "targetSeconds", "maxShots", "stylePreset"]) if (body[k] === "" || body[k] === null) delete next[k];
          if (next.musicMode !== "file") delete next.music;
          await p.writeJson("settings.json", next);
          const musicChanged = MUSIC_KEYS.some((k) => JSON.stringify(old[k]) !== JSON.stringify(next[k]));
          if (musicChanged) {
            if (job(id).running) throw new HttpError(409, "busy");
            await production(id).invalidate("music");
          }
          return json(res, { ok: true, musicChanged });
        }
        case "stop": {
          const j = job(id);
          if (!j.running || !j.prod) throw new HttpError(409, "nothing is running");
          j.stopping = true;
          j.prod.stop();
          emit(id, "log", "■ stopping after the current step… (everything finished stays saved)");
          return json(res, { ok: true });
        }
        case "run": {
          const from = body.from as Stage | undefined;
          const to = body.to as Stage | undefined;
          if (from && !STAGES.includes(from)) throw new HttpError(400, "unknown stage");
          if (to && !STAGES.includes(to)) throw new HttpError(400, "unknown stage");
          start(id, from ? `run from ${from}` : "full production", (prod) => prod.run({ from, to }));
          return json(res, { ok: true }, 202);
        }
        case "shots": {
          const shotId = parts[4];
          if (!shotId) throw new HttpError(400, "shot id missing");
          if (typeof body.visual === "string" || typeof body.narration === "string") {
            const board = await p.readJson<{ shots: { id: string; visual: string; narration: string }[] }>("storyboard.json");
            const shot = board.shots.find((s) => s.id === shotId);
            if (!shot) throw new HttpError(404, "no such shot");
            if (typeof body.visual === "string") shot.visual = body.visual;
            if (typeof body.narration === "string") shot.narration = body.narration;
            await p.writeJson("storyboard.json", board);
          }
          const narration = Boolean(body.voice) || typeof body.narration === "string";
          start(id, `redraw ${shotId}`, (prod) => prod.regenerateShot(shotId, { narration, render: body.render !== false }));
          return json(res, { ok: true }, 202);
        }
      }
    }
    throw new HttpError(404, "not found");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (!res.headersSent) json(res, { error: (e as Error).message }, status);
      else res.end();
    });
  });

  return {
    server,
    listen: () =>
      new Promise<string>((resolve) =>
        server.listen(opts.port, opts.host, () => {
          const a = server.address();
          const port = typeof a === "object" && a ? a.port : opts.port;
          resolve(`http://${opts.host === "0.0.0.0" ? "localhost" : opts.host}:${port}`);
        }),
      ),
    close: () => new Promise<void>((r) => server.close(() => r())),
    jobs,
  };
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function json(res: http.ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

async function readRaw(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "file too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2_000_000) throw new HttpError(413, "body too large");
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

function pickSettings(input: unknown): Partial<StorytellerConfig> {
  const o = (input ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of SETTING_KEYS) if (o[k] !== undefined && o[k] !== "" && o[k] !== null) out[k] = o[k];
  if (out.imageProvider !== undefined && out.imageProvider !== "local" && out.imageProvider !== "deepinfra") delete out.imageProvider;
  if (out.imageFallbackMinutes !== undefined) out.imageFallbackMinutes = Math.max(0, Math.min(600, Number(out.imageFallbackMinutes) || 0));
  if (out.targetSeconds !== undefined) out.targetSeconds = Number(out.targetSeconds) || null;
  if (out.speechSpeed !== undefined) out.speechSpeed = Number(out.speechSpeed) || 1;
  if (out.width !== undefined) out.width = Number(out.width);
  if (out.height !== undefined) out.height = Number(out.height);
  if (out.musicVolume !== undefined) out.musicVolume = Math.min(1, Math.max(0, Number(out.musicVolume) || 0));
  if (out.musicMode !== undefined && !["ai", "file", "none", "library"].includes(String(out.musicMode))) delete out.musicMode;
  if (out.engine !== undefined && !["remotion", "ffmpeg"].includes(String(out.engine))) delete out.engine;
  if (out.stylePreset !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(String(out.stylePreset))) delete out.stylePreset;
  if (out.titleCard !== undefined) out.titleCard = Boolean(out.titleCard);
  if (out.qa !== undefined) out.qa = Boolean(out.qa);
  if (out.pacing !== undefined && !["slow", "normal", "fast"].includes(String(out.pacing))) delete out.pacing;
  if (out.maxShots !== undefined) out.maxShots = Math.max(3, Math.min(120, Number(out.maxShots) || 0)) || null;
  if (out.retentionRewrite !== undefined) out.retentionRewrite = Boolean(out.retentionRewrite);
  if (out.artStyle !== undefined && !ART_STYLES[String(out.artStyle)]) delete out.artStyle;
  return out as Partial<StorytellerConfig>;
}

async function readQa(dir: string) {
  const qaDir = path.join(dir, "shots", ".qa");
  const out: Record<string, unknown> = {};
  if (!existsSync(qaDir)) return out;
  for (const f of await fs.readdir(qaDir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const r = JSON.parse(await fs.readFile(path.join(qaDir, f), "utf8")) as {
        shotId: string;
        passed: boolean;
        score: number | null;
        chosen: number;
        attempts: { attempt: number; mode: string; file: string; fix?: string; error?: string; review: { score: number; pass: boolean; issues: string[]; notes: string; fix: string } | null }[];
      };
      const chosen = r.attempts[r.chosen - 1]?.review;
      // every try, with its picture (cache-busted by mtime) and the art check's verdict, for the storyboard's ‹ › browser
      const tries = r.attempts.map((a) => {
        const abs = path.join(dir, a.file);
        return {
          n: a.attempt,
          file: existsSync(abs) ? a.file : null,
          v: existsSync(abs) ? Math.round(statSync(abs).mtimeMs) : 0,
          mode: a.mode,
          score: a.review?.score ?? null,
          pass: a.review?.pass ?? null,
          issues: a.review?.issues ?? [],
          notes: a.review?.notes ?? "",
          fix: a.fix ?? "",
          error: a.error ?? "",
        };
      });
      out[r.shotId] = { passed: r.passed, score: r.score, attempts: r.attempts.length, chosen: r.chosen, issues: chosen?.issues ?? [], notes: chosen?.notes ?? "", tries };
    } catch {
      /* ignore broken report */
    }
  }
  return out;
}

async function listFiles(dir: string) {
  const out: Record<string, number> = {};
  for (const sub of ["characters", "locations", "shots", "audio", "music", "renders"]) {
    const base = path.join(dir, sub);
    if (!existsSync(base)) continue;
    const walk = async (d: string) => {
      for (const e of await fs.readdir(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) {
          if (!e.name.startsWith(".")) await walk(f);
        } else if (MIME[path.extname(e.name)]) {
          out[path.relative(dir, f).split(path.sep).join("/")] = Math.round(statSync(f).mtimeMs);
        }
      }
    };
    await walk(base);
  }
  return out;
}

export function serveFile(req: http.IncomingMessage, res: http.ServerResponse, file: string) {
  const size = statSync(file).size;
  const type = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? parseInt(range[1], 10) : 0;
    const end = range[2] ? Math.min(parseInt(range[2], 10), size - 1) : size - 1;
    res.writeHead(206, { "content-type": type, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "content-length": end - start + 1, "cache-control": "no-cache" });
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes", "cache-control": "no-cache" });
  createReadStream(file).pipe(res);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "film";

/** What you typed as working title when creating the film; older films (and untitled ones) show their folder name. */
async function workingTitle(p: Project, id: string): Promise<string> {
  const meta = p.has("meta.json") ? await p.readJson<{ workingTitle?: string }>("meta.json").catch(() => null) : null;
  return meta?.workingTitle?.trim() || id;
}

/** storyteller-short: refuse scripts longer than 60 s of narration (at the film's narration speed). */
function tooLongForShort(script: string, settings: unknown) {
  const speed = Number((settings as { speechSpeed?: unknown } | null)?.speechSpeed) || 1;
  try {
    assertShort(script, speed);
  } catch (e) {
    if (e instanceof ScriptTooLongError) throw new HttpError(400, e.message);
    throw e;
  }
}

/** Studio films always use the best model set (no quality dropdown). */
const STUDIO_QUALITY = "high" as const;

function uniqueId(root: string, base: string) {
  let id = base;
  for (let i = 2; existsSync(path.join(root, id)); i++) id = `${base}-${i}`;
  return id;
}
