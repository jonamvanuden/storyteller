import type http from "node:http";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.js";
import { BatchRunner, BatchStore, type Batch, type BatchItem } from "../batch/index.js";
import { HttpError, json, readBody, type StudioOptions } from "./server.js";

const QUALITY = "high" as const;
const LOG_KEEP = 400;

/** Studio API for batches: /api/batches/… and /batch-files/<batch>/<rel>. */
export function createBatchRoutes(opts: Pick<StudioOptions, "fetchImpl" | "baseConfig">) {
  const base = () => ({ quality: QUALITY, ...opts.baseConfig });
  const store = () => new BatchStore(loadConfig(opts.baseConfig ?? {}).batchesDir);
  /** One runner per batch while it brainstorms or runs; plus its recent log lines. */
  const live = new Map<string, { runner: BatchRunner; task: "ideas" | "run"; error: string | null }>();
  const logs = new Map<string, string[]>();
  const logTo = (id: string) => (m: string) => {
    const l = logs.get(id) ?? [];
    l.push(m);
    if (l.length > LOG_KEEP) l.splice(0, l.length - LOG_KEEP);
    logs.set(id, l);
  };
  const runner = (id: string) => new BatchRunner(store(), id, { fetchImpl: opts.fetchImpl, baseConfig: base(), log: logTo(id) });

  function start(id: string, task: "ideas" | "run") {
    if (live.has(id)) throw new HttpError(409, `busy: ${live.get(id)!.task}`);
    const r = runner(id);
    const entry = { runner: r, task, error: null as string | null };
    live.set(id, entry);
    (task === "ideas" ? r.brainstorm() : r.run())
      .catch((e) => {
        entry.error = (e as Error).message;
        logTo(id)(`✗ ${(e as Error).message}`);
      })
      .finally(() => {
        if (live.get(id) === entry) live.delete(id);
        if (entry.error) lastError.set(id, entry.error);
      });
  }
  const lastError = new Map<string, string>();

  const shortView = (b: Batch, it: BatchItem) => {
    const dir = path.join("shorts", it.folder);
    const has = (rel: string) => existsSync(path.join(store().folder(b.id), dir, rel));
    const idea = b.ideas.find((i) => i.id === it.ideaId);
    return {
      id: it.id,
      hook: idea?.hook ?? "",
      genre: idea?.genre ?? "",
      phases: it.phases,
      opener: has("shots/shot_001.png") ? `/batch-files/${b.id}/${dir}/shots/shot_001.png` : null,
      film: has("renders/film.mp4") ? `/batch-files/${b.id}/${dir}/renders/film.mp4` : null,
    };
  };

  async function view(id: string) {
    const b = await store().get(id);
    const r = live.get(id);
    return {
      ...b,
      items: undefined,
      shorts: b.items.map((it) => shortView(b, it)),
      progress: await (r?.runner ?? runner(id)).progress(),
      busy: r ? { task: r.task, phase: r.runner.phase } : null,
      error: lastError.get(id) ?? null,
      log: (logs.get(id) ?? []).slice(-150),
    };
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, rest: string[], method: string) {
    const [id, action] = rest;
    if (id) await store().get(id).catch(() => { throw new HttpError(404, `no such batch: ${id}`); });
    if (!id && method === "GET") {
      const list = await store().list();
      return json(res, list.map((b) => ({ id: b.id, name: b.name, state: b.state, ideas: b.ideas.length, shorts: b.items.length, rendered: b.items.filter((i) => i.phases.render?.status === "done").length, busy: live.get(b.id)?.task ?? null, createdAt: b.createdAt })));
    }
    if (!id && method === "POST") {
      const body = await readBody(req);
      const name = String(body.name ?? "").trim();
      if (!name) throw new HttpError(400, "give the batch a name");
      const count = Math.max(1, Math.min(300, Number(body.ideaCount) || 100));
      const s = (body.settings ?? {}) as Record<string, unknown>;
      const settings = {
        ...(s.stylePreset ? { stylePreset: String(s.stylePreset) } : {}),
        ...(Number(s.speechSpeed) ? { speechSpeed: Number(s.speechSpeed) } : {}),
        ...(s.imageProvider === "local" || s.imageProvider === "deepinfra" ? { imageProvider: s.imageProvider as "local" | "deepinfra" } : {}),
        ...(["ai", "none", "library"].includes(String(s.musicMode)) ? { musicMode: s.musicMode as "ai" | "none" | "library" } : {}),
        ...(s.voice ? { voice: String(s.voice) } : {}),
      };
      const b = await store().create(name, settings, count);
      start(b.id, "ideas");
      return json(res, await view(b.id), 201);
    }
    if (id && !action && method === "GET") return json(res, await view(id));
    if (id && !action && method === "DELETE") {
      if (live.has(id)) throw new HttpError(409, "stop the batch first");
      await store().remove(id);
      logs.delete(id);
      return json(res, { ok: true });
    }
    if (id && action === "ideas" && method === "POST") {
      start(id, "ideas");
      return json(res, await view(id), 202);
    }
    if (id && action === "pick" && method === "POST") {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      try {
        await store().pick(id, ids);
      } catch (e) {
        throw new HttpError(409, (e as Error).message);
      }
      return json(res, await view(id));
    }
    if (id && action === "run" && method === "POST") {
      if (!(await store().get(id)).items.length) throw new HttpError(400, "tick at least one idea first");
      lastError.delete(id);
      start(id, "run");
      return json(res, await view(id), 202);
    }
    if (id && action === "stop" && method === "POST") {
      live.get(id)?.runner.stop();
      return json(res, await view(id));
    }
    throw new HttpError(404, "not found");
  }

  /** A file inside a batch folder (openers, MP4s). */
  function file(id: string, rel: string) {
    let dir: string;
    try {
      dir = store().folder(id);
    } catch {
      throw new HttpError(404, "not found");
    }
    const f = path.resolve(dir, rel);
    if (!f.startsWith(dir + path.sep) || !existsSync(f) || !statSync(f).isFile()) throw new HttpError(404, "not found");
    return f;
  }

  return { handle, file };
}
