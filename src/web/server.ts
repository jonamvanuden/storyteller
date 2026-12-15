import { defaultImageProvider, defaultMusicProvider, imageServerUrls, loadConfig } from "../config.js";
import { MusicLibrary } from "../music-library.js";
import http from "node:http";
import { createReadStream, existsSync, promises as fs, statSync } from "node:fs";
import path from "node:path";
import { DEPENDS_ON, Production, STAGES, type Stage } from "../pipeline.js";
import { explainProblem } from "./problems.js";
import { Project } from "../project.js";
import { HOOK_QA_VERSION, PANEL_QA_VERSION } from "../directors/continuity-supervisor.js";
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

const SETTING_KEYS = ["styleHint", "voice", "speechSpeed", "width", "height", "motion", "captions", "targetSeconds", "musicVolume", "musicMode", "musicHint", "engine", "titleCard", "qa", "pacing", "maxShots", "retentionRewrite", "hookRewrite", "artStyle", "imageProvider", "imageServer", "imageFallbackMinutes", "musicProvider", "animate"] as const;
/** Defaults for NEW Studio films; explicit settings and existing projects stay unchanged. */
const NEW_FILM_DEFAULTS = { speechSpeed: 1.2, retentionRewrite: true, hookRewrite: true, musicVolume: 0.5 } as const;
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
    const title = await workingTitle(p, id);
    return {
      id,
      workingTitle: title,
      downloadFilename: filmDownloadFilename(title, id),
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
      qaEnabled: prod.cfg.qa,
      qaVersions: { normal: PANEL_QA_VERSION, hook: HOOK_QA_VERSION },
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
      imageServer: prod.cfg.imageServer,
      musicProvider: prod.cfg.musicProvider,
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
        mtime: mtimeOf(path.join(root, e.name)) ?? 0,
      });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(UI_HTML);
    }

    // /film/<id>/<Working Title>.mp4: the film under its working title, so the video player's own
    // "⋮ → Download" saves "<Working Title>.mp4" instead of "film.mp4". The name in the URL is cosmetic.
    if (parts[0] === "film" && parts[1] && method === "GET") {
      const dir = projectDir(parts[1]);
      const file = path.join(dir, "renders", "film.mp4");
      if (!existsSync(file)) throw new HttpError(404, "not found");
      const name = parts[2] ? decodeURIComponent(parts.slice(2).join("/")) : "";
      return serveFile(req, res, file, url.searchParams.get("download") === "1" ? name || filmDownloadFilename(await workingTitle(new Project(dir), parts[1]), parts[1]) : undefined);
    }

    if (parts[0] === "files" && parts[1] && method === "GET") {
      const dir = projectDir(parts[1]);
      const file = path.resolve(dir, parts.slice(2).join("/"));
      if (!file.startsWith(dir + path.sep) || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "not found");
      // Only the explicit film download is an attachment. The video player keeps inline range streaming.
      const attachment = url.searchParams.get("download") === "1" && file === path.join(dir, "renders", "film.mp4")
        ? filmDownloadFilename(await workingTitle(new Project(dir), parts[1]), parts[1])
        : undefined;
      return serveFile(req, res, file, attachment);
    }

    if (parts[0] !== "api") throw new HttpError(404, "not found");

    if (parts[1] === "health")
      return json(res, {
        ok: true,
        key: Boolean(process.env.DEEPINFRA_API_KEY || process.env.DEEPINFRA_TOKEN),
        // "Use RunPod image gen": your own Klein endpoint (STORYTELLER_IMAGE_URL / STORYTELLER_IMAGE_KEY in .env)
        // Klein 4B on your own PC is the image server (STORYTELLER_IMAGE_URL, default localhost:8000)
        runpod: { configured: true, default: defaultImageProvider() === "local", url: process.env.STORYTELLER_IMAGE_URL || "http://127.0.0.1:8000" },
        // the "Image generation" dropdown: Local PC / RunPod / DeepInfra (RunPod only when a RunPod URL is set)
        imageServers: (() => {
          const u = imageServerUrls();
          return { pc: u.pc, runpod: u.runpod || null, default: u.default };
        })(),
        // the "Music generation" dropdown: ACE-Step on your PC (same server as the images) or DeepInfra
        music: { default: defaultMusicProvider(), url: process.env.STORYTELLER_LOCAL_MUSIC_URL || imageServerUrls().pc },
        animate: { url: process.env.STORYTELLER_LOCAL_VIDEO_URL || imageServerUrls().pc },
        library: await (async () => {
          const c = loadConfig(opts.baseConfig ?? {});
          const tracks = await new MusicLibrary(c.musicLibrary).list();
          return { dir: c.musicLibrary, count: tracks.length, default: c.musicMode === "library" };
        })(),
        newFilmDefaults: NEW_FILM_DEFAULTS,
        stages: STAGES,
        depends: DEPENDS_ON,
        artStyles: Object.values(ART_STYLES).map((a) => ({ id: a.id, label: a.label, description: a.description })),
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
        const id = uniqueId(root, slug(String(body.name || script.split(/\s+/).slice(0, 5).join(" "))));
        const p = await Project.create(projectDir(id), script);
        await p.writeJson("settings.json", { ...NEW_FILM_DEFAULTS, ...pickSettings(body.settings) });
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
        res.write(`event: hello\ndata: ${JSON.stringify({ logs: j.logs.slice(), running: j.running, task: j.task })}\n\n`);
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
          await p.write("script.txt", String(body.script ?? "").trim() + "\n");
          await p.remove("script.original.txt"); // the saved text becomes the new source
          await p.remove("script.rewrite.json"); // ...and gets the hook / retention rewrite again on the next run
          return json(res, { ok: true, note: "re-run from analyze to apply" });
        }
        case "settings": {
          const old = p.has("settings.json") ? await p.readJson<Record<string, unknown>>("settings.json") : {};
          const next: Record<string, unknown> = { ...old, ...pickSettings(body) };
          for (const k of ["styleHint", "musicHint", "targetSeconds", "maxShots"]) if (body[k] === "" || body[k] === null) delete next[k];
          if (next.musicMode !== "file") delete next.music;
          await p.writeJson("settings.json", next);
          // "Add animations" toggled: the edit changes; the next run adds the missing clips or drops them
          if (Boolean(old.animate) !== Boolean(next.animate)) {
            if (job(id).running) throw new HttpError(409, "busy");
            await production(id).invalidate("timeline");
          }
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

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(res: http.ServerResponse, data: unknown, status = 200) {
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

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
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
  if (out.imageServer !== undefined && out.imageServer !== "pc" && out.imageServer !== "runpod") delete out.imageServer;
  if (out.musicProvider !== undefined && out.musicProvider !== "local" && out.musicProvider !== "deepinfra") delete out.musicProvider;
  if (out.imageFallbackMinutes !== undefined) out.imageFallbackMinutes = Math.max(0, Math.min(600, Number(out.imageFallbackMinutes) || 0));
  if (out.targetSeconds !== undefined) out.targetSeconds = Number(out.targetSeconds) || null;
  if (out.speechSpeed !== undefined) out.speechSpeed = Number(out.speechSpeed) || 1;
  if (out.width !== undefined) out.width = Number(out.width);
  if (out.height !== undefined) out.height = Number(out.height);
  if (out.musicVolume !== undefined) out.musicVolume = Math.min(1, Math.max(0, Number(out.musicVolume) || 0));
  if (out.musicMode !== undefined && !["ai", "file", "none", "library"].includes(String(out.musicMode))) delete out.musicMode;
  if (out.engine !== undefined && !["remotion", "ffmpeg"].includes(String(out.engine))) delete out.engine;
  if (out.titleCard !== undefined) out.titleCard = Boolean(out.titleCard);
  if (out.qa !== undefined) out.qa = Boolean(out.qa);
  if (out.animate !== undefined) out.animate = Boolean(out.animate);
  if (out.pacing !== undefined && !["slow", "normal", "fast"].includes(String(out.pacing))) delete out.pacing;
  if (out.maxShots !== undefined) out.maxShots = Math.max(3, Math.min(120, Number(out.maxShots) || 0)) || null;
  if (out.retentionRewrite !== undefined) out.retentionRewrite = Boolean(out.retentionRewrite);
  if (out.hookRewrite !== undefined) out.hookRewrite = Boolean(out.hookRewrite);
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
        version?: number;
        passed: boolean;
        score: number | null;
        chosen: number;
        ranking?: { winner: number; reason: string; method: string };
        attempts: { attempt: number; mode: string; strategy?: string; concept?: { approach: string; visual: string; evidence: string }; file: string; fix?: string; error?: string; review: { score: number; pass: boolean; issues: string[]; notes: string; fix: string; criteria?: Record<string, number>; hookCriteria?: Record<string, number>; visibleEvidence?: string } | null }[];
      };
      const chosen = r.attempts[r.chosen - 1]?.review;
      // every try, with its picture (cache-busted by mtime) and the art check's verdict, for the storyboard's ‹ › browser
      const tries = r.attempts.map((a) => {
        const abs = path.join(dir, a.file);
        return {
          n: a.attempt,
          file: mtimeOf(abs) !== null ? a.file : null,
          v: mtimeOf(abs) ?? 0,
          mode: a.mode,
          strategy: a.strategy,
          criteria: a.review?.criteria,
          hookCriteria: a.review?.hookCriteria,
          visibleEvidence: a.review?.visibleEvidence,
          concept: a.concept,
          score: a.review?.score ?? null,
          pass: a.review?.pass ?? null,
          issues: a.review?.issues ?? [],
          notes: a.review?.notes ?? "",
          fix: a.fix ?? "",
          error: a.error ?? "",
        };
      });
      out[r.shotId] = { version: r.version, ranking: r.ranking, inProgress: Boolean((r as { inProgress?: boolean }).inProgress), bestOf: Boolean((r as { bestOf?: boolean }).bestOf), passed: r.passed, score: r.score, attempts: r.attempts.length, chosen: r.chosen, issues: chosen?.issues ?? [], notes: chosen?.notes ?? "", tries };
    } catch {
      /* ignore broken report */
    }
  }
  return out;
}

/** Modification time, or null when the file is gone (it can be deleted between listing and reading it). */
function mtimeOf(file: string): number | null {
  try {
    return Math.round(statSync(file).mtimeMs);
  } catch {
    return null;
  }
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
          const m = mtimeOf(f); // a file deleted while we list (a redraw removing the film or a try) is skipped, not a crash
          if (m !== null) out[path.relative(dir, f).split(path.sep).join("/")] = m;
        }
      }
    };
    await walk(base);
  }
  return out;
}

function serveFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, attachment?: string) {
  if (attachment) {
    // RFC 6266 UTF-8 filename plus an ASCII fallback for older clients.
    const ascii = attachment.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encoded = encodeURIComponent(attachment).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    res.setHeader("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
  }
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

/** Preserve the title, not the slug or AI title, while making a portable filename. */
export function filmDownloadFilename(title: string, fallback = "film"): string {
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_").trim()
    .replace(/\.(mp4|mpg|mpeg)$/i, "").replace(/[. ]+$/g, "").trim();
  let name = clean(title) || clean(fallback) || "film";
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(name)) name = "_" + name;
  return Array.from(name).slice(0, 120).join("").replace(/[. ]+$/g, "") + ".mp4";
}

/** What you typed as working title when creating the film; older films (and untitled ones) show their folder name. */
async function workingTitle(p: Project, id: string): Promise<string> {
  const meta = p.has("meta.json") ? await p.readJson<{ workingTitle?: string }>("meta.json").catch(() => null) : null;
  return meta?.workingTitle?.trim() || id;
}

/** Studio films always use the best model set (no quality dropdown). */
const STUDIO_QUALITY = "high" as const;

function uniqueId(root: string, base: string) {
  let id = base;
  for (let i = 2; existsSync(path.join(root, id)); i++) id = `${base}-${i}`;
  return id;
}
